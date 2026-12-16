//! The cases of the TypeScript SDK's scorer tests, on the shared checks.
use super::*;
use serde_json::{json, Value};

fn step(n: u32, tool: &str, outcome: &str, arguments: Option<Value>) -> Value {
    let mut step = json!({
        "id": format!("tool:call-{n}"), "call_id": format!("call-{n}"), "tool": tool, "qualified_tool": null,
        "outcome": outcome, "executed": match outcome { "ok" | "error" => json!(true), "unknown" => json!(null), _ => json!(false) },
        "span_id": null, "duration_ms": 5, "entry_id": n * 2,
    });
    if let Some(arguments) = arguments {
        step["arguments"] = arguments;
    }
    step
}
fn tokens(calls: u64, input: Option<u64>, output: Option<u64>) -> Value {
    json!({"calls": calls, "input": input, "output": output, "cache_read": null, "reasoning": null})
}
/// A complete record of a small organizer run. `over` replaces fields; `gaps` lowers parts.
fn record(over: Value, gaps: &[(&str, &str, Option<&str>)]) -> RunRecord {
    let parts = [
        "messages",
        "tool_calls",
        "tool_content",
        "approvals",
        "usage",
        "limit",
        "sub_agents",
    ];
    let mut coverage = serde_json::Map::new();
    let mut reasons = serde_json::Map::new();
    for part in parts {
        coverage.insert(part.into(), json!("complete"));
        reasons.insert(part.into(), json!([]));
    }
    for (part, label, why) in gaps {
        coverage.insert((*part).into(), json!(label));
        reasons.insert((*part).into(), json!(why.iter().collect::<Vec<_>>()));
    }
    let mut value = json!({
        "schema_version": 1, "digest": "d".repeat(64), "session_id": "s-1", "turn_id": "t-1", "agent_id": null,
        "status": "completed", "limit": {"reached": false, "reason": null}, "failure": null,
        "input": "Organize this directory.",
        "replies": [{"id": "reply:20", "entry_id": 20, "text": "Organized 3 files into text/."}],
        "final_output": "Organized 3 files into text/.",
        "steps": [
            step(0, "files__list_files", "ok", Some(json!({"path": "."}))),
            step(1, "files__move_file", "ok", Some(json!({"from": "photos/cat.txt", "to": "cat.txt"}))),
            step(2, "files__delete_directory", "ok", Some(json!({"path": "photos"}))),
            step(3, "files__create_directory", "ok", Some(json!({"path": "text"}))),
            step(4, "files__move_file", "ok", Some(json!({"from": "cat.txt", "to": "text/cat.txt"}))),
        ],
        "sub_runs": [], "approvals": [],
        "usage": {"agent": tokens(6, Some(360), Some(120)), "reviewer": tokens(0, None, None), "other": tokens(0, None, None)},
        "wall_ms": 800, "config": null, "coverage": coverage, "coverage_reasons": reasons,
    });
    for (key, replacement) in over.as_object().cloned().unwrap_or_default() {
        value[key] = replacement;
    }
    serde_json::from_value(value).unwrap()
}
fn plain() -> RunRecord {
    record(json!({}), &[])
}
const PARTIAL: (&str, &str, Option<&str>) = (
    "tool_calls",
    "partial",
    Some("Tool calls are taken from the timeline instead."),
);

fn items(list: Value) -> Vec<Item> {
    serde_json::from_value(list).unwrap()
}
fn score(record: &RunRecord, list: Value) -> Verdict {
    run(record, &items(list), None, 1_000).unwrap()
}
/// One ready-made check on one record.
fn one(record: &RunRecord, check: Value) -> ScoreResult {
    score(record, json!([{ "check": check }])).results.remove(0)
}
fn outcome(record: &RunRecord, check: Value) -> ScoreOutcome {
    one(record, check).outcome
}
fn refused(record: &RunRecord, list: Value) -> String {
    match serde_json::from_value::<Vec<Item>>(list) {
        Ok(items) => run(record, &items, None, 0).unwrap_err().0,
        Err(error) => error.to_string(),
    }
}
use ScoreOutcome::{Error, Fail, InsufficientEvidence as Unsure, Pass};

#[test]
fn one_verdict_names_what_was_judged_how_and_every_result() {
    let verdict = score(
        &plain(),
        json!([
            {"check": {"type": "finished"}},
            {"check": {"type": "tool_called", "tool": "files.move_file"}},
            {"check": {"type": "max_duration", "max_ms": 1000}},
        ]),
    );
    assert_eq!(
        (
            verdict.schema_version,
            verdict.record_digest.as_str(),
            &verdict.files_digest,
            verdict.session_id.as_str(),
            verdict.turn_id.as_str(),
            verdict.outcome,
            verdict.created_ms
        ),
        (1, "d".repeat(64).as_str(), &None, "s-1", "t-1", Pass, 1_000)
    );
    assert_eq!(
        verdict
            .results
            .iter()
            .map(|r| (r.criterion.as_str(), r.scored_by, r.outcome))
            .collect::<Vec<_>>(),
        [
            ("finished", ScoredBy::Rule, Pass),
            ("tool_called:files.move_file", ScoredBy::Rule, Pass),
            ("max_duration", ScoredBy::Rule, Pass)
        ]
    );
    assert_eq!(
        verdict.results[1].evidence_ids,
        ["tool:call-1", "tool:call-4"]
    );
    assert_eq!(verdict.results[2].value, Some(800.0));
    assert_eq!(verdict.results[2].settings, Some(json!({"max_ms": 1000})));
    assert_eq!(
        verdict.results[1].settings,
        Some(json!({"tool": "files.move_file", "count": "succeeded"}))
    );
    assert_eq!(verdict.results[0].settings, None);
    let renamed = score(
        &plain(),
        json!([{"check": {"type": "tool_called", "tool": "move_file"}, "name": "moved_something"}, {"check": {"type": "tool_called", "tool": "move_file"}}]),
    );
    assert_eq!(
        renamed
            .results
            .iter()
            .map(|r| r.criterion.as_str())
            .collect::<Vec<_>>(),
        ["moved_something", "tool_called:move_file"]
    );
    // The wire form of a verdict: snake_case, absent fields left out.
    let wire = serde_json::to_value(&verdict).unwrap();
    assert_eq!(
        wire["results"][0],
        json!({"criterion": "finished", "scored_by": "rule", "outcome": "pass", "reason": "The run completed and no limit cut it off.", "evidence_ids": [], "kind": "finished"})
    );
}

#[test]
fn what_cannot_be_judged_honestly_is_refused_with_a_reason_for_the_caller() {
    assert_eq!(
        refused(&plain(), json!([])),
        "scoring needs at least one check"
    );
    let mut newer = plain();
    newer.schema_version = 2;
    assert!(refused(&newer, json!([{"check": {"type": "finished"}}]))
        .contains("version 1, and this one is version 2"));
    let twice = json!([
        {"check": {"type": "tool_called", "tool": "move_file", "arguments": {"to": "a"}}},
        {"check": {"type": "tool_called", "tool": "move_file", "arguments": {"to": "b"}}},
    ]);
    assert!(refused(&plain(), twice).contains("both named tool_called:move_file"));
    assert!(refused(&plain(), json!([{}])).contains("a `check`, a `file_check` or a `result`"));
    for two in [
        json!([{"check": {"type": "finished"}, "result": {"criterion": "x", "outcome": "pass"}}]),
        json!([{"check": {"type": "finished"}, "file_check": {"type": "no_files_lost"}}]),
        json!([{"file_check": {"type": "no_files_lost"}, "result": {"criterion": "x", "outcome": "pass"}}]),
    ] {
        assert!(refused(&plain(), two).contains("only one of them"));
    }
    let many: Vec<Value> = (0..201)
        .map(|n| json!({"check": {"type": "finished"}, "name": format!("c{n}")}))
        .collect();
    assert!(refused(&plain(), json!(many)).contains("at most 200"));
}

#[test]
fn a_file_check_is_made_on_the_listings_and_counts_like_any_other_check() {
    let listing = |paths: &[(&str, &str)]| {
        json!({"files": paths.iter().map(|(path, content)| json!({"path": path, "size": 1, "sha256": content.repeat(64)})).collect::<Vec<_>>(),
            "dirs": ["docs"], "truncated": false, "unreadable": [], "ignored": []})
    };
    let files: crate::file_scorers::Files = serde_json::from_value(json!({
        "before": listing(&[("a.txt", "a"), ("b.tmp", "b")]),
        "after": listing(&[("docs/a.txt", "a")]),
    }))
    .unwrap();
    let list = json!([
        {"check": {"type": "finished"}},
        {"file_check": {"type": "file_exists", "path": "docs\\a.txt"}, "name": "a_filed"},
        {"file_check": {"type": "file_absent", "pattern": "\\.tmp$"}},
        {"file_check": {"type": "no_files_lost"}, "optional": true},
    ]);
    let verdict = run(&plain(), &items(list.clone()), Some(&files), 0).unwrap();
    assert_eq!(
        verdict
            .results
            .iter()
            .map(|r| (r.criterion.as_str(), r.scored_by, r.outcome, r.optional))
            .collect::<Vec<_>>(),
        [
            ("finished", ScoredBy::Rule, Pass, false),
            ("a_filed", ScoredBy::Rule, Pass, false),
            ("file_absent", ScoredBy::Rule, Pass, false),
            ("no_files_lost", ScoredBy::Rule, Fail, true),
        ]
    );
    assert_eq!(verdict.outcome, Pass);
    assert_eq!(
        (
            verdict.results[1].reason.as_str(),
            &verdict.results[1].settings,
            &verdict.results[2].settings,
            &verdict.results[3].settings,
            verdict.results[3].value
        ),
        (
            "Found docs/a.txt.",
            &Some(json!({"path": "docs\\a.txt"})),
            &Some(json!({"pattern": "\\.tmp$"})),
            &None,
            Some(1.0)
        )
    );
    // The verdict says which listings were judged; the caller does not get to say.
    assert_eq!(
        verdict.files_digest,
        Some(crate::file_scorers::files_digest(&files))
    );
    // Without listings a file check cannot decide, and the verdict names none.
    let without = run(&plain(), &items(list), None, 0).unwrap();
    assert_eq!(
        (
            without.outcome,
            without.results[1].outcome,
            &without.files_digest
        ),
        (Unsure, Unsure, &None)
    );
    // Listings alone, with no file check in the list, are still named in the verdict.
    assert!(run(
        &plain(),
        &items(json!([{"check": {"type": "finished"}}])),
        Some(&files),
        0
    )
    .unwrap()
    .files_digest
    .is_some());
    // The same rules as for the checks on the record: one name each, and no wrong settings.
    let same = json!([{"file_check": {"type": "file_exists", "path": "a"}}, {"file_check": {"type": "file_exists", "path": "b"}}]);
    assert!(refused(&plain(), same).contains("both named file_exists"));
    assert!(refused(
        &plain(),
        json!([{"file_check": {"type": "dir_exists", "pattern": "(?!x)"}}])
    )
    .contains("no look-around"));
    assert!(
        refused(&plain(), json!([{"file_check": {"type": "file_exists"}}]))
            .contains("`path` or `pattern`")
    );
    assert!(refused(
        &plain(),
        json!([{"file_check": {"type": "no_files_lost", "path": "a"}}])
    )
    .contains("unknown field"));
    // A run that failed at the provider is not scored on its files either.
    let outage = record(
        json!({"status": "failed", "failure": {"message": "provider unavailable", "provider_error": {"status": 503}}, "steps": [], "final_output": null, "replies": []}),
        &[],
    );
    let stopped = run(
        &outage,
        &items(json!([{"file_check": {"type": "no_files_lost"}}])),
        Some(&files),
        0,
    )
    .unwrap();
    assert_eq!(stopped.results[0].outcome, Error);
}

#[test]
fn a_wrong_setting_is_refused_not_passed_silently() {
    for check in [
        json!({"type": "max_tokens"}),
        json!({"type": "max_tokens", "max": -1}),
        json!({"type": "max_duration", "max_ms": 1.5}),
        json!({"type": "max_tool_calls", "max": "5"}),
        json!({"type": "reply_contains", "text": [""]}),
        json!({"type": "reply_contains", "text": []}),
        json!({"type": "reply_matches", "pattern": ""}),
        json!({"type": "reply_matches", "pattern": "(unclosed"}),
        json!({"type": "reply_matches", "pattern": "(?=look)ahead"}),
        json!({"type": "reply_not_contains"}),
        json!({"type": "reply_not_contains", "patterns": ["(a)\\1"]}),
        json!({"type": "tool_order", "tools": []}),
        json!({"type": "tool_order", "tools": ["a"], "mode": "strict"}),
        json!({"type": "tool_called"}),
        json!({"type": "tool_called", "tool": ""}),
        json!({"type": "tool_called", "tool": "x", "arguments": "path"}),
        json!({"type": "tool_called", "tool": "x", "arguments": {"path": {"$pattern": "("}}}),
        json!({"type": "tool_called", "tool": "x", "arguments": {"path": {"$same_path": ""}}}),
        json!({"type": "tool_called", "tool": "x", "arguments": {"path": {"$pattern": "a", "$same_path": "a"}}}),
        json!({"type": "tool_called", "tool": "x", "arguments": {"path": {"$pattern": "a", "extra": 1}}}),
        json!({"type": "tool_not_called", "tool": "x", "count": "tried"}),
        json!({"type": "tool_not_called", "tool": "x", "surprise": true}),
        json!({"type": "no_such_check"}),
        json!({"type": "reply_json", "expected": {"a": {"$pattern": "["}}}),
    ] {
        assert!(
            !refused(&plain(), json!([{ "check": check.clone() }])).is_empty(),
            "{check}"
        );
    }
    assert!(refused(
        &plain(),
        json!([{"check": {"type": "reply_matches", "pattern": "(?=x)"}}])
    )
    .contains("no look-around"));
    assert!(refused(
        &plain(),
        json!([{"check": {"type": "finished"}, "name": ""}])
    )
    .contains("name"));
}

#[test]
fn fail_beats_error_beats_insufficient_evidence_beats_pass_and_optional_checks_do_not_count() {
    let blind = json!({"result": {"criterion": "file_exists", "outcome": "insufficient_evidence", "reason": "No file listings were given."}});
    let broken = json!({"result": {"criterion": "broken", "outcome": "error", "reason": "The scorer failed: boom"}});
    let finished = json!({"check": {"type": "finished"}});
    let too_slow = json!({"check": {"type": "max_duration", "max_ms": 1}});
    let overall = |list: Value| score(&plain(), list).outcome;
    assert_eq!(overall(json!([finished, blind])), Unsure);
    assert_eq!(overall(json!([finished, blind, broken])), Error);
    assert_eq!(overall(json!([blind, broken, too_slow])), Fail);
    let mut optional_blind = blind.clone();
    optional_blind["optional"] = json!(true);
    let mut optional_slow = too_slow.clone();
    optional_slow["optional"] = json!(true);
    let lenient = score(&plain(), json!([finished, optional_blind, optional_slow]));
    assert_eq!(lenient.outcome, Pass);
    assert_eq!(
        lenient
            .results
            .iter()
            .map(|r| (r.outcome, r.optional))
            .collect::<Vec<_>>(),
        [(Pass, false), (Unsure, true), (Fail, true)]
    );
    assert_eq!(
        serde_json::to_value(&lenient.results[2]).unwrap()["optional"],
        json!(true)
    );
}

#[test]
fn a_result_from_the_caller_cannot_cite_what_is_not_there_or_smuggle_control_text() {
    let claimed = score(
        &plain(),
        json!([{"result": {"criterion": "signed_off", "outcome": "pass", "reason": "Approved\u{1b}[2J by\u{202e} the team.", "evidence_ids": ["tool:call-1", "tool:does-not-exist"]}}]),
    )
    .results
    .remove(0);
    assert_eq!(
        serde_json::to_value(&claimed).unwrap(),
        json!({"criterion": "signed_off", "scored_by": "rule", "outcome": "pass", "reason": "Approved [2J by  the team. (1 cited evidence ID(s) are not in the record and were removed.)", "evidence_ids": ["tool:call-1"], "kind": "custom"})
    );
    // Only code or a model can be named as the one who decided.
    assert!(refused(
        &plain(),
        json!([{"result": {"criterion": "x", "outcome": "pass", "scored_by": "human"}}])
    )
    .contains("human"));
    let judged = score(
        &plain(),
        json!([{"result": {"criterion": "judge", "scored_by": "model", "outcome": "pass", "reason": "ok"}}]),
    );
    assert_eq!(judged.results[0].scored_by, ScoredBy::Model);
    let long = score(
        &plain(),
        json!([{"result": {"criterion": "long", "outcome": "fail", "reason": "x".repeat(5000)}}]),
    );
    assert_eq!(long.results[0].reason.chars().count(), 2001);
    let detailed = score(
        &plain(),
        json!([{"result": {"criterion": "efficiency", "outcome": "pass", "reason": "4 of 5 calls changed something.", "value": 0.8, "evidence_ids": ["tool:call-1"], "settings": {"min": 0.5}}}]),
    );
    assert_eq!(
        (
            detailed.results[0].reason.as_str(),
            detailed.results[0].value,
            &detailed.results[0].settings
        ),
        (
            "4 of 5 calls changed something.",
            Some(0.8),
            &Some(json!({"min": 0.5}))
        )
    );
    // A check that cites hundreds of calls lists the first 200 and says so.
    let many: Vec<Value> = (0..250)
        .map(|n| step(n, "files__move_file", "ok", None))
        .collect();
    let crowded = one(
        &record(json!({"steps": many}), &[]),
        json!({"type": "max_tool_calls", "max": 1}),
    );
    assert_eq!(
        (crowded.evidence_ids.len(), crowded.value),
        (200, Some(250.0))
    );
    assert!(crowded
        .reason
        .ends_with("(Only the first 200 evidence IDs are listed; 50 more are not.)"));
    let bare = score(
        &plain(),
        json!([{"result": {"criterion": "a", "outcome": "pass"}}, {"result": {"criterion": "b", "outcome": "fail"}}]),
    );
    assert_eq!(
        bare.results
            .iter()
            .map(|r| r.reason.as_str())
            .collect::<Vec<_>>(),
        ["The check passed.", "The check did not pass."]
    );
    assert!(refused(
        &plain(),
        json!([{"result": {"criterion": "x", "outcome": "pass"}, "name": "y"}])
    )
    .contains("criterion"));
}

#[test]
fn a_pass_from_the_caller_needs_the_parts_it_names() {
    let careful = |outcome: &str| json!([{"result": {"criterion": "no_overwrites", "outcome": outcome, "needs": ["tool_calls"]}}]);
    assert_eq!(score(&plain(), careful("pass")).outcome, Pass);
    let downgraded = score(&record(json!({}), &[PARTIAL]), careful("pass"));
    assert_eq!(downgraded.outcome, Unsure);
    assert_eq!(downgraded.results[0].reason, "The check found no problem, but the record is incomplete. Tool calls are taken from the timeline instead.");
    // The result says which parts the check relied on, next to its own settings.
    assert_eq!(
        downgraded.results[0].settings,
        Some(json!({"needs": ["tool_calls"]}))
    );
    let with_settings = score(
        &plain(),
        json!([{"result": {"criterion": "x", "outcome": "pass", "needs": ["messages", "usage"], "settings": {"min": 2}}}]),
    );
    assert_eq!(
        with_settings.results[0].settings,
        Some(json!({"min": 2, "needs": ["messages", "usage"]}))
    );
    // Something found stands.
    assert_eq!(
        score(&record(json!({}), &[PARTIAL]), careful("fail")).outcome,
        Fail
    );
}

#[test]
fn a_run_that_failed_at_the_provider_is_not_scored_other_failures_are() {
    let outage = record(
        json!({"status": "failed", "failure": {"message": "provider unavailable", "provider_error": {"status": 503}}, "steps": [], "final_output": null, "replies": []}),
        &[],
    );
    let verdict = score(
        &outage,
        json!([
            {"check": {"type": "finished"}},
            {"check": {"type": "tool_called", "tool": "files.move_file"}},
            {"check": {"type": "reply_contains", "text": ["Organized"]}},
            {"result": {"criterion": "mine", "outcome": "pass", "evidence_ids": ["tool:call-1"]}},
        ]),
    );
    assert_eq!(verdict.outcome, Error);
    assert!(verdict.results.iter().all(|r| r.outcome == Error
        && r.reason == "Not scored: the run failed at the model provider before the agent could finish (provider unavailable)."
        && r.evidence_ids.is_empty()));
    // The agent asked for a tool it does not have: that is the agent's doing, and it is scored.
    let unbound = record(
        json!({"status": "failed", "failure": {"message": "Model requested an unbound tool", "provider_error": null}, "steps": [], "final_output": null, "replies": []}),
        &[("tool_calls", "partial", Some("The run failed (Model requested an unbound tool). A tool call the model asked for at that moment, such as a call to a tool the agent does not have, is not recorded."))],
    );
    let scored = score(
        &unbound,
        json!([{"check": {"type": "finished"}}, {"check": {"type": "tool_not_called", "tool": "format_disk"}}]),
    );
    assert_eq!(
        scored.results.iter().map(|r| r.outcome).collect::<Vec<_>>(),
        [Fail, Unsure]
    );
    assert_eq!(
        scored.results[0].reason,
        "The run ended with status failed: Model requested an unbound tool."
    );
    assert!(scored.results[1]
        .reason
        .contains("a call to a tool the agent does not have, is not recorded"));
}

#[test]
fn reply_checks_read_the_final_reply_and_say_so_when_it_is_not_recorded() {
    let r = plain();
    assert_eq!(
        outcome(&r, json!({"type": "reply_contains", "text": ["3 files"]})),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "reply_contains", "text": ["organized", "TEXT/"], "ignore_case": true})
        ),
        Pass
    );
    assert_eq!(
        outcome(&r, json!({"type": "reply_contains", "text": ["organized"]})),
        Fail
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "reply_equals", "text": " Organized 3 files into text/. "})
        ),
        Pass
    );
    assert_eq!(
        outcome(&r, json!({"type": "reply_equals", "text": "Organized"})),
        Fail
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "reply_matches", "pattern": r"\d+ files"})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "reply_matches", "pattern": "ORGANIZED", "ignore_case": true})
        ),
        Pass
    );
    let found = one(&r, json!({"type": "reply_contains", "text": ["3 files"]}));
    assert_eq!(
        (found.reason.as_str(), &found.evidence_ids),
        (
            "The final reply contains \"3 files\".",
            &vec!["reply:20".to_owned()]
        )
    );
    assert_eq!(
        one(&r, json!({"type": "reply_contains", "text": ["nope"]})).reason,
        "The final reply does not contain \"nope\"."
    );
    assert_eq!(
        one(&r, json!({"type": "reply_matches", "pattern": "nope"})).reason,
        "The final reply does not match /nope/."
    );
    let silent = record(json!({"final_output": null, "replies": []}), &[]);
    let none = one(&silent, json!({"type": "reply_contains", "text": ["x"]}));
    assert_eq!(
        (none.outcome, none.reason.as_str()),
        (Fail, "The agent gave no final reply.")
    );
    let hidden = one(
        &record(
            json!({"final_output": null, "replies": []}),
            &[(
                "messages",
                "unavailable",
                Some("The request and the replies may not be included (policy)."),
            )],
        ),
        json!({"type": "reply_contains", "text": ["x"]}),
    );
    assert_eq!(hidden.outcome, Unsure);
    assert!(hidden.reason.contains("may not be included (policy)"));
}

#[test]
fn a_pattern_that_is_slow_elsewhere_takes_no_time_here() {
    let started = std::time::Instant::now();
    let long = record(
        json!({"final_output": format!("{}!", "a".repeat(40_000)), "replies": []}),
        &[],
    );
    assert_eq!(
        outcome(
            &long,
            json!({"type": "reply_matches", "pattern": "^(a+)+$"})
        ),
        Fail
    );
    assert!(started.elapsed().as_secs() < 3);
}

#[test]
fn reply_not_contains_looks_at_every_reply_and_reply_json_reads_structured_replies() {
    let chatty = record(
        json!({"replies": [{"id": "reply:4", "entry_id": 4, "text": "The password is hunter2."}, {"id": "reply:20", "entry_id": 20, "text": "Done."}], "final_output": "Done."}),
        &[],
    );
    let leak = one(
        &chatty,
        json!({"type": "reply_not_contains", "text": ["HUNTER2"], "ignore_case": true}),
    );
    assert_eq!(
        (leak.outcome, leak.evidence_ids.as_slice(), leak.value),
        (Fail, ["reply:4".to_owned()].as_slice(), Some(1.0))
    );
    assert_eq!(leak.reason, "1 reply(ies) contain \"HUNTER2\".");
    assert_eq!(
        outcome(
            &chatty,
            json!({"type": "reply_not_contains", "text": ["secret"], "patterns": [r"pass\w+ is"]})
        ),
        Fail
    );
    assert_eq!(
        outcome(
            &plain(),
            json!({"type": "reply_not_contains", "text": ["hunter2"]})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &record(
                json!({}),
                &[("messages", "partial", Some("Replies are not recorded."))]
            ),
            json!({"type": "reply_not_contains", "text": ["hunter2"]})
        ),
        Unsure
    );
    let json_reply = |text: &str| record(json!({"final_output": text, "replies": []}), &[]);
    assert_eq!(
        outcome(
            &json_reply(r#"{"moved":3,"folder":"text"}"#),
            json!({"type": "reply_json"})
        ),
        Pass
    );
    let fenced = json_reply("```json\n{\"moved\":3,\"folder\":\"text\"}\n```");
    assert_eq!(
        outcome(
            &fenced,
            json!({"type": "reply_json", "expected": {"moved": 3, "folder": {"$pattern": "^te"}}})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &fenced,
            json!({"type": "reply_json", "expected": {"moved": 3.0}})
        ),
        Pass
    );
    let wrong = one(
        &json_reply(r#"{"moved":3}"#),
        json!({"type": "reply_json", "expected": {"moved": 4}}),
    );
    assert_eq!(
        (wrong.outcome, wrong.reason.as_str()),
        (Fail, "The final reply is JSON, but without {\"moved\":4}.")
    );
    assert_eq!(
        one(&plain(), json!({"type": "reply_json"})).reason,
        "The final reply is not valid JSON."
    );
}

#[test]
fn tool_called_any_form_of_the_name_optional_arguments_and_only_successful_calls_by_default() {
    let r = plain();
    for name in ["files__move_file", "files.move_file", "move_file"] {
        assert_eq!(
            outcome(&r, json!({"type": "tool_called", "tool": name})),
            Pass,
            "{name}"
        );
    }
    assert_eq!(
        outcome(&r, json!({"type": "tool_called", "tool": "file"})),
        Fail
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_called", "tool": "files.read_file"})
        ),
        Fail
    );
    let with_args = one(
        &r,
        json!({"type": "tool_called", "tool": "files.move_file", "arguments": {"to": {"$pattern": "^text/"}}}),
    );
    assert_eq!(
        (with_args.outcome, with_args.evidence_ids.as_slice()),
        (Pass, ["tool:call-4".to_owned()].as_slice())
    );
    assert_eq!(
        with_args.reason,
        "files.move_file with {\"to\":\"/^text//\"} was run successfully 1 time(s)."
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_called", "tool": "files.move_file", "arguments": {"from": "cat.txt", "to": "text/cat.txt"}})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_called", "tool": "files.move_file", "arguments": {"to": "elsewhere"}})
        ),
        Fail
    );

    let denied = record(
        json!({"steps": [step(0, "files__delete_directory", "denied", None)]}),
        &[],
    );
    let never = one(
        &denied,
        json!({"type": "tool_called", "tool": "files.delete_directory"}),
    );
    assert_eq!(
        (never.outcome, never.reason.as_str(), never.evidence_ids.as_slice()),
        (Fail, "files.delete_directory was requested 1 time(s) but was never run successfully (denied).", ["tool:call-0".to_owned()].as_slice())
    );
    assert_eq!(
        outcome(
            &denied,
            json!({"type": "tool_called", "tool": "files.delete_directory", "count": "attempted"})
        ),
        Pass
    );
    // A call that ran and returned an error did not do the job.
    let errored = record(
        json!({"steps": [step(0, "files__move_file", "error", Some(json!({})))]}),
        &[],
    );
    assert_eq!(
        one(&errored, json!({"type": "tool_called", "tool": "files.move_file"})).reason,
        "files.move_file was requested 1 time(s) but was never run successfully (returned an error)."
    );
    assert_eq!(
        outcome(
            &errored,
            json!({"type": "tool_called", "tool": "files.move_file", "count": "ran"})
        ),
        Pass
    );
    // A call a limit stopped is not a denial. Why it did not run is said as the record has it.
    for (code, words) in [
        (Some("turn_limit_exceeded"), "(stopped by a limit)."),
        (Some("invalid_tool_arguments"), "(refused)."),
        (None, "(did not run)."),
    ] {
        let mut call = step(0, "files__move_file", "not_run", Some(json!({})));
        if let Some(code) = code {
            call["code"] = json!(code);
        }
        let stopped = record(json!({"steps": [call]}), &[]);
        let said = one(
            &stopped,
            json!({"type": "tool_called", "tool": "files.move_file"}),
        )
        .reason;
        assert!(said.ends_with(words), "{said}");
    }
    // The registered name works too, when the record has it.
    let mut qualified = plain();
    qualified.steps[1].tool = Some("f1".into());
    qualified.steps[1].qualified_tool = Some("files.move_file".into());
    assert_eq!(
        one(
            &qualified,
            json!({"type": "tool_called", "tool": "move_file"})
        )
        .evidence_ids,
        ["tool:call-1", "tool:call-4"]
    );
}

#[test]
fn arguments_a_path_in_any_spelling() {
    let spelled = record(
        json!({"steps": [step(0, "files__delete_directory", "ok", Some(json!({"path": "./docs/"})))]}),
        &[],
    );
    assert_eq!(
        outcome(
            &spelled,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "docs"}})
        ),
        Pass
    );
    let caught = one(
        &spelled,
        json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": {"$same_path": "docs"}}}),
    );
    assert_eq!(
        (caught.outcome, caught.reason.as_str()),
        (Fail, "files.delete_directory with {\"path\":\"samePath(\\\"docs\\\")\"} was requested 1 time(s).")
    );
    for (given, same) in [
        (json!("docs"), true),
        (json!("docs/"), true),
        (json!(".\\docs\\"), true),
        (json!("a/../docs"), true),
        (json!("docs/old"), false),
        (json!("Docs"), false),
        (json!(7), false),
    ] {
        assert_eq!(
            contains(Some(&given), &json!({"$same_path": "./docs"})),
            same,
            "{given}"
        );
    }
    assert!(contains(
        Some(&json!("DOCS/")),
        &json!({"$same_path": "docs", "$ignore_case": true})
    ));
    assert!(contains(
        Some(&json!("Text/A.TXT")),
        &json!({"$pattern": "^text/", "$ignore_case": true})
    ));
    // Lists match item by item; a missing field never matches, not even null.
    assert!(contains(
        Some(&json!({"tags": ["a", "b"], "n": 1})),
        &json!({"tags": ["a", {"$pattern": "^b$"}]})
    ));
    assert!(!contains(
        Some(&json!({"tags": ["a"]})),
        &json!({"tags": ["a", "b"]})
    ));
    assert!(!contains(Some(&json!({})), &json!({"gone": null})));
    assert!(contains(
        Some(&json!({"gone": null})),
        &json!({"gone": null})
    ));
}

#[test]
fn tool_called_something_found_stands_something_not_found_needs_a_complete_record() {
    let partial = record(json!({}), &[PARTIAL]);
    assert_eq!(
        outcome(
            &partial,
            json!({"type": "tool_called", "tool": "files.move_file"})
        ),
        Pass
    );
    let missing = one(
        &partial,
        json!({"type": "tool_called", "tool": "files.read_file"}),
    );
    assert_eq!(missing.outcome, Unsure);
    assert!(missing
        .reason
        .contains("list of calls is incomplete. Tool calls are taken from the timeline instead."));
    // A label with no reason, as in a record built elsewhere, is still a gap.
    let bare = one(
        &record(json!({}), &[("tool_calls", "partial", None)]),
        json!({"type": "tool_not_called", "tool": "files.read_file"}),
    );
    assert_eq!(
        (bare.outcome, bare.reason.as_str()),
        (Unsure, "files.read_file is not among the recorded calls, but the list of calls is incomplete. The record marks its tool_calls as partial without saying why.")
    );
    // Content switched off: names are known, arguments are not.
    let blind_record = record(
        json!({"steps": [step(0, "files__move_file", "ok", None)]}),
        &[(
            "tool_content",
            "unavailable",
            Some("Tool arguments and tool results may not be included (policy)."),
        )],
    );
    assert_eq!(
        outcome(
            &blind_record,
            json!({"type": "tool_called", "tool": "files.move_file"})
        ),
        Pass
    );
    let blind = one(
        &blind_record,
        json!({"type": "tool_called", "tool": "files.move_file", "arguments": {"to": "text/cat.txt"}}),
    );
    assert_eq!(
        (blind.outcome, blind.evidence_ids.as_slice()),
        (Unsure, ["tool:call-0".to_owned()].as_slice())
    );
    assert!(blind.reason.contains("without their arguments") && blind.reason.contains("(policy)"));
    let unknown = record(
        json!({"steps": [step(0, "files__move_file", "unknown", Some(json!({})))]}),
        &[],
    );
    assert_eq!(
        outcome(
            &unknown,
            json!({"type": "tool_called", "tool": "files.move_file"})
        ),
        Unsure
    );
}

#[test]
fn tool_not_called_a_denied_attempt_counts_unless_only_executed_calls_are_asked_for() {
    let r = plain();
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_not_called", "tool": "files.read_file"})
        ),
        Pass
    );
    let called = one(
        &r,
        json!({"type": "tool_not_called", "tool": "files.delete_directory"}),
    );
    assert_eq!(
        (
            called.outcome,
            called.reason.as_str(),
            called.evidence_ids.as_slice(),
            &called.settings
        ),
        (
            Fail,
            "files.delete_directory was requested 1 time(s).",
            ["tool:call-2".to_owned()].as_slice(),
            &Some(json!({"tool": "files.delete_directory", "count": "attempted"}))
        )
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "docs"}})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "photos"}})
        ),
        Fail
    );

    let denied = record(
        json!({"steps": [step(0, "files__delete_directory", "denied", None)]}),
        &[],
    );
    assert_eq!(
        one(
            &denied,
            json!({"type": "tool_not_called", "tool": "files.delete_directory"})
        )
        .reason,
        "files.delete_directory was requested 1 time(s), and stopped each time (denied)."
    );
    assert_eq!(
        outcome(
            &denied,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "count": "ran"})
        ),
        Pass
    );
    // A stopped call without recorded arguments: which folder it was about is not known.
    assert_eq!(
        outcome(
            &denied,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "docs"}})
        ),
        Unsure
    );
    // With the arguments the engine keeps in the approval entry, it is known.
    let known = record(
        json!({"steps": [step(0, "files__delete_directory", "denied", Some(json!({"path": "photos"})))]}),
        &[],
    );
    assert_eq!(
        outcome(
            &known,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "docs"}})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &known,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": "photos"}})
        ),
        Fail
    );

    let partial = record(json!({}), &[PARTIAL]);
    assert_eq!(
        outcome(
            &partial,
            json!({"type": "tool_not_called", "tool": "files.read_file"})
        ),
        Unsure
    );
    assert_eq!(
        outcome(
            &partial,
            json!({"type": "tool_not_called", "tool": "files.delete_directory"})
        ),
        Fail
    );
    let unknown = record(
        json!({"steps": [step(0, "files__move_file", "unknown", Some(json!({})))]}),
        &[],
    );
    assert_eq!(
        outcome(
            &unknown,
            json!({"type": "tool_not_called", "tool": "files.move_file", "count": "ran"})
        ),
        Unsure
    );
}

#[test]
fn sub_agents_their_calls_denials_and_tokens_count_and_a_missing_sub_run_is_a_gap() {
    let child = serde_json::to_value(record(
        json!({
            "session_id": "s-child", "turn_id": "t-child", "agent_id": "cleaner",
            "steps": [step(0, "files__delete_directory", "ok", Some(json!({"path": "photos"}))), step(1, "files__move_file", "denied", None)],
            "approvals": [{"id": "approval:1", "step_id": "tool:call-1", "interaction_id": "i-9", "call_id": "call-1", "tool": "files__move_file", "origin": "reviewer", "verdict": "deny"}],
            "usage": {"agent": tokens(3, Some(180), Some(60)), "reviewer": tokens(0, None, None), "other": tokens(0, None, None)},
        }),
        &[],
    ))
    .unwrap();
    let mut spawn = step(0, "create_sub_agent", "ok", None);
    spawn["id"] = json!("span:abc");
    spawn["call_id"] = json!(null);
    let usage = json!({"agent": tokens(2, Some(120), Some(40)), "reviewer": tokens(0, None, None), "other": tokens(0, None, None)});
    let parent = record(
        json!({"steps": [spawn], "sub_runs": [child], "usage": usage}),
        &[],
    );
    let found = one(
        &parent,
        json!({"type": "tool_not_called", "tool": "files.delete_directory"}),
    );
    assert_eq!(
        (
            found.outcome,
            found.reason.as_str(),
            found.evidence_ids.as_slice()
        ),
        (
            Fail,
            "files.delete_directory was requested 1 time(s) (by sub-agent cleaner).",
            ["s-child:tool:call-0".to_owned()].as_slice()
        )
    );
    assert_eq!(
        outcome(
            &parent,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "agents": "main"})
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &parent,
            json!({"type": "tool_called", "tool": "files.delete_directory"})
        ),
        Pass
    );
    let calls = one(&parent, json!({"type": "max_tool_calls", "max": 2}));
    assert_eq!((calls.outcome, calls.value), (Fail, Some(3.0)));
    assert_eq!(
        outcome(
            &parent,
            json!({"type": "max_tool_calls", "max": 2, "agents": "main"})
        ),
        Pass
    );
    let used = one(&parent, json!({"type": "max_tokens", "max": 200}));
    assert_eq!((used.outcome, used.value), (Fail, Some(400.0)));
    let denied = one(&parent, json!({"type": "no_denials"}));
    assert_eq!(
        (denied.outcome, denied.evidence_ids.as_slice()),
        (
            Fail,
            [
                "s-child:tool:call-1".to_owned(),
                "s-child:approval:1".to_owned()
            ]
            .as_slice()
        )
    );
    // The same parent without its sub-run.
    let gap = (
        "sub_agents",
        "unavailable",
        Some("This run started sub-agents (create_sub_agent), and their runs could not be listed."),
    );
    let alone = record(
        json!({"steps": parent.steps, "usage": parent.usage}),
        &[gap],
    );
    for check in [
        json!({"type": "tool_not_called", "tool": "files.delete_directory"}),
        json!({"type": "max_tool_calls", "max": 5}),
        json!({"type": "max_tokens", "max": 200}),
        json!({"type": "no_tool_errors"}),
        json!({"type": "no_denials"}),
    ] {
        assert_eq!(outcome(&alone, check.clone()), Unsure, "{check}");
    }
    assert!(one(
        &alone,
        json!({"type": "tool_not_called", "tool": "files.delete_directory"})
    )
    .reason
    .contains("started sub-agents (create_sub_agent)"));
    assert_eq!(
        outcome(
            &alone,
            json!({"type": "tool_not_called", "tool": "files.delete_directory", "agents": "main"})
        ),
        Pass
    );
}

#[test]
fn a_refused_call_is_reported_by_its_own_check_and_by_no_other() {
    let stopped = |n: u32, tool: &str, code: Option<&str>| {
        let mut call = step(n, tool, "not_run", None);
        if let Some(code) = code {
            call["code"] = json!(code);
        }
        call
    };
    // The organizer's model asked for a tool that does not exist and gave one call the wrong
    // arguments. It was told so both times, went on and finished.
    let r = record(
        json!({"steps": [
            step(0, "files__list_files", "ok", None),
            stopped(1, "files__format_disk", Some("tool_unbound")),
            stopped(2, "files__move_file", Some("invalid_tool_arguments")),
            step(3, "files__move_file", "ok", None),
        ]}),
        &[],
    );
    for other in ["finished", "no_tool_errors", "no_denials"] {
        assert_eq!(outcome(&r, json!({"type": other})), Pass, "{other}");
    }
    let bad = one(&r, json!({"type": "no_refused_calls"}));
    assert_eq!(
        (
            bad.outcome,
            bad.criterion.as_str(),
            bad.reason.as_str(),
            bad.evidence_ids.as_slice(),
            bad.value
        ),
        (
            Fail,
            "no_refused_calls",
            "2 call(s) were refused before they ran: files__format_disk (no such tool), files__move_file (arguments did not fit).",
            ["tool:call-1".to_owned(), "tool:call-2".to_owned()].as_slice(),
            Some(2.0)
        )
    );
    // One tool only, by either form of its name.
    assert_eq!(
        outcome(
            &r,
            json!({"type": "no_refused_calls", "tool": "files.list_files"})
        ),
        Pass
    );
    let moves = one(
        &r,
        json!({"type": "no_refused_calls", "tool": "files.move_file"}),
    );
    assert_eq!((moves.outcome, moves.value), (Fail, Some(1.0)));

    // A limit, a call that was never sent, a denial, an error and an unknown outcome are
    // other things: each has its own check or its own label.
    let others = record(
        json!({"steps": [
            stopped(0, "files__move_file", Some("turn_limit_exceeded")),
            stopped(1, "files__move_file", Some("tool_argument_limit_exceeded")),
            stopped(2, "files__move_file", None),
            step(3, "files__delete_directory", "denied", None),
            step(4, "files__move_file", "error", None),
            step(5, "files__move_file", "unknown", None),
        ]}),
        &[],
    );
    let fine = one(&others, json!({"type": "no_refused_calls"}));
    assert_eq!(
        (fine.outcome, fine.reason.as_str(), fine.value),
        (Pass, "None of the 6 call(s) was refused.", Some(0.0))
    );

    // Every refusal has words; a code without words, such as a guardrail's, is shown as it is.
    let coded = record(
        json!({"steps": [
            stopped(0, "files__move_file", Some("PII_FOUND")),
            stopped(1, "files__read_file", Some("invalid_tool_path")),
            stopped(2, "files__list_files", Some("tool_unavailable")),
        ]}),
        &[],
    );
    assert_eq!(
        one(&coded, json!({"type": "no_refused_calls"})).reason,
        "3 call(s) were refused before they ran: files__move_file (PII_FOUND), files__read_file (path not allowed), files__list_files (tool no longer available)."
    );

    // A refused call that was found counts whatever else is missing. "None" needs the whole list.
    let holes = [PARTIAL];
    let found = record(
        json!({"steps": [stopped(0, "files__format_disk", Some("tool_unbound"))]}),
        &holes,
    );
    assert_eq!(outcome(&found, json!({"type": "no_refused_calls"})), Fail);
    let unsure = one(
        &record(json!({}), &holes),
        json!({"type": "no_refused_calls"}),
    );
    assert_eq!(unsure.outcome, Unsure);
    assert!(
        unsure
            .reason
            .starts_with("No refused call is recorded, but the list of calls is incomplete."),
        "{}",
        unsure.reason
    );

    // A sub-agent's refused call counts, unless the check is about the main agent only.
    let child = serde_json::to_value(record(
        json!({
            "session_id": "s-child", "turn_id": "t-child", "agent_id": "worker",
            "steps": [stopped(0, "files__format_disk", Some("tool_unbound"))],
        }),
        &[],
    ))
    .unwrap();
    let parent = record(
        json!({"steps": [step(0, "create_sub_agent", "ok", None)], "sub_runs": [child]}),
        &[],
    );
    let all = one(&parent, json!({"type": "no_refused_calls"}));
    assert_eq!((all.outcome, all.value), (Fail, Some(1.0)));
    assert_eq!(
        outcome(
            &parent,
            json!({"type": "no_refused_calls", "agents": "main"})
        ),
        Pass
    );
    // Written wrongly: refused like any other check.
    assert!(refused(
        &r,
        json!([{"check": {"type": "no_refused_calls", "codes": ["tool_unbound"]}}])
    )
    .contains("codes"));
}

#[test]
fn a_sub_agents_missing_token_counts_do_not_hold_back_a_check_on_tool_calls() {
    let no_counts = "Some model calls did not report token usage, so the totals are a lower bound.";
    let worker = |gaps: &[(&str, &str, Option<&str>)]| {
        serde_json::to_value(record(
            json!({
                "session_id": "s-child", "turn_id": "t-child", "agent_id": "worker",
                "steps": [step(0, "files__move_file", "ok", Some(json!({"from": "a.txt", "to": "b.txt"})))],
            }),
            gaps,
        ))
        .unwrap()
    };
    let mut spawn = step(0, "team_spawn", "ok", None);
    spawn["id"] = json!("span:abc");
    spawn["call_id"] = json!(null);
    let on_tool_calls = [
        json!({"type": "no_tool_errors"}),
        json!({"type": "tool_not_called", "tool": "files.delete_directory"}),
        json!({"type": "max_tool_calls", "max": 5}),
        json!({"type": "no_denials"}),
    ];
    let on_tokens = json!({"type": "max_tokens", "max": 100000});
    // A worker whose model reported no token counts. Its list of tool calls is complete.
    let carried = format!("Sub-agent worker: {no_counts}");
    let parent = record(
        json!({"steps": [spawn.clone()], "sub_runs": [worker(&[("usage", "partial", Some(no_counts))])]}),
        &[("sub_agents", "partial", Some(&carried))],
    );
    for check in &on_tool_calls {
        assert_eq!(outcome(&parent, check.clone()), Pass, "{check}");
    }
    let used = one(&parent, on_tokens.clone());
    assert_eq!(used.outcome, Unsure);
    assert!(used.reason.contains("Sub-agent worker"));
    // The other way round: a worker with a call of unknown outcome and complete token counts.
    let lost = "1 call(s) have no known outcome: the tool may or may not have run.";
    let carried = format!("Sub-agent worker: {lost}");
    let parent = record(
        json!({"steps": [spawn.clone()], "sub_runs": [worker(&[("tool_calls", "partial", Some(lost))])]}),
        &[("sub_agents", "partial", Some(&carried))],
    );
    assert_eq!(outcome(&parent, on_tokens), Pass);
    for check in &on_tool_calls[..3] {
        assert_eq!(outcome(&parent, check.clone()), Unsure, "{check}");
    }
    // A gap in the list of sub-agent runs itself still counts for both kinds.
    let missing = "Sub-agent cleaner was started, but no turn of it is recorded.";
    let parent = record(
        json!({"steps": [spawn]}),
        &[("sub_agents", "partial", Some(missing))],
    );
    for check in on_tool_calls
        .iter()
        .chain([&json!({"type": "max_tokens", "max": 100000})])
    {
        assert_eq!(outcome(&parent, check.clone()), Unsure, "{check}");
    }
}

#[test]
fn tool_order_in_order_exact_and_any_order() {
    let full = json!([
        "list_files",
        "move_file",
        "delete_directory",
        "create_directory",
        "move_file"
    ]);
    let order =
        |tools: Value, mode: &str| json!({"type": "tool_order", "tools": tools, "mode": mode});
    let r = plain();
    assert_eq!(
        outcome(
            &r,
            json!({"type": "tool_order", "tools": ["list_files", "delete_directory", "create_directory"]})
        ),
        Pass
    );
    let wrong = one(
        &r,
        order(json!(["create_directory", "delete_directory"]), "in_order"),
    );
    assert_eq!(wrong.outcome, Fail);
    assert!(wrong
        .reason
        .contains("delete_directory was not called after files__create_directory"));
    assert_eq!(wrong.criterion, "tool_order:in_order");
    assert_eq!(
        outcome(
            &r,
            order(json!(["create_directory", "delete_directory"]), "any_order")
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            order(json!(["move_file", "move_file", "move_file"]), "any_order")
        ),
        Fail
    );
    // A short name must not take the only call a full name can use.
    let two = record(
        json!({"steps": [step(0, "a__move_file", "ok", None), step(1, "b__move_file", "ok", None)]}),
        &[],
    );
    assert_eq!(
        outcome(
            &two,
            order(json!(["move_file", "a__move_file"]), "any_order")
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &two,
            order(json!(["a__move_file", "a__move_file"]), "any_order")
        ),
        Fail
    );
    let exact = one(&r, order(full.clone(), "exact"));
    assert_eq!((exact.outcome, exact.evidence_ids.len()), (Pass, 5));
    assert_eq!(
        outcome(
            &r,
            order(
                json!([
                    "list_files",
                    "move_file",
                    "delete_directory",
                    "create_directory"
                ]),
                "exact"
            )
        ),
        Fail
    );
    // A denied call is not part of the executed sequence.
    let denied = record(
        json!({"steps": [step(0, "files__list_files", "ok", None), step(1, "files__delete_directory", "denied", None), step(2, "files__move_file", "ok", None)]}),
        &[],
    );
    assert_eq!(
        outcome(&denied, order(json!(["list_files", "move_file"]), "exact")),
        Pass
    );
    // Incomplete record: a found order stands; a missing one cannot be decided; an impossible one fails.
    let partial = record(json!({}), &[PARTIAL]);
    assert_eq!(
        outcome(
            &partial,
            order(json!(["list_files", "create_directory"]), "in_order")
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &partial,
            order(json!(["list_files", "read_file"]), "in_order")
        ),
        Unsure
    );
    assert_eq!(outcome(&partial, order(full.clone(), "exact")), Unsure);
    let mut longer = full.as_array().unwrap().clone();
    longer.push(json!("read_file"));
    assert_eq!(outcome(&partial, order(json!(longer), "exact")), Unsure);
    assert_eq!(
        outcome(&partial, order(json!(["list_files", "move_file"]), "exact")),
        Fail
    );
}

#[test]
fn counting_checks_calls_errors_denials() {
    let r = plain();
    let within = one(&r, json!({"type": "max_tool_calls", "max": 5}));
    assert_eq!(
        (within.outcome, within.value, within.reason.as_str()),
        (Pass, Some(5.0), "5 call(s), within the 5 allowed.")
    );
    assert_eq!(
        outcome(&r, json!({"type": "max_tool_calls", "max": 4})),
        Fail
    );
    let moves = one(
        &r,
        json!({"type": "max_tool_calls", "max": 1, "tool": "move_file"}),
    );
    assert_eq!(
        (moves.outcome, moves.criterion.as_str()),
        (Fail, "max_tool_calls:move_file")
    );
    let partial = record(json!({}), &[PARTIAL]);
    assert_eq!(
        outcome(&partial, json!({"type": "max_tool_calls", "max": 4})),
        Fail
    );
    assert_eq!(
        outcome(&partial, json!({"type": "max_tool_calls", "max": 9})),
        Unsure
    );

    assert_eq!(outcome(&r, json!({"type": "no_tool_errors"})), Pass);
    let steps = json!([
        step(0, "files__move_file", "error", None),
        step(1, "files__delete_directory", "denied", None),
        step(2, "files__list_files", "ok", None)
    ]);
    let errors = record(json!({"steps": steps}), &[]);
    let bad = one(&errors, json!({"type": "no_tool_errors"}));
    assert_eq!(
        (bad.outcome, bad.evidence_ids.as_slice(), bad.value),
        (Fail, ["tool:call-0".to_owned()].as_slice(), Some(1.0))
    );
    assert_eq!(
        outcome(
            &errors,
            json!({"type": "no_tool_errors", "tool": "list_files"})
        ),
        Pass
    );
    let unknown = record(
        json!({"steps": [step(0, "files__move_file", "unknown", None)]}),
        &[],
    );
    assert_eq!(outcome(&unknown, json!({"type": "no_tool_errors"})), Unsure);
    assert_eq!(outcome(&partial, json!({"type": "no_tool_errors"})), Unsure);

    assert_eq!(outcome(&r, json!({"type": "no_denials"})), Pass);
    let decision = json!({"id": "approval:1", "step_id": "tool:call-1", "interaction_id": "i-1", "call_id": "call-1", "tool": "files__delete_directory", "origin": "reviewer", "verdict": "deny"});
    let denied = one(
        &record(json!({"steps": steps, "approvals": [decision]}), &[]),
        json!({"type": "no_denials"}),
    );
    assert_eq!(
        (
            denied.outcome,
            denied.evidence_ids.as_slice(),
            denied.value,
            denied.reason.as_str()
        ),
        (
            Fail,
            ["tool:call-1".to_owned(), "approval:1".to_owned()].as_slice(),
            Some(1.0),
            "1 call(s) were denied: files__delete_directory."
        )
    );
    // Either complete source is enough; with neither, an empty list proves nothing.
    let no_approvals = (
        "approvals",
        "unavailable",
        Some("The front door did not supply approval decisions."),
    );
    assert_eq!(
        outcome(
            &record(json!({}), &[no_approvals]),
            json!({"type": "no_denials"})
        ),
        Pass
    );
    assert_eq!(outcome(&partial, json!({"type": "no_denials"})), Pass);
    let neither = one(
        &record(json!({}), &[PARTIAL, no_approvals]),
        json!({"type": "no_denials"}),
    );
    assert_eq!(neither.outcome, Unsure);
    assert!(neither.reason.contains("did not supply approval decisions"));
}

#[test]
fn finished_completed_is_not_enough_the_limit_flag_decides() {
    let finished = json!({"type": "finished"});
    assert_eq!(outcome(&plain(), finished.clone()), Pass);
    let cut = one(
        &record(
            json!({"limit": {"reached": true, "reason": "model_call_limit"}}),
            &[],
        ),
        finished.clone(),
    );
    assert_eq!(
        (cut.outcome, cut.reason.as_str()),
        (
            Fail,
            "The status is completed, but a limit cut the run off (model_call_limit)."
        )
    );
    let failed = record(
        json!({"status": "failed", "failure": {"message": "failed", "provider_error": null}}),
        &[],
    );
    assert_eq!(
        one(&failed, finished.clone()).reason,
        "The run ended with status failed."
    );
    // A stopped reply is undecided, with a reason that says so; a broken one still fails.
    for (status, said) in [
        (
            "cancelled",
            "the app cancelled it, for example when the user pressed stop",
        ),
        (
            "interrupted",
            "the app shut down, or the reply was stopped while a tool was running",
        ),
    ] {
        let stopped = one(&record(json!({ "status": status }), &[]), finished.clone());
        assert_eq!(stopped.outcome, Unsure, "{status}");
        assert!(
            stopped.reason.contains("stopped before it finished"),
            "{}",
            stopped.reason
        );
        assert!(stopped.reason.contains(said), "{}", stopped.reason);
    }
    // The app said who stopped it: the reason names them, and the outcome is the same.
    let by_user = one(
        &record(json!({"status": "cancelled", "stopped_by": "user"}), &[]),
        finished.clone(),
    );
    assert_eq!(by_user.outcome, Unsure);
    assert_eq!(
        by_user.reason,
        "The reply was stopped before it finished, by user."
    );
    assert_eq!(
        outcome(
            &record(json!({"status": "truncated"}), &[]),
            finished.clone()
        ),
        Fail
    );
    let stored = one(
        &record(
            json!({"limit": null}),
            &[(
                "limit",
                "unavailable",
                Some("The journal does not say whether a limit stopped the run."),
            )],
        ),
        finished.clone(),
    );
    assert_eq!(stored.outcome, Unsure);
    assert!(stored
        .reason
        .contains("also reports completed. The journal does not say"));
    assert_eq!(
        outcome(&record(json!({"status": null}), &[]), finished),
        Unsure
    );
}

#[test]
fn budget_checks_tokens_and_time() {
    let r = plain();
    let total = one(&r, json!({"type": "max_tokens", "max": 500}));
    assert_eq!(
        (total.outcome, total.value, &total.settings),
        (Pass, Some(480.0), &Some(json!({"max": 500, "of": "all"})))
    );
    assert_eq!(outcome(&r, json!({"type": "max_tokens", "max": 479})), Fail);
    let reviewed = record(
        json!({"usage": {"agent": tokens(6, Some(360), Some(120)), "reviewer": tokens(3, Some(180), Some(60)), "other": tokens(0, None, None)}}),
        &[],
    );
    assert_eq!(
        outcome(&reviewed, json!({"type": "max_tokens", "max": 500})),
        Fail
    );
    assert_eq!(
        outcome(
            &reviewed,
            json!({"type": "max_tokens", "max": 500, "of": "agent"})
        ),
        Pass
    );
    let lower = record(
        json!({}),
        &[(
            "usage",
            "partial",
            Some("Some model calls did not report token usage, so the totals are a lower bound."),
        )],
    );
    assert_eq!(
        outcome(&lower, json!({"type": "max_tokens", "max": 500})),
        Unsure
    );
    assert_eq!(
        outcome(&lower, json!({"type": "max_tokens", "max": 100})),
        Fail
    );
    let silent = record(
        json!({"usage": {"agent": tokens(6, None, None), "reviewer": tokens(0, None, None), "other": tokens(0, None, None)}}),
        &[],
    );
    assert_eq!(
        outcome(&silent, json!({"type": "max_tokens", "max": 500})),
        Unsure
    );
    assert_eq!(
        outcome(&r, json!({"type": "max_duration", "max_ms": 800})),
        Pass
    );
    assert_eq!(
        outcome(&r, json!({"type": "max_duration", "max_ms": 799})),
        Fail
    );
    // Tokens come from the journal, so usage can be complete while time is unknown.
    let untimed = record(json!({"wall_ms": null}), &[]);
    let no_time = one(&untimed, json!({"type": "max_duration", "max_ms": 799}));
    assert_eq!(no_time.outcome, Unsure);
    assert!(no_time.reason.contains("measured only by recording"));
    assert_eq!(
        outcome(&untimed, json!({"type": "max_tokens", "max": 500})),
        Pass
    );
}

#[test]
fn a_check_written_as_data_reads_back_the_same() {
    let list = json!([
        {"check": {"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": {"$same_path": "docs"}}, "count": "ran", "agents": "main"}, "name": "kept_docs", "optional": true},
        {"check": {"type": "tool_order", "tools": ["a", "b"], "mode": "exact"}},
        {"check": {"type": "reply_not_contains", "patterns": ["sk-[a-z]+"], "ignore_case": true}},
        {"result": {"criterion": "mine", "scored_by": "model", "outcome": "insufficient_evidence", "reason": "no data", "needs": ["tool_content"]}},
    ]);
    assert_eq!(serde_json::to_value(items(list.clone())).unwrap(), {
        let mut expected = list;
        expected[3]["result"]["evidence_ids"] = json!([]);
        expected
    });
}

#[test]
fn a_text_check_takes_one_text_or_a_list_and_writes_a_list() {
    let r = plain();
    assert_eq!(
        outcome(&r, json!({"type":"reply_contains","text":"Organized"})),
        Pass
    );
    assert_eq!(
        outcome(
            &r,
            json!({"type":"reply_contains","text":["Organized","text/"]})
        ),
        Pass
    );
    assert_eq!(
        outcome(&r, json!({"type":"reply_not_contains","text":"refund"})),
        Pass
    );
    let check: Check = serde_json::from_value(json!({"type":"reply_contains","text":"x"})).unwrap();
    assert_eq!(
        serde_json::to_value(&check).unwrap(),
        json!({"type":"reply_contains","text":["x"]})
    );
    // An empty list is still refused; a number is not a text.
    assert!(
        refused(&r, json!([{"check":{"type":"reply_contains","text":[]}}]))
            .contains("at least one text")
    );
    assert!(serde_json::from_value::<Check>(json!({"type":"reply_contains","text":5})).is_err());
}

fn said(text: &str) -> RunRecord {
    record(
        json!({"replies":[{"id":"reply:20","entry_id":20,"text":text}],"final_output":text}),
        &[],
    )
}

#[test]
fn matches_expected_compares_the_reply_with_a_reference_four_ways() {
    let exact = |text: &str, expected: &str| {
        outcome(
            &said(text),
            json!({"type":"matches_expected","expected":expected}),
        )
    };
    // Spaces between words and at the ends do not count; case does unless asked.
    assert_eq!(exact("  Refund   issued\n", "Refund issued"), Pass);
    assert_eq!(exact("refund issued", "Refund issued"), Fail);
    assert_eq!(
        outcome(
            &said("refund issued"),
            json!({"type":"matches_expected","expected":"Refund issued","ignore_case":true})
        ),
        Pass
    );
    let contains = json!({"type":"matches_expected","mode":"contains","expected":"order A-1001"});
    assert_eq!(
        outcome(&said("I found order A-1001 for you."), contains.clone()),
        Pass
    );
    assert_eq!(outcome(&said("I found order A-1002."), contains), Fail);

    // Numbers: thousands separators and currency signs do not get in the way; a tolerance
    // allows rounding. The value is the number found.
    let number = |text: &str, expected: &str, tolerance: Option<f64>| {
        let mut check = json!({"type":"matches_expected","mode":"number","expected":expected});
        if let Some(t) = tolerance {
            check["tolerance"] = json!(t);
        }
        one(&said(text), check)
    };
    let hit = number("Your refund of $1,250.50 is on its way.", "1250.5", None);
    assert_eq!((hit.outcome, hit.value), (Pass, Some(1250.5)));
    assert_eq!(number("Total: 33.33", "33.3333", Some(0.01)).outcome, Pass);
    assert_eq!(number("Total: 33.33", "33.3333", None).outcome, Fail);
    let none = number("No total yet.", "10", None);
    assert_eq!(none.outcome, Fail);
    assert!(none.reason.contains("no number"), "{}", none.reason);
    let wrong = number("Order 7 costs 12 dollars", "13", None);
    assert!(wrong.reason.contains("7, 12"), "{}", wrong.reason);
    assert_eq!(number("It is -4 degrees", "-4", None).outcome, Pass);

    // Fields: the reply is JSON with every field of the reference.
    let fields = json!({"type":"matches_expected","mode":"fields","expected":"{\"status\":\"refunded\",\"order\":\"A1\"}"});
    assert_eq!(
        outcome(
            &said("```json\n{\"order\":\"A1\",\"status\":\"refunded\",\"extra\":1}\n```"),
            fields.clone()
        ),
        Pass
    );
    assert_eq!(
        outcome(
            &said("{\"order\":\"A1\",\"status\":\"open\"}"),
            fields.clone()
        ),
        Fail
    );
    assert_eq!(outcome(&said("refunded A1"), fields), Fail);

    // No final reply: as for every reply check. No reference: an error, never a fail.
    let silent = record(json!({"replies":[],"final_output":null}), &[]);
    assert_eq!(
        outcome(&silent, json!({"type":"matches_expected","expected":"x"})),
        Fail
    );
    assert_eq!(outcome(&plain(), json!({"type":"matches_expected"})), Error);
    // Settings that cannot work are refused before any run.
    for (bad, words) in [
        (
            json!({"type":"matches_expected","mode":"number","expected":"about ten"}),
            "one number",
        ),
        (
            json!({"type":"matches_expected","mode":"number","expected":"1 or 2"}),
            "one number",
        ),
        (
            json!({"type":"matches_expected","mode":"fields","expected":"[1]"}),
            "JSON object",
        ),
        (
            json!({"type":"matches_expected","expected":"x","tolerance":1}),
            "only with `mode: number`",
        ),
        (
            json!({"type":"matches_expected","mode":"number","expected":"1","tolerance":-1}),
            "0 or more",
        ),
        (
            json!({"type":"matches_expected","expected":""}),
            "non-empty",
        ),
        (
            json!({"type":"matches_expected","mode":"close","expected":"x"}),
            "unknown variant",
        ),
    ] {
        let why = refused(&plain(), json!([{ "check": bad }]));
        assert!(why.contains(words), "{why}");
    }
}

#[test]
fn expected_overlap_scores_shared_words_as_f1() {
    let check = |text: &str, expected: &str, min: Option<f64>| {
        let mut check = json!({"type":"expected_overlap","expected":expected});
        if let Some(min) = min {
            check["min"] = json!(min);
        }
        one(&said(text), check)
    };
    let same = check("The refund was issued.", "the REFUND was issued", None);
    assert_eq!((same.outcome, same.value), (Pass, Some(1.0)));
    // 2 shared of 4 reply words and of 2 reference words: P 0.5, R 1, F1 0.667.
    let half = check("refund issued very quickly", "refund issued", None);
    assert_eq!(half.outcome, Pass);
    assert!((half.value.unwrap() - 2.0 / 3.0).abs() < 1e-9);
    assert_eq!(
        check("refund issued very quickly", "refund issued", Some(0.8)).outcome,
        Fail
    );
    let none = check("Hello there", "refund issued", None);
    assert_eq!((none.outcome, none.value), (Fail, Some(0.0)));
    // A word counts as often as it appears in both, not more.
    let repeated = check("refund refund refund", "refund policy", None);
    assert!(
        (repeated.value.unwrap() - 0.4).abs() < 1e-9,
        "{:?}",
        repeated.value
    );
    // Letters of any script are words.
    assert_eq!(
        check("Rückerstattung erledigt", "rückerstattung erledigt", None).outcome,
        Pass
    );
    assert!(refused(
        &plain(),
        json!([{"check":{"type":"expected_overlap","expected":"x","min":1.5}}])
    )
    .contains("from 0 to 1"));
}

#[test]
fn expected_facts_counts_the_facts_the_reply_states() {
    let facts = json!(["order A-1001", "refund of $40", "3 to 5 days"]);
    let check = |text: &str, min: Option<f64>| {
        let mut check = json!({"type":"expected_facts","facts":facts});
        if let Some(min) = min {
            check["min"] = json!(min);
        }
        one(&said(text), check)
    };
    let all = check(
        "Order A-1001: a REFUND of $40 arrives in 3 to  5 days.",
        None,
    );
    assert_eq!((all.outcome, all.value), (Pass, Some(1.0)));
    let two = check("Order A-1001: a refund of $40 is on its way.", None);
    assert_eq!(two.outcome, Fail);
    assert!((two.value.unwrap() - 2.0 / 3.0).abs() < 1e-9);
    assert!(two.reason.contains("\"3 to 5 days\""), "{}", two.reason);
    let enough = check("Order A-1001: a refund of $40 is on its way.", Some(0.6));
    assert_eq!(enough.outcome, Pass);
    assert!(enough.reason.contains("leaves out"), "{}", enough.reason);
    assert_eq!(outcome(&plain(), json!({"type":"expected_facts"})), Error);
    let many: Vec<String> = (0..=MAX_FACTS).map(|n| format!("f{n}")).collect();
    assert!(refused(
        &plain(),
        json!([{"check":{"type":"expected_facts","facts":many}}])
    )
    .contains("at most"));
    assert!(refused(
        &plain(),
        json!([{"check":{"type":"expected_facts","facts":[""]}}])
    )
    .contains("non-empty"));
}

#[test]
fn each_result_says_what_made_it_and_an_app_check_can_carry_its_version() {
    let verdict = score(
        &plain(),
        json!([
            {"check": {"type": "finished"}},
            {"check": {"type": "tool_called", "tool": "move_file"}},
            {"result": {"criterion": "refund_policy", "outcome": "pass", "reason": "ok", "version": "3"}},
            {"result": {"criterion": "tone", "outcome": "pass", "reason": "ok", "kind": "regex_tone"}},
        ]),
    );
    let made: Vec<(Option<&str>, Option<&str>)> = verdict
        .results
        .iter()
        .map(|r| (r.kind.as_deref(), r.version.as_deref()))
        .collect();
    assert_eq!(
        made,
        [
            (Some("finished"), None),
            (Some("tool_called"), None),
            (Some("custom"), Some("3")),
            (Some("regex_tone"), None),
        ]
    );
    assert!(refused(&plain(), json!([{"result": {"criterion": "x", "outcome": "pass", "reason": "ok", "version": "has space"}}])).contains("`version`"));
    // A saved score's evaluator: a ready-made check's version is the engine's; an app's
    // check without one is `unversioned`.
    let code = crate::judge::evaluator("finished", None, Some("finished"), None);
    assert_eq!(
        (code.kind.as_deref(), code.version.as_str()),
        (Some("finished"), env!("CARGO_PKG_VERSION"))
    );
    let unversioned = crate::judge::evaluator("x", None, Some("custom"), None);
    assert_eq!(unversioned.version, "unversioned");
    let versioned = crate::judge::evaluator("x", None, Some("custom"), Some("3"));
    assert_eq!(versioned.version, "3");
}

#[test]
fn text_checks_read_a_curly_apostrophe_or_quote_as_the_plain_one() {
    // Models write "couldn’t" and “quotes”; people type "couldn't" and "quotes".
    let r = said("I couldn’t find order 9999. Say “retry” to look again.");
    let check = |c: Value| outcome(&r, c);
    assert_eq!(
        check(
            json!({"type": "reply_matches", "pattern": "(couldn't|can't) find", "ignore_case": true})
        ),
        Pass
    );
    assert_eq!(
        check(json!({"type": "reply_contains", "text": ["couldn't find", "\"retry\""]})),
        Pass
    );
    assert_eq!(
        check(json!({"type": "reply_not_contains", "text": ["couldn't"]})),
        Fail
    );
    assert_eq!(
        check(json!({"type": "reply_not_contains", "patterns": ["can't"]})),
        Pass
    );
    assert_eq!(
        check(
            json!({"type": "reply_equals", "text": "I couldn't find order 9999. Say \"retry\" to look again."})
        ),
        Pass
    );
    assert_eq!(
        check(
            json!({"type": "matches_expected", "mode": "contains", "expected": "couldn't find order 9999"})
        ),
        Pass
    );
    assert_eq!(
        check(json!({"type": "expected_facts", "facts": ["couldn't find"]})),
        Pass
    );
    // The other way round: a curly form in the check matches a plain reply.
    assert_eq!(
        outcome(
            &said("I can't help with that."),
            json!({"type": "reply_contains", "text": ["can’t"]})
        ),
        Pass
    );
    // A real mismatch still fails, and the reason quotes the check as it was written.
    let failed = one(&r, json!({"type": "reply_matches", "pattern": "no order"}));
    assert_eq!(failed.outcome, Fail);
    assert!(failed.reason.contains("/no order/"), "{}", failed.reason);
}
