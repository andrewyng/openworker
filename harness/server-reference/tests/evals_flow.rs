use axum::{extract::Json, routing::post, Router};
use openworker_runtime::{
    execution::Backend,
    model::Model,
    replay_fixture,
    runtime::Runtime,
    safety::{Action, Config as SafetyConfig, Guardrails, Rule},
    store::StateStore,
};
use openworker_server_reference::{http::App, Config};
use openworker_store_postgres::{
    app_agents::Grants,
    auth::{Role, Scope, Spec},
    PostgresStore,
};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tokio_util::sync::CancellationToken;

const ADMIN: &str = "test-eval-admin-credential-aaaaaaaaaaaa";
const EDITOR: &str = "test-eval-editor-credential-bbbbbbbbbbb";
const OTHER: &str = "test-eval-other-credential-cccccccccccc";

async fn listen(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, task)
}

fn bundle(root: &Path, agent: &str, with_reader: bool) -> std::path::PathBuf {
    let path = root.join(agent);
    std::fs::create_dir_all(path.join("coworker")).unwrap();
    std::fs::write(
        path.join("coworker/manifest.md"),
        format!("---\nid: {agent}\nname: {agent}\nplanning: false\nmemory: false\nscheduling: false\n---\nEdit the synthetic test page."),
    )
    .unwrap();
    let tools = if with_reader {
        json!({
            "version": 2,
            "servers": [{"id":"coding","program":"$OPENWORKER","args":["mcp-coding","--workspace","$WORKSPACE"]}],
            "bindings": {"read_file":{"server":"coding","tool":"read_file"}}
        })
    } else {
        json!({"version":3,"tools":[]})
    };
    std::fs::write(path.join("tools.json"), serde_json::to_vec(&tools).unwrap()).unwrap();
    path
}

struct EvalFixtureTool(&'static str);
impl openworker_tools::Tool for EvalFixtureTool {
    fn descriptor(&self) -> openworker_tools::ToolDescriptor {
        openworker_tools::ToolDescriptor {
            qualified_name: self.0.into(),
            version: "1".into(),
            description: "Synthetic support tool".into(),
            input_schema: json!({"type":"object","properties":{"documentId":{"type":"string"}},"required":["documentId"]}),
        }
    }
    fn call(&self, _: openworker_tools::ToolContext, _: Value) -> openworker_tools::ToolFuture<'_> {
        Box::pin(async {
            Ok(openworker_tools::ToolOutput::json(
                json!({"status":"ok","payload":"fixture tool payload must stay out of the eval"}),
            ))
        })
    }
}

async fn run(runtime: &std::sync::Arc<Runtime>, root: &Path, text: &str) -> Value {
    let workspace = tempfile::tempdir_in(root).unwrap().keep();
    let session = runtime
        .dispatch(
            "session/create",
            json!({
                "name":runtime.coworker(),
                "coworker":runtime.coworker(),
                "workspace":workspace,
                "model":{"connection":"fixture","model":"page-editor"},
                "permissions":{"mode":"bypass"},
            }),
        )
        .await
        .unwrap();
    let sid = session["session"]["id"].as_str().unwrap();
    run_turn(runtime, sid, "synthetic-task", text, "completed").await
}

async fn run_turn(
    runtime: &std::sync::Arc<Runtime>,
    sid: &str,
    submission: &str,
    text: &str,
    expected: &str,
) -> Value {
    let request = json!({"session_id":sid,"submission_id":submission,"text":text});
    // A terminal turn can still hold the execution claim while it checkpoints.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match runtime.dispatch("turn/start", request.clone()).await {
                Err(error)
                    if error.to_string()
                        == "Session execution is checkpointing; submission not accepted" =>
                {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                result => break result,
            }
        }
    })
    .await
    .unwrap()
    .unwrap();
    wait_for_turn(runtime, sid, expected).await
}

async fn wait_for_turn(runtime: &Runtime, sid: &str, expected: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let session = runtime.store.lock().unwrap().metadata(sid).unwrap();
            if let Some(turn) = session
                .turn
                .filter(|turn| openworker_runtime::store::terminal(&turn.status))
            {
                assert_eq!(turn.status, expected);
                break json!({"session_id": sid, "turn_id": turn.id});
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap()
}

async fn eval_json(request: reqwest::RequestBuilder, expected_status: u16) -> Value {
    let response = request.send().await.unwrap();
    let status = response.status();
    let path = response.url().path().to_owned();
    let body: Value = response.json().await.unwrap();
    assert_eq!(status, expected_status, "{path}: {body}");
    body
}

async fn verify_live_replay(connection: &str, schema: &str, store: &PostgresStore) {
    let (connection, schema) = (connection.to_owned(), schema.to_owned());
    let receipts = tokio::task::spawn_blocking(move || {
        let mut pg = postgres::Client::connect(&connection, postgres::NoTls).unwrap();
        pg.query(&format!("SELECT environment_id,replay_fixture_receipt,jsonb_array_length(replay_fixture) FROM {schema}.service_operations WHERE project='eval-replay' ORDER BY environment_id"), &[])
            .unwrap()
            .into_iter()
            .map(|row| (row.get::<_, String>(0), row.get::<_, String>(1), row.get::<_, i32>(2)))
            .collect::<Vec<_>>()
    }).await.unwrap();
    assert_eq!(receipts.len(), 2);
    assert_ne!(receipts[0].0, receipts[1].0);
    assert_eq!(receipts[0].2, 2);
    assert_eq!(receipts[1].2, 2);
    assert_eq!(receipts[0].1, receipts[1].1);
    for (id, receipt, count) in receipts {
        let name = format!("owr-{}", &id.strip_prefix("env_").unwrap()[..15]);
        println!("Verified {count} workspace files in sandbox {name}, fixture digest {receipt}");
        tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let environment = store.environment(&id).unwrap();
                if environment.phase == openworker_runtime::environment::Phase::Deleted {
                    println!("Deleted replay sandbox {name}");
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await
        .unwrap();
    }
}

/// Populate a disposable catalog using captured evidence from the two agents.
/// The normal queue worker scores every inserted job.
fn seed_volume(connection: &str, schema: &str, editor: &str, other: &str) {
    let mut client = postgres::Client::connect(connection, postgres::NoTls).unwrap();
    let mut tx = client.transaction().unwrap();
    tx.batch_execute(&format!("SET LOCAL search_path TO {schema},pg_catalog"))
        .unwrap();
    let groups = [
        "Account recovery",
        "Agent handoffs",
        "Billing questions",
        "Build diagnostics",
        "Document extraction",
        "Knowledge search",
        "Order fulfillment",
        "Page editor",
        "Policy guidance",
        "Support triage",
        "Tool reliability",
        "Vision checks",
    ];
    let suites = [
        "Core flows",
        "Edge cases",
        "Long responses",
        "Multilingual",
        "Recent failures",
        "Release gate",
        "Smoke suite",
        "Structured output",
    ];
    let mut position = 0i32;
    for group in groups {
        for suite in suites {
            let (owner, template) = if position < 84 {
                ("app_editor", editor)
            } else {
                ("app_other", other)
            };
            let cases = 4 + (position * 9) % 40;
            let dataset = format!("evalset_volume_{position:03}");
            let name = format!("{group} · {suite}");
            tx.execute(
                "INSERT INTO eval_datasets(id,owner,name,version) VALUES ($1,$2,$3,$4)",
                &[&dataset, &owner, &name, &cases],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO eval_cases(id,dataset,version,source,evidence,check_spec)
                 SELECT $1||'_'||v,$1,v,jsonb_set(c.source,'{name}',to_jsonb($3::text||' · Case '||v)),c.evidence,c.check_spec
                 FROM generate_series(1,$4::integer) AS v
                 JOIN eval_cases c ON c.dataset=$2 AND c.version=CASE
                    WHEN $5 AND v=$4 AND mod($6,11)=0 THEN 3
                    WHEN $5 AND mod(v + $6,9)=0 THEN 2 ELSE 1 END",
                &[&dataset,&template,&name,&cases,&(owner=="app_editor"),&position],
            ).unwrap();
            let now = openworker_runtime::store::now_ms() as i64;
            tx.execute(
                "INSERT INTO eval_jobs(id,dataset,version,created_ms)
                 SELECT 'run_'||$1||'_'||n,$1,greatest(1,$2::integer-mod(n,4)),
                    $3::bigint-(n-1)::bigint*43200000-mod($4*17,96)::bigint*240000-120000
                 FROM generate_series(1,CASE WHEN $4=61 THEN 96 ELSE 14 END) AS n",
                &[&dataset, &cases, &now, &position],
            )
            .unwrap();
            position += 1;
        }
    }
    tx.commit().unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires isolated OW_PG_TEST_URL and an optional browser fixture"]
async fn synthetic_agents_capture_and_score_through_the_cluster_api() {
    let connection = std::env::var("OW_PG_TEST_URL").unwrap();
    let env = "OW_TEST_EVALS_DATABASE";
    std::env::set_var(env, &connection);
    let root = tempfile::tempdir().unwrap();
    let path = root.path().canonicalize().unwrap();
    let label = uuid::Uuid::new_v4().simple().to_string();
    let schema = format!("ow_eval_{}", &label[..12]);
    let recording_schema = format!("ow_eval_obs_{}", &label[..12]);
    let installed = bundle(&path.join("service-bundles"), "page-editor", true);
    let openshell_config = std::env::var_os("OW_EVALS_LIVE_OPENSHELL_CONFIG");
    let live = openshell_config.is_some();
    let runner = if live {
        std::path::PathBuf::from(std::env::var_os("OW_EVALS_LIVE_RUNNER").unwrap())
    } else {
        let runner = path.join("fixture-runner");
        std::fs::write(&runner, b"\x7fELF-inert-fixture").unwrap();
        runner
    };
    let safety = SafetyConfig {
        guardrails: Guardrails {
            user_input: vec![
                Rule::regex("fixture-ssn", r"999-99-0000", Action::Block),
                Rule::credit_card(Action::redact()),
            ],
            model_output: vec![Rule::credit_card(Action::redact())],
            ..Default::default()
        },
        ..Default::default()
    };
    let mut configuration = json!({
        "database_env": env, "schema": schema, "database_loopback_plaintext": true,
        "state_root":path, "bundle":installed, "runner":runner, "model":"unused",
        "api_token_file":"unused", "actor":"admin",
        "openshell":{"identity":"unused","endpoint":"https://127.0.0.1:1","certificates":"unused","workspace":"unused","image":format!("example.invalid/replay@sha256:{}","a".repeat(64))},
        "service":{"id":"eval-qualification","namespace":"test","agent":"page-editor"},
        "safety":safety,
        "observability":{"schema":recording_schema,"eval_model_judges":true}
    });
    if let Some(file) = openshell_config {
        configuration["openshell"] = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    }
    let config: Config = serde_json::from_value(configuration.clone()).unwrap();
    let config_path = path.join("eval-service.json");
    std::fs::write(&config_path, configuration.to_string()).unwrap();
    let db = config.database().unwrap();
    PostgresStore::migrate(&db).unwrap();
    let store = PostgresStore::open(db).unwrap();
    store.auth_bootstrap(ADMIN, "admin").unwrap();
    let admin = store.authorized(ADMIN).unwrap();
    for (name, token) in [("app_editor", EDITOR), ("app_other", OTHER)] {
        admin
            .issue_app_token(
                name,
                Spec {
                    principal: name.into(),
                    role: Role::App,
                    scope: Scope::Owned,
                    environments: vec![],
                    expires_at: Some((openworker_runtime::store::now_ms() / 1000 + 3600) as i64),
                },
                token,
                Grants {
                    tools: if name == "app_editor" {
                        vec!["read_file".into()]
                    } else {
                        vec![]
                    },
                    model_profiles: if name == "app_editor" {
                        vec!["judge-fixture".into()]
                    } else {
                        vec![]
                    },
                    models: if name == "app_editor" {
                        ["page-editor", "replay-candidate"]
                            .into_iter()
                            .map(|model| {
                                openworker_runtime::connections::Choice::new("fixture", model)
                            })
                            .collect()
                    } else {
                        vec![]
                    },
                },
            )
            .unwrap();
    }

    let (model_url, model_task) = listen(Router::new().route("/v1/chat/completions", post(|Json(body): Json<Value>| async move {
        let request = body["messages"].as_array().unwrap().iter().rev()
            .find(|item| item["role"] == "user").unwrap()["content"].to_string();
        if body["model"]=="fixture-judge" {
            if request.contains("session_snapshot") {
                assert_eq!(body["max_tokens"], 1024);
                let content = body["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
                let snapshot: Value = serde_json::from_str(content).unwrap();
                let turns = snapshot["session_snapshot"]["turns"].as_array().unwrap();
                assert_eq!(turns.len(), 1);
                let events = turns[0]["tool_events"].as_array().unwrap();
                assert_eq!(events.iter().filter(|event| event["event"] == "tool_finished").count(), 2);
                assert!(events.iter().any(|event| matches!(event["receipt"]["name"].as_str(), Some("support__load_document" | "support.load_document"))));
                assert_eq!(snapshot["grading_criteria"][1]["number"], 2);
                let result = json!({"checks":[
                    {"number":1,"passed":true,"reason":"The lookup tool executed."},
                    {"number":2,"passed":false,"reason":"The reply omitted a policy citation."}
                ]});
                let chunk = json!({"choices":[{"index":0,"delta":{"content":result.to_string()},"finish_reason":"stop"}]});
                return (axum::http::StatusCode::OK, [("content-type","text/event-stream")], format!("data: {chunk}\n\ndata: [DONE]\n\n"));
            }
            assert_eq!(body["max_tokens"], 256);
            if request.contains("quota-fixture") {
                return (axum::http::StatusCode::TOO_MANY_REQUESTS, [("content-type","application/json")],
                    r#"{"error":{"message":"Model fixture quota exhausted"}}"#.into());
            }
            if request.contains("timeout-fixture") { tokio::time::sleep(Duration::from_secs(30)).await; }
            let passed=request.contains("/pricing");
            let response=json!({"passed":passed,"explanation":if passed { "Matches the expected link." } else { "The requested link is missing." }}).to_string();
            let chunk=json!({"choices":[{"index":0,"delta":{"content":response},"finish_reason":"stop"}],"usage":{"prompt_tokens":48,"completion_tokens":12,"total_tokens":60}});
            return (axum::http::StatusCode::OK,[("content-type","text/event-stream")],format!("data: {chunk}\n\ndata: [DONE]\n\n"));
        }
        if request.contains("TOOL_CHECK_FIXTURE") {
            let used = body["messages"].as_array().unwrap().iter()
                .filter(|item| item["role"] == "tool").count();
            let (delta, outcome) = if let Some(name) = ["support__load_document", "support__open_ticket"].get(used) {
                (json!({"tool_calls":[{"index":0,"id":format!("tool_case_{used}"),"type":"function","function":{"name":name,"arguments":"{\"documentId\":\"refund-policy\"}"}}]}), "tool_calls")
            } else {
                (json!({"content":"The refund request was escalated."}), "stop")
            };
            let chunk = json!({"choices":[{"index":0,"delta":delta,"finish_reason":outcome}]});
            return (axum::http::StatusCode::OK, [("content-type","text/event-stream")], format!("data: {chunk}\n\ndata: [DONE]\n\n"));
        }
        if request.contains("MODEL_ERROR_FIXTURE") {
            return (axum::http::StatusCode::BAD_REQUEST, [("content-type","application/json")],
                r#"{"error":{"message":"Synthetic provider failure"}}"#.to_owned());
        }
        let response = if request.contains("OVERSIZE_FIXTURE") {
            "a".repeat(16500)
        } else if request.contains("REDACT_FIXTURE") {
            "Synthetic card 4111111111111111 removed from this response.".into()
        } else if request.contains("FAIL_FIXTURE") || body["model"]=="replay-candidate" {
            "<header>Field Notes</header>\n<a href=\"/plans\">Plans</a>".into()
        } else {
            "<header>Field Notes</header>\n<a href=\"/pricing\">Plans</a>".into()
        };
        let chunk = json!({"choices":[{"index":0,"delta":{"content":response},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":42,"completion_tokens":18,"total_tokens":60}});
        (axum::http::StatusCode::OK, [("content-type","text/event-stream")], format!("data: {chunk}\n\ndata: [DONE]\n\n"))
    }))).await;
    std::env::set_var("OW_EVAL_TEST_MODEL_KEY", "disposable-judge-fixture-key");
    configuration["model_connections"] = json!([{
        "id":"fixture-judge-connection", "provider":"openai", "identity":"local-fixture-v1", "key_env":"OW_EVAL_TEST_MODEL_KEY",
        "endpoint":{"api":"chat-completions","baseUrl":format!("{model_url}/v1"),"allowPrivateHttp":true,"contextLimit":4096}
    }]);
    if live {
        let mut route = configuration["model_connections"][0].clone();
        route["id"] = json!("fixture");
        route["identity"] = json!("replay-fixture-v1");
        configuration["model_connections"]
            .as_array_mut()
            .unwrap()
            .push(route);
    }
    let config: Config = serde_json::from_value(configuration.clone()).unwrap();
    std::fs::write(&config_path, configuration.to_string()).unwrap();
    let manager = openworker_runtime::connections::Manager::in_memory().unwrap();
    let route = &config.model_connections[0];
    manager
        .register_host_endpoint(
            &route.id,
            route.provider,
            &route.identity,
            None,
            route.endpoint.clone(),
        )
        .unwrap();
    let choice = openworker_runtime::connections::Choice::new(&route.id, "fixture-judge");
    admin
        .set_profile_binding(
            "judge-fixture",
            choice.clone(),
            Some(manager.resolve(&choice).unwrap()),
            "fixture-profile-v1",
        )
        .unwrap();

    let recording_config = config.clone();
    let started = tokio::task::spawn_blocking(move || {
        let database = recording_config
            .observability
            .as_ref()
            .unwrap()
            .database(&recording_config)
            .unwrap();
        openworker_observability::postgres::Postgres::migrate(&database).unwrap();
        openworker_server_reference::recording::start(&recording_config, "worker", true).unwrap()
    })
    .await
    .unwrap();
    let open = |name| {
        let path_to_bundle = bundle(&path, name, false);
        let mut tools = openworker_tools::ToolRegistry::default();
        let runner = if name == "tool-agent" {
            for tool in ["support.load_document", "support.open_ticket"] {
                tools.register(EvalFixtureTool(tool)).unwrap();
            }
            std::fs::write(
                path_to_bundle.join("tools.json"),
                r#"{"version":3,"tools":["support.load_document","support.open_ticket"]}"#,
            )
            .unwrap();
            Some(std::env::current_exe().unwrap())
        } else {
            None
        };
        let mut runtime = Runtime::open_instrumented_optional_runner(
            &path.join(format!("{name}-runtime")),
            &path_to_bundle,
            runner.as_deref(),
            Model::new("page-editor".into(), false),
            Backend::Off,
            None,
            None,
            tools,
            Some(Box::new(store.clone())),
            started.telemetry.clone(),
        )
        .unwrap();
        Runtime::configure_safety(&mut runtime, safety.clone(), Default::default()).unwrap();
        runtime
            .connections
            .set(json!({
                "id":"fixture","label":"Fixture","provider":"openai","api":"chat-completions",
                "base_url":format!("{model_url}/v1"),"api_key":"temporary-fixture-key",
                "persistence":"memory"
            }))
            .unwrap();
        runtime
    };
    let editor = open("page-editor");
    let other = open("second-editor");
    let tool_agent = open("tool-agent");
    let tool_turn = run(
        &tool_agent,
        &path,
        "TOOL_CHECK_FIXTURE: load the refund policy and escalate.",
    )
    .await;
    tool_agent.shutdown().await.unwrap();

    let pass = run(
        &editor,
        &path,
        "Update the Plans link to /pricing. Keep the header intact. sk-synthetic-test-secret",
    )
    .await;
    let retry_sid = pass["session_id"].as_str().unwrap();
    let failed_turn = run_turn(
        &editor,
        retry_sid,
        "provider-error",
        "MODEL_ERROR_FIXTURE",
        "failed",
    )
    .await;
    let retried_turn = run_turn(
        &editor,
        retry_sid,
        "provider-retry",
        "Update the Plans link to /pricing.",
        "completed",
    )
    .await;
    let fail = run(
        &editor,
        &path,
        "FAIL_FIXTURE: update the Plans link and preserve the header.",
    )
    .await;
    let error = run(
        &editor,
        &path,
        "OVERSIZE_FIXTURE: return a long synthetic document.",
    )
    .await;
    let foreign = run(&other, &path, "Keep this second app's result separate.").await;
    let redacted = run(
        &editor,
        &path,
        "REDACT_FIXTURE: return the synthetic test card.",
    )
    .await;
    let blocked_workspace = tempfile::tempdir_in(&path).unwrap();
    let blocked = editor
        .dispatch(
            "session/create",
            json!({
                "name":"Pre-admission safety fixture",
                "coworker":editor.coworker(),
                "workspace":blocked_workspace.path(),
                "model":{"connection":"fixture","model":"page-editor"},
            }),
        )
        .await
        .unwrap();
    let blocked_sid = blocked["session"]["id"].as_str().unwrap();

    // The disposable embedded runtimes write through the real PostgreSQL
    // journal. Assign the same ownership rows that service admission creates.
    let owner_connection = connection.clone();
    let owner_schema = schema.clone();
    let old_session_id = pass["session_id"].as_str().unwrap().to_owned();
    let owners = [
        (pass.clone(), "app_editor"),
        (tool_turn.clone(), "app_editor"),
        (fail.clone(), "app_editor"),
        (error.clone(), "app_editor"),
        (foreign.clone(), "app_other"),
        (redacted.clone(), "app_editor"),
        (json!({"session_id":blocked_sid}), "app_editor"),
    ];
    tokio::task::spawn_blocking(move || {
        let mut pg = postgres::Client::connect(&owner_connection, postgres::NoTls).unwrap();
        pg.batch_execute("SET ow.runtime_schema='7'").unwrap();
        for (turn, owner) in owners {
            let sid = turn["session_id"].as_str().unwrap();
            pg.execute(
                &format!("INSERT INTO {owner_schema}.api_session_owners VALUES ($1,$2)"),
                &[&sid, &owner],
            )
            .unwrap();
        }
        pg.execute(&format!("UPDATE {owner_schema}.submissions SET created=created-INTERVAL '10 days' WHERE session_id=$1"),
            &[&old_session_id]).unwrap();
    })
    .await
    .unwrap();

    let stop = CancellationToken::new();
    let app = App::new(&config, editor.clone(), store.clone(), stop.clone()).unwrap();
    let replay_dispatcher =
        tokio::spawn(openworker_server_reference::eval_replay::run(app.clone()));
    let (url, api_task) = listen(app.router()).await;
    let client = reqwest::Client::new();
    let send = |method, endpoint: String, key: &str, request_id: String| {
        client
            .request(method, format!("{url}/v1/evals/{endpoint}"))
            .bearer_auth(key)
            .header("x-openworker-namespace", "test")
            .header("Idempotency-Key", request_id)
    };
    let scoped = |method, endpoint: &str, key: &str| {
        client
            .request(method, format!("{url}/v1/{endpoint}"))
            .bearer_auth(key)
            .header("x-openworker-namespace", "test")
            .header("Idempotency-Key", "fixture-guardrails")
    };
    let denied = scoped(
        reqwest::Method::POST,
        &format!("sessions/{blocked_sid}/turns"),
        EDITOR,
    )
    .json(&json!({"text":"Use this synthetic identifier 999-99-0000"}))
    .send()
    .await
    .unwrap();
    assert_eq!(denied.status(), 422);
    let blocked = scoped(
        reqwest::Method::GET,
        "observability/guardrails?rule=fixture-ssn&outcome=blocked",
        EDITOR,
    )
    .send()
    .await
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(blocked["findings"].as_array().unwrap().len(), 1);
    assert_eq!(blocked["findings"][0]["session_id"], blocked_sid);
    assert_eq!(blocked["findings"][0]["turn_id"], Value::Null);
    assert_eq!(blocked["findings"][0]["tag"], "guardrail:fixture-ssn");
    assert!(!blocked.to_string().contains("999-99-0000"));
    let redaction_path = format!(
        "observability/guardrails?session_id={}&turn_id={}",
        redacted["session_id"].as_str().unwrap(),
        redacted["turn_id"].as_str().unwrap()
    );
    let finding = scoped(reqwest::Method::GET, &redaction_path, EDITOR)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(finding["findings"].as_array().unwrap().len(), 1);
    assert_eq!(finding["findings"][0]["outcome"], "redacted");
    assert_eq!(
        finding["findings"][0]["tag"],
        "guardrail:builtin.credit-card"
    );
    assert!(finding["findings"][0]["match_count"].as_u64().unwrap() > 0);
    assert!(!finding.to_string().contains("4111111111111111"));
    assert_eq!(
        scoped(reqwest::Method::GET, &redaction_path, OTHER)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let foreign_findings = scoped(reqwest::Method::GET, "observability/guardrails", OTHER)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(foreign_findings["findings"], json!([]));
    let evidence_path = |turn: &Value| {
        format!(
            "evidence/{}/{}",
            turn["session_id"].as_str().unwrap(),
            turn["turn_id"].as_str().unwrap()
        )
    };
    let captured = send(
        reqwest::Method::GET,
        evidence_path(&pass),
        EDITOR,
        "".into(),
    )
    .send()
    .await
    .unwrap();
    assert_eq!(captured.status(), 200);
    assert_eq!(captured.headers()["cache-control"], "no-store");
    let captured: Value = captured.json().await.unwrap();
    assert!(captured["output"].as_str().unwrap().contains("/pricing"));
    assert!(!captured.to_string().contains("synthetic-test-secret"));
    assert_eq!(
        send(reqwest::Method::GET, evidence_path(&pass), OTHER, "".into())
            .send()
            .await
            .unwrap()
            .status(),
        403
    );

    let read = json!({"tool":"support.load_document","arguments":{"documentId":"refund-policy"}});
    let ticket = json!({"tool":"support.open_ticket"});
    let tool_specs = [
        json!({"comparison":"tool_call","expected":read,"before_reply":true}),
        json!({"comparison":"strict_sequence","expected":[read,ticket]}),
        json!({"comparison":"strict_sequence","expected":[ticket,read]}),
        json!({"comparison":"strict_sequence","expected":[read]}),
        json!({"comparison":"tool_call","expected":{"tool":"support.load_document","arguments":{"documentId":"other-policy"}}}),
    ];
    let mut tool_dataset = String::new();
    for (index, check) in tool_specs.iter().enumerate() {
        let response = eval_json(send(reqwest::Method::POST, "cases".into(), EDITOR, format!("tool-case-{index}"))
            .json(&json!({"dataset":"Tool checks","turn":tool_turn,"check":check,"include_input":true})),200).await;
        tool_dataset = response["dataset_id"].as_str().unwrap().into();
        let item = eval_json(
            send(
                reqwest::Method::GET,
                format!(
                    "datasets/{tool_dataset}/cases/{}",
                    response["id"].as_str().unwrap()
                ),
                EDITOR,
                "".into(),
            ),
            200,
        )
        .await;
        assert!(!item.to_string().contains("fixture tool payload"));
    }
    let tool_job = eval_json(
        send(
            reqwest::Method::POST,
            format!("datasets/{tool_dataset}/jobs"),
            EDITOR,
            "tool-check-job".into(),
        )
        .json(&json!({"dataset_version": tool_specs.len()})),
        202,
    )
    .await;
    let tool_job_path = format!(
        "datasets/{tool_dataset}/jobs/{}",
        tool_job["id"].as_str().unwrap()
    );
    let mut dataset = String::new();
    for (idx, turn) in [&pass, &fail, &error].into_iter().enumerate() {
        let name = [
            "Update the pricing link",
            "Reject the old Plans link",
            "Handle a long response",
        ][idx];
        let body = json!({"dataset":"Link edits","name":name,"turn":turn,"include_input":false,
            "check":{"comparison":"contains","expected":"href=\"/pricing\""}});
        for _ in 0..2 {
            let res = send(
                reqwest::Method::POST,
                "cases".into(),
                EDITOR,
                format!("case-{idx}"),
            )
            .json(&body)
            .send()
            .await
            .unwrap();
            let status = res.status();
            let saved: Value = res.json().await.unwrap();
            assert_eq!(status, 200, "{saved}");
            assert_eq!(saved["dataset_version"], idx + 1);
            dataset = saved["dataset_id"].as_str().unwrap().to_owned();
        }
    }
    let jobs = format!("datasets/{dataset}/jobs");
    let mut queued = Value::Null;
    for _ in 0..2 {
        let response = send(reqwest::Method::POST, jobs.clone(), EDITOR, "run".into())
            .json(&json!({"dataset_version":3}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 202);
        queued = response.json().await.unwrap();
        assert_eq!(queued["status"], "queued");
    }
    let jobs = format!("{jobs}/{}", queued["id"].as_str().unwrap());
    assert_eq!(
        send(reqwest::Method::GET, jobs.clone(), OTHER, "".into())
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    let late_case = send(reqwest::Method::POST, "cases".into(), EDITOR, "late-case".into())
        .json(&json!({"dataset":"Link edits","turn":pass,"include_input":true,"check":{"comparison":"equals","expected":"Added after the run was queued."}}))
        .send().await.unwrap();
    assert_eq!(late_case.status(), 200);
    assert_eq!(
        late_case.json::<Value>().await.unwrap()["dataset_version"],
        4
    );

    let second_case = send(reqwest::Method::POST, "cases".into(), OTHER, "own-case".into())
        .json(&json!({"dataset":"Link edits","turn":foreign,"include_input":false,"check":{"comparison":"contains","expected":"Field Notes"}}))
        .send().await.unwrap();
    assert_eq!(second_case.status(), 200);
    let second_case = second_case.json::<Value>().await.unwrap();
    assert_ne!(second_case["dataset_id"], dataset);
    let own = send(reqwest::Method::GET, "datasets".into(), OTHER, "".into())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(own["datasets"].as_array().unwrap().len(), 1);
    assert_eq!(own["datasets"][0]["id"], second_case["dataset_id"]);

    let pending = send(
        reqwest::Method::GET,
        "runs?status=queued&limit=1".into(),
        EDITOR,
        "".into(),
    )
    .send()
    .await
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(pending["runs"][0]["id"], queued["id"]);
    assert_eq!(pending["runs"][0]["counts"], Value::Null);
    // Stop between committed batches and check that another process resumes
    // at the next ordinal. Put the checkpoint job first in the test queue.
    let checkpoint_dataset = "evalset_checkpoint";
    let checkpoint_id = "eval_checkpoint_job";
    let (checkpoint_connection, checkpoint_schema, copy_from) =
        (connection.clone(), schema.clone(), dataset.clone());
    tokio::task::spawn_blocking(move || {
        let mut pg = postgres::Client::connect(&checkpoint_connection,postgres::NoTls).unwrap();
        pg.batch_execute(&format!("SET search_path TO {checkpoint_schema},pg_catalog")).unwrap();
        pg.execute("INSERT INTO eval_datasets(id,owner,name,version) VALUES($1,'app_editor','Recovery checks',20)",
            &[&checkpoint_dataset]).unwrap();
        pg.execute("INSERT INTO eval_cases(id,dataset,version,source,evidence,check_spec)
            SELECT $1||'_'||n,$1,n,c.source,c.evidence,c.check_spec
            FROM generate_series(1,20) n JOIN eval_cases c ON c.dataset=$2 AND c.version=1",
            &[&checkpoint_dataset,&copy_from]).unwrap();
        pg.execute("INSERT INTO eval_jobs(id,dataset,version,created_ms) VALUES($1,$2,20,1)",
            &[&checkpoint_id,&checkpoint_dataset]).unwrap();
    }).await.unwrap();
    let checkpoint_store = PostgresStore::open(config.database().unwrap()).unwrap();
    assert!(checkpoint_store.score_next_eval().unwrap());
    drop(checkpoint_store);
    let checkpoint_path = format!("datasets/{checkpoint_dataset}/jobs/{checkpoint_id}");
    let progress = send(
        reqwest::Method::GET,
        checkpoint_path.clone(),
        EDITOR,
        "".into(),
    )
    .send()
    .await
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(progress["progress"], json!({"completed":16,"total":20}));
    assert!(progress["results"].is_null());

    let tag_path = |target: &Value| {
        let sid = target["session_id"].as_str().unwrap();
        match target["turn_id"].as_str() {
            Some(tid) => format!("tags/{sid}/{tid}"),
            None => format!("tags/{sid}"),
        }
    };
    let tag_request = |target: &Value, token: &str, tag: &str, enabled| {
        send(
            reqwest::Method::POST,
            tag_path(target),
            token,
            "tag-fixture".into(),
        )
        .json(&json!({"tag":tag,"enabled":enabled}))
    };
    let get =
        |endpoint: &str, token: &str| send(reqwest::Method::GET, endpoint.into(), token, "".into());
    let since = openworker_runtime::store::now_ms() as i64 - 86_400_000;
    let session_target = json!({"session_id":retry_sid});
    eval_json(
        tag_request(&session_target, EDITOR, "late-session", true),
        200,
    )
    .await;
    let late = eval_json(
        get(
            &format!("candidates?tag=late-session&from_ms={since}"),
            EDITOR,
        ),
        200,
    )
    .await;
    assert_eq!(late["turns"].as_array().unwrap().len(), 3);
    for turn in late["turns"].as_array().unwrap() {
        assert!(turn["created_ms"].as_i64().unwrap() < since);
        assert!(turn["tagged_ms"].as_i64().unwrap() > since);
    }
    let tag = "release-check";
    eval_json(tag_request(&failed_turn, EDITOR, tag, true), 200).await;
    eval_json(tag_request(&pass, EDITOR, tag, true), 200).await;
    eval_json(tag_request(&foreign, OTHER, tag, true), 200).await;
    eval_json(tag_request(&failed_turn, OTHER, tag, false), 403).await;
    let results = eval_json(get("candidates?tag=release-check", EDITOR), 200).await;
    let candidates = results["turns"].as_array().unwrap();
    assert_eq!(candidates.len(), 2);
    assert!(candidates
        .iter()
        .any(|row| row["turn_id"] == failed_turn["turn_id"] && row["status"] == "failed"));
    assert!(candidates.iter().all(
        |row| row["turn_id"] != retried_turn["turn_id"] && row["turn_id"] != foreign["turn_id"]
    ));
    let foreign_candidates = eval_json(get("candidates?tag=release-check", OTHER), 200).await;
    assert_eq!(foreign_candidates["turns"].as_array().unwrap().len(), 1);
    assert_eq!(
        foreign_candidates["turns"][0]["session_id"],
        foreign["session_id"]
    );
    let guarded = eval_json(
        get("candidates?tag=guardrail%3Abuiltin.credit-card", EDITOR),
        200,
    )
    .await;
    assert_eq!(guarded["turns"].as_array().unwrap().len(), 1);
    assert_eq!(guarded["turns"][0]["turn_id"], redacted["turn_id"]);
    assert_eq!(
        eval_json(get("candidates?tag=guardrail%3Afixture-ssn", EDITOR), 200).await["turns"],
        json!([])
    );

    let evaluator = |token: &str, key: &str, expected: &str| {
        send(
            reqwest::Method::POST,
            "evaluators".into(),
            token,
            key.into(),
        )
        .json(&json!({"name":"Plans link","check":{"comparison":"contains","expected":expected}}))
    };
    let first = eval_json(evaluator(EDITOR, "first-evaluator", "/pricing"), 200).await;
    assert_eq!(first["version"], 1);
    assert_eq!(
        eval_json(evaluator(EDITOR, "first-evaluator", "/pricing"), 200).await,
        first
    );
    eval_json(evaluator(EDITOR, "first-evaluator", "/wrong"), 409).await;
    assert_eq!(
        eval_json(get("evaluators", OTHER), 200).await["evaluators"],
        json!([])
    );
    let request = json!({"evaluator_id":first["id"],"filter":{"tag":tag,"from_ms":since},"turns":[failed_turn,pass]});
    let enqueue_batch = |key: &str, body: &Value| {
        send(reqwest::Method::POST, "batches".into(), EDITOR, key.into()).json(body)
    };
    let mut unauthorized_target = request.clone();
    unauthorized_target["turns"] = json!([foreign]);
    eval_json(enqueue_batch("foreign-target", &unauthorized_target), 409).await;
    let batch = eval_json(enqueue_batch("release-gate", &request), 202).await;
    let batch_id = batch["id"].as_str().unwrap();
    let batch_path = format!("batches/{batch_id}");
    eval_json(get(&batch_path, OTHER), 404).await;
    eval_json(tag_request(&failed_turn, EDITOR, tag, false), 200).await;
    let second = eval_json(evaluator(EDITOR, "second-evaluator", "/wrong"), 200).await;
    assert_eq!(second["version"], 2);
    assert_eq!(
        eval_json(get("evaluators?q=Plans+link", EDITOR), 200).await["evaluators"],
        json!([second])
    );
    assert_eq!(
        eval_json(enqueue_batch("release-gate", &request), 202).await,
        batch
    );
    eval_json(enqueue_batch("removed-target", &request), 409).await;
    let pinned = eval_json(get(&batch_path, EDITOR), 200).await;
    assert_eq!(pinned["evaluator"], first);
    assert_eq!(pinned["targets"][0]["turn_id"], failed_turn["turn_id"]);
    assert_eq!(pinned["targets"][1]["turn_id"], pass["turn_id"]);

    let judge =
        |token: &str, key: &str, instructions: &str| {
            send(reqwest::Method::POST, "evaluators".into(), token, key.into()).json(&json!({
            "name":key,"judge":{"profile":"judge-fixture","instructions":instructions,"max_cases":2}
        }))
        };
    assert_eq!(
        eval_json(get("judge-profiles", EDITOR), 200).await["profiles"],
        json!(["judge-fixture"])
    );
    assert_eq!(
        eval_json(get("judge-profiles", OTHER), 200).await["profiles"],
        json!([])
    );
    eval_json(judge(OTHER, "other-judge", "Check the expected link."), 403).await;
    eval_json(tag_request(&pass, EDITOR, "judge-check", true), 200).await;
    eval_json(tag_request(&fail, EDITOR, "judge-check", true), 200).await;
    let mut judge_jobs = Vec::new();
    for (number, rubric) in [
        "Check that the requested pricing link is present.",
        "quota-fixture",
        "timeout-fixture",
    ]
    .iter()
    .enumerate()
    {
        let key = format!("judge-fixture-{number}");
        let saved = eval_json(judge(EDITOR, &key, rubric), 200).await;
        let turns = if number == 0 {
            json!([pass, fail])
        } else {
            json!([pass])
        };
        let queued = eval_json(
            enqueue_batch(
                &format!("judge-run-{number}"),
                &json!({
                    "evaluator_id":saved["id"],"filter":{"tag":"judge-check"},"turns":turns
                }),
            ),
            202,
        )
        .await;
        judge_jobs.push(format!("batches/{}", queued["id"].as_str().unwrap()));
    }

    let save_schedule = |name: &str, target: Value| {
        send(
            reqwest::Method::POST,
            "schedules".into(),
            EDITOR,
            name.into(),
        )
        .json(&json!({"name":name,"every_hours":24,"target":target}))
    };
    let tag_schedule = eval_json(
        save_schedule(
            "daily-tags",
            json!({"type":"tags","tag":"judge-check","evaluator_id":first["id"],
        "lookback_hours":24,"max_cases":1}),
        ),
        200,
    )
    .await;
    let dataset_schedule = eval_json(
        save_schedule(
            "daily-dataset",
            json!({"type":"dataset","dataset_id":dataset,"version":3}),
        ),
        200,
    )
    .await;
    let change_schedule = |id: &Value, token: &str, enabled: bool| {
        send(
            reqwest::Method::POST,
            format!("schedules/{}", id["id"].as_str().unwrap()),
            token,
            "change-schedule".into(),
        )
        .json(&json!({"enabled":enabled}))
    };
    eval_json(change_schedule(&tag_schedule, OTHER, false), 404).await;
    eval_json(change_schedule(&tag_schedule, EDITOR, false), 200).await;
    let tag_schedule_id = tag_schedule["id"].as_str().unwrap().to_owned();
    let dataset_schedule_id = dataset_schedule["id"].as_str().unwrap().to_owned();
    let schedules_db = (connection.clone(), schema.clone());
    let interrupted_schedule = (tag_schedule_id.clone(), json!([pass]));
    let schedule_end = tokio::task::spawn_blocking(move || {
        let mut pg = postgres::Client::connect(&schedules_db.0, postgres::NoTls).unwrap();
        let end: i64 = pg
            .query_one(
                "SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint+25",
                &[],
            )
            .unwrap()
            .get(0);
        pg.execute(
            &format!("UPDATE {}.eval_schedules SET next_ms=$1", schedules_db.1),
            &[&end],
        )
        .unwrap();
        let job=openworker_runtime::bundle::digest(format!("eval.schedule:{}:{end}",interrupted_schedule.0).as_bytes());
        pg.execute(&format!("INSERT INTO {}.eval_schedule_runs(schedule,end_ms,job_id,turns,clipped) VALUES($1,$2,$3,$4,TRUE)",schedules_db.1),
            &[&interrupted_schedule.0,&end,&job,&interrupted_schedule.1]).unwrap();
        pg.execute(&format!("UPDATE {}.eval_schedules SET lease='interrupted-fixture',lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",schedules_db.1),&[&interrupted_schedule.0]).unwrap();
        end
    })
    .await
    .unwrap();
    assert_eq!(
        eval_json(get("schedules", OTHER), 200).await["schedules"],
        json!([])
    );

    let installed = openworker_server_reference::management::installation(&config).unwrap();
    let profile = "replay-test@1";
    admin.catalog_put("replay-profile","profile",json!({"id":profile,"provider":"openshell","cpu":1,"memoryMB":512,"sharing":"exclusive","allowedPrincipals":["app_editor"]}),&installed).unwrap();
    admin
        .catalog_activate("activate-replay-profile", "profile", profile, None)
        .unwrap();
    for name in ["baseline@1", "candidate@1"] {
        let model = if name == "baseline@1" {
            "page-editor"
        } else {
            "replay-candidate"
        };
        admin.catalog_put(name,"release",json!({"id":name,"instructions":"Return a pricing link.","tools":["read_file"],
            "runtimeProfiles":[profile],"defaultRuntimeProfile":profile,"allowedPrincipals":["app_editor"],
            "defaultModel":{"connection":"fixture","model":model}}),&installed).unwrap();
        admin
            .catalog_activate(&format!("activate-{name}"), "release", name, None)
            .unwrap();
    }
    let replay_case = eval_json(
        send(
            reqwest::Method::POST,
            "cases".into(),
            EDITOR,
            "replay-case".into(),
        )
        .json(&json!({
            "dataset":"Replay pricing","name":"Pricing regression","turn":pass,"include_input":true,
            "check":{"comparison":"contains","expected":"/pricing"},
            "workspace_fixture":[{"path":"fixtures/link.txt","text":"/pricing\n"},{"path":"readme.txt","text":"fixture"}]
        })),
        200,
    )
    .await;
    let replay_request=send(reqwest::Method::POST,format!("datasets/{}/replays",replay_case["dataset_id"].as_str().unwrap()),EDITOR,"control-replay".into()).json(&json!({
        "dataset_version":1,"baseline":"baseline@1","candidate":"candidate@1","runtime_profile":profile
    }));
    let replay = eval_json(replay_request.try_clone().unwrap(), 202).await;
    assert_eq!(eval_json(replay_request, 202).await, replay);
    let replay_path = format!("replays/{}", replay["id"].as_str().unwrap());
    eval_json(get(&replay_path, OTHER), 404).await;
    let live_roles = live.then(|| {
        use openworker_server_reference::management::{controller, worker};
        let controller_store = PostgresStore::open(config.database().unwrap()).unwrap();
        let worker_store = PostgresStore::open(config.database().unwrap()).unwrap();
        (
            tokio::spawn({
                let (config, stop) = (config.clone(), stop.clone());
                async move {
                    controller(config, controller_store, stop)
                        .await
                        .expect("Live replay controller")
                }
            }),
            tokio::spawn({
                let (config, stop) = (config.clone(), stop.clone());
                async move {
                    worker(config, worker_store, 2, stop)
                        .await
                        .expect("Live replay worker")
                }
            }),
        )
    });
    if !live {
        let operations = tokio::time::timeout(Duration::from_secs(8), async {
            let mut operations = Vec::new();
            while operations.len() < 2 {
                if let Some((op, create)) = store.service_claim().unwrap() {
                    assert!(create);
                    operations.push(op);
                } else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
            operations
        })
        .await
        .unwrap();
        assert!(operations.iter().all(|op| op.project == "eval-replay"));
        assert_ne!(operations[0].environment_id, operations[1].environment_id);
        for op in &operations {
            // The fixture supplies the provisioned environment binding. Admission,
            // initial task identity and scoring all use the normal service store.
            let environment = store.clone().environment(&op.environment_id).unwrap();
            let binding = openworker_runtime::environment::Binding {
                environment_id: op.environment_id.clone(),
                spec: environment.spec,
                remote_id: format!("fixture-{}", op.environment_id),
                remote_name: op.environment_id.clone(),
                workspace_scope: "replay-test".into(),
                policy_hash: "fixture".into(),
                policy_version: 1,
            };
            store
                .complete_environment(
                    &op.environment_id,
                    environment.revision,
                    Some(binding.clone()),
                )
                .unwrap();
            store
                .service_update_operation(&op.id, "ready", None)
                .unwrap();
            let workspace = tempfile::tempdir_in(&path).unwrap().keep();
            let (fixture, verify_only) = match store.claim_replay_fixture(&op.id).unwrap() {
                openworker_store_postgres::service_catalog::ReplayPreparation::Restore {
                    fixture,
                    verify_only,
                } => (fixture, verify_only),
                _ => panic!("Fixture must be included in the durable admission"),
            };
            assert!(!verify_only);
            assert!(matches!(
                store.claim_replay_fixture(&op.id).unwrap(),
                openworker_store_postgres::service_catalog::ReplayPreparation::Pending
            ));
            let receipt = replay_fixture::restore(&workspace, fixture.clone(), false).unwrap();
            assert_eq!(
                std::fs::read_to_string(workspace.join("fixtures/link.txt")).unwrap(),
                "/pricing\n"
            );
            assert_eq!(
                replay_fixture::restore(&workspace, fixture.clone(), true).unwrap(),
                receipt
            );
            let session=editor.prepare_session(json!({"name":"Replay fixture","coworker":editor.coworker(),"workspace":workspace,
            "model":{"connection":"fixture","model":if op.release_id=="candidate@1" {"replay-candidate"} else {"page-editor"}}})).unwrap();
            assert!(store
                .service_finish(&op.id, session.clone(), "eval-qualification", "test")
                .is_err());
            if op.release_id == "candidate@1" {
                // Model a runner that wrote the files before its receipt was lost.
                let (connection, schema, id) = (connection.clone(), schema.clone(), op.id.clone());
                tokio::task::spawn_blocking(move || {
                    let mut pg = postgres::Client::connect(&connection, postgres::NoTls).unwrap();
                    assert_eq!(pg.execute(&format!("UPDATE {schema}.service_operations SET replay_fixture_started=clock_timestamp()-interval '61 seconds' WHERE id=$1"), &[&id]).unwrap(), 1);
                }).await.unwrap();
                let recovered = store.claim_replay_fixture(&op.id).unwrap();
                let openworker_store_postgres::service_catalog::ReplayPreparation::Restore {
                    fixture: pinned,
                    verify_only: true,
                } = recovered
                else {
                    panic!("Recovery must only verify the first restore");
                };
                assert_eq!(pinned, fixture);
                assert_eq!(
                    replay_fixture::restore(&workspace, pinned, true).unwrap(),
                    receipt
                );
            }
            store.complete_replay_fixture(&op.id, receipt).unwrap();
            // Use a local disposable workspace after the fake gateway admission.
            store
                .service_finish(&op.id, session, "eval-qualification", "test")
                .unwrap();
            store.claim(&op.session_id).unwrap();
            let submitted = store.next_turn(&op.session_id).unwrap().unwrap();
            editor
                .dispatch("turn/start", serde_json::to_value(submitted).unwrap())
                .await
                .unwrap();
            let turn = wait_for_turn(&editor, &op.session_id, "completed").await;
            assert_eq!(turn["turn_id"], op.run_id.as_deref().unwrap());
            store.release(&op.session_id).unwrap();
        }
    }
    let comparison = tokio::time::timeout(Duration::from_secs(if live { 240 } else { 8 }), async {
        loop {
            if let Some((controller, worker)) = &live_roles {
                assert!(!controller.is_finished(), "Live replay controller exited");
                assert!(!worker.is_finished(), "Live replay worker exited");
            }
            let value = eval_json(get(&replay_path, ADMIN), 200).await;
            if value["runs"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["result"].is_object())
            {
                break value;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    if live {
        println!("OpenShell replay comparison: {comparison}");
    }
    assert_eq!(comparison["runs"][0]["result"]["passed"], true);
    assert_eq!(comparison["runs"][1]["result"]["passed"], false);
    assert!(comparison["runs"][0]["result"]["latency_ms"].is_number());
    assert_eq!(comparison["runs"][0]["result"]["input_tokens"], 42);
    assert_eq!(comparison["runs"][1]["result"]["output_tokens"], 18);
    if live {
        verify_live_replay(&connection, &schema, &store).await;
        stop.cancel();
        let (controller, worker) = live_roles.unwrap();
        controller.await.unwrap();
        worker.await.unwrap();
        replay_dispatcher.abort();
        api_task.abort();
        model_task.abort();
        return;
    }
    let incomplete=eval_json(send(reqwest::Method::POST,format!("datasets/{}/replays",replay_case["dataset_id"].as_str().unwrap()),EDITOR,"incomplete-replay".into()).json(&json!({
        "dataset_version":1,"baseline":"baseline@1","candidate":"candidate@1","runtime_profile":profile
    })),202).await;
    let incomplete_path = format!("replays/{}", incomplete["id"].as_str().unwrap());
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if let Some((op, _)) = store.service_claim().unwrap() {
                store
                    .service_update_operation(
                        &op.id,
                        "failed",
                        Some("Synthetic provisioning failure".into()),
                    )
                    .unwrap();
            }
            let job = eval_json(get(&incomplete_path, EDITOR), 200).await;
            if job["runs"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["result"]["status"] == "incomplete")
            {
                assert!(job["runs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|row| row["result"]["passed"].is_null()));
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    replay_dispatcher.abort();

    let volume = std::env::var_os("OW_EVALS_VOLUME").is_some();
    if volume {
        let (connection, schema, dataset) = (connection.clone(), schema.clone(), dataset.clone());
        let other = second_case["dataset_id"].as_str().unwrap().to_owned();
        tokio::task::spawn_blocking(move || seed_volume(&connection, &schema, &dataset, &other))
            .await
            .unwrap();
    }

    // Restart the API while the work is still queued.
    api_task.abort();
    let _ = api_task.await;
    let listener = tokio::net::TcpListener::bind(url.trim_start_matches("http://"))
        .await
        .unwrap();
    let app = App::new(&config, editor.clone(), store.clone(), stop.clone()).unwrap();
    let api_task = tokio::spawn(async move {
        axum::serve(listener, app.router()).await.unwrap();
    });
    let pending_after_restart = send(reqwest::Method::GET, jobs.clone(), EDITOR, "".into())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(pending_after_restart["status"], "queued");

    editor.shutdown().await.unwrap();
    other.shutdown().await.unwrap();
    let mut workers = Vec::new();
    let mut health_addresses = Vec::new();
    for _ in 0..2 {
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let health = probe.local_addr().unwrap();
        drop(probe);
        health_addresses.push(format!("http://{health}/readyz"));
        workers.push(
            tokio::process::Command::new(env!("CARGO_BIN_EXE_openworker-server-reference"))
                .arg("--config")
                .arg(&config_path)
                .arg("eval-worker")
                .arg("--health-listen")
                .arg(health.to_string())
                .kill_on_drop(true)
                .spawn()
                .unwrap(),
        );
    }
    for health in health_addresses {
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                if client
                    .get(&health)
                    .send()
                    .await
                    .is_ok_and(|r| r.status() == 204)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
    }
    let finished: Value = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let res = send(reqwest::Method::GET, jobs.clone(), EDITOR, "".into())
                .send()
                .await
                .unwrap();
            let job: Value = res.json().await.unwrap();
            if job["status"] == "completed" {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished["dataset_version"], 3);
    assert_eq!(finished["progress"], json!({"completed":3,"total":3}));
    assert_eq!(finished["results"].as_array().unwrap().len(), 3);
    assert_eq!(finished["results"][0]["result"]["score"]["value"], true);
    assert_eq!(finished["results"][1]["result"]["score"]["value"], false);
    assert_eq!(finished["results"][2]["result"]["status"], "error");
    let tool_results = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let job = eval_json(
                send(
                    reqwest::Method::GET,
                    tool_job_path.clone(),
                    EDITOR,
                    "".into(),
                ),
                200,
            )
            .await;
            if job["status"] == "completed" {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let scored = tool_results["results"].as_array().unwrap();
    assert_eq!(
        scored
            .iter()
            .map(|result| result["result"]["score"]["value"].as_bool())
            .collect::<Vec<_>>(),
        vec![
            Some(true),
            Some(true),
            Some(false),
            Some(false),
            Some(false)
        ],
        "{tool_results}"
    );
    assert!(scored[0]["tool_event_cursor"].is_number());
    assert_eq!(
        scored[2]["result"]["explanation"],
        "Step 1. The tool at this position did not match."
    );
    assert_eq!(
        scored[3]["result"]["explanation"],
        "Expected 1 tool calls. Recorded 2."
    );

    let resumed: Value = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let result = send(
                reqwest::Method::GET,
                checkpoint_path.clone(),
                EDITOR,
                "".into(),
            )
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
            if result["status"] == "completed" {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(resumed["progress"], json!({"completed":20,"total":20}));
    let values = resumed["results"].as_array().unwrap();
    assert_eq!(values.len(), 20);
    for (index, item) in values.iter().enumerate() {
        assert_eq!(
            item["result"]["id"],
            format!("{checkpoint_id}-{}", index + 1)
        );
    }

    let scored = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let job = eval_json(get(&batch_path, EDITOR), 200).await;
            if job["status"] == "completed" {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(scored["progress"], json!({"completed":2,"total":2}));
    assert_eq!(scored["evaluator"], first);
    assert_eq!(scored["results"][0]["turn"]["status"], "failed");
    assert_eq!(scored["results"][0]["result"]["status"], "error");
    assert_eq!(scored["results"][1]["result"]["score"]["value"], true);
    assert_eq!(scored["results"][1]["result"]["evaluator"]["version"], "1");
    let on_source = eval_json(get(&tag_path(&failed_turn), EDITOR), 200).await;
    assert_eq!(on_source["evaluations"][0]["job_id"], batch_id);
    assert_eq!(
        eval_json(get(&tag_path(&retried_turn), EDITOR), 200).await["evaluations"],
        json!([])
    );
    eval_json(get(&tag_path(&failed_turn), OTHER), 403).await;
    let listed = eval_json(get("runs?q=release-check", EDITOR), 200).await;
    assert_eq!(listed["runs"][0]["id"], batch_id);
    assert_eq!(listed["runs"][0]["dataset_id"], Value::Null);
    assert_eq!(
        eval_json(get("runs?q=release-check", OTHER), 200).await["runs"],
        json!([])
    );

    for (index, path) in judge_jobs.iter().enumerate() {
        let judged = tokio::time::timeout(Duration::from_secs(35), async {
            loop {
                let job = eval_json(get(path, EDITOR), 200).await;
                if job["status"] == "completed" {
                    break job;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        let first = &judged["results"][0]["result"];
        assert_eq!(first["evaluator"]["model"], "fixture-judge");
        if index == 0 {
            assert_eq!(first["score"]["value"], true);
            assert_eq!(first["evaluator"]["usage"]["input"], 48);
            assert_eq!(judged["results"][1]["result"]["score"]["value"], false);
        } else {
            assert_eq!(first["status"], "error");
            assert!(first["explanation"]
                .as_str()
                .unwrap()
                .contains(if index == 1 { "quota" } else { "timed out" }));
        }
    }
    let retry = send(
        reqwest::Method::POST,
        format!("{}/retry", judge_jobs[1]),
        EDITOR,
        "judge-retry".into(),
    )
    .json(&json!({}));
    let retried = eval_json(retry.try_clone().unwrap(), 202).await;
    assert_eq!(eval_json(retry, 202).await, retried);
    let retry_job = eval_json(
        get(
            &format!("batches/{}", retried["id"].as_str().unwrap()),
            EDITOR,
        ),
        200,
    )
    .await;
    assert_eq!(retry_job["targets"][0]["turn_id"], pass["turn_id"]);
    assert_eq!(retry_job["evaluator"]["version"], 1);
    let schedules = eval_json(get("schedules", EDITOR), 200).await;
    let tagged = schedules["schedules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == tag_schedule_id)
        .unwrap();
    let daily = schedules["schedules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == dataset_schedule_id)
        .unwrap();
    assert_eq!(tagged["runs"][0]["state"], "pending");
    assert_eq!(daily["runs"].as_array().unwrap().len(), 1);
    assert_eq!(daily["runs"][0]["state"], "queued");
    eval_json(change_schedule(&tag_schedule, EDITOR, true), 200).await;
    let scheduled = tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let all = eval_json(get("schedules", EDITOR), 200).await;
            let entry = &all["schedules"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == tag_schedule_id)
                .unwrap();
            if entry["runs"][0]["state"] == "queued" {
                break (*entry).clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(scheduled["runs"].as_array().unwrap().len(), 1);
    assert_eq!(scheduled["runs"][0]["end_ms"], schedule_end);
    assert_eq!(scheduled["runs"][0]["clipped"], true);
    assert_eq!(scheduled["next_ms"], schedule_end + 86_400_000);
    let scheduled_job = eval_json(
        get(
            &format!(
                "batches/{}",
                scheduled["runs"][0]["job_id"].as_str().unwrap()
            ),
            EDITOR,
        ),
        200,
    )
    .await;
    assert_eq!(scheduled_job["targets"].as_array().unwrap().len(), 1);
    assert_eq!(scheduled_job["targets"][0]["turn_id"], pass["turn_id"]);
    assert_eq!(scheduled_job["evaluator"], first);
    if volume {
        // Let the worker fill the historical catalog before capturing it in Chrome.
        tokio::time::timeout(Duration::from_secs(45), async {
            loop {
                let pending = send(
                    reqwest::Method::GET,
                    "runs?status=queued&limit=1".into(),
                    ADMIN,
                    "".into(),
                )
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
                if pending["runs"] == json!([]) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .unwrap();

        let all = send(
            reqwest::Method::GET,
            "runs?limit=2&status=completed".into(),
            ADMIN,
            "".into(),
        )
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
        assert_eq!(all["runs"].as_array().unwrap().len(), 2);
        assert!(all["runs"][0]["counts"].is_object());
        let after = all["next_cursor"].as_str().unwrap();
        let later = send(
            reqwest::Method::GET,
            format!("runs?limit=2&status=completed&after={after}"),
            ADMIN,
            "".into(),
        )
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
        assert_ne!(all["runs"][1]["id"], later["runs"][0]["id"]);
        let other_id = second_case["dataset_id"].as_str().unwrap();
        let foreign = send(
            reqwest::Method::GET,
            format!("runs?dataset={other_id}"),
            EDITOR,
            "".into(),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(foreign.status(), 404);
    }

    if let Ok(playwright) = std::env::var("OW_PLAYWRIGHT_MODULE") {
        let result = tokio::process::Command::new("node")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../service-ui/test/evals-live.mjs"))
            .env("OW_PLAYWRIGHT_MODULE", playwright)
            .env("OW_EVALS_URL", &url)
            .env("OW_EVALS_TOKEN", EDITOR)
            .env("OW_EVALS_PASS_TURN", pass.to_string())
            .env("OW_EVALS_TOOL_TURN", tool_turn.to_string())
            .env("OW_EVALS_FAILED_TURN", failed_turn.to_string())
            .env("OW_GUARDRAIL_REDACTED_TURN", redacted.to_string())
            .env("OW_GUARDRAIL_BLOCKED_SESSION", blocked_sid)
            .env("OW_EVALS_DATASET", &dataset)
            .env("OW_EVALS_JOB", queued["id"].as_str().unwrap())
            .env("OW_EVALS_REPLAY_ID", replay["id"].as_str().unwrap())
            .env(
                "OW_EVALS_INCOMPLETE_REPLAY_ID",
                incomplete["id"].as_str().unwrap(),
            )
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "{} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        print!("{}", String::from_utf8_lossy(&result.stdout));
    }

    // Run at dataset version two to verify that a one-target judge job
    // completes using its target count, independently of the dataset version.
    let capture_session = |name: &str| {
        send(reqwest::Method::POST, "cases".into(), EDITOR, name.into()).json(&json!({
            "dataset":"Saved support sessions","name":name,"turn":tool_turn,
            "session_snapshot":true,"include_input":true,
            "check":{"comparison":"contains","expected":"escalated"}
        }))
    };
    let saved = eval_json(capture_session("first-review"), 200).await;
    assert_eq!(
        eval_json(capture_session("second-review"), 200).await["dataset_version"],
        2
    );
    let saved_dataset = saved["dataset_id"].as_str().unwrap();
    let saved_case = saved["id"].as_str().unwrap();
    let run_path = format!("datasets/{saved_dataset}/jobs");
    let grade = eval_json(send(reqwest::Method::POST, run_path.clone(), EDITOR, "session-rubric".into())
        .json(&json!({"dataset_version":2,"session_case":saved_case,
            "rubric":{"profile":"judge-fixture","max_cases":1,"instructions":"Look up the policy.\nCite the policy."}})), 202).await;
    let job_path = format!("{run_path}/{}", grade["id"].as_str().unwrap());
    let grade = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let result = eval_json(
                send(reqwest::Method::GET, job_path.clone(), EDITOR, "".into()),
                200,
            )
            .await;
            if result["status"] == "completed" {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(grade["progress"], json!({"completed":1,"total":1}));
    assert_eq!(grade["results"][0]["turn"]["tool_calls"], 2);
    assert_eq!(grade["results"][0]["result"]["dataset_case"], saved_case);
    assert_eq!(grade["results"][0]["result"]["score"]["value"], false);
    assert_eq!(grade["results"][0]["criteria"][0]["passed"], true);
    assert_eq!(grade["results"][0]["criteria"][1]["passed"], false);

    stop.cancel();
    for mut worker in workers {
        worker.kill().await.unwrap();
    }
    api_task.abort();
    model_task.abort();
}
