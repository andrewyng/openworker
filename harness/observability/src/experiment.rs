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
    run_record::{canonical, UsageSplit},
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
/// The longest reason a report keeps for one result.
const MAX_REASON: usize = 500;
/// Check results in one experiment: every case's checks, times the trials.
pub const MAX_CHECKS: u64 = 300_000;
const MAX_LABELS: usize = 32;
const MAX_LABEL: usize = 256;
/// How many of the slowest trials a report names.
const SLOWEST: usize = 3;

fn is_zero(n: &usize) -> bool {
    *n == 0
}
fn is_false(b: &bool) -> bool {
    !*b
}

/// Which cases of a dataset an experiment runs. A case is run when its ID is in `ids`
/// (or `ids` is empty) and it has one of the `tags` (or `tags` is empty).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Only {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// A trial as one line of a results file: the trial, and the experiment and dataset it
/// belongs to. A runner writes one such line as soon as a trial is scored.
pub fn results_line(experiment: &str, dataset_digest: &str, trial: &Trial) -> String {
    let line = Trial {
        experiment: Some(experiment.to_owned()),
        dataset_digest: Some(dataset_digest.to_owned()),
        ..trial.clone()
    };
    serde_json::to_string(&line).unwrap_or_default()
}

/// One experiment as a list of saved experiments shows it: enough to tell runs apart and
/// pick two to compare. The whole report is read by its name.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Listed {
    pub experiment: String,
    /// When the report was saved, in milliseconds since 1970.
    pub saved_ms: u64,
    pub dataset_digest: String,
    pub passed: bool,
    pub pass_rate: f64,
    pub cases: usize,
    pub trials: usize,
    pub trials_passed: usize,
    pub trials_errored: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// The agents and models the trials ran with, in the order first seen.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ran_with: Vec<RanWith>,
}
/// An agent and the model it used.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RanWith {
    pub agent: String,
    pub model: String,
}
/// How a report is listed once saved at `saved_ms`.
pub fn listed(report: &Report, saved_ms: u64) -> Listed {
    let mut ran_with: Vec<RanWith> = vec![];
    for s in &report.setups {
        let one = RanWith {
            agent: s.setup.agent.clone(),
            model: s.setup.model.clone(),
        };
        if !ran_with.contains(&one) {
            ran_with.push(one);
        }
    }
    Listed {
        experiment: report.experiment.clone(),
        saved_ms,
        dataset_digest: report.dataset_digest.clone(),
        passed: report.passed,
        pass_rate: report.totals.pass_rate,
        cases: report.totals.cases,
        trials: report.totals.trials,
        trials_passed: report.totals.trials_passed,
        trials_errored: report.totals.trials_errored,
        started_ms: report.started_ms,
        finished_ms: report.finished_ms,
        labels: report.labels.clone(),
        ran_with,
    }
}
/// The sessions a report's trials ran in. A saved report names them and can quote them (a
/// check's reason), so deleting one of these sessions deletes the saved report too.
pub fn sessions(report: &Report) -> BTreeSet<String> {
    report
        .cases
        .iter()
        .flat_map(|c| c.trials.iter())
        .filter_map(|t| t.session_id.clone())
        .collect()
}
/// The most bytes a saved report may have, as JSON text: as much as the engine takes in one
/// upload of results.
pub const MAX_SAVED_REPORT_BYTES: usize = 128 * 1024 * 1024;

/// A trial's run record as one line of a records file: the record the checks read, with the
/// experiment, case and trial it belongs to. A runner writes it before the trial's line in the
/// results file, so a run that stops in between runs the trial again and writes a second line
/// for it: the last line of a case and trial is the run that was scored.
pub fn records_line(experiment: &str, trial: &Trial, record: &serde_json::Value) -> String {
    let mut line = json!({
        "experiment": experiment,
        "case_id": trial.case_id,
        "trial": trial.trial,
        "session_id": trial.session_id,
        "turn_id": trial.turn_id,
        "record_digest": trial.record_digest,
        "record": record,
    });
    if let Some(from) = &trial.from_turn_id {
        line["from_turn_id"] = json!(from);
    }
    line.to_string()
}

/// The tokens one trial used, from the `usage` of its run record: every model call of the
/// run, the agent's, the reviewer's and any other. `None` for a count that a part with
/// calls did not report.
fn spent(usage: &UsageSplit) -> (Option<u64>, Option<u64>) {
    let parts = [&usage.agent, &usage.reviewer, &usage.other];
    let sum = |pick: fn(&crate::run_record::Tokens) -> Option<u64>| {
        parts.iter().try_fold(0u64, |total, part| {
            if part.calls == 0 {
                Some(total)
            } else {
                pick(part).map(|n| total.saturating_add(n))
            }
        })
    };
    (sum(|t| t.input), sum(|t| t.output))
}
fn add(total: Option<u64>, more: Option<u64>) -> Option<u64> {
    match (total, more) {
        (Some(a), Some(b)) => Some(a.saturating_add(b)),
        (a, b) => a.or(b),
    }
}

/// What one trial ran with: the agent, the model and the fingerprints of the agent's bundle
/// and of its tools, as the run record has them. Two trials with the same setup ran the same
/// agent with the same tools on the same model.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Setup {
    pub agent: String,
    pub model: String,
    pub bundle_digest: String,
    pub tool_schema_digest: String,
}
impl From<&crate::run_record::Config> for Setup {
    fn from(config: &crate::run_record::Config) -> Self {
        Setup {
            agent: config.agent.clone(),
            model: config.model.clone(),
            bundle_digest: config.bundle_digest.clone(),
            tool_schema_digest: config.tool_schema_digest.clone(),
        }
    }
}
impl Setup {
    /// The setup in a few words, digests cut to 12 digits.
    fn words(&self) -> String {
        let short = |d: &str| clean(&d[..12.min(d.len())], 12);
        format!(
            "agent {}, model {}, bundle {}, tools {}",
            clean(&self.agent, MAX_LABEL),
            clean(&self.model, MAX_LABEL),
            short(&self.bundle_digest),
            short(&self.tool_schema_digest)
        )
    }
}

/// One setup of an experiment, and how many of its trials ran with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupCount {
    #[serde(flatten)]
    pub setup: Setup,
    pub trials: usize,
}

/// The result of one check on one trial, as the runner collected it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checked {
    pub criterion: String,
    pub outcome: ScoreOutcome,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// For a judge's result: who judged and what it cost, as the result's `settings.judge`
    /// says. A saved score names the judge model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge: Option<crate::judge::Made>,
    /// The check's reason. Kept in the report and in a saved score.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The number the check measured, for checks that measure one. The report gives its
    /// mean, lowest and highest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    /// What made the result, as on a [`crate::scorers::ScoreResult`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}
impl Checked {
    /// The runner's form of one result of a verdict.
    pub fn of(result: &crate::scorers::ScoreResult) -> Self {
        Self {
            criterion: result.criterion.clone(),
            outcome: result.outcome,
            optional: result.optional,
            judge: crate::watch::made_by(result),
            reason: Some(result.reason.clone()).filter(|r| !r.is_empty()),
            value: result.value.filter(|v| v.is_finite()),
            kind: result.kind.clone(),
            version: result.version.clone(),
        }
    }
}

/// One trial as the runner collected it: the results of its checks, or the reason there
/// are none (`error`: the folder could not be made, the app's code failed, the run could
/// not be read). Exactly one of the two.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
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
    /// For a conversation: its first turn; `turn_id` is its last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_turn_id: Option<String>,
    /// The `digest` of the run record that was scored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// The trial's folder, when it could not be removed after the trial.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_folder: Option<String>,
    /// The `usage` of the run record that was scored, as it is there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageSplit>,
    /// What the trial ran with, from the `config` of its run record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<Setup>,
    /// On a line of a results file: the experiment and the dataset the trial belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub experiment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dataset_digest: Option<String>,
}

/// What a runner hands over at the end of an experiment.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    /// The experiment's name, written like a case ID. It is part of every result's ID.
    pub experiment: String,
    /// The fingerprint of the dataset the cases came from.
    pub dataset_digest: String,
    /// Every case of the dataset, in its order. With `only`, the experiment runs some of them.
    pub case_ids: Vec<String>,
    /// The tags of each case, in the order of `case_ids`. Needed when `only` names tags.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub case_tags: Vec<Vec<String>>,
    /// How many checks each case makes, in the order of `case_ids`. A runner gives it
    /// before the first trial, so an experiment too large to count is refused before it
    /// runs and not after.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub case_checks: Vec<u32>,
    /// Run only some of the cases.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only: Option<Only>,
    /// The share of trials, 0 to 1, that must pass for the experiment to pass. Without it,
    /// every case must pass every trial.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_mark: Option<f64>,
    /// How many times each case was to be run.
    pub trials: u32,
    pub results: Vec<Trial>,
    /// The text of a results file from an earlier, interrupted run of this experiment. Its
    /// scored trials are counted as if they were in `results`; a trial in `results`
    /// replaces the same trial from the file. A trial that ended in an error there is
    /// left out, so a runner runs it again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub results_file_text: Option<String>,
    /// When the experiment began and ended, in milliseconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<u64>,
    /// The app's own notes on what was run, such as the model, the agent's version or the
    /// commit. They are kept in the report as written, so two reports can be told apart.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckedReport {
    pub criterion: String,
    pub outcome: ScoreOutcome,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// The number the check measured, when it measures one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    /// Why the check passed or did not, in the check's words, with keys and tokens masked and
    /// at most 500 characters. The report's text prints only the reasons of results that did
    /// not pass.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// What made the result: the check's type, `judge` or `custom`, as the result said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The version a check written as code was given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// For a judge: its model, the rule's fingerprint, and the calls and tokens it took.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge: Option<crate::judge::Made>,
    /// The same for the same experiment, case, trial and check, however often it is run.
    pub evaluation_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
    /// For a conversation: its first turn; `turn_id` is its last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// The trial's folder, when it could not be removed. It still holds the case's files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_folder: Option<String>,
    /// Tokens the run's model calls used, when the run record has them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    /// True when the trial was taken from the results file of an earlier run.
    #[serde(default, skip_serializing_if = "is_false")]
    pub resumed: bool,
}

/// How one check did over the trials of one case, or, in the report's `checks`, over every
/// trial of every case.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckTally {
    pub criterion: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    pub passed: u32,
    pub failed: u32,
    /// `insufficient_evidence`: the record did not hold what the check needs.
    pub undecided: u32,
    pub errored: u32,
    /// For a check that measures a number (a grade, a share of facts, tokens): over the
    /// results that have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Measured>,
}
impl CheckTally {
    fn new(criterion: &str, optional: bool) -> Self {
        Self {
            criterion: criterion.to_owned(),
            optional,
            passed: 0,
            failed: 0,
            undecided: 0,
            errored: 0,
            values: None,
        }
    }
    fn count(&mut self, outcome: ScoreOutcome, value: Option<f64>) {
        match outcome {
            ScoreOutcome::Pass => self.passed += 1,
            ScoreOutcome::Fail => self.failed += 1,
            ScoreOutcome::InsufficientEvidence => self.undecided += 1,
            ScoreOutcome::Error => self.errored += 1,
        }
        if let Some(value) = value.filter(|v| v.is_finite()) {
            let one = Measured {
                count: 1,
                mean: value,
                min: value,
                max: value,
            };
            self.values = Some(match self.values.take() {
                Some(seen) => seen.with(&one),
                None => one,
            });
        }
    }
    fn add(&mut self, other: &CheckTally) {
        self.passed += other.passed;
        self.failed += other.failed;
        self.undecided += other.undecided;
        self.errored += other.errored;
        self.values = match (self.values.take(), &other.values) {
            (Some(a), Some(b)) => Some(a.with(b)),
            (a, b) => a.or_else(|| b.clone()),
        };
    }
}

/// The numbers a check measured.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Measured {
    pub count: u32,
    pub mean: f64,
    pub min: f64,
    pub max: f64,
}
impl Measured {
    fn with(&self, other: &Measured) -> Measured {
        let count = self.count + other.count;
        Measured {
            count,
            mean: (self.mean * f64::from(self.count) + other.mean * f64::from(other.count))
                / f64::from(count),
            min: self.min.min(other.min),
            max: self.max.max(other.max),
        }
    }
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
    /// Over the trials that have them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// One of the slowest trials of an experiment.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Slow {
    pub case_id: String,
    pub trial: u32,
    pub duration_ms: u64,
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
    /// Tokens and time over the trials that have them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Trials that were scored and whose run record has no token counts.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub trials_without_tokens: usize,
    /// Trials taken from the results file of an earlier run.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub trials_resumed: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub schema_version: u8,
    pub experiment: String,
    pub dataset_digest: String,
    /// How many times each case was to be run.
    pub trials: u32,
    /// With a pass mark: true when the pass rate reaches it. Without one: true when every
    /// case passed in every trial.
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_mark: Option<f64>,
    /// When only some cases were run: which, and how many cases the dataset has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only: Option<Only>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cases_in_dataset: Option<usize>,
    pub totals: Totals,
    /// Each check over every trial of every case, in the order first seen: how often it
    /// passed, and for a check that measures a number, the mean, lowest and highest.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<CheckTally>,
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
    /// The slowest trials, slowest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub slowest: Vec<Slow>,
    /// What the trials ran with, in the order first seen. More than one means the agent,
    /// the model or the tools changed during the experiment.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setups: Vec<SetupCount>,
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

pub(crate) fn name_ok(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// The outcome of one trial, as the report counts it: `error` when it has an error, else
/// the outcome of its checks by the rule of a verdict.
pub fn trial_outcome(trial: &Trial) -> ScoreOutcome {
    if trial.error.is_some() {
        ScoreOutcome::Error
    } else {
        combined(&trial.results)
    }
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

/// The positions in `case_ids` of the cases the experiment runs.
fn pick(input: &Input) -> Result<Vec<usize>, Invalid> {
    let every = (0..input.case_ids.len()).collect();
    let Some(only) = &input.only else {
        return Ok(every);
    };
    need(!only.ids.is_empty() || !only.tags.is_empty(), || {
        "`only` must name at least one case ID or tag".into()
    })?;
    need(
        only.ids.len() <= dataset::MAX_CASES && only.tags.len() <= 200,
        || {
            format!(
                "`only` names at most {} case IDs and 200 tags",
                dataset::MAX_CASES
            )
        },
    )?;
    for id in &only.ids {
        need(input.case_ids.contains(id), || {
            format!(
                "`only` names the case `{}`, which is not in the dataset",
                clean(id, MAX_NAME)
            )
        })?;
    }
    let tags_of = |n: usize| input.case_tags.get(n).map_or(&[][..], Vec::as_slice);
    for tag in &only.tags {
        need(
            (0..input.case_ids.len()).any(|n| tags_of(n).contains(tag)),
            || {
                format!(
                    "`only` names the tag `{}`, and no case of the dataset has it",
                    clean(tag, MAX_NAME)
                )
            },
        )?;
    }
    let picked: Vec<usize> = (0..input.case_ids.len())
        .filter(|&n| {
            (only.ids.is_empty() || only.ids.contains(&input.case_ids[n]))
                && (only.tags.is_empty() || tags_of(n).iter().any(|t| only.tags.contains(t)))
        })
        .collect();
    need(!picked.is_empty(), || {
        "no case is both named in `only.ids` and has one of `only.tags`".into()
    })?;
    Ok(picked)
}

/// Where a trial goes among the experiment's cases, after checking it can be counted.
fn place(trial: &Trial, order: &BTreeMap<&str, usize>, trials: u32) -> Result<usize, String> {
    let shown = clean(&trial.case_id, MAX_NAME);
    let Some(&at) = order.get(trial.case_id.as_str()) else {
        return Err(format!(
            "a result is for the case `{shown}`, which is not one of the experiment's cases"
        ));
    };
    if !(1..=trials).contains(&trial.trial) {
        return Err(format!(
            "case `{shown}` has a result for trial {}, and the trials are 1 to {trials}",
            trial.trial
        ));
    }
    if trial.error.is_some() != trial.results.is_empty() {
        return Err(format!(
            "case `{shown}`, trial {}: a trial has the results of its checks or an error, and exactly one of the two",
            trial.trial
        ));
    }
    if trial.results.len() > MAX_ITEMS {
        return Err(format!(
            "case `{shown}`, trial {}: a trial has at most {MAX_ITEMS} results",
            trial.trial
        ));
    }
    let mut names = BTreeSet::new();
    for result in &trial.results {
        if result.criterion.is_empty() || result.criterion.len() > 200 {
            return Err(format!(
                "case `{shown}`, trial {}: a check's name must be 1 to 200 bytes long",
                trial.trial
            ));
        }
        if !names.insert(result.criterion.as_str()) {
            return Err(format!(
                "case `{shown}`, trial {}: two results are both named {}",
                trial.trial,
                clean(&result.criterion, 200)
            ));
        }
    }
    Ok(at)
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
    let mut all = BTreeSet::new();
    for id in &input.case_ids {
        need(name_ok(id), || {
            format!("`{}` is not a case ID", clean(id, MAX_NAME))
        })?;
        need(all.insert(id.as_str()), || {
            format!("the case `{id}` is listed twice")
        })?;
    }
    need(
        input.case_tags.is_empty() || input.case_tags.len() == input.case_ids.len(),
        || "case_tags must give the tags of every case, in the order of case_ids".into(),
    )?;
    need(
        input.case_checks.is_empty() || input.case_checks.len() == input.case_ids.len(),
        || {
            "case_checks must give the number of checks of every case, in the order of case_ids"
                .into()
        },
    )?;
    let picked = pick(&input)?;
    let runs = picked.len() * input.trials as usize;
    need(runs <= MAX_RUNS, || {
        format!("an experiment has at most {MAX_RUNS} trials in all (cases times trials), and this one has {runs}")
    })?;
    if !input.case_checks.is_empty() {
        let planned: u64 = picked
            .iter()
            .map(|&n| u64::from(input.case_checks[n]) * u64::from(input.trials))
            .sum();
        need(planned <= MAX_CHECKS, || {
            format!(
                "the experiment would make {planned} check results, and one experiment takes at most {MAX_CHECKS}. Run fewer cases or fewer trials in one experiment"
            )
        })?;
    }
    let ids: Vec<String> = picked.iter().map(|&n| input.case_ids[n].clone()).collect();
    let order: BTreeMap<&str, usize> = ids
        .iter()
        .enumerate()
        .map(|(at, id)| (id.as_str(), at))
        .collect();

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
    need(
        input.pass_mark.is_none_or(|m| (0.0..=1.0).contains(&m)),
        || "pass_mark must be a share of the trials, from 0 to 1 (0.9 is 90%)".into(),
    )?;

    // Every trial has one place: from the results file of an earlier run, then replaced
    // by one in `results`.
    let mut collected: Vec<Vec<Option<Trial>>> = vec![vec![None; input.trials as usize]; ids.len()];
    let mut from_file = vec![vec![false; input.trials as usize]; ids.len()];
    if let Some(text) = &input.results_file_text {
        let lines: Vec<&str> = text.split('\n').collect();
        for (n, line) in lines.iter().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            let number = n + 1;
            let parsed = serde_json::from_str::<Trial>(line);
            // A last line without its end was cut short when the earlier run stopped.
            if parsed.is_err() && n + 1 == lines.len() {
                continue;
            }
            let trial = parsed.map_err(|e| {
                Invalid(format!(
                    "the results file, line {number}, is not a trial of a results file: {e}"
                ))
            })?;
            let (Some(experiment), Some(digest)) = (&trial.experiment, &trial.dataset_digest)
            else {
                return Err(Invalid(format!(
                    "the results file, line {number}, does not say which experiment and dataset it belongs to"
                )));
            };
            need(*experiment == input.experiment, || {
                format!(
                    "the results file, line {number}, is from the experiment `{}`, and this is `{}`. Use another results file for another experiment",
                    clean(experiment, MAX_NAME),
                    input.experiment
                )
            })?;
            need(*digest == input.dataset_digest, || {
                format!(
                    "the results file, line {number}, is from another version of the dataset. Use another results file, or remove this one to start again"
                )
            })?;
            let at = place(&trial, &order, input.trials).map_err(|e| {
                Invalid(format!("the results file, line {number}: {e}. A run that picks other cases needs another results file"))
            })?;
            // A trial that ended in an error is run again.
            if trial.error.is_some() {
                continue;
            }
            let slot = trial.trial as usize - 1;
            from_file[at][slot] = true;
            collected[at][slot] = Some(Trial {
                experiment: None,
                dataset_digest: None,
                ..trial
            });
        }
    }
    let mut given = vec![vec![false; input.trials as usize]; ids.len()];
    for trial in input.results {
        let at = place(&trial, &order, input.trials).map_err(Invalid)?;
        let slot = trial.trial as usize - 1;
        need(!given[at][slot], || {
            format!(
                "case `{}` has two results for trial {}",
                clean(&trial.case_id, MAX_NAME),
                trial.trial
            )
        })?;
        given[at][slot] = true;
        from_file[at][slot] = false;
        collected[at][slot] = Some(Trial {
            experiment: None,
            dataset_digest: None,
            ..trial
        });
    }

    let mut totals = Totals {
        cases: ids.len(),
        cases_passed_every_trial: 0,
        trials: runs,
        trials_passed: 0,
        trials_failed: 0,
        trials_undecided: 0,
        trials_errored: 0,
        pass_rate: 0.0,
        standard_error: 0.0,
        every_trial_rate: 0.0,
        input_tokens: None,
        output_tokens: None,
        duration_ms: None,
        trials_without_tokens: 0,
        trials_resumed: 0,
    };
    let mut cases = Vec::with_capacity(ids.len());
    let mut slowest: Vec<Slow> = Vec::new();
    let mut setups: Vec<SetupCount> = Vec::new();
    // The turn of each trial, to find one that is given twice.
    let mut turns: BTreeMap<(String, String), (String, u32)> = BTreeMap::new();
    for ((id, slots), resumed) in ids.iter().zip(collected).zip(from_file) {
        let mut trials = Vec::with_capacity(slots.len());
        let (mut case_in, mut case_out, mut case_ms) = (None, None, None);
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
                            tallies.push(CheckTally::new(&result.criterion, result.optional));
                            tallies.len() - 1
                        }
                    };
                    tallies[at].count(result.outcome, result.value);
                    // A pass keeps its reason too: "No amount above $56" says why it passed.
                    let reason = result
                        .reason
                        .map(|r| openworker_telemetry::redact(&clean(&r, MAX_REASON)));
                    CheckedReport {
                        value: result.value.filter(|v| v.is_finite()),
                        reason,
                        kind: result.kind,
                        version: result.version,
                        judge: result.judge,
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
            let (input_tokens, output_tokens) = match &trial.usage {
                Some(usage) => spent(usage),
                None => (None, None),
            };
            if trial.error.is_none()
                && trial.usage.is_some()
                && (input_tokens.is_none() || output_tokens.is_none())
            {
                totals.trials_without_tokens += 1;
            }
            case_in = add(case_in, input_tokens);
            case_out = add(case_out, output_tokens);
            case_ms = add(case_ms, trial.duration_ms);
            if let Some(ms) = trial.duration_ms {
                slowest.push(Slow {
                    case_id: id.clone(),
                    trial: number,
                    duration_ms: ms,
                });
            }
            if let Some(setup) = trial.setup.take() {
                match setups.iter_mut().find(|s| s.setup == setup) {
                    Some(seen) => seen.trials += 1,
                    None => setups.push(SetupCount { setup, trials: 1 }),
                }
            }
            let was_resumed = resumed[n];
            totals.trials_resumed += usize::from(was_resumed);
            trials.push(TrialReport {
                trial: number,
                outcome,
                error: trial.error.map(|e| clean(&e, MAX_ERROR)),
                results,
                session_id: trial.session_id,
                turn_id: trial.turn_id,
                from_turn_id: trial.from_turn_id,
                record_digest: trial.record_digest,
                duration_ms: trial.duration_ms,
                left_folder: trial.left_folder.map(|f| clean(&f, MAX_ERROR)),
                input_tokens,
                output_tokens,
                resumed: was_resumed,
            });
        }
        totals.input_tokens = add(totals.input_tokens, case_in);
        totals.output_tokens = add(totals.output_tokens, case_out);
        totals.duration_ms = add(totals.duration_ms, case_ms);
        let passed_every_trial = passed == input.trials;
        totals.cases_passed_every_trial += usize::from(passed_every_trial);
        cases.push(CaseReport {
            id: id.clone(),
            passed,
            pass_rate: f64::from(passed) / f64::from(input.trials),
            passed_every_trial,
            trials,
            checks: tallies,
            input_tokens: case_in,
            output_tokens: case_out,
            duration_ms: case_ms,
        });
    }
    // Each check over every case, in the order first seen.
    let mut checks: Vec<CheckTally> = vec![];
    for tally in cases.iter().flat_map(|c| &c.checks) {
        match checks.iter_mut().find(|t| t.criterion == tally.criterion) {
            Some(seen) => seen.add(tally),
            None => checks.push(tally.clone()),
        }
    }
    let n = totals.trials as f64;
    totals.pass_rate = totals.trials_passed as f64 / n;
    totals.standard_error = (totals.pass_rate * (1.0 - totals.pass_rate) / n).sqrt();
    totals.every_trial_rate = totals.cases_passed_every_trial as f64 / totals.cases as f64;
    // Slowest first; a stable sort keeps the dataset's order between equal times.
    slowest.sort_by_key(|s| std::cmp::Reverse(s.duration_ms));
    slowest.truncate(SLOWEST);
    let passed = match input.pass_mark {
        // Counted in whole trials, so 0.9 of 10 trials is 9 and not a rounding error.
        Some(mark) => totals.trials_passed as f64 >= mark * n - 1e-9,
        None => totals.cases_passed_every_trial == totals.cases,
    };
    let cases_in_dataset = input.only.as_ref().map(|_| input.case_ids.len());
    Ok(Report {
        schema_version: SCHEMA_VERSION,
        experiment: input.experiment,
        dataset_digest: input.dataset_digest,
        trials: input.trials,
        passed,
        pass_mark: input.pass_mark,
        only: input.only,
        cases_in_dataset,
        totals,
        checks,
        cases,
        started_ms: input.started_ms,
        finished_ms: input.finished_ms,
        labels: input.labels,
        rules_version: env!("CARGO_PKG_VERSION").to_owned(),
        slowest,
        setups,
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
    if let (Some(only), Some(all)) = (&report.only, report.cases_in_dataset) {
        let mut said = Vec::new();
        if !only.ids.is_empty() {
            said.push(format!("IDs {}", only.ids.join(", ")));
        }
        if !only.tags.is_empty() {
            said.push(format!("tags {}", only.tags.join(", ")));
        }
        text.push_str(&format!(
            "\nRan {} of the dataset's {all} case(s), picked by {}.",
            t.cases,
            said.join(" and ")
        ));
    }
    if let Some(mark) = report.pass_mark {
        text.push_str(&format!(
            "\nPass mark {}: {}.",
            percent(mark),
            if report.passed {
                "reached"
            } else {
                "not reached"
            }
        ));
    }
    if t.input_tokens.is_some() || t.output_tokens.is_some() {
        let count = |n: Option<u64>| n.map_or("?".to_owned(), |n| n.to_string());
        text.push_str(&format!(
            "\nTokens: {} in, {} out.",
            count(t.input_tokens),
            count(t.output_tokens)
        ));
    }
    if t.trials_without_tokens > 0 {
        text.push_str(&format!(
            "\n{} trial(s) have no token counts in their run record.",
            t.trials_without_tokens
        ));
    }
    if let Some(ms) = t.duration_ms {
        let slow: Vec<String> = report
            .slowest
            .iter()
            .map(|s| {
                format!(
                    "{} trial {} ({:.1} s)",
                    s.case_id,
                    s.trial,
                    s.duration_ms as f64 / 1000.0
                )
            })
            .collect();
        text.push_str(&format!(
            "\nTime: {:.1} s over all trials; slowest: {}.",
            ms as f64 / 1000.0,
            slow.join(", ")
        ));
    }
    if t.trials_resumed > 0 {
        text.push_str(&format!(
            "\n{} trial(s) were taken from the results file of an earlier run.",
            t.trials_resumed
        ));
    }
    match report.setups.as_slice() {
        [] => {}
        [one] => text.push_str(&format!("\nSetup: {}.", one.setup.words())),
        many => {
            text.push_str(&format!(
                "\nThe trials did not all run with the same setup: {} different ones.",
                many.len()
            ));
            for s in many {
                text.push_str(&format!("\n  {} trial(s): {}", s.trials, s.setup.words()));
            }
        }
    }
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
                // Why, when the check said: the reason is what a developer acts on.
                if let Some(reason) = result.reason.as_deref().filter(|r| !r.trim().is_empty()) {
                    text.push_str(&format!(": {}", clean(reason, 200)));
                }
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

/// The scores of one trial as evaluations for the recording store: one per check, under
/// the check's [`evaluation_id`], with the experiment and the case. `pass` and `fail` are
/// completed with a yes or no, `insufficient_evidence` is skipped, `error` is an error.
/// A trial without a session and turn, or that ended in an error, has nothing to save.
pub fn evaluations_of(
    experiment: &str,
    trial: &Trial,
    created_ms: u64,
) -> Result<Vec<crate::evaluations::Input>, Invalid> {
    use crate::evaluations::{Input as Saved, Score, Status};
    need(name_ok(experiment), || {
        format!("the experiment's name must be 1 to {MAX_NAME} letters, digits, `.`, `_` or `-`, and start with a letter or a digit")
    })?;
    need(name_ok(&trial.case_id), || {
        format!("`{}` is not a case ID", clean(&trial.case_id, MAX_NAME))
    })?;
    need(trial.error.is_none() && !trial.results.is_empty(), || {
        "only a trial whose checks were made has scores to save".into()
    })?;
    let mut saved = Vec::with_capacity(trial.results.len());
    for result in &trial.results {
        need(crate::label(&result.criterion), || {
            format!(
                "the check `{}` cannot be saved under its name: a saved score's name is 1 to 128 letters, digits, `_`, `-`, `.`, `/` or `:`",
                clean(&result.criterion, 200)
            )
        })?;
        let (status, score) = match result.outcome {
            ScoreOutcome::Pass => (Status::Completed, Some(Score::Boolean(true))),
            ScoreOutcome::Fail => (Status::Completed, Some(Score::Boolean(false))),
            ScoreOutcome::InsufficientEvidence => (Status::Skipped, None),
            ScoreOutcome::Error => (Status::Error, None),
        };
        let explanation =
            crate::watch::explanation(result.outcome, result.reason.as_deref().unwrap_or_default());
        let explanation = match (result.optional, explanation) {
            (false, e) => e,
            (true, e) => Some(format!(
                "{}An optional check: it does not count toward the trial's outcome.",
                e.map(|e| e + " ").unwrap_or_default()
            )),
        };
        saved.push(Saved {
            id: evaluation_id(experiment, &trial.case_id, trial.trial, &result.criterion),
            name: result.criterion.clone(),
            evaluator: crate::judge::evaluator(
                &result.criterion,
                result.judge.as_ref(),
                result.kind.as_deref(),
                result.version.as_deref(),
            ),
            status,
            score,
            created_ms,
            explanation,
            dataset_case: Some(trial.case_id.clone()),
            experiment: Some(experiment.to_owned()),
            supersedes: None,
        });
    }
    Ok(saved)
}

/// Whether the change between two pass rates could come from chance alone, given
/// `(passed, trials)` on each side. True when the change is less than twice the two rates'
/// combined standard error. The error is counted as if each side had one more passed and one
/// more failed trial, so 0% or 100% from a few trials still counts as uncertain. No change
/// counts too: it does not show that the two are alike, only that these trials cannot tell
/// them apart. More trials make this rarer: with 3 trials a side, only all to none stands out.
pub fn could_be_chance(before: (usize, usize), after: (usize, usize)) -> bool {
    let rate = |(passed, trials): (usize, usize)| passed as f64 / trials.max(1) as f64;
    (rate(after) - rate(before)).abs() < visible_change(before, after)
}
/// The smallest change of pass rate, from 0 to 1, that these trials can tell from chance:
/// twice the two rates' combined standard error, counted as in [`could_be_chance`].
pub fn visible_change(before: (usize, usize), after: (usize, usize)) -> f64 {
    let spread = |(passed, trials): (usize, usize)| {
        let p = (passed as f64 + 1.0) / (trials as f64 + 2.0);
        p * (1.0 - p) / (trials as f64).max(1.0)
    };
    2.0 * (spread(before) + spread(after)).sqrt()
}

/// One difference as a person reads it: a fingerprint cut to 12 digits, and the agent's
/// bundle named for what it holds.
pub fn difference_words(d: &Difference) -> String {
    let short = |v: &str| {
        if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
            format!("{}…", &v[..12])
        } else {
            v.to_owned()
        }
    };
    let what = match d.what.as_str() {
        "agent bundle" => "agent definition (instructions and settings)",
        "tools" => "tools (their names and schemas)",
        other => other,
    };
    format!("{what}: {} -> {}", short(&d.before), short(&d.after))
}

/// One thing that was not the same in the two experiments.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Difference {
    pub what: String,
    pub before: String,
    pub after: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Worse,
    Better,
    Same,
}

/// One case that both experiments ran.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CaseChange {
    pub id: String,
    pub change: Change,
    pub before_passed: u32,
    pub before_trials: u32,
    pub before_pass_rate: f64,
    pub after_passed: u32,
    pub after_trials: u32,
    pub after_pass_rate: f64,
    /// True when the change could come from chance alone (see [`could_be_chance`]).
    #[serde(default, skip_serializing_if = "is_false")]
    pub could_be_chance: bool,
}

/// One check in both experiments: how often it passed, and the mean of what it measured.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckChange {
    pub criterion: String,
    pub change: Change,
    pub before_passed: u32,
    pub before_results: u32,
    pub after_passed: u32,
    pub after_results: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_mean: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_mean: Option<f64>,
    /// True when the change in how often it passed could come from chance alone.
    #[serde(default, skip_serializing_if = "is_false")]
    pub could_be_chance: bool,
}
impl CheckChange {
    fn of(before: &CheckTally, after: &CheckTally) -> Self {
        let total = |t: &CheckTally| t.passed + t.failed + t.undecided + t.errored;
        let rate = |t: &CheckTally| f64::from(t.passed) / f64::from(total(t).max(1));
        let (b, a) = (rate(before), rate(after));
        CheckChange {
            criterion: after.criterion.clone(),
            change: if a < b - 1e-9 {
                Change::Worse
            } else if a > b + 1e-9 {
                Change::Better
            } else {
                Change::Same
            },
            before_passed: before.passed,
            before_results: total(before),
            after_passed: after.passed,
            after_results: total(after),
            before_mean: before.values.as_ref().map(|v| v.mean),
            after_mean: after.values.as_ref().map(|v| v.mean),
            // Only a check that got worse or better is marked.
            could_be_chance: (a - b).abs() > 1e-9
                && could_be_chance(
                    (before.passed as usize, total(before) as usize),
                    (after.passed as usize, total(after) as usize),
                ),
        }
    }
}

/// Each check of a report over the cases named, in the order first seen.
fn shared_checks(report: &Report, cases: &BTreeSet<&str>) -> Vec<CheckTally> {
    let mut checks: Vec<CheckTally> = vec![];
    for tally in report
        .cases
        .iter()
        .filter(|c| cases.contains(c.id.as_str()))
        .flat_map(|c| &c.checks)
    {
        match checks.iter_mut().find(|t| t.criterion == tally.criterion) {
            Some(seen) => seen.add(tally),
            None => checks.push(tally.clone()),
        }
    }
    checks
}

/// The totals of one side of a comparison.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Side {
    pub experiment: String,
    pub cases: usize,
    pub cases_passed_every_trial: usize,
    pub trials: usize,
    pub trials_passed: usize,
    pub trials_errored: usize,
    pub pass_rate: f64,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}
impl Side {
    fn of(report: &Report) -> Self {
        let t = &report.totals;
        Side {
            experiment: report.experiment.clone(),
            cases: t.cases,
            cases_passed_every_trial: t.cases_passed_every_trial,
            trials: t.trials,
            trials_passed: t.trials_passed,
            trials_errored: t.trials_errored,
            pass_rate: t.pass_rate,
            passed: report.passed,
            input_tokens: t.input_tokens,
            output_tokens: t.output_tokens,
            duration_ms: t.duration_ms,
        }
    }
}

/// Two experiments side by side: first what was not the same in how they ran, then the
/// cases that got worse or better.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Comparison {
    pub schema_version: u8,
    pub before: Side,
    pub after: Side,
    /// Everything the two reports record about how they ran that is not the same: the
    /// dataset, the setup, the labels, the trials per case, the pass mark, the cases picked
    /// and the version of the rules. Empty when all of it is the same.
    pub differences: Vec<Difference>,
    /// True when a report does not say what its trials ran with, so a change of agent,
    /// model or tools would not be in `differences`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub setup_unknown: bool,
    /// The cases both ran, in the order of the later experiment.
    pub cases: Vec<CaseChange>,
    pub worse: usize,
    pub better: usize,
    pub same: usize,
    /// True when the change in the overall pass rate could come from chance alone.
    #[serde(default)]
    pub pass_rate_could_be_chance: bool,
    /// How many of the cases that got worse or better could have changed by chance alone.
    #[serde(default)]
    pub changes_could_be_chance: usize,
    /// Each check both reports have, over all their trials, in the order of the later one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<CheckChange>,
    /// Cases only one of the two ran. They are not compared.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only_before: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub only_after: Vec<String>,
}

/// Compares two reports, an earlier one and a later one. A case got worse when its share of
/// passed trials went down, better when it went up.
pub fn compare(before: &Report, after: &Report) -> Result<Comparison, Invalid> {
    for (side, report) in [("before", before), ("after", after)] {
        need(report.schema_version == SCHEMA_VERSION, || {
            format!(
                "the {side} report has version {} of the report format, and this compares version {SCHEMA_VERSION}",
                report.schema_version
            )
        })?;
        need(report.cases.len() <= dataset::MAX_CASES, || {
            format!("the {side} report has more cases than a dataset can have")
        })?;
        need(
            report
                .cases
                .iter()
                .all(|c| c.trials.len() <= MAX_TRIALS as usize),
            || format!("the {side} report has a case with more than {MAX_TRIALS} trials"),
        )?;
        let mut seen = BTreeSet::new();
        for case in &report.cases {
            need(seen.insert(case.id.as_str()), || {
                format!(
                    "the {side} report lists the case `{}` twice",
                    clean(&case.id, MAX_NAME)
                )
            })?;
        }
    }
    let mut differences = Vec::new();
    let mut differ = |what: &str, a: String, b: String| {
        if a != b {
            differences.push(Difference {
                what: what.to_owned(),
                before: a,
                after: b,
            });
        }
    };
    differ(
        "dataset",
        clean(&before.dataset_digest, 64),
        clean(&after.dataset_digest, 64),
    );
    let one = |r: &Report| match r.setups.as_slice() {
        [one] => Some(one.setup.clone()),
        _ => None,
    };
    match (one(before), one(after)) {
        (Some(a), Some(b)) => {
            differ(
                "agent",
                clean(&a.agent, MAX_LABEL),
                clean(&b.agent, MAX_LABEL),
            );
            differ(
                "model",
                clean(&a.model, MAX_LABEL),
                clean(&b.model, MAX_LABEL),
            );
            differ(
                "agent bundle",
                clean(&a.bundle_digest, 64),
                clean(&b.bundle_digest, 64),
            );
            differ(
                "tools",
                clean(&a.tool_schema_digest, 64),
                clean(&b.tool_schema_digest, 64),
            );
        }
        _ => {
            let all = |r: &Report| {
                if r.setups.is_empty() {
                    "not recorded".to_owned()
                } else {
                    r.setups
                        .iter()
                        .map(|s| format!("{} ({} trial(s))", s.setup.words(), s.trials))
                        .collect::<Vec<_>>()
                        .join("; ")
                }
            };
            differ("setup", all(before), all(after));
        }
    }
    let names: BTreeSet<&String> = before.labels.keys().chain(after.labels.keys()).collect();
    for name in names.into_iter().take(MAX_LABELS * 2) {
        let value = |r: &Report| {
            r.labels
                .get(name)
                .map_or("(none)".to_owned(), |v| clean(v, MAX_LABEL))
        };
        differ(
            &format!("label {}", clean(name, MAX_NAME)),
            value(before),
            value(after),
        );
    }
    differ(
        "trials per case",
        before.trials.to_string(),
        after.trials.to_string(),
    );
    let mark = |r: &Report| {
        r.pass_mark
            .map_or("every trial of every case".to_owned(), |m| {
                format!("{:.0}%", m * 100.0)
            })
    };
    differ("pass mark", mark(before), mark(after));
    let picked = |r: &Report| match &r.only {
        None => "all cases".to_owned(),
        Some(only) => {
            let mut said = Vec::new();
            if !only.ids.is_empty() {
                said.push(format!("IDs {}", clean(&only.ids.join(", "), MAX_LABEL)));
            }
            if !only.tags.is_empty() {
                said.push(format!("tags {}", clean(&only.tags.join(", "), MAX_LABEL)));
            }
            said.join(" and ")
        }
    };
    differ("cases picked", picked(before), picked(after));
    differ(
        "rules version",
        clean(&before.rules_version, MAX_NAME),
        clean(&after.rules_version, MAX_NAME),
    );

    let earlier: BTreeMap<&str, &CaseReport> =
        before.cases.iter().map(|c| (c.id.as_str(), c)).collect();
    let later: BTreeSet<&str> = after.cases.iter().map(|c| c.id.as_str()).collect();
    let rate = |c: &CaseReport| {
        if c.trials.is_empty() {
            0.0
        } else {
            f64::from(c.passed) / c.trials.len() as f64
        }
    };
    let mut cases = Vec::new();
    let mut only_after = Vec::new();
    for case in &after.cases {
        let Some(old) = earlier.get(case.id.as_str()) else {
            only_after.push(clean(&case.id, MAX_NAME));
            continue;
        };
        let (a, b) = (rate(old), rate(case));
        cases.push(CaseChange {
            id: clean(&case.id, MAX_NAME),
            change: if b < a - 1e-9 {
                Change::Worse
            } else if b > a + 1e-9 {
                Change::Better
            } else {
                Change::Same
            },
            before_passed: old.passed,
            before_trials: old.trials.len() as u32,
            before_pass_rate: a,
            after_passed: case.passed,
            after_trials: case.trials.len() as u32,
            after_pass_rate: b,
            // Only a case that got worse or better is marked.
            could_be_chance: (a - b).abs() > 1e-9
                && could_be_chance(
                    (old.passed as usize, old.trials.len()),
                    (case.passed as usize, case.trials.len()),
                ),
        });
    }
    let only_before = before
        .cases
        .iter()
        .filter(|c| !later.contains(c.id.as_str()))
        .map(|c| clean(&c.id, MAX_NAME))
        .collect();
    let count = |change| cases.iter().filter(|c| c.change == change).count();
    // Over the cases both ran, so a case only one of them ran cannot move a check.
    let both: BTreeSet<&str> = cases.iter().map(|c| c.id.as_str()).collect();
    let (b, a) = (shared_checks(before, &both), shared_checks(after, &both));
    let checks = a
        .iter()
        .filter_map(|a| {
            let b = b.iter().find(|b| b.criterion == a.criterion)?;
            Some(CheckChange::of(b, a))
        })
        .collect();
    let (a, b) = (&before.totals, &after.totals);
    Ok(Comparison {
        schema_version: SCHEMA_VERSION,
        before: Side::of(before),
        after: Side::of(after),
        pass_rate_could_be_chance: could_be_chance(
            (a.trials_passed, a.trials),
            (b.trials_passed, b.trials),
        ),
        changes_could_be_chance: cases.iter().filter(|c| c.could_be_chance).count(),
        worse: count(Change::Worse),
        better: count(Change::Better),
        same: count(Change::Same),
        setup_unknown: before.setups.is_empty() || after.setups.is_empty(),
        differences,
        cases,
        checks,
        only_before,
        only_after,
    })
}

/// A comparison as text for a person: what differed first, then the numbers, then the
/// cases that got worse and better.
pub fn comparison_text(c: &Comparison) -> String {
    let percent = |rate: f64| format!("{:.0}%", rate * 100.0);
    let mut text = format!(
        "Comparing experiment {} (before) with {} (after).",
        clean(&c.before.experiment, MAX_NAME),
        clean(&c.after.experiment, MAX_NAME)
    );
    if c.differences.is_empty() && c.setup_unknown {
        text.push_str("\nNothing the two reports record about how they ran differs: same dataset, labels, trials, pass mark and rules.");
    } else if c.differences.is_empty() {
        text.push_str("\nNothing the two reports record about how they ran differs: same dataset, setup, labels, trials, pass mark and rules.");
    } else {
        text.push_str("\nWhat differed:");
        for d in &c.differences {
            text.push_str(&format!("\n  {}", difference_words(d)));
        }
    }
    if c.setup_unknown {
        text.push_str("\nA report does not say what its trials ran with (agent, model, tools), so a change there would not show here.");
    }
    let (a, b) = (&c.before, &c.after);
    text.push_str(&format!(
        "\nPass rate: {} -> {} ({} of {} -> {} of {} trials). Cases that passed every trial: {} of {} -> {} of {}.",
        percent(a.pass_rate),
        percent(b.pass_rate),
        a.trials_passed,
        a.trials,
        b.trials_passed,
        b.trials,
        a.cases_passed_every_trial,
        a.cases,
        b.cases_passed_every_trial,
        b.cases,
    ));
    if c.pass_rate_could_be_chance && (a.pass_rate - b.pass_rate).abs() > 1e-9 {
        text.push_str(" The change in pass rate could be chance: run more trials to tell.");
    }
    if a.trials_errored + b.trials_errored > 0 {
        text.push_str(&format!(
            "\nTrials that ended in an error: {} -> {}.",
            a.trials_errored, b.trials_errored
        ));
    }
    text.push_str(&format!(
        "\nOf the {} case(s) both ran: {} worse, {} better, {} the same.",
        c.cases.len(),
        c.worse,
        c.better,
        c.same
    ));
    if c.changes_could_be_chance > 0 {
        text.push_str(&format!(
            " {} of these changes could be chance: run more trials to tell.",
            c.changes_could_be_chance
        ));
    }
    for change in [Change::Worse, Change::Better] {
        for case in c.cases.iter().filter(|x| x.change == change) {
            text.push_str(&format!(
                "\n  {} {}: {} of {} -> {} of {}{}",
                if change == Change::Worse {
                    "WORSE"
                } else {
                    "BETTER"
                },
                case.id,
                case.before_passed,
                case.before_trials,
                case.after_passed,
                case.after_trials,
                if case.could_be_chance {
                    " (could be chance)"
                } else {
                    ""
                }
            ));
        }
    }
    let changed: Vec<&CheckChange> = c
        .checks
        .iter()
        .filter(|x| x.change != Change::Same || x.before_mean != x.after_mean)
        .collect();
    if !changed.is_empty() {
        text.push_str("\nChecks that changed:");
        for check in changed {
            let mean = match (check.before_mean, check.after_mean) {
                (None, None) => String::new(),
                (b, a) => format!(
                    "; mean {} -> {}",
                    b.map_or("?".into(), |v| format!("{v:.3}")),
                    a.map_or("?".into(), |v| format!("{v:.3}"))
                ),
            };
            text.push_str(&format!(
                "\n  {}: passed {} of {} -> {} of {}{mean}{}",
                clean(&check.criterion, MAX_NAME),
                check.before_passed,
                check.before_results,
                check.after_passed,
                check.after_results,
                if check.could_be_chance {
                    " (could be chance)"
                } else {
                    ""
                }
            ));
        }
    }
    if !c.only_before.is_empty() {
        text.push_str(&format!(
            "\nOnly in {}, not compared: {}.",
            clean(&a.experiment, MAX_NAME),
            c.only_before.join(", ")
        ));
    }
    if !c.only_after.is_empty() {
        text.push_str(&format!(
            "\nOnly in {}, not compared: {}.",
            clean(&b.experiment, MAX_NAME),
            c.only_after.join(", ")
        ));
    }
    let count = |n: Option<u64>| n.map_or("?".to_owned(), |n| n.to_string());
    if a.input_tokens.is_some() || b.input_tokens.is_some() {
        text.push_str(&format!(
            "\nTokens: {} in, {} out -> {} in, {} out.",
            count(a.input_tokens),
            count(a.output_tokens),
            count(b.input_tokens),
            count(b.output_tokens)
        ));
    }
    if a.duration_ms.is_some() || b.duration_ms.is_some() {
        let secs =
            |n: Option<u64>| n.map_or("?".to_owned(), |n| format!("{:.1} s", n as f64 / 1000.0));
        text.push_str(&format!(
            "\nTime over all trials: {} -> {}.",
            secs(a.duration_ms),
            secs(b.duration_ms)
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
            judge: None,
            reason: None,
            value: None,
            kind: None,
            version: None,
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
            case_tags: vec![],
            case_checks: vec![],
            only: None,
            pass_mark: None,
            results_file_text: None,
        }
    }

    #[test]
    fn a_results_file_is_read_back_and_a_line_cut_short_is_left_out() {
        use ScoreOutcome::{Fail, Pass};
        let done = |case: &str, n: u32, outcome| {
            results_line(
                "baseline",
                DIGEST,
                &trial(case, n, vec![checked("finished", outcome)]),
            )
        };
        let broken = results_line(
            "baseline",
            DIGEST,
            &Trial {
                error: Some("the model could not be reached".into()),
                ..trial("b", 1, vec![])
            },
        );
        // a1 passed, a2 failed, b1 ended in an error; the run stopped while writing b2.
        let text = format!(
            "{}\n{}\n{broken}\n{}",
            done("a", 1, Pass),
            done("a", 2, Fail),
            &done("b", 2, Pass)[..20]
        );
        let mut given = input(2, vec![trial("b", 1, vec![checked("finished", Pass)])]);
        given.results_file_text = Some(text.clone());
        let report = report(given.clone()).unwrap();
        let trials = &report.cases[0].trials;
        assert!(trials[0].resumed && trials[1].resumed);
        assert_eq!((trials[0].outcome, trials[1].outcome), (Pass, Fail));
        // The error from the file is left out, so the trial given now counts.
        assert!(!report.cases[1].trials[0].resumed);
        assert_eq!(report.cases[1].trials[0].outcome, Pass);
        assert_eq!(
            report.cases[1].trials[1].error.as_deref(),
            Some("this trial was not run")
        );
        assert_eq!(report.totals.trials_resumed, 2);
        assert!(summary(&report)
            .contains("2 trial(s) were taken from the results file of an earlier run."));
        // A trial given now replaces the same trial from the file.
        let mut again = given.clone();
        again
            .results
            .push(trial("a", 2, vec![checked("finished", Pass)]));
        let replaced = super::report(again).unwrap();
        assert!(!replaced.cases[0].trials[1].resumed);
        assert_eq!(replaced.cases[0].trials[1].outcome, Pass);
        // A line cut short in the middle of the file is a problem of the file.
        let mut torn = given.clone();
        torn.results_file_text = Some(format!(
            "{}\n{}",
            &done("a", 1, Pass)[..20],
            done("a", 2, Pass)
        ));
        let message = super::report(torn).unwrap_err().0;
        assert!(
            message.starts_with("the results file, line 1, is not a trial of a results file"),
            "{message}"
        );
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
        large.case_checks = vec![150_001, 0];
        assert!(refused(large).contains("would make 300002 check results"));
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
    fn a_report_gives_each_checks_numbers_and_why_each_check_passed_or_not() {
        use ScoreOutcome::*;
        let graded = |outcome, value: f64, reason: &str| Checked {
            value: Some(value),
            reason: Some(reason.into()),
            kind: Some("expected_facts".into()),
            ..checked("facts", outcome)
        };
        let report = report(input(
            2,
            vec![
                trial("a", 1, vec![graded(Pass, 1.0, "all facts")]),
                trial(
                    "a",
                    2,
                    vec![graded(
                        Fail,
                        0.5,
                        "leaves out \"3 to 5 days\" key sk-abcdefghijklmnopqrstuvwx",
                    )],
                ),
                trial("b", 1, vec![graded(Pass, 1.0, "all facts")]),
                // A value that is not a number is left out of the counts.
                trial("b", 2, vec![graded(Pass, f64::NAN, "all facts")]),
            ],
        ))
        .unwrap();
        let a = &report.cases[0];
        assert_eq!(
            a.checks[0].values,
            Some(Measured {
                count: 2,
                mean: 0.75,
                min: 0.5,
                max: 1.0
            })
        );
        // Over the whole experiment: the same check across both cases.
        assert_eq!(report.checks.len(), 1);
        assert_eq!((report.checks[0].passed, report.checks[0].failed), (3, 1));
        let all = report.checks[0].values.as_ref().unwrap();
        assert_eq!((all.count, all.min, all.max), (3, 0.5, 1.0));
        assert!((all.mean - 2.5 / 3.0).abs() < 1e-12);
        // A pass and a fail both keep their reasons, with keys masked; the text prints only the fail's.
        let first = &a.trials[0].results[0];
        assert_eq!(
            (first.value, first.reason.as_deref()),
            (Some(1.0), Some("all facts"))
        );
        assert!(!summary(&report).contains("all facts"));
        let failed = &a.trials[1].results[0];
        assert_eq!(
            failed.reason.as_deref(),
            Some("leaves out \"3 to 5 days\" key sk-[REDACTED]")
        );
        assert_eq!(report.cases[1].trials[1].results[0].value, None);
        // Two runs compared: the check and its mean, over the cases both ran.
        let mut later = input(
            2,
            vec![
                trial("a", 1, vec![graded(Pass, 1.0, "")]),
                trial("a", 2, vec![graded(Pass, 1.0, "")]),
                trial("b", 1, vec![graded(Pass, 1.0, "")]),
                trial("b", 2, vec![graded(Pass, 1.0, "")]),
            ],
        );
        later.experiment = "fixed".into();
        let after = super::report(later).unwrap();
        let c = compare(&report, &after).unwrap();
        assert_eq!(c.checks.len(), 1);
        let change = &c.checks[0];
        assert_eq!(change.change, Change::Better);
        assert_eq!((change.before_passed, change.before_results), (3, 4));
        assert_eq!(change.after_mean, Some(1.0));
        assert!(comparison_text(&c).contains("facts: passed 3 of 4 -> 4 of 4; mean 0.833 -> 1.000"));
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

    /// A report from an experiment input, with `patch` written over its JSON.
    fn patched(input: &Value, patch: &Value) -> Report {
        let made = report(serde_json::from_value(input.clone()).unwrap()).unwrap();
        let mut value = serde_json::to_value(made).unwrap();
        if let Value::Object(patch) = patch {
            for (key, v) in patch {
                value[key] = v.clone();
            }
        }
        serde_json::from_value(value).unwrap()
    }

    /// Runs the comparisons every SDK shares: `harness/evals-conformance/compare-cases.json`.
    #[test]
    fn a_change_from_few_trials_could_be_chance_a_large_one_is_not() {
        // A prompt change seen in a real run: one case 3 of 3 -> 2 of 3, overall 39 of 42 -> 38 of 42.
        assert!(could_be_chance((3, 3), (2, 3)));
        assert!(could_be_chance((39, 42), (38, 42)));
        // All to none in 3 trials stands out; so does 0 of 20 -> 20 of 20.
        assert!(!could_be_chance((3, 3), (0, 3)));
        assert!(!could_be_chance((0, 20), (20, 20)));
        // No change is never chance.
        // No change cannot tell the two apart either.
        assert!(could_be_chance((2, 3), (2, 3)));
        assert!(could_be_chance((4, 4), (4, 4)));
        assert!((visible_change((4, 4), (4, 4)) - 0.527).abs() < 0.001);
        // The words a person reads: the bundle named for what it holds, fingerprints cut.
        let d = Difference {
            what: "agent bundle".into(),
            before: "a".repeat(64),
            after: "b".repeat(64),
        };
        assert_eq!(
            difference_words(&d),
            "agent definition (instructions and settings): aaaaaaaaaaaa… -> bbbbbbbbbbbb…"
        );
    }

    #[test]
    fn the_shared_comparisons_hold() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../evals-conformance/compare-cases.json"))
                .unwrap();
        assert!(cases.len() >= 5);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let before = patched(&case["before"], &case["before_patch"]);
            let after = patched(&case["after"], &case["after_patch"]);
            match (&case["expect"]["invalid"], compare(&before, &after)) {
                (Value::String(part), Err(Invalid(message))) => {
                    assert!(message.contains(part.as_str()), "{name}: {message}")
                }
                (Value::Null, Ok(made)) => {
                    let made: Value =
                        serde_json::from_str(&serde_json::to_string(&made).unwrap()).unwrap();
                    assert_eq!(made, case["expect"]["comparison"], "{name}");
                    let text = comparison_text(&serde_json::from_value(made).unwrap());
                    assert_eq!(text, case["expect"]["text"].as_str().unwrap(), "{name}");
                }
                (expected, got) => panic!("{name}: expected {expected}, got {got:?}"),
            }
        }
    }

    #[test]
    fn scores_to_save_follow_the_checks_of_a_trial() {
        use crate::evaluations::{Score, Status};
        use ScoreOutcome::*;
        let mut optional = checked("fast", Fail);
        optional.optional = true;
        let ran = Trial {
            session_id: Some("s".into()),
            turn_id: Some("t".into()),
            ..trial(
                "a",
                2,
                vec![
                    checked("finished", Pass),
                    checked("kept", Fail),
                    checked("cited", InsufficientEvidence),
                    checked("judged", Error),
                    optional,
                ],
            )
        };
        let saved = evaluations_of("baseline", &ran, 1_000).unwrap();
        assert_eq!(saved.len(), 5);
        assert_eq!(saved[0].id, evaluation_id("baseline", "a", 2, "finished"));
        assert_eq!(saved[0].experiment.as_deref(), Some("baseline"));
        assert_eq!(saved[0].dataset_case.as_deref(), Some("a"));
        assert_eq!(saved[0].evaluator.name, "finished");
        let shape: Vec<(Status, Option<Score>)> = saved
            .iter()
            .map(|s| (s.status.clone(), s.score.clone()))
            .collect();
        assert_eq!(
            shape,
            vec![
                (Status::Completed, Some(Score::Boolean(true))),
                (Status::Completed, Some(Score::Boolean(false))),
                (Status::Skipped, None),
                (Status::Error, None),
                (Status::Completed, Some(Score::Boolean(false))),
            ]
        );
        assert!(saved[4]
            .explanation
            .as_deref()
            .unwrap()
            .contains("does not count"));
        // A check made by code is saved as code's; a judge's names the judge and its cost.
        assert_eq!(saved[0].evaluator.source, crate::evaluations::Source::Code);
        let mut judged = ran.clone();
        judged.results[0].judge = Some(crate::judge::Made {
            model: "c/m".into(),
            rule_digest: "ab".repeat(32),
            version: "1".into(),
            calls: 1,
            input_tokens: Some(9),
            output_tokens: Some(3),
            agreement: None,
        });
        let by_judge = &evaluations_of("baseline", &judged, 1_000).unwrap()[0];
        assert_eq!(by_judge.evaluator.source, crate::evaluations::Source::Model);
        assert_eq!(by_judge.evaluator.model.as_deref(), Some("c/m"));
        assert_eq!(by_judge.evaluator.usage.as_ref().unwrap().output, Some(3));
        // The results file keeps who judged, and reads back the same.
        let line = serde_json::to_string(&judged).unwrap();
        assert_eq!(serde_json::from_str::<Trial>(&line).unwrap(), judged);
        // Each one is a valid evaluation once it has a target.
        for input in saved {
            crate::evaluations::Evaluation {
                version: 1,
                deployment: "local".into(),
                target: crate::evaluations::Target {
                    session_hash: "a".repeat(64),
                    turn_hash: "b".repeat(64),
                    trace_id: None,
                    span_id: None,
                },
                result: input,
            }
            .validate()
            .unwrap();
        }
        let refused = |experiment: &str, trial: &Trial| {
            evaluations_of(experiment, trial, 1_000).unwrap_err().0
        };
        assert!(refused("my experiment", &ran).contains("experiment's name"));
        let broken = Trial {
            error: Some("boom".into()),
            results: vec![],
            ..ran.clone()
        };
        assert!(refused("baseline", &broken).contains("only a trial whose checks were made"));
        let odd = Trial {
            results: vec![checked("has space", Pass)],
            ..ran
        };
        assert!(refused("baseline", &odd).contains("cannot be saved under its name"));
    }

    #[test]
    fn a_comparison_refuses_a_report_with_a_case_twice() {
        let one = report(input(1, vec![])).unwrap();
        let mut twice = one.clone();
        twice.cases.push(twice.cases[0].clone());
        let message = compare(&one, &twice).unwrap_err().0;
        assert!(
            message.contains("the after report lists the case `a` twice"),
            "{message}"
        );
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
                    // Through text, as the expected report was read: the reader can round
                    // the last digit of a long decimal.
                    let mut made: Value =
                        serde_json::from_str(&serde_json::to_string(&report).unwrap()).unwrap();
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
