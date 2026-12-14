use super::*;
use crate::evaluations::Source;
use crate::scorers::ScoreResult;
use serde_json::json;

fn rule(name: &str, turn: serde_json::Value) -> Rule {
    serde_json::from_value(json!({"name": name, "turn": turn})).unwrap()
}

#[test]
fn rules_written_wrongly_are_refused() {
    assert!(validate(&[rule("basic", json!([{"check":{"type":"finished"}}]))]).is_ok());
    assert!(validate(&[rule("", json!([{"check":{"type":"finished"}}]))]).is_err());
    assert!(validate(&[rule("has space", json!([{"check":{"type":"finished"}}]))]).is_err());
    assert!(validate(&[rule("empty", json!([]))]).is_err());
    let twice = rule("a", json!([{"check":{"type":"finished"}}]));
    assert!(validate(&[twice.clone(), twice])
        .unwrap_err()
        .0
        .contains("two rules"));
    let files = rule("files", json!([{"file_check":{"type":"no_files_lost"}}]));
    assert!(validate(&[files])
        .unwrap_err()
        .0
        .contains("folder listings"));
    let judged = rule("judged", json!([{"judge":{"rule":""}}]));
    assert!(validate(&[judged]).is_err());
    let mut sampled = rule("s", json!([{"check":{"type":"finished"}}]));
    for bad in [0.0, -1.0, 1.5, f64::NAN] {
        sampled.sample = Some(bad);
        assert!(validate(std::slice::from_ref(&sampled)).is_err(), "{bad}");
    }
    sampled.sample = Some(0.5);
    assert!(validate(&[sampled]).is_ok());
    let code: Rule = serde_json::from_value(json!({"name":"c","code":["tone","tone"]})).unwrap();
    assert!(validate(&[code]).unwrap_err().0.contains("named twice"));
    let bad_pattern = rule(
        "p",
        json!([{"check":{"type":"reply_matches","pattern":"("}}]),
    );
    assert!(validate(&[bad_pattern])
        .unwrap_err()
        .0
        .starts_with("rule `p`"));
    let same = rule(
        "n",
        json!([{"check":{"type":"finished"}},{"check":{"type":"finished"}}]),
    );
    assert!(validate(&[same])
        .unwrap_err()
        .0
        .contains("two checks are named `finished`"));
    let judges = rule("j", json!([{"judge":{"rule":"a"}},{"judge":{"rule":"b"}}]));
    assert!(validate(&[judges]).unwrap_err().0.contains("`judge`"));
    let only_code: Rule = serde_json::from_value(json!({"name":"c","code":["tone"]})).unwrap();
    assert!(validate(&[only_code]).is_ok());
    let many: Vec<Rule> = (0..=MAX_RULES)
        .map(|n| rule(&format!("r{n}"), json!([{"check":{"type":"finished"}}])))
        .collect();
    assert!(validate(&many).is_err());
    // Unknown fields are refused when read.
    assert!(serde_json::from_value::<Rule>(json!({"name":"a","turns":[]})).is_err());
}

#[test]
fn sampling_is_stable_per_session_and_near_the_share() {
    let mut r = rule("s", json!([{"check":{"type":"finished"}}]));
    assert!(sampled(&r, "any"));
    r.sample = Some(0.2);
    let chosen = (0..10_000)
        .filter(|n| sampled(&r, &format!("session-{n}")))
        .count();
    assert!((1_700..2_300).contains(&chosen), "{chosen}");
    for n in 0..50 {
        let id = format!("session-{n}");
        assert_eq!(sampled(&r, &id), sampled(&r, &id));
    }
    // Two rules with the same share do not pick the same sessions.
    let mut other = r.clone();
    other.name = "t".into();
    let same = (0..1_000)
        .filter(|n| {
            let id = format!("session-{n}");
            sampled(&r, &id) == sampled(&other, &id)
        })
        .count();
    assert!(same < 1_000);
}

#[test]
fn live_scores_are_saved_once_per_turn_and_name_the_judge() {
    let result = |criterion: &str, outcome, scored_by, settings| ScoreResult {
        criterion: criterion.into(),
        scored_by,
        outcome,
        reason: "The reply quotes the card 4111 1111 1111 1111.".into(),
        evidence_ids: vec![],
        value: None,
        optional: false,
        settings,
        kind: None,
        version: None,
    };
    let verdict = Verdict {
        schema_version: 1,
        record_digest: "d".repeat(64),
        files_digest: None,
        session_id: "s1".into(),
        turn_id: "t1".into(),
        created_ms: 5,
        outcome: ScoreOutcome::Fail,
        results: vec![
            result("finished", ScoreOutcome::Pass, ScoredBy::Rule, None),
            result(
                "polite",
                ScoreOutcome::Fail,
                ScoredBy::Model,
                Some(
                    json!({"judge":{"model":"c/m","rule_digest":"ab".repeat(32),"version":"1","calls":1,"input_tokens":10,"output_tokens":2}}),
                ),
            ),
            result(
                "budget",
                ScoreOutcome::InsufficientEvidence,
                ScoredBy::Rule,
                None,
            ),
            result("has space", ScoreOutcome::Pass, ScoredBy::Rule, None),
        ],
    };
    let saved = evaluations_of("guide", "basic", &verdict);
    // A name that cannot be saved is left out.
    assert_eq!(
        saved.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        ["finished", "polite", "budget"]
    );
    assert_eq!(saved[0].score, Some(Score::Boolean(true)));
    assert_eq!(saved[0].evaluator.source, Source::Code);
    assert_eq!(saved[1].score, Some(Score::Boolean(false)));
    assert_eq!(saved[1].evaluator.source, Source::Model);
    assert_eq!(saved[1].evaluator.model.as_deref(), Some("c/m"));
    assert_eq!(saved[1].evaluator.usage.as_ref().unwrap().input, Some(10));
    assert!(saved[1].evaluator.version.starts_with("judge-1-abab"));
    // A result marked as a model's without the judge's own settings is a code check's.
    assert!(made_by(&result("x", ScoreOutcome::Pass, ScoredBy::Model, None)).is_none());
    assert_eq!(saved[2].status, Status::Skipped);
    // The reason is kept as the explanation, in the local store only: an outside tool gets
    // it only when a sink says `include_explanation`. Keys and tokens in it are masked.
    assert_eq!(
        saved[0].explanation.as_deref(),
        Some("The reply quotes the card 4111 1111 1111 1111.")
    );
    assert_eq!(
        explanation(ScoreOutcome::Fail, "used sk-abcdefghijklmnopqrstuvwx here").as_deref(),
        Some("used sk-[REDACTED] here")
    );
    assert_eq!(
        explanation(ScoreOutcome::InsufficientEvidence, "  ").as_deref(),
        Some("The run record did not hold what the check needs.")
    );
    // What made each score, and its version: the engine's for a ready-made check.
    assert_eq!(saved[1].evaluator.kind.as_deref(), Some("judge"));
    // The same turn, rule and check give the same ID; another turn another.
    let again = evaluations_of("guide", "basic", &verdict);
    assert_eq!(saved[0].id, again[0].id);
    assert_ne!(
        saved[0].id,
        evaluation_id("guide", "basic", "s1", "t2", "finished")
    );
    assert_ne!(
        saved[0].id,
        evaluation_id("guide", "other", "s1", "t1", "finished")
    );
    assert!(saved
        .iter()
        .all(|s| s.experiment.is_none() && s.dataset_case.is_none()));
}
