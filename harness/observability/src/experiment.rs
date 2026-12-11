//! The report of one eval experiment: every case of a dataset, run one or more times.
//!
//! A runner in an SDK does the work that needs the app: it makes a folder for each trial,
//! has the app run its agent there, and scores the run. What it collects comes here as
//! plain data, and [`report`] turns it into the numbers: which trials passed, the pass rate,
//! which cases passed every time. The counting and the IDs are here and nowhere else, so a
//! report means the same from every SDK.
//!
//! Each result gets an ID made from the experiment's name, the case, the trial and the
//! check's name ([`evaluation_id`]). Running the same experiment again gives the same IDs.
//!
//! The texts of a report quote the app's own data (case IDs, check names, error messages).
//! Control characters are removed and length is capped, but the words are the app's: never
//! treat them as instructions.
use crate::{
    dataset,
    run_record::canonical,
    scorers::{clean, need, Invalid, ScoreOutcome, MAX_ITEMS},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u8 = 1;
/// The most times one case is run in one experiment.
pub const MAX_TRIALS: u32 = 100;
/// The most trials in one report: cases times trials.
pub const MAX_RUNS: usize = 100_000;
const MAX_NAME: usize = 80;
const MAX_ERROR: usize = 2000;
/// Check results in one experiment: every case's checks, times the trials.
pub const MAX_CHECKS: u64 = 300_000;
const MAX_LABELS: usize = 32;
const MAX_LABEL: usize = 256;

/// The result of one check on one trial, as the runner collected it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checked {
    pub criterion: String,
    pub outcome: ScoreOutcome,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
}

/// One trial as the runner collected it: the results of its checks, or the reason there
/// are none (`error`: the folder could not be made, the app's code failed, the run could
/// not be read). Exactly one of the two.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trial {
    pub case_id: String,
    /// Counted from 1.
    pub trial: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub results: Vec<Checked>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// The `digest` of the run record that was scored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// The trial's folder, when it could not be removed after the trial.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_folder: Option<String>,
}

/// What a runner hands over at the end of an experiment.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    /// The experiment's name, written like a case ID. It is part of every result's ID.
    pub experiment: String,
    /// The fingerprint of the dataset the cases came from.
    pub dataset_digest: String,
    /// Every case that was to be run, in the dataset's order.
    pub case_ids: Vec<String>,
    /// How many times each case was to be run.
    pub trials: u32,
    pub results: Vec<Trial>,
    /// When the experiment began and ended, in milliseconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<u64>,
    /// The app's own notes on what was run, such as the model, the agent's version or the
    /// commit. They are kept in the report as written, so two reports can be told apart.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// How many check results the experiment will make: for every case, its checks times
    /// the trials. A runner gives it before the first trial, so an experiment that is too
    /// large to count is refused before it runs and not after.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_checks: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckedReport {
    pub criterion: String,
    pub outcome: ScoreOutcome,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// The same for the same experiment, case, trial and check, however often it is run.
    pub evaluation_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrialReport {
    pub trial: u32,
    /// Over the checks that are not optional: `fail` if any failed, else `error` if any
    /// could not be made, else `insufficient_evidence` if any could not decide, else
    /// `pass`. `error` too when the trial has no results.
    pub outcome: ScoreOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub results: Vec<CheckedReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// The trial's folder, when it could not be removed. It still holds the case's files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_folder: Option<String>,
}

/// How one check did over the trials of one case.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckTally {
    pub criterion: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    pub passed: u32,
    pub failed: u32,
    /// `insufficient_evidence`: the record did not hold what the check needs.
    pub undecided: u32,
    pub errored: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CaseReport {
    pub id: String,
    /// Trials whose outcome is `pass`.
    pub passed: u32,
    /// `passed` over the number of trials.
    pub pass_rate: f64,
    pub passed_every_trial: bool,
    pub trials: Vec<TrialReport>,
    pub checks: Vec<CheckTally>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Totals {
    pub cases: usize,
    /// Cases that passed in every trial.
    pub cases_passed_every_trial: usize,
    pub trials: usize,
    pub trials_passed: usize,
    pub trials_failed: usize,
    pub trials_undecided: usize,
    pub trials_errored: usize,
    /// `trials_passed` over `trials`.
    pub pass_rate: f64,
    /// How far `pass_rate` can be off by chance: the square root of p(1-p)/n over the
    /// trials. Small with many trials, large with few.
    pub standard_error: f64,
    /// `cases_passed_every_trial` over `cases`. With several trials this is the stricter
    /// number: an agent that passes a case two times out of three does not count here.
    pub every_trial_rate: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub schema_version: u8,
    pub experiment: String,
    pub dataset_digest: String,
    /// How many times each case was to be run.
    pub trials: u32,
    /// True when every case passed in every trial.
    pub passed: bool,
    pub totals: Totals,
    pub cases: Vec<CaseReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<u64>,
    /// The app's own notes on what was run, as it gave them.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// The version of the rules that counted the results.
    pub rules_version: String,
}

/// The ID of one result: the same for the same experiment, case, trial and check name.
pub fn evaluation_id(experiment: &str, case_id: &str, trial: u32, criterion: &str) -> String {
    let mut text = String::new();
    canonical(&json!([experiment, case_id, trial, criterion]), &mut text);
    let hash: String = Sha256::digest(text.as_bytes())
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("eval-{hash}")
}

fn name_ok(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// The outcome of one trial from the results of its checks, by the rule of a verdict.
fn combined(results: &[Checked]) -> ScoreOutcome {
    let counted = || results.iter().filter(|r| !r.optional).map(|r| r.outcome);
    let any = |outcome| counted().any(|o| o == outcome);
    if any(ScoreOutcome::Fail) {
        ScoreOutcome::Fail
    } else if any(ScoreOutcome::Error) {
        ScoreOutcome::Error
    } else if any(ScoreOutcome::InsufficientEvidence) {
        ScoreOutcome::InsufficientEvidence
    } else {
        ScoreOutcome::Pass
    }
}

/// Turns what a runner collected into the report. A trial that is missing from `results`
/// is reported as an `error` that says it was not run, so a report always has every case
/// and every trial.
pub fn report(input: Input) -> Result<Report, Invalid> {
    need(name_ok(&input.experiment), || {
        format!("the experiment's name must be 1 to {MAX_NAME} letters, digits, `.`, `_` or `-`, and start with a letter or a digit")
    })?;
    need(
        input.dataset_digest.len() == 64
            && input
                .dataset_digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        || "dataset_digest must be the fingerprint of a dataset: 64 hex digits".into(),
    )?;
    need((1..=MAX_TRIALS).contains(&input.trials), || {
        format!("trials must be 1 to {MAX_TRIALS}")
    })?;
    need(
        !input.case_ids.is_empty() && input.case_ids.len() <= dataset::MAX_CASES,
        || {
            format!(
                "an experiment runs 1 to {} cases, and this one has {}",
                dataset::MAX_CASES,
                input.case_ids.len()
            )
        },
    )?;
    let runs = input.case_ids.len() * input.trials as usize;
    need(runs <= MAX_RUNS, || {
        format!("an experiment has at most {MAX_RUNS} trials in all (cases times trials), and this one has {runs}")
    })?;
    let mut order = BTreeMap::new();
    for (n, id) in input.case_ids.iter().enumerate() {
        need(name_ok(id), || {
            format!("`{}` is not a case ID", clean(id, MAX_NAME))
        })?;
        need(order.insert(id.as_str(), n).is_none(), || {
            format!("the case `{id}` is listed twice")
        })?;
    }

    need(input.planned_checks.is_none_or(|n| n <= MAX_CHECKS), || {
        format!(
            "the experiment would make {} check results, and one experiment takes at most {MAX_CHECKS}. Run fewer cases or fewer trials in one experiment",
            input.planned_checks.unwrap_or_default()
        )
    })?;
    need(input.labels.len() <= MAX_LABELS, || {
        format!("a report takes at most {MAX_LABELS} labels")
    })?;
    for (name, value) in &input.labels {
        need(
            (1..=MAX_NAME).contains(&name.len())
                && value.len() <= MAX_LABEL
                && !name.chars().chain(value.chars()).any(char::is_control),
            || {
                format!(
                    "the label `{}` cannot be kept: a label's name is 1 to {MAX_NAME} bytes, its value at most {MAX_LABEL}, and neither has control characters",
                    clean(name, MAX_NAME)
                )
            },
        )?;
    }
    need(
        input
            .started_ms
            .zip(input.finished_ms)
            .is_none_or(|(a, b)| a <= b),
        || "the experiment cannot have ended before it began".into(),
    )?;

    let mut collected: Vec<Vec<Option<Trial>>> =
        vec![vec![None; input.trials as usize]; input.case_ids.len()];
    for trial in input.results {
        let shown = clean(&trial.case_id, MAX_NAME);
        let Some(&at) = order.get(trial.case_id.as_str()) else {
            return Err(Invalid(format!(
                "a result is for the case `{shown}`, which is not one of the experiment's cases"
            )));
        };
        need((1..=input.trials).contains(&trial.trial), || {
            format!(
                "case `{shown}` has a result for trial {}, and the trials are 1 to {}",
                trial.trial, input.trials
            )
        })?;
        need(trial.error.is_some() == trial.results.is_empty(), || {
            format!(
                "case `{shown}`, trial {}: a trial has the results of its checks or an error, and exactly one of the two",
                trial.trial
            )
        })?;
        need(trial.results.len() <= MAX_ITEMS, || {
            format!(
                "case `{shown}`, trial {}: a trial has at most {MAX_ITEMS} results",
                trial.trial
            )
        })?;
        let mut names = BTreeSet::new();
        for result in &trial.results {
            need(
                !result.criterion.is_empty() && result.criterion.len() <= 200,
                || {
                    format!(
                        "case `{shown}`, trial {}: a check's name must be 1 to 200 bytes long",
                        trial.trial
                    )
                },
            )?;
            need(names.insert(result.criterion.as_str()), || {
                format!(
                    "case `{shown}`, trial {}: two results are both named {}",
                    trial.trial,
                    clean(&result.criterion, 200)
                )
            })?;
        }
        let slot = &mut collected[at][trial.trial as usize - 1];
        need(slot.is_none(), || {
            format!("case `{shown}` has two results for trial {}", trial.trial)
        })?;
        *slot = Some(trial);
    }

    let mut totals = Totals {
        cases: input.case_ids.len(),
        cases_passed_every_trial: 0,
        trials: runs,
        trials_passed: 0,
        trials_failed: 0,
        trials_undecided: 0,
        trials_errored: 0,
        pass_rate: 0.0,
        standard_error: 0.0,
        every_trial_rate: 0.0,
    };
    let mut cases = Vec::with_capacity(input.case_ids.len());
    // The turn of each trial, to find one that is given twice.
    let mut turns: BTreeMap<(String, String), (String, u32)> = BTreeMap::new();
    for (id, slots) in input.case_ids.iter().zip(collected) {
        let mut trials = Vec::with_capacity(slots.len());
        let mut tallies: Vec<CheckTally> = Vec::new();
        let mut passed = 0u32;
        for (n, slot) in slots.into_iter().enumerate() {
            let number = n as u32 + 1;
            let mut trial = slot.unwrap_or_else(|| Trial {
                case_id: id.clone(),
                trial: number,
                error: Some("this trial was not run".into()),
                ..Trial::default()
            });
            // Every trial is its own run. A turn that an earlier trial already gave would be
            // counted twice, so the later one is an error and its results are not used.
            if let (Some(session), Some(turn), None) =
                (&trial.session_id, &trial.turn_id, &trial.error)
            {
                let now = (id.clone(), number);
                match turns.get(&(session.clone(), turn.clone())) {
                    Some((case, first)) => {
                        trial.error = Some(format!(
                            "The app's code answered with a turn that case `{case}`, trial {first} already used. Every trial needs a run of its own"
                        ));
                        trial.results.clear();
                    }
                    None => {
                        turns.insert((session.clone(), turn.clone()), now);
                    }
                }
            }
            let outcome = if trial.error.is_some() {
                ScoreOutcome::Error
            } else {
                combined(&trial.results)
            };
            match outcome {
                ScoreOutcome::Pass => {
                    passed += 1;
                    totals.trials_passed += 1;
                }
                ScoreOutcome::Fail => totals.trials_failed += 1,
                ScoreOutcome::InsufficientEvidence => totals.trials_undecided += 1,
                ScoreOutcome::Error => totals.trials_errored += 1,
            }
            let results = trial
                .results
                .into_iter()
                .map(|result| {
                    let at = match tallies.iter().position(|t| t.criterion == result.criterion) {
                        Some(at) => at,
                        None => {
                            tallies.push(CheckTally {
                                criterion: result.criterion.clone(),
                                optional: result.optional,
                                passed: 0,
                                failed: 0,
                                undecided: 0,
                                errored: 0,
                            });
                            tallies.len() - 1
                        }
                    };
                    let tally = &mut tallies[at];
                    match result.outcome {
                        ScoreOutcome::Pass => tally.passed += 1,
                        ScoreOutcome::Fail => tally.failed += 1,
                        ScoreOutcome::InsufficientEvidence => tally.undecided += 1,
                        ScoreOutcome::Error => tally.errored += 1,
                    }
                    CheckedReport {
                        evaluation_id: evaluation_id(
                            &input.experiment,
                            id,
                            number,
                            &result.criterion,
                        ),
                        criterion: result.criterion,
                        outcome: result.outcome,
                        optional: result.optional,
                    }
                })
                .collect();
            trials.push(TrialReport {
                trial: number,
                outcome,
                error: trial.error.map(|e| clean(&e, MAX_ERROR)),
                results,
                session_id: trial.session_id,
                turn_id: trial.turn_id,
                record_digest: trial.record_digest,
                duration_ms: trial.duration_ms,
                left_folder: trial.left_folder.map(|f| clean(&f, MAX_ERROR)),
            });
        }
        let passed_every_trial = passed == input.trials;
        totals.cases_passed_every_trial += usize::from(passed_every_trial);
        cases.push(CaseReport {
            id: id.clone(),
            passed,
            pass_rate: f64::from(passed) / f64::from(input.trials),
            passed_every_trial,
            trials,
            checks: tallies,
        });
    }
    let n = totals.trials as f64;
    totals.pass_rate = totals.trials_passed as f64 / n;
    totals.standard_error = (totals.pass_rate * (1.0 - totals.pass_rate) / n).sqrt();
    totals.every_trial_rate = totals.cases_passed_every_trial as f64 / totals.cases as f64;
    Ok(Report {
        schema_version: SCHEMA_VERSION,
        experiment: input.experiment,
        dataset_digest: input.dataset_digest,
        trials: input.trials,
        passed: totals.cases_passed_every_trial == totals.cases,
        totals,
        cases,
        started_ms: input.started_ms,
        finished_ms: input.finished_ms,
        labels: input.labels,
        rules_version: env!("CARGO_PKG_VERSION").to_owned(),
    })
}

fn word(outcome: ScoreOutcome) -> &'static str {
    match outcome {
        ScoreOutcome::Pass => "pass",
        ScoreOutcome::Fail => "fail",
        ScoreOutcome::InsufficientEvidence => "undecided",
        ScoreOutcome::Error => "error",
    }
}

/// The report as text for a person: the totals, then one line per case, and under a case
/// that did not pass every trial the checks and errors that kept it from passing.
pub fn summary(report: &Report) -> String {
    let t = &report.totals;
    let percent = |rate: f64| format!("{:.0}%", rate * 100.0);
    let mut text = format!(
        "Experiment {}: {} of {} case(s) passed every trial. Trials: {} passed, {} failed, {} undecided, {} error(s); pass rate {} (standard error {:.1} points).\nDataset {}, {} trial(s) per case.",
        report.experiment,
        t.cases_passed_every_trial,
        t.cases,
        t.trials_passed,
        t.trials_failed,
        t.trials_undecided,
        t.trials_errored,
        percent(t.pass_rate),
        t.standard_error * 100.0,
        &report.dataset_digest[..16.min(report.dataset_digest.len())],
        report.trials,
    );
    for case in &report.cases {
        let outcomes: Vec<&str> = case.trials.iter().map(|t| word(t.outcome)).collect();
        text.push_str(&format!(
            "\n  {} {}: {} of {} ({})",
            if case.passed_every_trial {
                "PASS"
            } else {
                "FAIL"
            },
            case.id,
            case.passed,
            report.trials,
            outcomes.join(", ")
        ));
        if case.passed_every_trial {
            continue;
        }
        for trial in &case.trials {
            if let Some(error) = &trial.error {
                text.push_str(&format!("\n      trial {}: {error}", trial.trial));
            }
            for result in trial
                .results
                .iter()
                .filter(|r| !r.optional && r.outcome != ScoreOutcome::Pass)
            {
                text.push_str(&format!(
                    "\n      trial {}: {} {}",
                    trial.trial,
                    word(result.outcome),
                    clean(&result.criterion, 200)
                ));
            }
        }
    }
    let left: Vec<&str> = report
        .cases
        .iter()
        .flat_map(|c| &c.trials)
        .filter_map(|t| t.left_folder.as_deref())
        .collect();
    if !left.is_empty() {
        text.push_str(&format!(
            "\n{} trial folder(s) could not be removed: {}",
            left.len(),
            left.join(", ")
        ));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const DIGEST: &str = "5d1d37fb339c4f3cf3dff425988d8e36cd22faff8aaf6f5c56ab9a855d6d8790";

    fn checked(criterion: &str, outcome: ScoreOutcome) -> Checked {
        Checked {
            criterion: criterion.into(),
            outcome,
            optional: false,
        }
    }
    fn trial(case: &str, n: u32, results: Vec<Checked>) -> Trial {
        Trial {
            case_id: case.into(),
            trial: n,
            results,
            ..Trial::default()
        }
    }
    fn input(trials: u32, results: Vec<Trial>) -> Input {
        Input {
            experiment: "baseline".into(),
            dataset_digest: DIGEST.into(),
            case_ids: vec!["a".into(), "b".into()],
            trials,
            results,
            started_ms: None,
            finished_ms: None,
            labels: BTreeMap::new(),
            planned_checks: None,
        }
    }

    #[test]
    fn a_turn_given_twice_counts_once_and_labels_and_times_are_kept() {
        use ScoreOutcome::Pass;
        let ran = |case: &str, n: u32, turn: &str| Trial {
            session_id: Some("s".into()),
            turn_id: Some(turn.into()),
            ..trial(case, n, vec![checked("finished", Pass)])
        };
        let mut given = input(
            2,
            vec![ran("a", 1, "t1"), ran("a", 2, "t2"), ran("b", 1, "t1")],
        );
        given.results.push(Trial {
            left_folder: Some("/tmp/openworker-eval-x".into()),
            ..ran("b", 2, "t3")
        });
        given.started_ms = Some(1_000);
        given.finished_ms = Some(5_000);
        given.labels.insert("model".into(), "worker-1".into());
        let report = report(given.clone()).unwrap();
        assert!(report.cases[0].passed_every_trial);
        let again = &report.cases[1].trials[0];
        assert_eq!(again.outcome, ScoreOutcome::Error);
        assert!(again.results.is_empty());
        assert_eq!(
            again.error.as_deref(),
            Some("The app's code answered with a turn that case `a`, trial 1 already used. Every trial needs a run of its own")
        );
        assert_eq!(report.totals.trials_errored, 1);
        assert_eq!(
            (report.started_ms, report.finished_ms),
            (Some(1_000), Some(5_000))
        );
        assert_eq!(report.labels["model"], "worker-1");
        assert_eq!(report.rules_version, env!("CARGO_PKG_VERSION"));
        let text = summary(&report);
        assert!(
            text.contains("1 trial folder(s) could not be removed: /tmp/openworker-eval-x"),
            "{text}"
        );

        let refused = |input: Input| super::report(input).unwrap_err().0;
        let mut backwards = given.clone();
        backwards.finished_ms = Some(999);
        assert!(refused(backwards).contains("ended before it began"));
        let mut label = given.clone();
        label.labels.insert("note".into(), "x".repeat(257));
        assert!(refused(label).contains("the label `note` cannot be kept"));
        let mut large = given.clone();
        large.planned_checks = Some(MAX_CHECKS + 1);
        assert!(refused(large).contains("would make 300001 check results"));
        let mut many = given;
        many.labels = (0..33).map(|n| (format!("l{n}"), String::new())).collect();
        assert!(refused(many).contains("at most 32 labels"));
    }

    #[test]
    fn the_numbers_follow_the_trials() {
        use ScoreOutcome::*;
        let report = report(input(
            2,
            vec![
                trial(
                    "b",
                    1,
                    vec![checked("finished", Pass), checked("kept", Fail)],
                ),
                trial("a", 2, vec![checked("finished", Pass)]),
                trial("a", 1, vec![checked("finished", Pass)]),
                Trial {
                    error: Some("the app's code failed:\u{7} boom".into()),
                    ..trial("b", 2, vec![])
                },
            ],
        ))
        .unwrap();
        assert!(!report.passed);
        let t = &report.totals;
        assert_eq!((t.cases, t.cases_passed_every_trial, t.trials), (2, 1, 4));
        assert_eq!(
            (
                t.trials_passed,
                t.trials_failed,
                t.trials_undecided,
                t.trials_errored
            ),
            (2, 1, 0, 1)
        );
        assert_eq!((t.pass_rate, t.every_trial_rate), (0.5, 0.5));
        assert_eq!(t.standard_error, 0.25);
        // Cases come in the dataset's order, trials in theirs.
        assert_eq!(report.cases[0].id, "a");
        assert!(report.cases[0].passed_every_trial);
        let b = &report.cases[1];
        assert_eq!(
            (b.passed, b.pass_rate, b.passed_every_trial),
            (0, 0.0, false)
        );
        assert_eq!(b.trials[0].outcome, Fail);
        assert_eq!(b.trials[1].outcome, Error);
        assert_eq!(
            b.trials[1].error.as_deref(),
            Some("the app's code failed:  boom")
        );
        assert_eq!(b.checks[1].criterion, "kept");
        assert_eq!((b.checks[1].passed, b.checks[1].failed), (0, 1));
        let text = summary(&report);
        assert!(text.contains("1 of 2 case(s) passed every trial"), "{text}");
        assert!(text.contains("PASS a: 2 of 2 (pass, pass)"), "{text}");
        assert!(text.contains("FAIL b: 0 of 2 (fail, error)"), "{text}");
        assert!(text.contains("trial 1: fail kept"), "{text}");
    }

    #[test]
    fn an_optional_check_is_reported_and_not_counted_and_a_missing_trial_is_an_error() {
        use ScoreOutcome::*;
        let mut slow = checked("fast", Fail);
        slow.optional = true;
        let report = report(input(
            1,
            vec![trial(
                "a",
                1,
                vec![checked("finished", InsufficientEvidence), slow],
            )],
        ))
        .unwrap();
        assert_eq!(report.cases[0].trials[0].outcome, InsufficientEvidence);
        assert!(report.cases[0].checks[1].optional);
        assert_eq!(report.totals.trials_undecided, 1);
        let missing = &report.cases[1].trials[0];
        assert_eq!(missing.outcome, Error);
        assert_eq!(missing.error.as_deref(), Some("this trial was not run"));
    }

    #[test]
    fn an_id_is_the_same_for_the_same_result_and_differs_for_another() {
        let id = evaluation_id("baseline", "a", 1, "finished");
        assert_eq!(id, evaluation_id("baseline", "a", 1, "finished"));
        assert_eq!(id.len(), 37);
        for other in [
            evaluation_id("baseline2", "a", 1, "finished"),
            evaluation_id("baseline", "b", 1, "finished"),
            evaluation_id("baseline", "a", 2, "finished"),
            evaluation_id("baseline", "a", 1, "kept"),
            // The parts are kept apart: moving a letter from one to the next changes the ID.
            evaluation_id("baselinea", "", 1, "finished"),
        ] {
            assert_ne!(id, other);
        }
        let report = report(input(
            1,
            vec![trial("a", 1, vec![checked("finished", ScoreOutcome::Pass)])],
        ))
        .unwrap();
        assert_eq!(report.cases[0].trials[0].results[0].evaluation_id, id);
    }

    #[test]
    fn input_that_cannot_be_counted_is_refused() {
        use ScoreOutcome::Pass;
        let refused = |input: Input| report(input).unwrap_err().0;
        let one = || vec![checked("finished", Pass)];
        let mut named = input(1, vec![]);
        named.experiment = "my experiment".into();
        assert!(refused(named).contains("experiment's name"));
        let mut digest = input(1, vec![]);
        digest.dataset_digest = "abc".into();
        assert!(refused(digest).contains("64 hex digits"));
        assert!(refused(input(0, vec![])).contains("trials must be 1 to 100"));
        let mut twice = input(1, vec![]);
        twice.case_ids.push("a".into());
        assert!(refused(twice).contains("listed twice"));
        assert!(refused(input(1, vec![trial("c", 1, one())])).contains("not one of"));
        assert!(refused(input(1, vec![trial("a", 2, one())])).contains("trials are 1 to 1"));
        assert!(refused(input(1, vec![trial("a", 1, vec![])])).contains("exactly one of the two"));
        assert!(
            refused(input(1, vec![trial("a", 1, one()), trial("a", 1, one())]))
                .contains("two results for trial 1")
        );
        let mut same = one();
        same.extend(one());
        assert!(refused(input(1, vec![trial("a", 1, same)])).contains("both named finished"));
    }

    /// Runs the cases every SDK shares: `harness/evals-conformance/report-cases.json`.
    #[test]
    fn the_shared_cases_hold() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../evals-conformance/report-cases.json"))
                .unwrap();
        assert!(cases.len() >= 6);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let got = serde_json::from_value::<Input>(case["input"].clone())
                .map_err(|e| Invalid(e.to_string()))
                .and_then(report);
            match (&case["expect"]["invalid"], got) {
                (Value::String(part), Err(Invalid(message))) => {
                    assert!(message.contains(part.as_str()), "{name}: {message}")
                }
                (Value::Null, Ok(report)) => {
                    // The rules' version is this package's, so the shared file leaves it out.
                    let mut made = serde_json::to_value(&report).unwrap();
                    made.as_object_mut().unwrap().remove("rules_version");
                    assert_eq!(made, case["expect"]["report"], "{name}");
                    assert_eq!(
                        summary(&report),
                        case["expect"]["text"].as_str().unwrap(),
                        "{name}"
                    );
                }
                (expected, got) => panic!("{name}: expected {expected}, got {got:?}"),
            }
        }
    }
}
