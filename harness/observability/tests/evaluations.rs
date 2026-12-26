#![cfg(feature = "evaluations")]
use openworker_observability::{evaluations::*, sqlite::Sqlite, Store, Write};
fn sample(id: &str) -> Evaluation {
    Evaluation {
        version: 1,
        deployment: "sdk".into(),
        target: Target {
            session_hash: format!("{:064x}", 1),
            turn_hash: format!("{:064x}", 2),
            trace_id: None,
            span_id: None,
        },
        result: Input {
            id: id.into(),
            name: "correctness".into(),
            evaluator: Evaluator {
                kind: None,
                name: "fixture".into(),
                version: "1".into(),
                source: Source::Code,
                model: None,
                usage: None,
            },
            status: Status::Completed,
            score: Some(Score::Boolean(true)),
            created_ms: 1,
            explanation: None,
            dataset_case: None,
            experiment: None,
            supersedes: None,
        },
    }
}
#[test]
fn scores_survive_reopen_and_do_not_rewrite_prior_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("traces.sqlite");
    let mut store = Sqlite::open(&path).unwrap();
    let e = sample("e1");
    assert_eq!(store.record_evaluation(&e).unwrap(), Write::Inserted);
    assert_eq!(store.record_evaluation(&e).unwrap(), Write::Duplicate);
    let mut conflict = e.clone();
    conflict.result.score = Some(Score::Boolean(false));
    assert!(store.record_evaluation(&conflict).is_err());
    let mut correction = sample("e2");
    correction.result.supersedes = Some("e1".into());
    correction.result.score = Some(Score::Boolean(false));
    store.record_evaluation(&correction).unwrap();
    drop(store);
    let mut store = Sqlite::open(&path).unwrap();
    let mut query = Query {
        deployment: "sdk".into(),
        session_hash: e.target.session_hash.clone(),
        turn_hash: e.target.turn_hash.clone(),
        after: 0,
        limit: 1,
    };
    let page = store.evaluations(&query).unwrap();
    assert_eq!(page.results[0].evaluation, e);
    query.after = page.next.unwrap();
    let page = store.evaluations(&query).unwrap();
    assert_eq!(page.results[0].evaluation, correction);
    assert!(page.next.is_none());
    query.after = 0;
    query.turn_hash = format!("{:064x}", 3);
    assert!(store.evaluations(&query).unwrap().results.is_empty());
    assert_eq!(
        store.prune_evaluations("sdk", i64::MAX as u64, 1).unwrap(),
        1
    );
    assert!(store.evaluation("sdk", "e1").unwrap().is_none());
    assert_eq!(
        store.record_evaluation(&correction).unwrap(),
        Write::Duplicate
    );
}

#[cfg(feature = "postgres")]
#[test]
#[ignore = "disposable loopback PostgreSQL fixture required"]
fn postgres_evaluations_are_idempotent_scoped_and_durable() {
    use openworker_observability::postgres::{Config, Postgres, Tls};
    let url = std::env::var("OW_OBSERVABILITY_TEST_URL").unwrap();
    let schema = format!(
        "ow_eval_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let mut c = Config::new(url.clone(), schema.clone());
    c.tls = Tls::LoopbackPlaintext;
    Postgres::migrate(&c).unwrap();
    let mut store = Postgres::open(&c).unwrap();
    let e = sample("pg-score");
    assert_eq!(store.record_evaluation(&e).unwrap(), Write::Inserted);
    assert_eq!(store.record_evaluation(&e).unwrap(), Write::Duplicate);
    drop(store);
    let mut store = Postgres::open(&c).unwrap();
    let mut q = Query {
        deployment: "sdk".into(),
        session_hash: e.target.session_hash.clone(),
        turn_hash: e.target.turn_hash.clone(),
        after: 0,
        limit: 25,
    };
    assert_eq!(store.evaluations(&q).unwrap().results[0].evaluation, e);
    q.turn_hash = format!("{:064x}", 3);
    assert!(store.evaluations(&q).unwrap().results.is_empty());
    let mut correction = e.clone();
    correction.result.id = "pg-correction".into();
    correction.result.supersedes = Some(e.result.id.clone());
    store.record_evaluation(&correction).unwrap();
    assert_eq!(
        store.prune_evaluations("sdk", i64::MAX as u64, 1).unwrap(),
        1
    );
    assert_eq!(
        store.record_evaluation(&correction).unwrap(),
        Write::Duplicate
    );
    drop(store);
    let mut outbox = Postgres::open(&c).unwrap();
    // A distinct deployment keeps the earlier storage contract out of this queue.
    outbox
        .prune_evaluations("sdk", i64::MAX as u64, 100)
        .unwrap();
    delivery_contract(&mut outbox);
    drop(outbox);
    let mut cleanup = postgres::Client::connect(&url, postgres::NoTls).unwrap();
    cleanup
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .unwrap();
}

fn delivery_contract(store: &mut dyn Store) {
    let binding = "a".repeat(64);
    store
        .register_evaluation_sink("sdk", "langfuse", &binding)
        .unwrap();
    let first = sample("delivery-one");
    let second = sample("delivery-two");
    store.record_evaluation_bounded(&first, 1).unwrap();
    assert_eq!(
        store.record_evaluation_bounded(&first, 1).unwrap(),
        Write::Duplicate
    );
    assert!(store.record_evaluation_bounded(&second, 1).is_err());
    let claimed = store
        .claim_evaluation_export("sdk", "langfuse", &binding, "first", 100)
        .unwrap()
        .unwrap();
    assert_eq!(claimed.row.evaluation, first);
    assert!(store
        .claim_evaluation_export("sdk", "langfuse", &binding, "other", 101)
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .prune_evaluations("sdk", i64::MAX as u64, 100)
            .unwrap(),
        0
    );
    assert!(store
        .settle_evaluation_export("sdk", "langfuse", "forged", 102, true)
        .is_err());
    store
        .settle_evaluation_export("sdk", "langfuse", "first", 102, false)
        .unwrap();
    assert!(store
        .claim_evaluation_export("sdk", "langfuse", &binding, "retry", 103)
        .unwrap()
        .is_none());
    let retry = store
        .claim_evaluation_export("sdk", "langfuse", &binding, "retry", 10000)
        .unwrap()
        .unwrap();
    assert_eq!(retry.row.evaluation, first);
    store
        .settle_evaluation_export("sdk", "langfuse", "retry", 10001, true)
        .unwrap();
    // Retained, delivered evaluations must not consume pending admission capacity.
    store.record_evaluation_bounded(&second, 1).unwrap();
    assert_eq!(
        store
            .prune_evaluations("sdk", i64::MAX as u64, 100)
            .unwrap(),
        1
    );
    assert!(store
        .register_evaluation_sink("sdk", "langfuse", &"b".repeat(64))
        .is_err());
}
#[test]
fn sqlite_outbox_backoff_binding_and_pending_retention() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("trace.sqlite");
    let mut store = Sqlite::open(&path).unwrap();
    delivery_contract(&mut store);
    drop(store);
    let mut reopened = Sqlite::open(&path).unwrap();
    let next = reopened
        .claim_evaluation_export("sdk", "langfuse", &"a".repeat(64), "restart", 20000)
        .unwrap()
        .unwrap();
    assert_eq!(next.row.evaluation.result.id, "delivery-two");
}

#[test]
fn scores_are_read_by_time_in_pages_and_old_stores_gain_the_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("traces.sqlite");
    let mut store = Sqlite::open(&path).unwrap();
    // Nothing saved yet: nothing to read, and no table is made by reading.
    assert!(store
        .scores_between("sdk", 0, u64::MAX >> 2, (0, 0), 10)
        .unwrap()
        .is_empty());
    for i in 0..5 {
        store.record_evaluation(&sample(&format!("e{i}"))).unwrap();
    }
    // A store made before trends has no time index; reading adds it.
    let raw = rusqlite::Connection::open(&path).unwrap();
    raw.execute_batch("DROP INDEX ow_evaluation_time").unwrap();
    // Two of the scores were saved earlier than the others.
    raw.execute_batch(
        "UPDATE ow_observation_evaluations SET recorded_ms=1000 WHERE id IN ('e3','e4')",
    )
    .unwrap();
    drop(raw);
    let now = u64::MAX >> 2;
    let mut ids = vec![];
    let mut after = (0, 0);
    loop {
        let page = store.scores_between("sdk", 0, now, after, 2).unwrap();
        ids.extend(page.iter().map(|s| s.evaluation.result.id.clone()));
        match page.last() {
            Some(last) if page.len() == 2 => after = (last.recorded_ms, last.cursor),
            _ => break,
        }
    }
    // The earlier ones first, then in the order they were saved.
    assert_eq!(ids, ["e3", "e4", "e0", "e1", "e2"]);
    let index: i64 = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE name='ow_evaluation_time'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(index, 1);
    // A window leaves out what is outside it, and another deployment's scores.
    let early = store.scores_between("sdk", 0, 2000, (0, 0), 10).unwrap();
    assert_eq!(early.len(), 2);
    assert!(store
        .scores_between("other", 0, now, (0, 0), 10)
        .unwrap()
        .is_empty());
    // Newest first, in pages, is the same order turned round.
    let mut newest = vec![];
    let mut before = None;
    loop {
        let page = store.scores_newest("sdk", 0, now, before, 2).unwrap();
        newest.extend(page.iter().map(|s| s.evaluation.result.id.clone()));
        match page.last() {
            Some(last) if page.len() == 2 => before = Some((last.recorded_ms, last.cursor)),
            _ => break,
        }
    }
    assert_eq!(newest, ["e2", "e1", "e0", "e4", "e3"]);
    assert_eq!(
        store.scores_newest("sdk", 0, 2000, None, 10).unwrap().len(),
        2
    );
    assert!(store
        .scores_newest("other", 0, now, None, 10)
        .unwrap()
        .is_empty());
}

/// What every store does with saved experiment reports.
fn saved_reports_contract(store: &mut dyn Store) {
    use openworker_observability::experiment::{listed, Listed};
    let listed_as = |name: &str, saved_ms: u64| -> Listed {
        let mut l = listed(
            &serde_json::from_value(serde_json::json!({
                "schema_version": 1, "experiment": name, "dataset_digest": "d", "trials": 1,
                "passed": true, "totals": {"cases": 1, "cases_passed_every_trial": 1, "trials": 1,
                "trials_passed": 1, "trials_failed": 0, "trials_undecided": 0, "trials_errored": 0,
                "pass_rate": 1.0, "standard_error": 0.0, "every_trial_rate": 1.0},
                "checks": [], "cases": [], "labels": {"model": "m"}, "rules_version": "1",
                "slowest": [], "setups": []
            }))
            .unwrap(),
            saved_ms,
        );
        l.experiment = name.into();
        l
    };
    let (one, two) = (format!("{:064x}", 7), format!("{:064x}", 8));
    // Nothing saved yet: an empty list, and no report.
    assert!(store.experiments("sdk", 0, None, 10).unwrap().is_empty());
    assert_eq!(store.experiment_report("sdk", "baseline").unwrap(), None);
    store
        .save_experiment(
            "sdk",
            &listed_as("baseline", 100),
            std::slice::from_ref(&one),
            "{\"v\":1}",
        )
        .unwrap();
    store
        .save_experiment(
            "sdk",
            &listed_as("prompt-v3", 200),
            std::slice::from_ref(&two),
            "{\"v\":2}",
        )
        .unwrap();
    store
        .save_experiment("sdk", &listed_as("prompt-v4", 200), &[], "{\"v\":3}")
        .unwrap();
    // Another deployment's reports are its own.
    store
        .save_experiment("other", &listed_as("baseline", 300), &[], "{}")
        .unwrap();
    // Newest first; at the same time, by name from the last.
    let names = |l: Vec<Listed>| l.into_iter().map(|l| l.experiment).collect::<Vec<_>>();
    assert_eq!(
        names(store.experiments("sdk", 0, None, 10).unwrap()),
        ["prompt-v4", "prompt-v3", "baseline"]
    );
    // In pages: after the last one read.
    let page = store.experiments("sdk", 0, None, 1).unwrap();
    assert_eq!(names(page.clone()), ["prompt-v4"]);
    let next = Some((page[0].saved_ms, page[0].experiment.clone()));
    assert_eq!(
        names(store.experiments("sdk", 0, next, 10).unwrap()),
        ["prompt-v3", "baseline"]
    );
    // Since a time.
    assert_eq!(
        names(store.experiments("sdk", 150, None, 10).unwrap()),
        ["prompt-v4", "prompt-v3"]
    );
    assert_eq!(
        store.experiments("sdk", 0, None, 10).unwrap()[2].labels["model"],
        "m"
    );
    assert_eq!(
        store
            .experiment_report("sdk", "baseline")
            .unwrap()
            .as_deref(),
        Some("{\"v\":1}")
    );
    // Saved again under the same name: the later report takes its place.
    store
        .save_experiment(
            "sdk",
            &listed_as("baseline", 250),
            std::slice::from_ref(&one),
            "{\"v\":4}",
        )
        .unwrap();
    assert_eq!(
        store
            .experiment_report("sdk", "baseline")
            .unwrap()
            .as_deref(),
        Some("{\"v\":4}")
    );
    assert_eq!(store.experiments("sdk", 0, None, 10).unwrap().len(), 3);
    // Deleting a session a report's trials ran in deletes the report.
    store.forget_session("sdk", &two).unwrap();
    assert_eq!(store.experiment_report("sdk", "prompt-v3").unwrap(), None);
    assert!(store
        .experiment_report("sdk", "baseline")
        .unwrap()
        .is_some());
    // Deleted by name.
    assert!(store.forget_experiment("sdk", "prompt-v4").unwrap());
    assert!(!store.forget_experiment("sdk", "prompt-v4").unwrap());
    // Kept for as long as scores are: older ones go.
    assert_eq!(store.prune_experiments("sdk", 260, 100).unwrap(), 1);
    assert!(store.experiments("sdk", 0, None, 10).unwrap().is_empty());
    assert_eq!(store.experiments("other", 0, None, 10).unwrap().len(), 1);
    // A name the store cannot keep is refused.
    assert!(store.experiment_report("sdk", "").is_err());
}

#[test]
fn experiment_reports_are_saved_listed_replaced_and_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Sqlite::open(&dir.path().join("traces.sqlite")).unwrap();
    saved_reports_contract(&mut store);
}

#[test]
#[ignore = "disposable loopback PostgreSQL fixture required"]
fn postgres_experiment_reports_are_saved_listed_replaced_and_deleted() {
    use openworker_observability::postgres::{Config, Postgres, Tls};
    let url = std::env::var("OW_OBSERVABILITY_TEST_URL").unwrap();
    let schema = format!(
        "ow_exp_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let mut c = Config::new(url.clone(), schema.clone());
    c.tls = Tls::LoopbackPlaintext;
    Postgres::migrate(&c).unwrap();
    let mut store = Postgres::open(&c).unwrap();
    saved_reports_contract(&mut store);
    drop(store);
    let mut cleanup = postgres::Client::connect(&url, postgres::NoTls).unwrap();
    cleanup
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .unwrap();
}
