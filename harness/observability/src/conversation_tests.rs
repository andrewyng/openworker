use super::*;
use crate::judge::Scale;
use crate::run_record::{Outcome, Reply, RunStep, UsageSplit};
use std::collections::BTreeMap;

const MIN: i64 = 60_000;

fn turn(id: &str, start: i64, end: Option<i64>) -> TurnTime {
    TurnTime {
        turn_id: id.into(),
        started_ms: Some(start * MIN),
        ended_ms: end.map(|e| e * MIN),
        running: end.is_none(),
    }
}
fn ids(stretch: &Stretch) -> Vec<&str> {
    stretch.turns.iter().map(String::as_str).collect()
}
fn none() -> BTreeSet<String> {
    BTreeSet::new()
}

#[test]
fn idle_time_cuts_a_session_into_conversations() {
    // Two turns close together, a long pause, then one more turn that ended long ago.
    let turns = [
        turn("a", 0, Some(1)),
        turn("b", 5, Some(6)),
        turn("c", 100, Some(101)),
    ];
    let found = split(&turns, &none(), 30, 50, 200 * MIN);
    assert_eq!(found.len(), 2);
    assert_eq!(ids(&found[0]), ["a", "b"]);
    assert_eq!(found[0].ended_by, Some(EndedBy::Idle));
    assert_eq!(found[0].ended_ms, Some(36 * MIN));
    assert!(found[0].ready);
    assert_eq!(ids(&found[1]), ["c"]);
    assert_eq!(found[1].background, ["a", "b"]);
    assert_eq!(found[1].ended_by, Some(EndedBy::Idle));
    // Ten minutes after the last turn, the last conversation still goes on.
    let found = split(&turns, &none(), 30, 50, 111 * MIN);
    assert_eq!(found[1].ended_by, None);
    assert!(!found[1].ready);
    // The cut is the same every time.
    assert_eq!(
        split(&turns, &none(), 30, 50, 200 * MIN),
        split(&turns, &none(), 30, 50, 200 * MIN)
    );
}

#[test]
fn the_app_and_the_turn_cap_end_conversations() {
    let turns: Vec<TurnTime> = (0..7).map(|n| turn(&format!("t{n}"), n, Some(n))).collect();
    let ends: BTreeSet<String> = ["t1".to_owned()].into();
    let found = split(&turns, &ends, 30, 3, 8 * MIN);
    let cut: Vec<(Vec<&str>, Option<EndedBy>)> =
        found.iter().map(|s| (ids(s), s.ended_by)).collect();
    assert_eq!(
        cut,
        [
            (vec!["t0", "t1"], Some(EndedBy::App)),
            (vec!["t2", "t3", "t4"], Some(EndedBy::TurnCap)),
            (vec!["t5", "t6"], None),
        ]
    );
    assert_eq!(found[2].background, ["t3", "t4"]);
}

#[test]
fn a_running_turn_holds_its_conversation_open_until_it_is_abandoned() {
    let turns = [turn("a", 0, Some(1)), turn("b", 2, None)];
    let found = split(&turns, &none(), 30, 50, 120 * MIN);
    assert_eq!(found[0].ended_by, None);
    // An end the app asked for while the turn runs waits for the turn.
    let ends: BTreeSet<String> = ["b".to_owned()].into();
    let found = split(&turns, &ends, 30, 50, 120 * MIN);
    assert_eq!(found[0].ended_by, Some(EndedBy::App));
    assert!(!found[0].ready);
    // A day later the turn counts as abandoned, and idle time ends the conversation.
    let found = split(&turns, &none(), 30, 50, 2 * MIN + ABANDONED_MS + 31 * MIN);
    assert_eq!(found[0].ended_by, Some(EndedBy::Idle));
    assert!(found[0].ready);
}

#[test]
fn turns_without_times_are_never_cut_by_idle_time() {
    let old = TurnTime {
        turn_id: "old".into(),
        started_ms: None,
        ended_ms: None,
        running: false,
    };
    let found = split(
        &[old.clone(), turn("new", 1000, Some(1001))],
        &none(),
        30,
        50,
        1002 * MIN,
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].turns.len(), 2);
}

fn record(n: usize, input: &str, reply: &str, tool: &str) -> RunRecord {
    let parts = [
        Part::Messages,
        Part::ToolCalls,
        Part::ToolContent,
        Part::Usage,
    ];
    RunRecord {
        schema_version: 1,
        digest: format!("{n}").repeat(64),
        session_id: "s".into(),
        turn_id: format!("turn-{n}"),
        agent_id: None,
        status: Some("completed".into()),
        limit: None,
        failure: None,
        input: Some(input.into()),
        replies: vec![Reply {
            id: "reply:0".into(),
            entry_id: (n * 10 + 2) as i64,
            text: reply.into(),
        }],
        final_output: Some(reply.into()),
        guardrails: None,
        steps: vec![RunStep {
            id: "tool:c".into(),
            call_id: Some("c".into()),
            tool: Some(tool.into()),
            qualified_tool: None,
            arguments: None,
            result: None,
            output: None,
            outcome: Outcome::Ok,
            code: None,
            executed: Some(true),
            span_id: None,
            duration_ms: None,
            entry_id: Some((n * 10 + 1) as i64),
        }],
        sub_runs: vec![],
        approvals: vec![],
        usage: UsageSplit {
            agent: Tokens {
                calls: 1,
                input: Some(10),
                output: Some(2),
                ..Tokens::default()
            },
            ..UsageSplit::default()
        },
        wall_ms: Some(100),
        config: None,
        coverage: parts.iter().map(|p| (*p, Coverage::Complete)).collect(),
        coverage_reasons: BTreeMap::new(),
        labels: BTreeMap::new(),
        from_turn_id: None,
        stopped_by: None,
    }
}

#[test]
fn a_conversation_is_one_run_for_ready_made_checks() {
    let mut second = record(2, "And refund it", "Refunded.", "orders__refund");
    second.coverage.insert(Part::ToolContent, Coverage::Partial);
    second
        .coverage_reasons
        .insert(Part::ToolContent, vec!["cut".into()]);
    let one = merged(&[
        record(1, "Find my order", "Found it.", "orders__find"),
        second,
    ]);
    assert_eq!(one.turn_id, "turn-2");
    assert_eq!(one.input.as_deref(), Some("Find my order"));
    assert_eq!(one.final_output.as_deref(), Some("Refunded."));
    let tools: Vec<_> = one
        .steps
        .iter()
        .map(|s| (s.id.as_str(), s.tool.as_deref().unwrap()))
        .collect();
    assert_eq!(
        tools,
        [
            ("t1:tool:c", "orders__find"),
            ("t2:tool:c", "orders__refund")
        ]
    );
    assert_eq!(one.replies.len(), 2);
    assert_eq!(one.usage.agent.calls, 2);
    assert_eq!(one.usage.agent.input, Some(20));
    assert_eq!(one.wall_ms, Some(200));
    assert_eq!(one.coverage[&Part::ToolContent], Coverage::Partial);
    assert_eq!(one.coverage_reasons[&Part::ToolContent], ["Turn 2: cut"]);
    assert_eq!(one.digest, crate::run_record::digest(&one));
    // Ready-made checks then work across turns: the order of tool calls, for one.
    let check: crate::scorers::Check = serde_json::from_value(
        json!({"type":"tool_order","tools":["orders__find","orders__refund"]}),
    )
    .unwrap();
    let items = [Item {
        check: Some(check),
        ..Item::default()
    }];
    let verdict = crate::scorers::run(&one, &items, None, 1).unwrap();
    assert_eq!(verdict.outcome, ScoreOutcome::Pass, "{:?}", verdict.results);
}

fn judge(about: Option<About>) -> Judge {
    Judge {
        rule: "The agent is polite.".into(),
        about,
        ..Judge::default()
    }
}
fn talk(turns: usize, bytes: usize) -> Vec<RunRecord> {
    (0..turns)
        .map(|n| record(n, &"q".repeat(bytes), &"a".repeat(bytes), "t"))
        .collect()
}

#[test]
fn a_short_conversation_is_read_whole_with_its_background() {
    let turns = talk(3, 50);
    let plan = plan(&turns, &talk(1, 10), &judge(None), 64 * 1024, 10).unwrap();
    assert_eq!(plan.pieces.len(), 1);
    assert!(plan.whole);
    assert_eq!((plan.turns_seen, plan.turns_total), (3, 3));
    let input = &plan.pieces[0].prompt.input;
    assert!(input.contains("\"background\""));
    assert!(input.contains("\"turns_in_conversation\":3"));
    assert!(plan.pieces[0]
        .prompt
        .instructions
        .contains("do not grade them"));
}

#[test]
fn a_long_conversation_is_read_by_what_the_rule_is_about() {
    // 30 turns of about 1 KB, and room for about 8 KB per call.
    let turns = talk(30, 500);
    let budget = 8 * 1024;
    match plan(&turns, &[], &judge(None), budget, 10) {
        Err(Unjudgeable(reason)) => assert!(reason.contains("every_turn"), "{reason}"),
        Ok(_) => panic!("a long conversation without `about` is refused"),
    }
    // Every turn: pieces that cover every turn, each within the room.
    let every = plan(&turns, &[], &judge(Some(About::EveryTurn)), budget, 10).unwrap();
    assert!(every.pieces.len() > 1);
    assert!(every.whole);
    assert_eq!(every.pieces.first().unwrap().first, 1);
    assert_eq!(every.pieces.last().unwrap().last, 30);
    for pair in every.pieces.windows(2) {
        assert_eq!(pair[1].first, pair[0].last + 1);
        // The next piece starts with the last turns of the one before, as background.
        assert!(pair[1].prompt.input.contains("\"background\""));
    }
    for piece in &every.pieces {
        assert!(
            piece.prompt.input.len() < budget + 200,
            "{}",
            piece.prompt.input.len()
        );
    }
    // Too few pieces allowed: what was not read is said.
    let capped = plan(&turns, &[], &judge(Some(About::EveryTurn)), budget, 2).unwrap();
    assert_eq!(capped.pieces.len(), 2);
    assert!(!capped.whole);
    assert!(capped.turns_seen < 30);
    // Outcome: one call, the first turns and the last ones, the middle named.
    let outcome = plan(&turns, &[], &judge(Some(About::Outcome)), budget, 10).unwrap();
    assert_eq!(outcome.pieces.len(), 1);
    let input = &outcome.pieces[0].prompt.input;
    assert!(input.contains("\"turn\":1,") && input.contains("\"turn\":30,"));
    assert!(input.contains("\"not_shown\":\"turns "));
}

#[test]
fn one_turn_too_long_for_a_call_is_shortened_and_counts_as_partly_read() {
    let turns = talk(2, 20_000);
    let every = plan(&turns, &[], &judge(Some(About::EveryTurn)), 8 * 1024, 10).unwrap();
    assert!(!every.whole);
    assert_eq!(every.turns_seen, 0);
    assert!(every.pieces[0].prompt.input.contains("\"shortened\":true"));
}

#[test]
fn answers_of_pieces_make_one_result() {
    let turns = talk(30, 500);
    let every = plan(&turns, &[], &judge(Some(About::EveryTurn)), 8 * 1024, 10).unwrap();
    let pass = |grade| {
        Ok(Reading {
            outcome: ScoreOutcome::Pass,
            reason: "Fine.".into(),
            grade,
        })
    };
    let fail = Ok(Reading {
        outcome: ScoreOutcome::Fail,
        reason: "Rude in turn 12.".into(),
        grade: None,
    });
    let n = every.pieces.len();
    let mut answers: Vec<Result<Reading, String>> = (0..n).map(|_| pass(None)).collect();
    assert_eq!(
        combine(&every, &answers, Some(About::EveryTurn)).outcome,
        ScoreOutcome::Pass
    );
    answers[1] = Err("The judge model failed.".into());
    assert_eq!(
        combine(&every, &answers, Some(About::EveryTurn)).outcome,
        ScoreOutcome::Error
    );
    // Something found always counts, even next to an error.
    answers[0] = fail;
    let found = combine(&every, &answers, Some(About::EveryTurn));
    assert_eq!(found.outcome, ScoreOutcome::Fail);
    assert!(found.reason.starts_with("Turns 1 to "), "{}", found.reason);
    // A pass on a conversation not read whole is not a pass, except for an outcome rule.
    let capped = plan(&turns, &[], &judge(Some(About::EveryTurn)), 8 * 1024, 2).unwrap();
    let both = [pass(None), pass(None)];
    assert_eq!(
        combine(&capped, &both, Some(About::EveryTurn)).outcome,
        ScoreOutcome::InsufficientEvidence
    );
    let outcome = plan(&turns, &[], &judge(Some(About::Outcome)), 8 * 1024, 10).unwrap();
    assert_eq!(
        combine(&outcome, &[pass(None)], Some(About::Outcome)).outcome,
        ScoreOutcome::Pass
    );
    // Grades: the lowest piece's.
    let graded = [pass(Some(4.0)), pass(Some(2.0))];
    let small = plan(
        &talk(30, 500),
        &[],
        &Judge {
            scale: Scale::Grade { max: 5, pass_at: 2 },
            ..judge(Some(About::EveryTurn))
        },
        8 * 1024,
        2,
    )
    .unwrap();
    assert_eq!(combine(&small, &graded, Some(About::EveryTurn)).grade, None);
    let whole = plan(&talk(2, 10), &[], &judge(None), 8 * 1024, 2).unwrap();
    assert_eq!(combine(&whole, &[pass(Some(3.0))], None).grade, Some(3.0));
}

#[test]
fn settings_written_wrongly_are_refused() {
    let finished = Item {
        check: serde_json::from_value(json!({"type":"finished"})).ok(),
        ..Item::default()
    };
    let ok = Settings {
        checks: vec![finished.clone()],
        ..Settings::default()
    };
    assert!(validate(&ok, &BTreeSet::new()).is_ok());
    assert!(validate(&Settings::default(), &BTreeSet::new()).is_err());
    let turn_names: BTreeSet<String> = ["finished".to_owned()].into();
    assert!(validate(&ok, &turn_names)
        .unwrap_err()
        .0
        .contains("both a turn check"));
    for wrong in [
        Settings {
            idle_minutes: 0,
            ..ok.clone()
        },
        Settings {
            max_turns: 1,
            ..ok.clone()
        },
        Settings {
            min_turns: 60,
            ..ok.clone()
        },
        Settings {
            max_pieces: 0,
            ..ok.clone()
        },
        Settings {
            checks: vec![finished.clone(), finished.clone()],
            ..ok.clone()
        },
    ] {
        assert!(validate(&wrong, &BTreeSet::new()).is_err(), "{wrong:?}");
    }
    // A turn's judge takes no `about`.
    let record = record(1, "Hi", "Hello", "t");
    assert!(crate::judge::prompt(&record, &judge(Some(About::Outcome)), 64 * 1024).is_err());
    // `about` changes the question, so the fingerprint; without it, it is unchanged.
    assert_ne!(
        crate::judge::rule_digest(&judge(None)),
        crate::judge::rule_digest(&judge(Some(About::Outcome)))
    );
}

#[test]
fn labels_describe_a_turn_and_leave_its_digest_alone() {
    let mut one = record(1, "Refund my order", "Done", "orders__refund");
    let plain = crate::run_record::digest(&one);
    one.labels.insert("feature".into(), "billing".into());
    assert_eq!(crate::run_record::digest(&one), plain);
    assert_eq!(
        serde_json::to_value(&one).unwrap()["labels"]["feature"],
        "billing"
    );
    // No labels: the field is left out, so older records read the same.
    assert!(serde_json::to_value(record(1, "a", "b", "c"))
        .unwrap()
        .get("labels")
        .is_none());
    let mut two = record(2, "Where is it?", "Shipped", "orders__track");
    two.labels.insert("feature".into(), "shipping".into());
    two.labels.insert("complaint".into(), "yes".into());
    let both = merged(&[one, two]);
    assert_eq!(both.labels["feature"], "shipping");
    assert_eq!(both.labels["complaint"], "yes");
}
