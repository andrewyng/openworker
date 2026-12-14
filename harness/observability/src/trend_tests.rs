use super::*;
use crate::evaluations::{Evaluator, Input, Target};

const HOUR: u64 = 3_600_000;

fn saved(id: &str, name: &str, at: u64, score: Option<Score>, status: Status) -> Saved {
    Saved {
        cursor: at,
        recorded_ms: at,
        evaluation: Evaluation {
            version: 1,
            deployment: "local".into(),
            target: Target {
                session_hash: "a".repeat(64),
                turn_hash: "b".repeat(64),
                trace_id: None,
                span_id: None,
            },
            result: Input {
                id: id.into(),
                name: name.into(),
                evaluator: Evaluator {
                    kind: None,
                    model: None,
                    usage: None,
                    name: name.into(),
                    version: "1".into(),
                    source: Source::Code,
                },
                status,
                score,
                created_ms: at,
                explanation: None,
                dataset_case: None,
                experiment: None,
                supersedes: None,
            },
        },
    }
}
fn pass(id: &str, name: &str, at: u64) -> Saved {
    saved(id, name, at, Some(Score::Boolean(true)), Status::Completed)
}
fn fail(id: &str, name: &str, at: u64) -> Saved {
    saved(id, name, at, Some(Score::Boolean(false)), Status::Completed)
}

#[test]
fn a_trend_counts_each_check_per_hour_or_day() {
    let rows = vec![
        pass("1", "finished", 10),
        fail("2", "finished", 20),
        pass("3", "finished", HOUR + 5),
        saved("4", "finished", HOUR + 6, None, Status::Skipped),
        saved("5", "finished", HOUR + 7, None, Status::Error),
        saved(
            "6",
            "polite",
            30,
            Some(Score::Numeric(0.5)),
            Status::Completed,
        ),
        saved(
            "7",
            "polite",
            40,
            Some(Score::Numeric(1.0)),
            Status::Completed,
        ),
    ];
    let hourly = trend(&rows, &Filter::default(), Bucket::Hour);
    assert_eq!(hourly.len(), 3);
    let first = &hourly[0];
    assert_eq!((first.start_ms, first.key.name.as_str()), (0, "finished"));
    assert_eq!(
        (first.tally.scored, first.tally.passed, first.tally.failed),
        (2, 1, 1)
    );
    assert_eq!(first.tally.pass_rate, Some(0.5));
    let polite = &hourly[1];
    assert_eq!(polite.key.name, "polite");
    assert_eq!(polite.tally.mean, Some(0.75));
    assert_eq!(polite.tally.pass_rate, None);
    let later = &hourly[2];
    assert_eq!(later.start_ms, HOUR);
    assert_eq!(
        (
            later.tally.scored,
            later.tally.insufficient,
            later.tally.errors,
            later.tally.pass_rate
        ),
        (3, 1, 1, Some(1.0))
    );
    let daily = trend(&rows, &Filter::default(), Bucket::Day);
    assert_eq!(daily.len(), 2);
    assert_eq!(daily[0].tally.scored, 5);
    // The wire form has the check's name beside its counts.
    let wire = serde_json::to_value(&daily[0]).unwrap();
    assert_eq!(wire["name"], "finished");
    assert_eq!(wire["passed"], 2);
    assert!(wire.get("sum").is_none());
}

#[test]
fn filters_and_corrections_decide_what_counts() {
    let mut in_run = pass("1", "finished", 10);
    in_run.evaluation.result.experiment = Some("baseline".into());
    let mut by_hand = fail("2", "thumbs", 10);
    by_hand.evaluation.result.evaluator.source = Source::Human;
    let wrong = fail("3", "finished", 10);
    let mut fixed = pass("4", "finished", 20);
    fixed.evaluation.result.supersedes = Some("3".into());
    let rows = vec![in_run, by_hand, wrong, fixed];
    let all = tally(&rows, &Filter::default());
    // The corrected score replaces the wrong one.
    let live = Key {
        name: "finished".into(),
        experiment: None,
    };
    assert_eq!((all[&live].passed, all[&live].failed), (1, 0));
    assert_eq!(all.len(), 3);
    let live_only = Filter {
        live_only: true,
        ..Filter::default()
    };
    assert_eq!(tally(&rows, &live_only).len(), 2);
    let run = Filter {
        experiment: Some("baseline".into()),
        ..Filter::default()
    };
    assert_eq!(tally(&rows, &run).len(), 1);
    let human = Filter {
        source: Some(Source::Human),
        ..Filter::default()
    };
    assert_eq!(tally(&rows, &human).keys().next().unwrap().name, "thumbs");
    assert!(Filter {
        live_only: true,
        experiment: Some("x".into()),
        ..Filter::default()
    }
    .validate()
    .is_err());
}

#[test]
fn a_drop_needs_a_fall_and_enough_scores_in_both_windows() {
    let now = 30 * 24 * HOUR;
    let rule = DropRule {
        window_hours: 24,
        baseline_hours: 24 * 7,
        min_scored: 10,
        fall: 0.2,
    };
    let mut rows = vec![];
    // The week before: 9 of 10 pass. The last day: 6 of 10 pass. A fall of 30 points.
    for i in 0..10 {
        let at = now - 3 * 24 * HOUR + i;
        rows.push(if i < 9 {
            pass(&format!("b{i}"), "finished", at)
        } else {
            fail(&format!("b{i}"), "finished", at)
        });
        let at = now - HOUR + i;
        rows.push(if i < 6 {
            pass(&format!("n{i}"), "finished", at)
        } else {
            fail(&format!("n{i}"), "finished", at)
        });
    }
    // Another check falls as far, with too few scores to say.
    rows.push(pass("x1", "polite", now - 3 * 24 * HOUR));
    rows.push(fail("x2", "polite", now - HOUR));
    // Scores older than both windows, or from the future, are not read.
    rows.push(fail("old", "finished", now - 9 * 24 * HOUR));
    rows.push(fail("late", "finished", now + HOUR));
    let (falls, checked) = drops(&rows, &Filter::default(), &rule, now);
    assert_eq!(checked, 2);
    assert_eq!(falls.len(), 1);
    let fall = &falls[0];
    assert_eq!(fall.key.name, "finished");
    assert_eq!(fall.before.pass_rate, Some(0.9));
    assert_eq!(fall.now.pass_rate, Some(0.6));
    // A smaller fall than the rule's is not a drop.
    let strict = DropRule {
        fall: 0.35,
        ..rule.clone()
    };
    assert!(drops(&rows, &Filter::default(), &strict, now).0.is_empty());
    // Exactly at the line counts.
    let line = DropRule { fall: 0.3, ..rule };
    assert_eq!(drops(&rows, &Filter::default(), &line, now).0.len(), 1);
    assert!(DropRule {
        fall: 0.0,
        ..DropRule::default()
    }
    .validate()
    .is_err());
}
