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

#[tokio::test(flavor = "multi_thread")]
async fn embedded_tool_outcomes_reach_the_record() {
    exercise(false).await
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_tool_outcomes_reach_the_record() {
    exercise(true).await
}
