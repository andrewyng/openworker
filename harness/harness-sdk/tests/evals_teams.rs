#![cfg(all(
    feature = "recording",
    feature = "evaluations",
    feature = "test-support"
))]
//! Evals on an agent team: a main agent that starts a helper (a sub-agent) inside its turn.
//! What must hold: the helper's work is part of the main turn (its record, its checks, the
//! look back), never scored or counted as a turn of its own, and deleting the conversation
//! leaves none of it behind. Every model here is the scripted one: nothing is paid for.
use openworker_sdk::{
    agents::*,
    evaluate::EvalRule,
    look_back::PastOptions,
    recording::EvidencePolicy,
    scorers::{Agents as Who, Check},
    scoring::Scorer,
    trends::ScoreQuery,
    Approvals, RecordingConfig, RunFilter, TraceQuery,
};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

const HOST: &str = env!("CARGO_BIN_EXE_sdk-test-host");

fn plan(steps: Value) -> String {
    format!("TEST_RESOURCE_GRANTS {steps}")
}

/// A harness whose agent `desk` may start helpers that read files.
async fn team(root: &Path) -> Harness {
    let mut recording = RecordingConfig::sqlite(root.join("r.sqlite"));
    recording.evaluations = true;
    recording.evidence = Some(EvidencePolicy {
        user_input: true,
        assistant_output: true,
        tool_arguments: true,
        tool_results: true,
        max_bytes: 16384,
    });
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(HOST)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .start()
        .await
        .unwrap();
    h.create_agent(
        Agent::new("desk")
            .instructions("Coordinate independently.")
            .tools(["coding.read_file"])
            .approvals(Approvals::Never)
            .subagent_options(SubagentOptions::enabled()),
    )
    .await
    .unwrap();
    h
}

/// What a turn of `desk` does.
#[derive(Clone, Copy)]
enum Does {
    /// Starts a helper that reads `proof.txt`.
    Helper,
    /// Reads `proof.txt` itself.
    Itself,
    /// Answers without reading.
    Nothing,
}

/// A turn of `desk` in a new session.
async fn turn(h: &Harness, work: &Path, does: Does) -> TraceQuery {
    let session = h.session("desk", work).await.unwrap();
    let read = json!([{"name":"coding__read_file","arguments":{"path":"proof.txt"}}]);
    let text = match does {
        Does::Helper => {
            let request = json!({"agent_id":"reader","system_prompt":"Read the named evidence file.",
                "context":plan(read),"tools":["coding.read_file"],"execution":"sync"});
            plan(json!([{"name":"create_sub_agent","arguments":request}]))
        }
        Does::Itself => plan(read),
        Does::Nothing => plan(json!([])),
    };
    let result = tokio::time::timeout(Duration::from_secs(40), async {
        session.send(&text).await.unwrap().result().await.unwrap()
    })
    .await
    .unwrap();
    TraceQuery::turn(session.id(), &result.turn_id.unwrap())
}

fn read_by(agents: Who) -> Scorer {
    Scorer::check(Check::ToolCalled {
        tool: "coding.read_file".into(),
        arguments: None,
        count: None,
        agents,
    })
}

fn sorted(turns: &[&TraceQuery]) -> Vec<String> {
    let mut ids: Vec<String> = turns.iter().map(|t| t.turn_id.clone()).collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_helpers_work_is_part_of_the_main_turn_in_every_eval_feature() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir(&work).unwrap();
    std::fs::write(work.join("proof.txt"), "CHILD_FILE_EVIDENCE").unwrap();
    let h = team(&root).await;
    let live = EvalRule::new(
        "team",
        [
            read_by(Who::All).named("anyone_read"),
            read_by(Who::Main).named("main_read"),
        ],
    )
    .save();
    // Only turns in which the file was read, by the main agent or a helper. Written with a
    // dot, as the app registered the tool; the engine's own tool is `read_file` inside.
    let readers = EvalRule::new("readers", [Scorer::check(Check::Finished {}).named("done")])
        .when_tool_called("coding.read_file")
        .save();
    h.evaluate("desk", [live.clone(), readers.clone()])
        .await
        .unwrap();
    let helped = turn(&h, &work, Does::Helper).await;
    let itself = turn(&h, &work, Does::Itself).await;
    let alone = turn(&h, &work, Does::Nothing).await;
    let status = h.evals().idle(Duration::from_secs(30)).await.unwrap();
    assert!(status.idle, "{status:?}");
    let o = h.observability();

    // 1. The run record: the helper's run sits inside the main turn, with its own calls.
    let record = o.run_record(helped.clone()).await.unwrap();
    assert_eq!(record.sub_runs.len(), 1, "{:?}", record.sub_runs);
    let helper = &record.sub_runs[0];
    assert_eq!(helper.agent_id.as_deref(), Some("reader"));
    assert!(
        helper
            .steps
            .iter()
            .any(|s| s.tool.as_deref() == Some("coding__read_file")),
        "{:?}",
        helper.steps
    );
    let helper_session = helper.session_id.clone();
    assert_ne!(helper_session, helped.session_id);

    // 2. Live checks: one score per check for each main turn. The helper's read counts for
    // "anyone", not for "the main agent itself"; the helper's own turn is never scored.
    let of = |t: &TraceQuery| ScoreQuery {
        session_id: Some(t.session_id.clone()),
        turn_id: Some(t.turn_id.clone()),
        ..ScoreQuery::default()
    };
    let outcomes = |scores: &[openworker_sdk::trends::SavedScore]| {
        let mut out: Vec<(String, String)> = scores
            .iter()
            .map(|s| (s.name.clone(), s.outcome.clone()))
            .collect();
        out.sort();
        out
    };
    let pair = |n: &str, o: &str| (n.to_owned(), o.to_owned());
    assert_eq!(
        outcomes(&o.scores(&of(&helped)).await.unwrap().scores),
        [
            pair("anyone_read", "pass"),
            pair("done", "pass"),
            pair("main_read", "fail")
        ]
    );
    assert_eq!(
        outcomes(&o.scores(&of(&itself)).await.unwrap().scores),
        [
            pair("anyone_read", "pass"),
            pair("done", "pass"),
            pair("main_read", "pass")
        ]
    );
    // No read: the `readers` rule did not apply.
    assert_eq!(
        outcomes(&o.scores(&of(&alone)).await.unwrap().scores),
        [pair("anyone_read", "fail"), pair("main_read", "fail")]
    );
    let helper_scores = o
        .scores(&ScoreQuery {
            session_id: Some(helper_session.clone()),
            ..ScoreQuery::default()
        })
        .await
        .unwrap()
        .scores;
    assert!(helper_scores.is_empty(), "{helper_scores:?}");
    assert_eq!(
        o.scores(&ScoreQuery::default()).await.unwrap().scores.len(),
        8
    );

    // 3. Listing and adding up turns: the helper's turn is left out unless asked for, and
    // then it says what it is.
    let listed = o.runs(&RunFilter::default(), None, 100).await.unwrap();
    let mut ids: Vec<String> = listed.runs.iter().map(|r| r.turn_id.clone()).collect();
    ids.sort();
    assert_eq!(ids, sorted(&[&helped, &itself, &alone]));
    let everything = o
        .runs(
            &RunFilter {
                include_sub_runs: true,
                ..RunFilter::default()
            },
            None,
            100,
        )
        .await
        .unwrap();
    assert_eq!(everything.runs.len(), 4, "{:?}", everything.runs);
    let sub: Vec<_> = everything
        .runs
        .iter()
        .filter(|r| r.session_id == helper_session)
        .collect();
    assert_eq!(sub.len(), 1, "{:?}", everything.runs);
    assert_eq!(json!(sub[0].kind), json!("sub_run"));
    let summary = o.run_summary(&RunFilter::default()).await.unwrap();
    assert_eq!(summary.summary.all.runs, 3);
    assert_eq!(summary.summary.sub_runs, 1);

    // 4. Finding turns by the tool called, looking back: a helper's read finds the turn that
    // started it, as a live rule's `when` does.
    let by_tool = |tool: &str| RunFilter {
        tool_called: Some(tool.into()),
        ..RunFilter::default()
    };
    for name in ["coding.read_file", "coding__read_file"] {
        let found = o.runs(&by_tool(name), None, 100).await.unwrap();
        let mut ids: Vec<String> = found.runs.iter().map(|r| r.turn_id.clone()).collect();
        ids.sort();
        assert_eq!(ids, sorted(&[&helped, &itself]), "{name}");
    }

    // 5. The look back: the same turns, the same outcomes, nothing new to save.
    let report = o
        .check_past(
            "desk",
            &live,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(report.turns, 3, "{}", report.text());
    assert_eq!(
        (report.saved, report.already_saved, report.saved_differently),
        (0, 6, 0),
        "{}",
        report.text()
    );
    let check = |name: &str| {
        report
            .checks
            .iter()
            .find(|c| c.name == name)
            .unwrap()
            .clone()
    };
    assert_eq!(
        (check("anyone_read").passed, check("anyone_read").failed),
        (2, 1)
    );
    assert_eq!(
        (check("main_read").passed, check("main_read").failed),
        (1, 2)
    );
    let report = o
        .check_past(
            "desk",
            &readers,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(report.turns, 2, "{}", report.text());
    assert_eq!(
        (report.saved, report.already_saved),
        (0, 2),
        "{}",
        report.text()
    );

    // 6. Deleting a conversation of an agent that may start helpers is refused today, even
    // one that started none: the engine keeps every agent-team session (spec 20.11). The
    // refusal says so, and nothing is deleted.
    for t in [&helped, &alone] {
        let refused = o.delete_session(&t.session_id).await.unwrap_err();
        assert!(refused.to_string().contains("agent team"), "{refused}");
        assert!(!o.scores(&of(t)).await.unwrap().scores.is_empty());
    }
    h.shutdown().await.unwrap();
}
