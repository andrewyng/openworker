//! Exercise the real authenticated Cluster router and PG control queue.
//! The worker implements only the deterministic probe. No sandbox is launched.
use openworker_runtime::{
    control::Action,
    execution::Backend,
    model::Model,
    runtime::Runtime,
    store::{Session, StateStore},
};
use openworker_server_reference::{http::App, Config};
use openworker_store_postgres::PostgresStore;
use serde_json::json;
use std::{path::Path, time::Duration};
use tokio_util::sync::CancellationToken;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires disposable OW_PG_TEST_URL, Node and built TypeScript SDK"]
async fn shared_application_loop() {
    let root = tempfile::tempdir().unwrap();
    let harness = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let bundle = harness.join("examples/assistant");
    let runner = std::env::current_exe().unwrap();
    let config:Config=serde_json::from_value(json!({
        "database_env":"OW_PG_TEST_URL","schema":format!("ow_sdk_{}",uuid::Uuid::new_v4().simple()),
        "database_loopback_plaintext":true,"state_root":root.path().join("state"),
        "bundle":bundle,"runner":runner,"model":"fixture","scripted":true,
        "api_token_file":"unused","actor":"admin",
        "openshell":{"identity":"fixture","endpoint":"https://127.0.0.1:1","certificates":"unused","workspace":"unused","image":"unused"},
        "service":{"id":"sdk-parity","namespace":"test","agent":"test","legacy_compatibility":true}
    })).unwrap();
    let db = config.database().unwrap();
    PostgresStore::migrate(&db).unwrap();
    let mut worker = PostgresStore::open(db.clone()).unwrap();
    let token = uuid::Uuid::new_v4().simple().to_string().repeat(2);
    worker.auth_bootstrap(&token, "admin").unwrap();
    let sid = "s_parity";
    let mut session:Session=serde_json::from_value(json!({"id":sid,"name":"Parity","workspace":"/unused","coworker":"test","bundle_digest":"bundle","schema_digest":"schema","interactions":[],"turn":null,"sandbox":null,"closed":false,"resource_policy":openworker_runtime::resource_policy::Resolved::default()})).unwrap();
    session.tool_policy.digest = "policy".into();
    session.resource_policy.digest = "resource".into();
    worker.save(&session, "session_created", json!({})).unwrap();
    let runtime = Runtime::open_with_store(
        &root.path().join("runtime"),
        &bundle,
        &runner,
        Model::new("fixture".into(), true),
        Backend::Off,
        None,
        None,
        Default::default(),
        Some(Box::new(PostgresStore::open(db.clone()).unwrap())),
    )
    .unwrap();
    let app = App::new(
        &config,
        runtime,
        PostgresStore::open(db).unwrap(),
        CancellationToken::new(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app.router()).await.unwrap();
    });
    let client = tokio::process::Command::new("node")
        .current_dir(harness)
        .arg("tests/parity/application.mjs")
        .env("OW_PARITY_CLUSTER", url)
        .env("OW_PARITY_TOKEN", token)
        .kill_on_drop(true)
        .status();
    let execute = async {
        let request = loop {
            if let Some(request) = worker.next_turn(sid).unwrap() {
                break request;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert_eq!(request.text, "Check the fixture");
        let (mut s, _, _) = worker
            .accept(sid, &request.submission_id, &request.text)
            .unwrap();
        let tid = s.turn.as_ref().unwrap().id.clone();
        let call =
            json!({"type":"function_call","call_id":"probe1","name":"app__probe","arguments":"{}"});
        s.history.push(call.clone());
        s.turn.as_mut().unwrap().queue = vec![call.clone()];
        s.turn.as_mut().unwrap().status = "waiting".into();
        s.interactions.push(serde_json::from_value(json!({"id":"proposal","turn_id":tid,"kind":"approval","call":call,"bundle_digest":"bundle","schema_digest":"schema","response":null,"resource_policy_digest":"resource","policy_digest":"policy"})).unwrap());
        worker
            .save(
                &s,
                "interaction_required",
                json!({"interaction_id":"proposal"}),
            )
            .unwrap();
        let cmd = loop {
            if let Some(record) = worker.next_control(sid).unwrap() {
                break record.command;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert!(matches!(cmd.action,Action::Response{ref response,..} if response=="once"));
        let mut s = worker.get(sid).unwrap();
        s.interactions[0].response = Some("once".into());
        s.interactions[0].origin = Some("human".into());
        s.turn.as_mut().unwrap().status = "accepted".into();
        worker.save(&s,"interaction_resolved",json!({"interaction_id":"proposal","control_request_id":cmd.request_id,"actor":cmd.actor})).unwrap();
        for (event, data) in [
            ("tool_started", json!({"name":"probe","call_id":"probe1"})),
            (
                "tool_finished",
                json!({"name":"probe","call_id":"probe1","result":{"count":1}}),
            ),
            (
                "assistant_message",
                json!({"messages":[{"content":[{"text":"Verified."}]}]}),
            ),
            ("turn_completed", json!({"status":"completed"})),
        ] {
            let mut s = worker.get(sid).unwrap();
            if event == "turn_completed" {
                s.turn.as_mut().unwrap().status = "completed".into();
            }
            worker.save(&s, event, data).unwrap();
        }
        Ok::<_, std::io::Error>(())
    };
    let result = tokio::time::timeout(Duration::from_secs(25), async {
        tokio::try_join!(
            async {
                let status = client.await?;
                assert!(status.success());
                Ok::<_, std::io::Error>(())
            },
            execute
        )
    })
    .await;
    server.abort();
    result.unwrap().unwrap();
}
