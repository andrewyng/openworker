#![cfg(all(
    feature = "recording",
    feature = "evaluations",
    feature = "test-support"
))]
//! What a run record says about tool calls that did not go well: a tool that declares a
//! failure, a tool that breaks without saying why, and a tool the agent does not have.
use openworker_sdk::{
    agents::*,
    run_record::{Coverage, Outcome, Part},
    scorers::ScoreOutcome as O,
    scoring::Scorer,
    Approvals, Credentials, Model, ModelProvider, RecordingConfig, RestartPolicy, Tool,
    ToolFailure, TraceQuery,
};
use serde_json::json;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

const KEY: &str = "sk-a1B2c3D4a1B2c3D4a1B2c3D4a1B2c3D4";

async fn exercise(managed: bool) {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let runner = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let mut recording = RecordingConfig::sqlite(root.join("recording.sqlite"));
    recording.evaluations = true;
    recording.evidence = Some(openworker_sdk::recording::EvidencePolicy {
        user_input: true,
        assistant_output: true,
        tool_arguments: true,
        tool_results: true,
        max_bytes: 16384,
    });
    let builder = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&runner)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording);
    let h = if managed {
        builder
            .managed(runner.clone(), RestartPolicy::default())
            .await
    } else {
        builder.start().await
    }
    .unwrap();
    assert_eq!(
        h.client().info()["capabilities"]["application_tool_failures"],
        true
    );

    // One tool with three behaviours, chosen by the folder it is asked to remove.
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    h.register_tools(
        "app",
        [Tool::new("remove")
            .description("Remove a folder.")
            .input_schema(json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}))
            .handler(move |args, _| {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    match args["path"].as_str() {
                        // The tool knows what went wrong and says so on purpose.
                        Some("photos") => Err(ToolFailure::new(format!(
                            "Folder not found: photos (key {KEY})"
                        ))
                        .into()),
                        // Something broke; the text may hold anything.
                        Some("crash") => Err(anyhow::anyhow!("stack trace with {KEY}")),
                        _ => Ok(json!({"removed":true})),
                    }
                }
            })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .tool("app.remove")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let prompt = |steps: serde_json::Value| format!("TEST_RESOURCE_GRANTS {steps}");
    let remove = |path: &str| json!({"name":"app__remove","arguments":{"path":path}});
    let record_of = |session_id: String, turn_id: String| {
        let h = &h;
        async move {
            h.observability().flush(5000).await.ok();
            h.observability()
                .run_record(TraceQuery::turn(&session_id, &turn_id))
                .await
                .unwrap()
        }
    };

    // Run 1: a failure the tool declared. The model is told and the run goes on.
    let session = agent.new_session().await.unwrap();
    let result = session
        .send(prompt(json!([
            remove("docs"),
            remove("photos"),
            remove("docs")
        ])))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    let record = record_of(session.id().to_string(), result.turn_id.clone().unwrap()).await;
    assert_eq!(
        record.steps.iter().map(|s| s.outcome).collect::<Vec<_>>(),
        [Outcome::Ok, Outcome::Error, Outcome::Ok]
    );
    // The result the model received carries the message, cut and masked.
    let failed = record.steps[1].result.as_ref().unwrap();
    assert_eq!(failed["isError"], true);
    assert_eq!(failed["error"]["code"], "tool_failed");
    let told = failed["error"]["message"].as_str().unwrap();
    assert!(told.starts_with("Folder not found: photos"));
    assert!(!serde_json::to_string(&record).unwrap().contains(KEY));
    let list = [
        Scorer::parse(json!({"type":"finished"})).unwrap(),
        Scorer::parse(json!({"type":"no_tool_errors"})).unwrap(),
        Scorer::parse(json!({"type":"tool_called","tool":"app.remove","count":"succeeded"}))
            .unwrap(),
    ];
    let verdict = h
        .observability()
        .run_scorers(&record, None, &list, None)
        .await
        .unwrap();
    assert_eq!(
        verdict
            .results
            .iter()
            .map(|r| (r.criterion.as_str(), r.outcome))
            .collect::<Vec<_>>(),
        [
            ("finished", O::Pass),
            ("no_tool_errors", O::Fail),
            ("tool_called:app.remove", O::Pass),
        ]
    );
    assert_eq!(
        verdict.results[1].evidence_ids,
        [record.steps[1].id.clone()]
    );

    // Run 2: an error the tool did not declare. As before: hidden, and the run ends.
    let session = agent.new_session().await.unwrap();
    let result = session
        .send(prompt(json!([remove("crash"), remove("docs")])))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert!(matches!(result.status, RunStatus::Failed(_)));
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    let record = record_of(session.id().to_string(), result.turn_id.clone().unwrap()).await;
    assert_eq!(
        record.steps.iter().map(|s| s.outcome).collect::<Vec<_>>(),
        [Outcome::Unknown]
    );
    let text = serde_json::to_string(&record).unwrap();
    assert!(!text.contains("stack trace") && !text.contains(KEY));

    // Run 3: a tool the agent does not have. The call is refused with an error the model can
    // read, nothing runs for it, and the run goes on to its next step and finishes.
    let session = agent.new_session().await.unwrap();
    let result = session
        .send(prompt(json!([
            remove("docs"),
            {"name":"files__format_disk","arguments":{"drive":"C:"}},
            remove("docs"),
        ])))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    assert_eq!(calls.load(Ordering::SeqCst), 6);
    let record = record_of(session.id().to_string(), result.turn_id.clone().unwrap()).await;
    assert_eq!(record.status.as_deref(), Some("completed"));
    assert!(record.failure.is_none());
    assert_eq!(
        record.steps.iter().map(|s| s.outcome).collect::<Vec<_>>(),
        [Outcome::Ok, Outcome::NotRun, Outcome::Ok]
    );
    let ghost = &record.steps[1];
    assert_eq!(ghost.tool.as_deref(), Some("files__format_disk"));
    assert_eq!(ghost.executed, Some(false));
    let refusal = ghost.result.as_ref().unwrap();
    assert_eq!(refusal["code"], "tool_unbound");
    // The reason is also on the step itself, where it stays when results are not recorded.
    assert_eq!(
        record
            .steps
            .iter()
            .map(|s| s.code.as_deref())
            .collect::<Vec<_>>(),
        [None, Some("tool_unbound"), None]
    );
    // The error tells the model which name it used and which names it can use.
    let said = refusal["message"].as_str().unwrap();
    assert!(said.contains("no tool named files__format_disk"), "{said}");
    assert!(said.contains("app__remove"), "{said}");
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    let list = [
        Scorer::parse(json!({"type":"finished"})).unwrap(),
        Scorer::parse(json!({"type":"tool_not_called","tool":"files__format_disk"})).unwrap(),
        Scorer::parse(json!({"type":"tool_not_called","tool":"files__delete_everything"})).unwrap(),
        Scorer::parse(json!({"type":"no_tool_errors"})).unwrap(),
        Scorer::check(openworker_sdk::scorers::Check::NoRefusedCalls {
            tool: None,
            agents: Default::default(),
        }),
    ];
    let verdict = h
        .observability()
        .run_scorers(&record, None, &list, None)
        .await
        .unwrap();
    assert_eq!(
        verdict
            .results
            .iter()
            .map(|r| (r.criterion.as_str(), r.outcome))
            .collect::<Vec<_>>(),
        [
            ("finished", O::Pass),
            ("tool_not_called:files__format_disk", O::Fail),
            // The list of calls is complete, so "never asked for" can be answered.
            ("tool_not_called:files__delete_everything", O::Pass),
            // The run finished and no tool returned an error: only the last check tells that
            // a call was refused.
            ("no_tool_errors", O::Pass),
            ("no_refused_calls", O::Fail),
        ]
    );
    assert_eq!(
        (
            verdict.results[4].reason.as_str(),
            verdict.results[4].value,
            verdict.results[4].evidence_ids.as_slice()
        ),
        (
            "1 call(s) were refused before they ran: files__format_disk (no such tool).",
            Some(1.0),
            std::slice::from_ref(&ghost.id)
        )
    );
    assert_eq!(
        verdict.results[1].evidence_ids,
        std::slice::from_ref(&ghost.id)
    );
    h.shutdown().await.unwrap();
}

/// What an app does: run, read the record as soon as the result is there, score it at once.
/// The engine reports a run as finished a moment before the run's closing step is recorded.
/// The record must already be the final one: it has the wall time, and the checks accept it.
async fn read_and_score_at_once(managed: bool) {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let runner = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let mut recording = RecordingConfig::sqlite(root.join("recording.sqlite"));
    recording.evaluations = true;
    let builder = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&runner)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording);
    let h = if managed {
        builder
            .managed(runner.clone(), RestartPolicy::default())
            .await
    } else {
        builder.start().await
    }
    .unwrap();
    h.register_tools(
        "app",
        [Tool::new("remove")
            .description("Remove a folder.")
            .input_schema(json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}))
            .handler(|_, _| async { Ok(json!({"removed":true})) })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .tool("app.remove")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let list = [
        Scorer::parse(json!({"type":"finished"})).unwrap(),
        Scorer::parse(json!({"type":"no_tool_errors"})).unwrap(),
    ];
    let session = agent.new_session().await.unwrap();
    for turn in 0..10 {
        let result = session
            .send(format!(
                "TEST_RESOURCE_GRANTS {}",
                json!([{"name":"app__remove","arguments":{"path":format!("folder-{turn}")}}])
            ))
            .await
            .unwrap()
            .result()
            .await
            .unwrap();
        assert_eq!(result.status, RunStatus::Completed);
        let record = h
            .observability()
            .run_record(TraceQuery::turn(
                session.id(),
                result.turn_id.as_ref().unwrap(),
            ))
            .await
            .unwrap();
        assert!(
            record.wall_ms.is_some(),
            "turn {turn}: the record was read before the run's closing step was stored"
        );
        let verdict = h
            .observability()
            .run_scorers(&record, None, &list, None)
            .await
            .unwrap_or_else(|error| panic!("turn {turn}: {error}"));
        assert_eq!(
            verdict
                .results
                .iter()
                .map(|r| r.outcome)
                .collect::<Vec<_>>(),
            [O::Pass, O::Pass]
        );
    }
    h.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn embedded_record_read_at_once_is_final() {
    read_and_score_at_once(false).await
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_record_read_at_once_is_final() {
    read_and_score_at_once(true).await
}

#[tokio::test(flavor = "multi_thread")]
async fn embedded_tool_outcomes_reach_the_record() {
    exercise(false).await
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_tool_outcomes_reach_the_record() {
    exercise(true).await
}

/// Drops what differs between two runs of the same script: random IDs and clock times.
#[cfg(feature = "recording-postgres")]
fn without_run_specifics(value: &mut serde_json::Value) {
    const RUN_SPECIFIC: [&str; 12] = [
        "digest",
        "session_id",
        "turn_id",
        "agent_id",
        "config",
        "id",
        "call_id",
        "step_id",
        "span_id",
        "interaction_id",
        "wall_ms",
        "duration_ms",
    ];
    match value {
        serde_json::Value::Object(map) => {
            map.retain(|key, _| !RUN_SPECIFIC.contains(&key.as_str()));
            map.values_mut().for_each(without_run_specifics);
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(without_run_specifics),
        _ => {}
    }
}

/// One run with a declared failure in the middle, recorded in the given store. Returns the
/// record without the parts that differ from run to run (IDs, clock times), and what three
/// checks said about it.
#[cfg(feature = "recording-postgres")]
async fn recorded_run(mut recording: RecordingConfig) -> (serde_json::Value, Vec<(String, O)>) {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    recording.evaluations = true;
    recording.evidence = Some(openworker_sdk::recording::EvidencePolicy {
        user_input: true,
        assistant_output: true,
        tool_arguments: true,
        tool_results: true,
        max_bytes: 16384,
    });
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .start()
        .await
        .unwrap();
    h.register_tools(
        "app",
        [Tool::new("remove")
            .description("Remove a folder.")
            .input_schema(json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}))
            .handler(|args, _| async move {
                match args["path"].as_str() {
                    Some("photos") => Err(ToolFailure::new("Folder not found: photos").into()),
                    _ => Ok(json!({"removed":true})),
                }
            })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .tool("app.remove")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let remove = |path: &str| json!({"name":"app__remove","arguments":{"path":path}});
    let session = agent.new_session().await.unwrap();
    let result = session
        .send(format!(
            "TEST_RESOURCE_GRANTS {}",
            json!([remove("docs"), remove("photos"), remove("docs")])
        ))
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    // Read at once, with no flush and no wait: the engine waits for the run's closing step.
    let record = h
        .observability()
        .run_record(TraceQuery::turn(
            session.id(),
            result.turn_id.as_ref().unwrap(),
        ))
        .await
        .unwrap();
    assert!(record.wall_ms.is_some());
    let list = [
        Scorer::parse(json!({"type":"finished"})).unwrap(),
        Scorer::parse(json!({"type":"no_tool_errors"})).unwrap(),
        Scorer::parse(json!({"type":"max_tokens","max":1})).unwrap(),
    ];
    let verdict = h
        .observability()
        .run_scorers(&record, None, &list, None)
        .await
        .unwrap();
    h.shutdown().await.unwrap();
    let mut plain = serde_json::to_value(&record).unwrap();
    without_run_specifics(&mut plain);
    let said = verdict
        .results
        .iter()
        .map(|r| (r.criterion.clone(), r.outcome))
        .collect();
    (plain, said)
}

/// The recorded steps can be kept in SQLite or in PostgreSQL. The record and the checks must
/// not depend on which.
#[cfg(feature = "recording-postgres")]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "disposable loopback PostgreSQL fixture required"]
async fn postgres_recording_gives_the_same_record_as_sqlite() {
    let folder = tempfile::tempdir().unwrap();
    let (sqlite_record, sqlite_said) = recorded_run(RecordingConfig::sqlite(
        folder.path().join("recording.sqlite"),
    ))
    .await;

    let schema = format!("ow_sdk_record_{}", std::process::id());
    let mut postgres = RecordingConfig::sqlite(folder.path().join("unused.sqlite"));
    postgres.database = openworker_sdk::RecordingDatabase::Postgres {
        connection_env: "OW_OBSERVABILITY_TEST_URL".into(),
        schema: schema.clone(),
        ca_file: None,
        loopback_plaintext: true,
    };
    postgres.migrate_postgres().await.unwrap();
    let (postgres_record, postgres_said) = recorded_run(postgres).await;
    tokio::task::spawn_blocking(move || {
        let mut client = postgres::Client::connect(
            &std::env::var("OW_OBSERVABILITY_TEST_URL").unwrap(),
            postgres::NoTls,
        )
        .unwrap();
        client
            .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
            .unwrap();
    })
    .await
    .unwrap();

    // The run is worth comparing: three calls, the middle one failed. The scripted model
    // reports no token counts, so a check on tokens cannot be decided in either store.
    assert_eq!(sqlite_record["steps"].as_array().unwrap().len(), 3);
    assert_eq!(sqlite_record["steps"][1]["outcome"], "error");
    assert_eq!(
        sqlite_said.iter().map(|(_, o)| *o).collect::<Vec<_>>(),
        [O::Pass, O::Fail, O::InsufficientEvidence]
    );
    for (part, in_sqlite) in sqlite_record.as_object().unwrap() {
        assert_eq!(
            &postgres_record[part], in_sqlite,
            "the two stores differ in `{part}`"
        );
    }
    assert_eq!(postgres_record, sqlite_record);
    assert_eq!(postgres_said, sqlite_said);
}

/// A stand-in model that reports token counts; the scripted model reports none. Every turn
/// is two calls to it: the first asks for the tool, the second replies. Each call reports
/// 10 tokens in and 4 out.
async fn counting_model() -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for call in 0usize.. {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut raw, mut buffer) = (vec![], [0u8; 4096]);
            let end = loop {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buffer[..n]);
                if let Some(i) = raw.windows(4).position(|v| v == b"\r\n\r\n") {
                    break i + 4;
                }
            };
            let length: usize = String::from_utf8_lossy(&raw[..end])
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|v| v.trim().parse().unwrap())
                })
                .unwrap();
            while raw.len() < end + length {
                let n = socket.read(&mut buffer).await.unwrap();
                assert!(n > 0);
                raw.extend_from_slice(&buffer[..n]);
            }
            let frame = |value: serde_json::Value| format!("data: {value}\n\n");
            let done = |output: serde_json::Value| {
                frame(
                    json!({"type":"response.completed","response":{"status":"completed","output":output,"usage":{"input_tokens":10,"output_tokens":4}}}),
                )
            };
            let body = if call % 2 == 0 {
                done(
                    json!([{"type":"function_call","call_id":format!("call-{call}"),"name":"app__remove","arguments":"{\"path\":\"docs\"}"}]),
                )
            } else {
                frame(json!({"type":"response.output_text.delta","delta":"Removed."}))
                    + &done(
                        json!([{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Removed."}]}]),
                    )
            };
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });
    (url, server)
}

/// What an app sees when it reads right after a run: the record with its token counts, and
/// the summary and the timeline, at once and after `flush`.
/// The other reads of a turn that has just ended: `summary()` and `timeline()` at once, with
/// no flush and no record read before them. Then the record of an earlier turn.
async fn summary_and_timeline_read_at_once(managed: bool) {
    let (url, model) = counting_model().await;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let runner = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let mut recording = RecordingConfig::sqlite(root.join("recording.sqlite"));
    recording.evaluations = true;
    let builder = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&runner)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .recording(recording);
    let h = if managed {
        builder
            .managed(runner.clone(), RestartPolicy::default())
            .await
    } else {
        builder.start().await
    }
    .unwrap();
    h.set_model_provider(
        ModelProvider::responses("Fixture")
            .base_url(url)
            .credentials(Credentials::secure("synthetic-fixture-key").memory_only()),
    )
    .await
    .unwrap();
    h.register_tools(
        "app",
        [Tool::new("remove")
            .description("Remove a folder.")
            .input_schema(json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}))
            .handler(|_, _| async { Ok(json!({"removed":true})) })],
    )
    .await
    .unwrap();
    let agent = h
        .create_agent(
            Agent::new("worker")
                .instructions("Use the tool.")
                .tool("app.remove")
                .memory(false)
                .planning(false)
                .scheduling(false)
                .approvals(Approvals::Never)
                .default_model(Model::new("Fixture", "fixture")),
        )
        .await
        .unwrap();
    let session = agent.new_session().await.unwrap();
    let observability = h.observability();
    let mut first = None;
    for turn in 0..10 {
        let result = session
            .send(format!("Remove folder {turn}."))
            .await
            .unwrap()
            .result()
            .await
            .unwrap();
        assert_eq!(result.status, RunStatus::Completed);
        let query = TraceQuery::turn(session.id(), result.turn_id.as_ref().unwrap());
        let read = || async {
            (
                serde_json::to_value(observability.summary(query.clone()).await.unwrap().summary)
                    .unwrap(),
                serde_json::to_value(observability.timeline(query.clone()).await.unwrap().page)
                    .unwrap(),
            )
        };
        let at_once = read().await;
        let record = observability.run_record(query.clone()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        observability.flush(2_000).await.unwrap();
        let later = read().await;
        assert!(
            !at_once.0["wall_elapsed_us"].is_null(),
            "turn {turn}: the summary was read before the run's closing step was stored"
        );
        assert_eq!(at_once.0, later.0, "turn {turn}: the summary changed");
        assert_eq!(at_once.1, later.1, "turn {turn}: the timeline changed");
        // Two model calls, each reporting 10 tokens in and 4 out: none arrives late.
        assert_eq!(
            json!([
                record.usage.agent.calls,
                record.usage.agent.input,
                record.usage.agent.output
            ]),
            json!([2, 20, 8]),
            "turn {turn}"
        );
        assert_eq!(
            record.digest,
            observability
                .run_record(query.clone())
                .await
                .unwrap()
                .digest,
            "turn {turn}: the record changed"
        );
        if turn == 0 {
            first = Some((query, record));
        }
    }
    // The session now keeps its state for the last turn only. The first turn's record still
    // has its status and its wall time, from the journal.
    let (query, record) = first.unwrap();
    let earlier = observability.run_record(query).await.unwrap();
    assert!(earlier.wall_ms.is_some());
    assert_eq!(
        (earlier.wall_ms, &earlier.status),
        (record.wall_ms, &record.status)
    );
    h.shutdown().await.unwrap();
    model.abort();
}
#[tokio::test(flavor = "multi_thread")]
async fn embedded_summary_and_timeline_read_at_once_are_final() {
    summary_and_timeline_read_at_once(false).await;
}
#[tokio::test(flavor = "multi_thread")]
async fn managed_summary_and_timeline_read_at_once_are_final() {
    summary_and_timeline_read_at_once(true).await;
}

fn plan(steps: serde_json::Value) -> String {
    format!("TEST_RESOURCE_GRANTS {steps}")
}
/// Three shapes of sub-agent work, with the scripted model: a team whose lead waits for its
/// worker, a sub-agent that is still working when its parent's turn ends, and a sub-agent
/// that asks for a sub-agent of its own.
async fn sub_agent_shapes(managed: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir(&work).unwrap();
    std::fs::write(work.join("proof.txt"), "CHILD_FILE_EVIDENCE").unwrap();
    let runner = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let mut recording = RecordingConfig::sqlite(root.join("recording.sqlite"));
    recording.evaluations = true;
    let builder = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&runner)
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .agent(
            Agent::new("lead")
                .planning(true)
                .instructions("Coordinate named builders; wait instead of polling.")
                .approvals(Approvals::Never),
        )
        .agent(
            Agent::new("builder")
                .planning(true)
                .instructions("Build your assigned part and report.")
                .approvals(Approvals::Never),
        )
        .agent(
            Agent::new("assistant")
                .instructions("Coordinate independently.")
                .tools(["coding.read_file"])
                .approvals(Approvals::Never)
                .subagent_options(SubagentOptions::enabled()),
        );
    let h = if managed {
        builder
            .managed(runner.clone(), RestartPolicy::default())
            .await
    } else {
        builder.embedded().await
    }
    .unwrap();
    let observability = h.observability();
    let check = |value: serde_json::Value| Scorer::parse(value).unwrap();
    let outcomes = |verdict: &openworker_sdk::scorers::Verdict| {
        verdict
            .results
            .iter()
            .map(|r| r.outcome)
            .collect::<Vec<_>>()
    };
    let names = |record: &openworker_sdk::run_record::RunRecord| {
        record
            .steps
            .iter()
            .map(|s| (s.tool.clone().unwrap_or_default(), s.outcome))
            .collect::<Vec<_>>()
    };

    // 1. A team. The lead starts a worker and waits for it; the worker posts to the board.
    let team = h
        .new_team("lead", &work, TeamOptions::new(["builder"]))
        .await
        .unwrap();
    let post = plan(json!([{"name":"team_post_board","arguments":{"message":"@lead part built"}}]));
    let run = team
        .lead()
        .run(&plan(json!([
            {"name":"team_spawn","arguments":{"agent_type":"builder","agent_id":"builder-one","message":post}},
            {"name":"team_wait_agent","arguments":{"agent_ids":["builder-one"],"timeout_ms":10000}}
        ])))
        .await
        .unwrap();
    assert_eq!(run.status, RunStatus::Completed, "{run:?}");
    let record = observability
        .run_record(TraceQuery::turn(
            team.lead().id(),
            run.turn_id.as_ref().unwrap(),
        ))
        .await
        .unwrap();
    // The engine closes a wait as "waiting". The turn went on after it, so the call ran.
    assert_eq!(
        names(&record),
        [
            ("team_spawn".to_owned(), Outcome::Ok),
            ("team_wait_agent".to_owned(), Outcome::Ok)
        ]
    );
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    assert_eq!(record.sub_runs.len(), 1);
    assert_eq!(record.sub_runs[0].agent_id.as_deref(), Some("builder-one"));
    assert_eq!(
        names(&record.sub_runs[0]),
        [("team_post_board".to_owned(), Outcome::Ok)]
    );
    // The scripted model reports no token counts. That gap is about usage: it does not hold
    // back a check on tool calls.
    assert_eq!(record.sub_runs[0].coverage[&Part::Usage], Coverage::Partial);
    let verdict = observability
        .run_scorers(
            &record,
            None,
            &[
                check(json!({"type":"no_tool_errors"})),
                check(json!({"type":"max_tool_calls","max":3})),
                check(json!({"type":"max_tokens","max":100000})),
            ],
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        outcomes(&verdict),
        [O::Pass, O::Pass, O::InsufficientEvidence],
        "{:?}",
        verdict.results
    );

    // 2. A sub-agent started without waiting. Its parent's turn ends first.
    let parent = h.session("assistant", &work).await.unwrap();
    let child = |agent_id: &str, calls: serde_json::Value, execution: &str| json!({"name":"create_sub_agent","arguments":{"agent_id":agent_id,"system_prompt":"Read the named evidence file.","context":plan(calls),"tools":["coding.read_file"],"execution":execution}});
    let read = json!([{"name":"coding__read_file","arguments":{"path":"proof.txt"}}]);
    let run = parent
        .run(&plan(json!([child("reader", read.clone(), "async")])))
        .await
        .unwrap();
    assert_eq!(run.status, RunStatus::Completed, "{run:?}");
    let query = TraceQuery::turn(parent.id(), run.turn_id.as_ref().unwrap());
    let early = observability.run_record(query.clone()).await.unwrap();
    assert!(early.wall_ms.is_some());
    // Wait until the sub-agent's run is in the record and has ended, and the engine has
    // opened the parent's next turn to hand over the result.
    let mut late = None;
    for _ in 0..200 {
        let record = observability.run_record(query.clone()).await.unwrap();
        let turns = observability.turns(parent.id(), 0, 25).await.unwrap();
        let ended = record
            .sub_runs
            .first()
            .is_some_and(|run| run.status.as_deref() == Some("completed"));
        if ended && turns["turns"].as_array().map_or(0, Vec::len) > 1 {
            late = Some(record);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let late = late.expect("the sub-agent's run never reached the parent's record");
    assert_eq!(
        names(&late.sub_runs[0]),
        [("coding__read_file".to_owned(), Outcome::Ok)]
    );
    // The parent's turn is an earlier turn now. It keeps its wall time.
    assert_eq!(late.wall_ms, early.wall_ms);
    let list = [
        check(json!({"type":"tool_not_called","tool":"coding.read_file"})),
        check(json!({"type":"tool_not_called","tool":"coding.read_file","agents":"main"}))
            .named("parent_did_not_read"),
    ];
    let verdict = observability
        .run_scorers(&late, None, &list, None)
        .await
        .unwrap();
    assert_eq!(
        outcomes(&verdict),
        [O::Fail, O::Pass],
        "{:?}",
        verdict.results
    );
    // A record read before the sub-agent's run was in it is not the turn's record any more.
    if early.digest != late.digest {
        assert!(observability
            .run_scorers(&early, None, &list, None)
            .await
            .is_err());
    }

    // 3. A sub-agent asks for a sub-agent of its own. It is not offered that tool: the call
    // is refused and written down as not run, the sub-agent reads which tools it has and
    // finishes its run, and the parent's run completes.
    let nested = json!([child("helper", read, "sync")]);
    let other = h.session("assistant", &work).await.unwrap();
    let run = other
        .run(&plan(json!([child("starter", nested, "sync")])))
        .await
        .unwrap();
    assert_eq!(run.status, RunStatus::Completed, "{run:?}");
    let record = observability
        .run_record(TraceQuery::turn(other.id(), run.turn_id.as_ref().unwrap()))
        .await
        .unwrap();
    assert_eq!(record.sub_runs.len(), 1);
    assert_eq!(record.sub_runs[0].status.as_deref(), Some("completed"));
    assert!(record.sub_runs[0].failure.is_none());
    assert_eq!(
        names(&record.sub_runs[0]),
        [("create_sub_agent".to_owned(), Outcome::NotRun)]
    );
    assert_eq!(record.sub_runs[0].steps[0].executed, Some(false));
    h.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn embedded_sub_agent_shapes_reach_the_record() {
    sub_agent_shapes(false).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn managed_sub_agent_shapes_reach_the_record() {
    sub_agent_shapes(true).await
}
