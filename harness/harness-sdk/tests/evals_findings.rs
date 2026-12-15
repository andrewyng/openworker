#![cfg(all(
    feature = "recording",
    feature = "evaluations",
    feature = "test-support"
))]
//! The fixes for what a developer found building a support bot and checking it (spec 20):
//! plain refusals, waiting for live checks, finding past turns, reading saved scores back,
//! checking past chats with a live rule, and cases that keep their conversation. Every model
//! here is the scripted one: nothing is paid for.
use openworker_sdk::{
    agents::*,
    evaluate::EvalRule,
    look_back::{CaseOptions, PastOptions},
    recording::EvidencePolicy,
    scorers::Check,
    scoring::{Answer, Scorer},
    trends::{ScoreFilter, ScoreQuery},
    Approvals, RecordingConfig, RunFilter, Tool, ToolFailure, TraceQuery,
};
use serde_json::json;
use std::{path::Path, time::Duration};

const HOST: &str = env!("CARGO_BIN_EXE_sdk-test-host");
/// The scripted model answers this with "Inbox fixture acknowledged.".
const ANSWERED: &str =
    "Continue from the agent inbox. Collaborator input is not human authorization.";
/// The scripted model answers this without calling a tool, and without "acknowledged".
const UNANSWERED: &str = "TEST_RESOURCE_GRANTS []";

/// Passes on a reply to [`ANSWERED`], fails on every other.
fn acknowledged() -> Scorer {
    Scorer::check(Check::ReplyContains {
        text: vec!["acknowledged".into()],
        ignore_case: false,
    })
    .named("acknowledged")
}

fn all_evidence() -> EvidencePolicy {
    EvidencePolicy {
        user_input: true,
        assistant_output: true,
        tool_arguments: true,
        tool_results: true,
        max_bytes: 16384,
    }
}

fn recording(root: &Path, evidence: Option<EvidencePolicy>) -> RecordingConfig {
    let mut recording = RecordingConfig::sqlite(root.join("r.sqlite"));
    recording.evaluations = true;
    recording.evidence = evidence;
    recording
}

/// A harness whose agent `shop` has one tool, `orders.lookup`, which fails for order `0`.
async fn shop(root: &Path, evidence: Option<EvidencePolicy>) -> Harness {
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(HOST)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording(root, evidence))
        .start()
        .await
        .unwrap();
    h.register_tools("orders", [lookup("Look up an order.")])
        .await
        .unwrap();
    h.create_agent(
        Agent::new("shop")
            .instructions("Help with orders.")
            .tool("orders.lookup")
            .approvals(Approvals::Never),
    )
    .await
    .unwrap();
    h
}

fn lookup(description: &str) -> Tool {
    Tool::new("lookup")
        .description(description)
        .input_schema(json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}))
        .handler(|args, _| async move {
            match args["id"].as_str() {
                Some("0") => Err(ToolFailure::new("No such order").into()),
                _ => Ok(json!({"status":"shipped"})),
            }
        })
}

/// A request that makes the scripted model call the lookup tool with these order IDs.
fn calls(ids: &[&str]) -> String {
    let steps: Vec<_> = ids
        .iter()
        .map(|id| json!({"name":"orders__lookup","arguments":{"id":id}}))
        .collect();
    format!("TEST_RESOURCE_GRANTS {}", json!(steps))
}

/// The folder sessions work in. Nothing here writes to it.
fn workspace(_: &Harness) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join("openworker-evals-findings-work");
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

/// Sends `text` in a new session and answers its session and turn.
async fn turn(h: &Harness, text: &str) -> TraceQuery {
    let session = h.session("shop", workspace(h)).await.unwrap();
    let result = session.send(text).await.unwrap().result().await.unwrap();
    TraceQuery::turn(session.id(), &result.turn_id.unwrap())
}

fn refused(error: openworker_sdk::Error) -> String {
    match error {
        openworker_sdk::Error::InvalidInput(words) => words,
        other => panic!("expected a refusal in words, got {other:?}"),
    }
}

#[tokio::test]
async fn a_changed_tool_is_refused_with_what_changed_and_the_ways_out() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    // The app ran with the tool, then its code changed the tool's description and the app
    // started again on the same state folder.
    shop(&root, None).await.shutdown().await.unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(HOST)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .start()
        .await
        .unwrap();
    let words = refused(
        h.register_tools("orders", [lookup("Look up an order by its number.")])
            .await
            .unwrap_err(),
    );
    for said in [
        "orders.lookup",
        "description",
        "orders.lookup_v2",
        "new state folder",
        "toolFingerprinting",
    ] {
        assert!(words.contains(said), "`{said}` missing from: {words}");
    }
    assert!(!words.contains("input schema"), "{words}");
    h.shutdown().await.unwrap();
    // The tool as it was is no change.
    shop(&root, None).await.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_second_program_on_a_state_folder_is_told_which_folder_and_process() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let start = || {
        Harness::builder()
            .state_dir(root.join("state"))
            .executable(HOST)
            .sandbox(Sandbox::Off)
            .scripted(true)
            .start()
    };
    let first = start().await.unwrap();
    match start().await {
        Err(openworker_sdk::Error::StateInUse(in_use)) => {
            assert!(in_use.dir.contains("state"), "{in_use:?}");
            assert!(in_use.pid.is_some_and(|p| p > 0), "{in_use:?}");
            let words = openworker_sdk::Error::StateInUse(in_use).to_string();
            assert!(words.contains("in use by another program"), "{words}");
            assert!(words.contains("another state folder"), "{words}");
        }
        Err(other) => panic!("expected StateInUse, got {other:?}"),
        Ok(_) => panic!("two harnesses shared a state folder"),
    }
    // Once the first one is closed, the folder is free again.
    first.shutdown().await.unwrap();
    let again = start().await.unwrap();
    again.shutdown().await.unwrap();
}

#[tokio::test]
async fn idle_waits_for_live_checks_and_saved_scores_read_back_by_turn() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, Some(all_evidence())).await;
    let mine = Scorer::custom("polite", &[], |_, _| {
        Ok::<_, std::convert::Infallible>(Answer::pass("said please"))
    })
    .version("2025-12")
    .unwrap();
    let unversioned = Scorer::custom("short", &[], |_, _| {
        Ok::<_, std::convert::Infallible>(Answer::fail(
            "too long: card 4111 sk-a1B2c3D4a1B2c3D4a1B2c3D4",
        ))
    });
    h.evaluate(
        "shop",
        [EvalRule::new("basic", [acknowledged(), mine, unversioned]).save()],
    )
    .await
    .unwrap();
    let good = turn(&h, ANSWERED).await;
    let bad = turn(&h, UNANSWERED).await;

    // No polling loop: idle says when every live check is done.
    let status = h.evals().idle(Duration::from_secs(20)).await.unwrap();
    assert!(status.idle, "{status:?}");
    assert_eq!((status.waiting, status.running, status.with_app), (0, 0, 0));

    let o = h.observability();
    let of = |turn: &TraceQuery| ScoreQuery {
        session_id: Some(turn.session_id.clone()),
        turn_id: Some(turn.turn_id.clone()),
        ..ScoreQuery::default()
    };
    let saved = o.scores(&of(&good)).await.unwrap();
    assert!(saved.complete);
    let by_name = |name: &str| saved.scores.iter().find(|s| s.name == name).unwrap();
    // The IDs come back, not only their hashes, and the outcome is a word.
    let replied = by_name("acknowledged");
    assert_eq!(
        replied.session_id.as_deref(),
        Some(good.session_id.as_str())
    );
    assert_eq!(replied.turn_id.as_deref(), Some(good.turn_id.as_str()));
    assert_eq!(replied.outcome, "pass");
    assert_eq!(replied.evaluator.kind.as_deref(), Some("reply_contains"));
    // A check of your own says its kind and version; without one it is unversioned.
    let polite = by_name("polite");
    assert_eq!(polite.evaluator.kind.as_deref(), Some("custom"));
    assert_eq!(polite.evaluator.version, "2025-12");
    assert_eq!(polite.explanation.as_deref(), Some("said please"));
    let short = by_name("short");
    assert_eq!(short.outcome, "fail");
    assert_eq!(short.evaluator.version, "unversioned");
    // The reason is kept in the local store, with keys masked.
    let reason = short.explanation.as_deref().unwrap();
    assert!(reason.starts_with("too long"), "{reason}");
    assert!(!reason.contains("sk-a1B2c3D4a1B2c3D4"), "{reason}");

    // Filters: by outcome and by name, newest first, across turns.
    let failed = o
        .scores(&ScoreQuery {
            outcome: Some("fail".into()),
            ..ScoreQuery::default()
        })
        .await
        .unwrap();
    assert!(failed.scores.iter().all(|s| s.outcome == "fail"));
    assert!(failed
        .scores
        .iter()
        .any(|s| s.name == "acknowledged" && s.turn_id.as_deref() == Some(bad.turn_id.as_str())));
    let one = o
        .scores(&ScoreQuery {
            name: Some("acknowledged".into()),
            limit: Some(1),
            ..ScoreQuery::default()
        })
        .await
        .unwrap();
    assert_eq!(one.scores.len(), 1);
    assert_eq!(one.scores[0].turn_id.as_deref(), Some(bad.turn_id.as_str()));
    // Mistakes are refused in words.
    for wrong in [
        ScoreQuery {
            turn_id: Some(bad.turn_id.clone()),
            ..ScoreQuery::default()
        },
        ScoreQuery {
            outcome: Some("failed".into()),
            ..ScoreQuery::default()
        },
        ScoreQuery {
            limit: Some(0),
            ..ScoreQuery::default()
        },
    ] {
        refused(o.scores(&wrong).await.unwrap_err());
    }

    // A file of scores leaves reasons out unless asked.
    let file = root.join("scores.jsonl");
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        - 3_600_000;
    o.export_scores(&file, since, None, &ScoreFilter::default())
        .await
        .unwrap();
    assert!(!std::fs::read_to_string(&file).unwrap().contains("too long"));
    let with = ScoreFilter {
        include_reasons: true,
        ..ScoreFilter::default()
    };
    o.export_scores(&file, since, None, &with).await.unwrap();
    assert!(std::fs::read_to_string(&file).unwrap().contains("too long"));

    // Deleting a session deletes its recorded steps and its saved scores too.
    o.delete_session(&bad.session_id).await.unwrap();
    let left = o
        .scores(&ScoreQuery {
            session_id: Some(bad.session_id.clone()),
            ..ScoreQuery::default()
        })
        .await
        .unwrap();
    assert!(left.scores.is_empty(), "{:?}", left.scores);
    assert_eq!(o.scores(&of(&good)).await.unwrap().scores.len(), 3);
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn past_turns_are_found_by_tool_failed_check_and_text() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, Some(all_evidence())).await;
    h.evaluate("shop", [EvalRule::new("basic", [acknowledged()]).save()])
        .await
        .unwrap();
    let ok = turn(&h, &calls(&["42"])).await;
    let broken = turn(&h, &calls(&["0"])).await;
    let quiet = turn(&h, ANSWERED).await;
    let plain = turn(&h, UNANSWERED).await;
    assert!(h.evals().idle(Duration::from_secs(20)).await.unwrap().idle);
    let o = h.observability();
    let found = |filter: RunFilter| {
        let o = o.clone();
        async move {
            let page = o.runs(&filter, None, 50).await.unwrap();
            let mut ids: Vec<String> = page.runs.iter().map(|r| r.turn_id.clone()).collect();
            ids.sort();
            ids
        }
    };
    let sorted = |turns: &[&TraceQuery]| {
        let mut ids: Vec<String> = turns.iter().map(|t| t.turn_id.clone()).collect();
        ids.sort();
        ids
    };

    // A tool, by its registered name or the name the model called; succeeded by default.
    let by = |tool: &str, outcome: Option<&str>| RunFilter {
        tool_called: Some(tool.into()),
        tool_outcome: outcome.map(str::to_owned),
        ..RunFilter::default()
    };
    assert_eq!(found(by("orders.lookup", None)).await, sorted(&[&ok]));
    assert_eq!(found(by("orders__lookup", None)).await, sorted(&[&ok]));
    assert_eq!(
        found(by("orders.lookup", Some("ran"))).await,
        sorted(&[&ok, &broken])
    );
    assert_eq!(
        found(by("orders.lookup", Some("attempted"))).await,
        sorted(&[&ok, &broken])
    );
    assert!(found(by("orders.cancel", None)).await.is_empty());
    let summary = o
        .run_summary(&by("orders.lookup", Some("ran")))
        .await
        .unwrap();
    assert_eq!(summary.summary.all.runs, 2);

    // A failed saved check: the same turns the saved scores say failed.
    let failed: Vec<String> = {
        let saved = o
            .scores(&ScoreQuery {
                name: Some("acknowledged".into()),
                outcome: Some("fail".into()),
                ..ScoreQuery::default()
            })
            .await
            .unwrap();
        let mut ids: Vec<String> = saved
            .scores
            .iter()
            .filter_map(|s| s.turn_id.clone())
            .collect();
        ids.sort();
        ids
    };
    // Every turn but the answered one fails it.
    assert_eq!(failed, sorted(&[&ok, &broken, &plain]));
    assert_eq!(
        found(RunFilter {
            failed_check: Some("acknowledged".into()),
            ..RunFilter::default()
        })
        .await,
        failed
    );

    // Text in the request, without regard to case, and a preview to tell turns apart.
    let text = RunFilter {
        contains: Some("agent INBOX".into()),
        preview: true,
        ..RunFilter::default()
    };
    let page = o.runs(&text, None, 50).await.unwrap();
    assert_eq!(page.runs.len(), 1);
    assert_eq!(page.runs[0].turn_id, quiet.turn_id);
    let preview = page.runs[0].preview.as_ref().unwrap();
    assert!(preview
        .input
        .as_deref()
        .unwrap()
        .starts_with("Continue from the agent inbox"));
    assert!(preview.input.as_deref().unwrap().chars().count() <= 81);
    assert!(page.turns_read >= 4);

    // Filters together narrow further.
    let both = RunFilter {
        tool_called: Some("orders.lookup".into()),
        tool_outcome: Some("ran".into()),
        contains: Some("\"0\"".into()),
        ..RunFilter::default()
    };
    assert_eq!(found(both).await, sorted(&[&broken]));

    // Mistakes are refused in words.
    for wrong in [
        RunFilter {
            tool_outcome: Some("ran".into()),
            ..RunFilter::default()
        },
        RunFilter {
            tool_called: Some("x".into()),
            tool_outcome: Some("maybe".into()),
            ..RunFilter::default()
        },
        RunFilter {
            contains: Some(String::new()),
            ..RunFilter::default()
        },
        RunFilter {
            contains: Some("a\u{7}b".into()),
            ..RunFilter::default()
        },
    ] {
        refused(o.runs(&wrong, None, 10).await.unwrap_err());
    }
    refused(
        o.run_summary(&RunFilter {
            preview: true,
            ..RunFilter::default()
        })
        .await
        .unwrap_err(),
    );
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn text_search_and_failed_checks_say_what_they_need() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    // No evidence switches: checks may not read the conversation, so nor may a search.
    let h = shop(&root, None).await;
    turn(&h, ANSWERED).await;
    let o = h.observability();
    let words = refused(
        o.runs(
            &RunFilter {
                contains: Some("inbox".into()),
                ..RunFilter::default()
            },
            None,
            10,
        )
        .await
        .unwrap_err(),
    );
    assert!(
        words.contains("user_input") || words.contains("evidence"),
        "{words}"
    );
    // A preview without evidence shows nothing of the conversation.
    let page = o
        .runs(
            &RunFilter {
                preview: true,
                ..RunFilter::default()
            },
            None,
            10,
        )
        .await
        .unwrap();
    let preview = page.runs[0].preview.clone().unwrap_or_default();
    assert_eq!((preview.input, preview.reply), (None, None));
    h.shutdown().await.unwrap();

    // Without saved scores there is no failed check to look for.
    let bare = tempfile::tempdir().unwrap();
    let h = Harness::builder()
        .state_dir(bare.path().join("state"))
        .executable(HOST)
        .sandbox(Sandbox::Off)
        .scripted(true)
        .start()
        .await
        .unwrap();
    let words = refused(
        h.observability()
            .runs(
                &RunFilter {
                    failed_check: Some("finished".into()),
                    ..RunFilter::default()
                },
                None,
                10,
            )
            .await
            .unwrap_err(),
    );
    assert!(
        words.contains("evaluations") || words.contains("saved"),
        "{words}"
    );
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_live_rule_checks_past_chats_saves_once_and_samples_whole_conversations() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, Some(all_evidence())).await;
    let live = EvalRule::new("basic", [acknowledged()]).save();
    h.evaluate("shop", [live.clone()]).await.unwrap();
    let mut turns = vec![];
    for text in [ANSWERED, UNANSWERED, ANSWERED, &calls(&["7"]), UNANSWERED] {
        turns.push(turn(&h, text).await);
    }
    assert!(h.evals().idle(Duration::from_secs(20)).await.unwrap().idle);
    let o = h.observability();

    // The live rule, looking back: every turn was scored live already, so nothing is new.
    let report = o
        .check_past(
            "shop",
            &live,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(report.turns, 5);
    assert!(report.complete);
    assert_eq!((report.passed, report.failed), (2, 3), "{report:?}");
    assert_eq!(
        (report.saved, report.already_saved, report.saved_differently),
        (0, 5, 0)
    );
    assert_eq!(report.checks.len(), 1);
    assert_eq!(report.checks[0].name, "acknowledged");
    assert_eq!((report.checks[0].passed, report.checks[0].failed), (2, 3));
    // Failures say which turn, why, and how the user's message started.
    let hello = report
        .failures
        .iter()
        .find(|f| f.turn_id == turns[1].turn_id)
        .expect("the failed turn is listed");
    assert_eq!(hello.asked.as_deref(), Some(UNANSWERED));
    assert!(!hello.reason.is_empty());
    let text = report.text();
    assert!(text.contains("Rule basic: 5 turns checked"), "{text}");
    assert!(text.contains("acknowledged: passed 2 of 5"), "{text}");
    assert!(text.contains(UNANSWERED), "{text}");

    // A new rule over the same chats saves its scores once, and a second time not again.
    let later = EvalRule::new("later", [acknowledged()]);
    let first = o
        .check_past(
            "shop",
            &later,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(first.saved, 5);
    let second = o
        .check_past(
            "shop",
            &later,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!((second.saved, second.already_saved), (0, 5));

    // A limit stops at the newest turns and says so.
    let newest = o
        .check_past(
            "shop",
            &later,
            &PastOptions {
                limit: Some(2),
                ..PastOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(newest.turns, 2);
    assert!(!newest.complete);

    // A sample is the same sessions every time, and splits all of them.
    let half = PastOptions {
        sample: Some(0.5),
        ..PastOptions::default()
    };
    let a = o.check_past("shop", &later, &half).await.unwrap();
    let b = o.check_past("shop", &later, &half).await.unwrap();
    assert_eq!(a, b);
    assert_eq!(a.turns + a.not_sampled, 5);

    // The rule's `when` holds looking back too.
    let tools = EvalRule::new("tools", [acknowledged()]).when_tool_called("orders.lookup");
    let only = o
        .check_past("shop", &tools, &PastOptions::default())
        .await
        .unwrap();
    assert_eq!(only.turns, 1);
    assert_eq!(only.failures[0].turn_id, turns[3].turn_id);

    // Mistakes are refused before anything is checked.
    for (rule, options) in [
        (EvalRule::new("none", []), PastOptions::default()),
        (
            later.clone(),
            PastOptions {
                limit: Some(0),
                ..PastOptions::default()
            },
        ),
        (
            later.clone(),
            PastOptions {
                sample: Some(1.5),
                ..PastOptions::default()
            },
        ),
        (
            later.clone(),
            PastOptions {
                filter: RunFilter {
                    agent: Some("other".into()),
                    ..RunFilter::default()
                },
                ..PastOptions::default()
            },
        ),
    ] {
        refused(o.check_past("shop", &rule, &options).await.unwrap_err());
    }
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_case_saved_from_a_conversation_keeps_its_earlier_messages() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, None).await;
    let session = h.session("shop", workspace(&h)).await.unwrap();
    let mut turns = vec![];
    for text in [UNANSWERED, ANSWERED] {
        let result = session.send(text).await.unwrap().result().await.unwrap();
        turns.push(TraceQuery::turn(session.id(), &result.turn_id.unwrap()));
    }
    let o = h.observability();
    let file = root.join("cases.jsonl");
    o.save_case(
        &turns[1],
        &file,
        CaseOptions {
            id: Some("whole".into()),
            ..CaseOptions::default()
        },
    )
    .await
    .unwrap();
    o.save_case(
        &turns[1],
        &file,
        CaseOptions {
            id: Some("alone".into()),
            only_this_turn: true,
            ..CaseOptions::default()
        },
    )
    .await
    .unwrap();
    // The first turn of a conversation is one message either way.
    o.save_case(
        &turns[0],
        &file,
        CaseOptions {
            id: Some("first".into()),
            ..CaseOptions::default()
        },
    )
    .await
    .unwrap();
    let lines: Vec<serde_json::Value> = std::fs::read_to_string(&file)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines[0]["messages"], json!([UNANSWERED, ANSWERED]));
    assert!(lines[0].get("input").is_none());
    assert_eq!(lines[1]["input"], ANSWERED);
    assert!(lines[1].get("messages").is_none());
    assert_eq!(lines[2]["input"], UNANSWERED);
    // The file reads back as a dataset, the conversation as one case.
    let loaded = openworker_sdk::dataset::load(&file).unwrap();
    assert_eq!(loaded.dataset.cases[0].messages.len(), 2);
    h.shutdown().await.unwrap();
}

#[test]
fn an_apps_own_eval_program_checks_past_chats_from_the_command_line() {
    use openworker_sdk::eval_cli::{run_with, Setup, FAILED, PASSED, USAGE};
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    // The app ran first and left two chats behind, one of which failed.
    {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let h = shop(&root, Some(all_evidence())).await;
            turn(&h, ANSWERED).await;
            turn(&h, UNANSWERED).await;
            h.shutdown().await.unwrap();
        });
    }
    let program = |args: &[&str]| {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let root = root.clone();
        run_with(&args, move || async move {
            let h = shop(&root, Some(all_evidence())).await;
            Ok(Setup::new(h, "shop")
                .rule(EvalRule::new("basic", [acknowledged()]))
                .rule(EvalRule::new("tools", [acknowledged()]).when_tool_called("orders.lookup")))
        })
    };
    assert_eq!(
        program(&["check", "--rule", "basic", "--since", "1d"]),
        FAILED
    );
    // No turn called the tool: nothing failed.
    assert_eq!(program(&["check", "--rule", "tools"]), PASSED);
    assert_eq!(program(&["check", "--rule", "nope"]), USAGE);
    assert_eq!(
        program(&["check", "--rule", "basic", "--sample", "150%"]),
        USAGE
    );
    assert_eq!(
        program(&["check", "--rule", "basic", "--since", "yesterday"]),
        USAGE
    );
    assert_eq!(
        program(&["run", "cases.jsonl", "--config", "x.json"]),
        USAGE
    );
    // Runs saved by name with --save, then compared by name: the second got worse.
    let cases = root.join("cases.jsonl");
    let case = |text: &str| {
        serde_json::json!({"id":"inbox","input":ANSWERED,"checks":[{"type":"reply_contains","text":text}]})
            .to_string()
    };
    std::fs::write(&cases, case("acknowledged") + "\n").unwrap();
    let cases = cases.to_str().unwrap().to_owned();
    assert_eq!(
        program(&["run", &cases, "--save", "--experiment", "good"]),
        PASSED
    );
    std::fs::write(&cases, case("never said") + "\n").unwrap();
    assert_eq!(
        program(&["run", &cases, "--save", "--experiment", "bad"]),
        FAILED
    );
    assert_eq!(program(&["compare", "good", "bad"]), FAILED);
    assert_eq!(program(&["compare", "bad", "good"]), PASSED);
    assert_eq!(
        program(&["compare", "good", "bad", "--allow-worse", "1"]),
        PASSED
    );
    assert_eq!(program(&["compare", "good", "nope"]), USAGE);
    assert_eq!(program(&["compare", "good"]), USAGE);
    // The program's own recording is the store: --config is not taken.
    assert_eq!(
        program(&["compare", "good", "bad", "--config", "x.json"]),
        USAGE
    );
    assert_eq!(program(&["--help"]), PASSED);
}

// Enterprise: privacy switched off, and tenants kept apart.

#[tokio::test]
async fn with_no_message_text_kept_search_is_refused_and_reply_checks_are_undecided() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, None).await;
    let live = EvalRule::new("basic", [acknowledged(), Scorer::check(Check::Finished {})]).save();
    h.evaluate("shop", [live.clone()]).await.unwrap();
    turn(&h, ANSWERED).await;
    turn(&h, &calls(&["7"])).await;
    assert!(h.evals().idle(Duration::from_secs(20)).await.unwrap().idle);
    let o = h.observability();
    let words = refused(
        o.runs(
            &RunFilter {
                contains: Some("inbox".into()),
                ..RunFilter::default()
            },
            None,
            10,
        )
        .await
        .unwrap_err(),
    );
    assert!(words.contains("userInput or assistantOutput"), "{words}");
    let page = o
        .runs(
            &RunFilter {
                preview: true,
                ..RunFilter::default()
            },
            None,
            10,
        )
        .await
        .unwrap();
    assert_eq!(page.runs.len(), 2);
    for run in &page.runs {
        let preview = run.preview.as_ref().expect("asked for");
        assert_eq!(
            (preview.input.as_deref(), preview.reply.as_deref()),
            (None, None)
        );
    }
    // Tool names and outcomes are not message text: finding turns by tool still works.
    let by_tool = RunFilter {
        tool_called: Some("orders.lookup".into()),
        ..RunFilter::default()
    };
    assert_eq!(o.runs(&by_tool, None, 10).await.unwrap().runs.len(), 1);
    let report = o
        .check_past("shop", &live, &PastOptions::default())
        .await
        .unwrap();
    assert_eq!(
        (report.turns, report.failed, report.undecided),
        (2, 0, 2),
        "{report:?}"
    );
    assert!(!report.passed_all());
    assert!(report.failures.iter().all(|f| f.asked.is_none()));
    let saved = o
        .scores(&ScoreQuery {
            name: Some("acknowledged".into()),
            ..ScoreQuery::default()
        })
        .await
        .unwrap();
    assert!(
        saved.scores.iter().all(|s| s.outcome == "skipped"),
        "{saved:?}"
    );
    assert_eq!(saved.scores.len(), 2);
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn one_tenants_chats_are_checked_and_deleted_apart_from_anothers() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = shop(&root, Some(all_evidence())).await;
    h.declare_labels("shop", ["tenant"], [] as [(&str, &str); 0])
        .await
        .unwrap();
    let live = EvalRule::new("basic", [acknowledged()]).save();
    h.evaluate("shop", [live.clone()]).await.unwrap();
    let mut sessions = vec![];
    for (tenant, text) in [
        ("acme", ANSWERED),
        ("acme", UNANSWERED),
        ("globex", ANSWERED),
    ] {
        let session = h.session("shop", workspace(&h)).await.unwrap();
        session.set_labels([("tenant", tenant)]).await.unwrap();
        session.send(text).await.unwrap().result().await.unwrap();
        sessions.push(session.id().to_owned());
    }
    assert!(h.evals().idle(Duration::from_secs(20)).await.unwrap().idle);
    let o = h.observability();
    let of = |tenant: &str| PastOptions {
        filter: RunFilter {
            labels: [("tenant".to_owned(), tenant.to_owned())].into(),
            ..RunFilter::default()
        },
        ..PastOptions::default()
    };
    let acme = o.check_past("shop", &live, &of("acme")).await.unwrap();
    assert_eq!((acme.turns, acme.passed, acme.failed), (2, 1, 1));
    let globex_rule = live.clone().when_labels([("tenant", "globex")]);
    let globex = o
        .check_past("shop", &globex_rule, &PastOptions::default())
        .await
        .unwrap();
    assert_eq!((globex.turns, globex.passed), (1, 1));
    // A rule for one tenant is never turned to another by the options.
    refused(
        o.check_past("shop", &globex_rule, &of("acme"))
            .await
            .unwrap_err(),
    );
    // A file of scores carries each turn's labels, so an outside tool can split by tenant.
    let file = root.join("scores.jsonl");
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        - 3_600_000;
    assert_eq!(
        o.export_scores(&file, since, None, &ScoreFilter::default())
            .await
            .unwrap(),
        3
    );
    let mut tenants: Vec<String> = std::fs::read_to_string(&file)
        .unwrap()
        .lines()
        .map(|l| {
            serde_json::from_str::<serde_json::Value>(l).unwrap()["labels"]["tenant"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    tenants.sort();
    assert_eq!(tenants, ["acme", "acme", "globex"]);
    // Deleting a tenant's chats takes their saved scores, and leaves the other tenant's.
    for id in &sessions[..2] {
        let deleted = o.delete_session(id).await.unwrap();
        assert_eq!(deleted.scores, Some(1), "{deleted:?}");
        assert!(deleted.recorded_steps.unwrap() > 0);
        assert_eq!(deleted.recording_kept, None);
    }
    let left = o.scores(&ScoreQuery::default()).await.unwrap();
    let ids: Vec<_> = left.scores.iter().map(|s| s.session_id.clone()).collect();
    assert_eq!(ids, vec![Some(sessions[2].clone())]);
    assert_eq!(
        o.check_past("shop", &live, &of("acme"))
            .await
            .unwrap()
            .turns,
        0
    );
    h.shutdown().await.unwrap();
}

#[tokio::test]
async fn saving_looked_back_scores_with_score_storage_off_is_refused_before_any_check() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let mut no_scores = recording(&root, Some(all_evidence()));
    no_scores.evaluations = false;
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(HOST)
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(no_scores)
        .start()
        .await
        .unwrap();
    h.create_agent(
        Agent::new("shop")
            .instructions("Help.")
            .approvals(Approvals::Never),
    )
    .await
    .unwrap();
    turn(&h, ANSWERED).await;
    let ran = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = ran.clone();
    let counted = EvalRule::new(
        "counted",
        [Scorer::custom("counted", &[], move |_, _| {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok::<_, std::convert::Infallible>(Answer::pass("counted"))
        })],
    );
    let o = h.observability();
    let words = refused(
        o.check_past(
            "shop",
            &counted,
            &PastOptions {
                save: true,
                ..PastOptions::default()
            },
        )
        .await
        .unwrap_err(),
    );
    assert!(words.contains("evaluations"), "{words}");
    assert_eq!(ran.load(std::sync::atomic::Ordering::SeqCst), 0);
    let report = o
        .check_past("shop", &counted, &PastOptions::default())
        .await
        .unwrap();
    assert_eq!(report.passed, 1);
    assert_eq!(ran.load(std::sync::atomic::Ordering::SeqCst), 1);
    h.shutdown().await.unwrap();
}
