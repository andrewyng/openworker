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
    Approvals, RecordingConfig, RestartPolicy, Tool, ToolFailure, TraceQuery,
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

    // Run 3: a tool the agent does not have. The run ends as before, and the call that
    // ended it is now written down: its name, that it did not run, and why.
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
    assert!(matches!(result.status, RunStatus::Failed(_)));
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    let record = record_of(session.id().to_string(), result.turn_id.clone().unwrap()).await;
    assert_eq!(
        record.steps.iter().map(|s| s.outcome).collect::<Vec<_>>(),
        [Outcome::Ok, Outcome::NotRun]
    );
    let ghost = &record.steps[1];
    assert_eq!(ghost.tool.as_deref(), Some("files__format_disk"));
    assert_eq!(ghost.executed, Some(false));
    assert_eq!(ghost.result.as_ref().unwrap()["code"], "tool_unbound");
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    let list = [
        Scorer::parse(json!({"type":"finished"})).unwrap(),
        Scorer::parse(json!({"type":"tool_not_called","tool":"files__format_disk"})).unwrap(),
        Scorer::parse(json!({"type":"tool_not_called","tool":"files__delete_everything"})).unwrap(),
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
            ("finished", O::Fail),
            ("tool_not_called:files__format_disk", O::Fail),
            // The list of calls is complete, so "never asked for" can be answered.
            ("tool_not_called:files__delete_everything", O::Pass),
        ]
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
