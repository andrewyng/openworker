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
    Approvals, RecordingConfig, RunFilter, Tool, TraceQuery,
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
    // A tool that takes a while, so a helper can still be working when the main turn ends.
    h.register_tools(
        "slow",
        [Tool::new("wait")
            .description("Wait a little.")
            .input_schema(json!({"type":"object","properties":{},"additionalProperties":false}))
            .handler(|_, _| async {
                tokio::time::sleep(Duration::from_secs(4)).await;
                Ok(json!({"waited":true}))
            })],
    )
    .await
    .unwrap();
    h.create_agent(
        Agent::new("desk")
            .instructions("Coordinate independently.")
            .tools(["coding.read_file", "slow.wait"])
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
    TraceQuery::turn(session.id(), result.turn_id.unwrap())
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

    h.shutdown().await.unwrap();
}

/// A temporary folder with `work/proof.txt` in it.
fn folder() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir(&work).unwrap();
    std::fs::write(work.join("proof.txt"), "CHILD_FILE_EVIDENCE").unwrap();
    (dir, root, work)
}

fn everything() -> RunFilter {
    RunFilter {
        include_sub_runs: true,
        ..RunFilter::default()
    }
}

#[tokio::test]
async fn deleting_a_conversation_deletes_its_helpers_with_it() {
    let (_dir, root, work) = folder();
    let h = team(&root).await;
    h.evaluate(
        "desk",
        [EvalRule::new("team", [read_by(Who::All).named("anyone_read")]).save()],
    )
    .await
    .unwrap();
    let helped = turn(&h, &work, Does::Helper).await;
    let alone = turn(&h, &work, Does::Nothing).await;
    assert!(h.evals().idle(Duration::from_secs(30)).await.unwrap().idle);
    let o = h.observability();
    let helper = o.run_record(helped.clone()).await.unwrap().sub_runs[0]
        .session_id
        .clone();

    // A helper alone is kept: the refusal names the conversation to delete instead.
    let refused = o.delete_session(&helper).await.unwrap_err().to_string();
    assert!(
        refused.contains("helper (sub-agent `reader`)") && refused.contains(&helped.session_id),
        "{refused}"
    );
    assert_eq!(
        o.runs(&everything(), None, 100).await.unwrap().runs.len(),
        3
    );

    // The conversation goes, and its helper with it: journal, recorded steps, scores.
    let deleted = o.delete_session(&helped.session_id).await.unwrap();
    assert_eq!(
        deleted.sessions,
        [helped.session_id.clone(), helper.clone()]
    );
    assert!(deleted.entries > 0);
    assert!(deleted.recorded_steps.unwrap() > 0, "{deleted:?}");
    assert_eq!(deleted.scores, Some(1), "{deleted:?}");
    assert!(deleted.recording_kept.is_none());
    let left = o.runs(&everything(), None, 100).await.unwrap().runs;
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].session_id, alone.session_id);
    assert!(o.run_record(helped.clone()).await.is_err());
    for id in [&helped.session_id, &helper] {
        let scores = o
            .scores(&ScoreQuery {
                session_id: Some(id.clone()),
                ..ScoreQuery::default()
            })
            .await
            .unwrap()
            .scores;
        assert!(scores.is_empty(), "{scores:?}");
        assert!(o.delete_session(id).await.is_err(), "already gone");
    }

    // A conversation of the same agent that started no helper is deleted on its own.
    let deleted = o.delete_session(&alone.session_id).await.unwrap();
    assert_eq!(deleted.sessions, std::slice::from_ref(&alone.session_id));
    assert_eq!(deleted.scores, Some(1));
    assert!(o
        .runs(&everything(), None, 100)
        .await
        .unwrap()
        .runs
        .is_empty());
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_conversation_whose_helper_is_still_working_is_kept_until_it_is_done() {
    use openworker_runtime::store::{StateStore, Store};
    let (_dir, root, work) = folder();
    let h = team(&root).await;
    let helped = turn(&h, &work, Does::Helper).await;
    let helper = h
        .observability()
        .run_record(helped.clone())
        .await
        .unwrap()
        .sub_runs[0]
        .session_id
        .clone();
    h.shutdown().await.unwrap();
    // The helper is made to look as if it were still working after the main turn ended.
    let journal = root.join("sessions").join("runtime.sqlite3");
    let db = rusqlite::Connection::open(&journal).unwrap();
    let status = |db: &rusqlite::Connection, id: &str| -> Option<String> {
        db.query_row(
            "SELECT json_extract(data,'$.turn.status') FROM sessions WHERE id=?",
            [id],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        status(&db, &helped.session_id).as_deref(),
        Some("completed")
    );
    assert_eq!(status(&db, &helper).as_deref(), Some("completed"));
    let set = |db: &rusqlite::Connection, value: &str| {
        db.execute(
            "UPDATE sessions SET data=json_set(data,'$.turn.status',?) WHERE id=?",
            [value, helper.as_str()],
        )
        .unwrap()
    };
    set(&db, "running");
    let mut store = Store::open(&root.join("sessions")).unwrap();
    let kept = store.delete_session(&helped.session_id).unwrap();
    assert!(!kept.deleted);
    let why = kept.refused.unwrap();
    assert!(
        why.contains("helper `reader`") && why.contains("not ended"),
        "{why}"
    );
    // Nothing went, of either.
    for id in [&helped.session_id, &helper] {
        assert!(store.metadata(id).is_ok(), "{id}");
    }
    // Once the helper is done, the conversation and the helper go together.
    set(&db, "completed");
    let deleted = store.delete_session(&helped.session_id).unwrap();
    assert!(deleted.deleted, "{deleted:?}");
    assert_eq!(
        deleted.sessions,
        [helped.session_id.clone(), helper.clone()]
    );
    assert!(store.metadata(&helper).is_err());
    let left: i64 = db
        .query_row(
            "SELECT count(*) FROM events WHERE session_id IN (?,?)",
            [helped.session_id.as_str(), helper.as_str()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(left, 0);
    let teams: i64 = db
        .query_row("SELECT count(*) FROM agent_teams", [], |r| r.get(0))
        .unwrap();
    assert_eq!(teams, 0, "the team's record goes too");
}

#[tokio::test]
async fn retention_deletes_old_team_conversations_whole_and_does_not_count_helpers_as_kept() {
    let (_dir, root, work) = folder();
    let h = team(&root).await;
    let helped = turn(&h, &work, Does::Helper).await;
    turn(&h, &work, Does::Nothing).await;
    h.shutdown().await.unwrap();
    // Every conversation's last entry is made a year old.
    let db = rusqlite::Connection::open(root.join("sessions").join("runtime.sqlite3")).unwrap();
    db.execute("UPDATE events SET created_ms=1000", []).unwrap();
    drop(db);
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(HOST)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .session_retention_days(1)
        .start()
        .await
        .unwrap();
    // The first round runs at the start; its count goes up as it deletes.
    let retention = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let health = h.observability().health().await.unwrap();
            let retention = health["journal"]["retention"].clone();
            if retention["deleted"].as_u64().unwrap_or(0) >= 3 {
                break retention;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
    // Three sessions: the conversation with a helper, its helper, and the one without.
    assert_eq!(retention["deleted"], 3, "{retention}");
    assert_eq!(retention["kept"], 0, "{retention}");
    let left = h
        .observability()
        .runs(&everything(), None, 10)
        .await
        .unwrap();
    assert!(left.runs.is_empty(), "{:?}", left.runs);
    assert!(h.observability().run_record(helped).await.is_err());
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_helpers_turn_carries_the_labels_of_the_turn_that_started_it() {
    let (_dir, root, work) = folder();
    let h = team(&root).await;
    h.declare_labels("desk", ["office"], std::iter::empty::<(String, String)>())
        .await
        .unwrap();
    let session = h.session("desk", &work).await.unwrap();
    session.set_labels([("office", "london")]).await.unwrap();
    let read = json!([{"name":"coding__read_file","arguments":{"path":"proof.txt"}}]);
    let request = json!({"agent_id":"reader","system_prompt":"Read the named evidence file.",
        "context":plan(read.clone()),"tools":["coding.read_file"],"execution":"sync"});
    let text = plan(json!([{"name":"create_sub_agent","arguments":request}]));
    let result = tokio::time::timeout(Duration::from_secs(40), async {
        session.send(&text).await.unwrap().result().await.unwrap()
    })
    .await
    .unwrap();
    let main = TraceQuery::turn(session.id(), result.turn_id.unwrap());
    let o = h.observability();
    let record = o.run_record(main.clone()).await.unwrap();
    let helper_session = record.sub_runs[0].session_id.clone();

    // Picking turns by label finds the helper's turn too, when helpers are asked for.
    let london = RunFilter {
        include_sub_runs: true,
        labels: [("office".to_owned(), "london".to_owned())].into(),
        ..RunFilter::default()
    };
    let found = o.runs(&london, None, 100).await.unwrap();
    assert_eq!(found.runs.len(), 2, "{:?}", found.runs);
    let helper = found
        .runs
        .iter()
        .find(|r| r.session_id == helper_session)
        .expect("the helper's turn is found by the label");
    let labels = o
        .turn_labels(&TraceQuery::turn(&helper_session, &helper.turn_id))
        .await
        .unwrap();
    assert_eq!(labels.get("office").map(String::as_str), Some("london"));
    // Another office's label finds neither.
    let paris = RunFilter {
        labels: [("office".to_owned(), "paris".to_owned())].into(),
        ..london
    };
    assert!(o.runs(&paris, None, 100).await.unwrap().runs.is_empty());

    // A later message from the lead wakes the helper for a new turn. That turn is not the
    // task it was started with, so it does not carry the first turn's labels.
    session.set_labels([("office", "paris")]).await.unwrap();
    let again =
        json!([{"name":"send_message","arguments":{"agent_id":"reader","message":plan(read)}}]);
    tokio::time::timeout(Duration::from_secs(40), async {
        session
            .send(&plan(again))
            .await
            .unwrap()
            .result()
            .await
            .unwrap()
    })
    .await
    .unwrap();
    let everything = RunFilter {
        include_sub_runs: true,
        ..RunFilter::default()
    };
    let later = tokio::time::timeout(Duration::from_secs(40), async {
        loop {
            let runs = o.runs(&everything, None, 100).await.unwrap().runs;
            if let Some(r) = runs
                .iter()
                .find(|r| r.session_id == helper_session && r.turn_id != helper.turn_id)
            {
                break r.turn_id.clone();
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("the helper's second turn is listed");
    let labels = o
        .turn_labels(&TraceQuery::turn(&helper_session, &later))
        .await
        .unwrap();
    assert!(labels.is_empty(), "{labels:?}");
    let london = RunFilter {
        include_sub_runs: true,
        labels: [("office".to_owned(), "london".to_owned())].into(),
        ..RunFilter::default()
    };
    let in_london = o.runs(&london, None, 100).await.unwrap().runs;
    assert!(
        in_london.iter().all(|r| r.turn_id != later),
        "{in_london:?}"
    );
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_reply_stopped_with_who_stopped_it_says_so_in_finished() {
    let (_dir, root, work) = folder();
    let h = team(&root).await;
    let session = h.session("desk", &work).await.unwrap();
    // A turn that waits on a slow tool, stopped while it waits.
    let running = session
        .send(&plan(json!([{"name":"slow__wait","arguments":{}}])))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    // `by` is the app's word, so personal data in it is refused, before anything is stopped.
    match session.cancel_by("someone@example.com").await {
        Err(openworker_sdk::Error::InvalidInput(m)) => assert!(m.contains("personal data"), "{m}"),
        other => panic!("{other:?}"),
    }
    session.cancel_by("timeout").await.unwrap();
    let stopped = tokio::time::timeout(Duration::from_secs(40), running.result())
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(stopped.status, RunStatus::Cancelled),
        "{:?}",
        stopped.status
    );
    let turn = TraceQuery::turn(session.id(), stopped.turn_id.unwrap());
    let o = h.observability();
    let record = o.run_record(turn.clone()).await.unwrap();
    assert_eq!(record.stopped_by.as_deref(), Some("timeout"));
    let scored = o
        .score_turns(
            openworker_sdk::look_back::Turns::List(std::slice::from_ref(&turn)),
            &[Scorer::check(Check::Finished {})],
        )
        .await
        .unwrap();
    let verdict = scored[0].verdict.as_ref().unwrap();
    assert_eq!(json!(verdict.outcome), json!("insufficient_evidence"));
    assert_eq!(
        verdict.results[0].reason,
        "The reply was stopped before it finished, by timeout."
    );
    h.shutdown().await.unwrap();
}
