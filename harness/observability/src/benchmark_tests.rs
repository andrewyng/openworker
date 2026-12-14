use super::*;
use crate::experiment::{report, Checked, Input as RunInput, Setup, Trial};
use crate::run_record::{Tokens, UsageSplit};
use crate::scorers::ScoreOutcome::{self, Fail, Pass};

const DIGEST: &str = "5d1d37fb339c4f3cf3dff425988d8e36cd22faff8aaf6f5c56ab9a855d6d8790";

fn trial(case: &str, n: u32, outcome: ScoreOutcome, ms: u64, model: &str) -> Trial {
    Trial {
        case_id: case.into(),
        trial: n,
        results: vec![Checked {
            criterion: "finished".into(),
            outcome,
            optional: false,
            judge: None,
            reason: None,
            value: None,
            kind: None,
            version: None,
        }],
        duration_ms: Some(ms),
        usage: Some(UsageSplit {
            agent: Tokens {
                calls: 1,
                input: Some(1000),
                output: Some(200),
                ..Tokens::default()
            },
            ..UsageSplit::default()
        }),
        setup: Some(Setup {
            agent: "support".into(),
            model: model.into(),
            bundle_digest: "b".repeat(64),
            tool_schema_digest: "t".repeat(64),
        }),
        ..Trial::default()
    }
}

/// A run of cases a and b, three trials each, passing `passes` of the six.
fn run(name: &str, model: &str, passes: usize, times: [u64; 6]) -> Variant {
    let mut results = vec![];
    for (n, ms) in times.into_iter().enumerate() {
        let case = if n < 3 { "a" } else { "b" };
        let outcome = if n < passes { Pass } else { Fail };
        results.push(trial(case, (n % 3) as u32 + 1, outcome, ms, model));
    }
    let made = report(RunInput {
        experiment: format!("bench-{name}"),
        dataset_digest: DIGEST.into(),
        case_ids: vec!["a".into(), "b".into()],
        trials: 3,
        results,
        started_ms: None,
        finished_ms: None,
        labels: [("variant".to_owned(), name.to_owned())].into(),
        case_tags: vec![],
        case_checks: vec![],
        only: None,
        pass_mark: None,
        results_file_text: None,
    })
    .unwrap();
    Variant {
        name: name.into(),
        report: made,
    }
}

#[test]
fn variants_are_set_side_by_side_with_time_tokens_and_cost() {
    let small = run("small", "m-small", 3, [100, 200, 300, 400, 500, 6000]);
    let large = run("large", "m-large", 6, [1000; 6]);
    let prices: BTreeMap<String, Price> = [(
        "m-small".to_owned(),
        Price {
            input_per_million: 1.0,
            output_per_million: 5.0,
        },
    )]
    .into();
    let made = benchmark(Input {
        variants: vec![small, large],
        prices,
    })
    .unwrap();
    assert_eq!(made.cases, 2);
    let [first, second] = made.rows.as_slice() else {
        panic!()
    };
    assert_eq!(first.pass_rate, 0.5);
    assert_eq!((first.p50_ms, first.p95_ms), (Some(300), Some(6000)));
    assert_eq!(first.input_tokens_per_trial, Some(1000.0));
    // 1000 input at 1 a million and 200 output at 5 a million.
    assert!((first.cost_per_trial.unwrap() - 0.002).abs() < 1e-12);
    assert!((first.cost_total.unwrap() - 0.012).abs() < 1e-12);
    assert!(first.against_first.is_none());
    assert_eq!(second.cost_per_trial, None);
    assert!(second.cost_unknown.as_ref().unwrap().contains("`m-large`"));
    let against = second.against_first.as_ref().unwrap();
    assert_eq!(against.pass_rate_change, 0.5);
    assert!(!against.could_be_chance);
    assert_eq!(against.better, 1);
    // The model differs; the variant's own name label is not listed.
    let what: Vec<&str> = against
        .differences
        .iter()
        .map(|d| d.what.as_str())
        .collect();
    assert_eq!(what, ["model"]);
    let text = text(&made);
    assert!(text.contains("large against small: +50 points; 0 case(s) worse, 1 better. Not the same: model: m-small -> m-large."), "{text}");
    assert!(
        text.contains("large: no cost, as no price was given for the model `m-large`."),
        "{text}"
    );
    assert!(text.contains("0.0020"), "{text}");
}

#[test]
fn a_small_difference_from_few_trials_could_be_chance() {
    let a = run("a", "m", 4, [100; 6]);
    let b = run("b", "m", 5, [100; 6]);
    let made = benchmark(Input {
        variants: vec![a, b],
        prices: BTreeMap::new(),
    })
    .unwrap();
    let against = made.rows[1].against_first.as_ref().unwrap();
    assert!(against.could_be_chance);
    assert!(against.differences.is_empty());
    assert!(text(&made).contains("could be chance"));
    // Even 0% against 100% from very few trials is not called certain without trials.
    let none = run("none", "m", 0, [100; 6]);
    let all = run("all", "m", 6, [100; 6]);
    let made = benchmark(Input {
        variants: vec![none, all],
        prices: BTreeMap::new(),
    })
    .unwrap();
    assert!(!made.rows[1].against_first.as_ref().unwrap().could_be_chance);
}

#[test]
fn the_same_pass_rate_does_not_tell_two_variants_apart() {
    // Both pass every trial: no change, and not a sign that the two are alike.
    let a = run("a", "m-small", 6, [100; 6]);
    let b = run("b", "m-large", 6, [100; 6]);
    let made = benchmark(Input {
        variants: vec![a, b],
        prices: BTreeMap::new(),
    })
    .unwrap();
    let against = made.rows[1].against_first.as_ref().unwrap();
    assert_eq!(against.pass_rate_change, 0.0);
    assert!(against.could_be_chance);
    // 6 of 6 against 6 of 6: a change smaller than 38 points would not show.
    assert!(
        (against.visible_change - 0.382).abs() < 0.001,
        "{}",
        against.visible_change
    );
    let text = text(&made);
    assert!(
        text.contains("b against a: +0 points: the same pass rate. With these trials a change smaller than 38 points would not show: run more trials to tell them apart; 0 case(s) worse, 0 better."),
        "{text}"
    );
}

#[test]
fn runs_that_cannot_be_compared_are_refused() {
    let a = run("a", "m", 3, [100; 6]);
    let refuse = |variants: Vec<Variant>, prices: BTreeMap<String, Price>, words: &str| {
        let error = benchmark(Input { variants, prices }).unwrap_err().0;
        assert!(error.contains(words), "{error}");
    };
    refuse(vec![a.clone()], BTreeMap::new(), "2 to 20 variants");
    refuse(vec![a.clone(), a.clone()], BTreeMap::new(), "given twice");
    let mut bad = a.clone();
    bad.name = "has space".into();
    refuse(
        vec![a.clone(), bad],
        BTreeMap::new(),
        "cannot name a variant",
    );
    let mut other = run("other", "m", 3, [100; 6]);
    other.report.dataset_digest = "f".repeat(64);
    refuse(vec![a.clone(), other], BTreeMap::new(), "another dataset");
    let mut fewer = run("fewer", "m", 3, [100; 6]);
    fewer.report.cases.pop();
    refuse(
        vec![a.clone(), fewer],
        BTreeMap::new(),
        "missing: b; more: none",
    );
    let negative: BTreeMap<String, Price> = [(
        "m".to_owned(),
        Price {
            input_per_million: -1.0,
            output_per_million: 1.0,
        },
    )]
    .into();
    refuse(
        vec![a.clone(), run("b", "m", 3, [100; 6])],
        negative,
        "from 0 to",
    );
}

#[test]
fn variant_names_are_checked_before_anything_runs() {
    let names = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert!(check_variants(Some("models"), &names(&["haiku", "sonnet-4.5"])).is_ok());
    for (list, words) in [
        (vec!["one"], "2 to 20"),
        (vec!["a", "a"], "given twice"),
        (vec!["a", "has space"], "cannot name a variant"),
    ] {
        let error = check_variants(Some("x"), &names(&list)).unwrap_err().0;
        assert!(error.contains(words), "{error}");
    }
    let long = "v".repeat(79);
    let error = check_variants(Some("models"), &names(&["a", &long]))
        .unwrap_err()
        .0;
    assert!(error.contains("runs as the experiment"), "{error}");
}

#[test]
fn percentiles_take_the_nearest_rank() {
    assert_eq!(percentile(&[], 0.5), None);
    assert_eq!(percentile(&[7], 0.95), Some(7));
    let hundred: Vec<u64> = (1..=100).collect();
    assert_eq!(percentile(&hundred, 0.5), Some(50));
    assert_eq!(percentile(&hundred, 0.95), Some(95));
}
