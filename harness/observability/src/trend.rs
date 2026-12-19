//! Saved scores over time: pass rates per check, by hour or day, and the checks whose pass
//! rate fell from one window to the next. Read from the recording's evaluation store, so
//! they reach back as far as saved scores are kept.

use crate::evaluations::{Evaluation, Score, Source, Status};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The most scores one trend or drop check reads.
pub const MAX_ROWS: usize = 50_000;

/// A saved score with the time it was saved.
#[derive(Clone, Debug)]
pub struct Saved {
    pub cursor: u64,
    pub recorded_ms: u64,
    pub evaluation: Evaluation,
}

/// Which scores count. Every field narrows.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    /// One check's name.
    #[serde(default)]
    pub name: Option<String>,
    /// Scores of one runner experiment.
    #[serde(default)]
    pub experiment: Option<String>,
    /// Only scores of live turns: those that belong to no experiment.
    #[serde(default)]
    pub live_only: bool,
    /// Who scored: `code`, `model` or `human`.
    #[serde(default)]
    pub source: Option<Source>,
}

impl Filter {
    pub fn validate(&self) -> std::result::Result<(), String> {
        if self.live_only && self.experiment.is_some() {
            return Err("`live_only` and `experiment` cannot be used together".into());
        }
        for (what, value) in [("name", &self.name), ("experiment", &self.experiment)] {
            if value
                .as_ref()
                .is_some_and(|v| v.is_empty() || v.len() > 256)
            {
                return Err(format!("`{what}` is 1 to 256 characters"));
            }
        }
        Ok(())
    }
    pub fn keeps(&self, e: &Evaluation) -> bool {
        let r = &e.result;
        self.name.as_ref().is_none_or(|n| *n == r.name)
            && self
                .experiment
                .as_ref()
                .is_none_or(|x| r.experiment.as_ref() == Some(x))
            && (!self.live_only || r.experiment.is_none())
            && self
                .source
                .as_ref()
                .is_none_or(|s| *s == r.evaluator.source)
    }
}

/// Counts for one check over some time.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Tally {
    /// Scores saved, of any kind.
    pub scored: u64,
    pub passed: u64,
    pub failed: u64,
    /// Not enough evidence to score.
    pub insufficient: u64,
    pub errors: u64,
    /// The share of pass-or-fail scores that passed, 0 to 1; `None` with none.
    pub pass_rate: Option<f64>,
    /// The average of number scores; `None` with none.
    pub mean: Option<f64>,
    #[serde(skip)]
    sum: f64,
    #[serde(skip)]
    numbers: u64,
}

impl Tally {
    fn add(&mut self, e: &Evaluation) {
        self.scored += 1;
        match e.result.status {
            Status::Skipped => self.insufficient += 1,
            Status::Error => self.errors += 1,
            Status::Completed => match &e.result.score {
                Some(Score::Boolean(true)) => self.passed += 1,
                Some(Score::Boolean(false)) => self.failed += 1,
                Some(Score::Numeric(n)) if n.is_finite() => {
                    self.sum += n;
                    self.numbers += 1;
                }
                _ => {}
            },
        }
    }
    fn close(mut self) -> Self {
        let decided = self.passed + self.failed;
        self.pass_rate = (decided > 0).then(|| self.passed as f64 / decided as f64);
        self.mean = (self.numbers > 0).then(|| self.sum / self.numbers as f64);
        self
    }
}

/// One check, in one experiment or in live use (`experiment` empty).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Key {
    pub name: String,
    pub experiment: Option<String>,
}

/// The scores to count: those the filter keeps, without the ones a later correction in the
/// same list replaced.
fn counted<'a>(rows: &'a [Saved], filter: &'a Filter) -> impl Iterator<Item = &'a Saved> {
    let replaced: BTreeSet<&str> = rows
        .iter()
        .filter_map(|r| r.evaluation.result.supersedes.as_deref())
        .collect();
    rows.iter().filter(move |r| {
        filter.keeps(&r.evaluation) && !replaced.contains(r.evaluation.result.id.as_str())
    })
}

fn key(e: &Evaluation) -> Key {
    Key {
        name: e.result.name.clone(),
        experiment: e.result.experiment.clone(),
    }
}

/// How long one point of a trend covers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Bucket {
    Hour,
    Day,
}

impl Bucket {
    pub fn ms(self) -> u64 {
        match self {
            Bucket::Hour => 3_600_000,
            Bucket::Day => 86_400_000,
        }
    }
}

/// One point of a trend: one check over one hour or day (UTC).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub start_ms: u64,
    #[serde(flatten)]
    pub key: Key,
    #[serde(flatten)]
    pub tally: Tally,
}

/// Counts per check and hour or day, oldest first.
pub fn trend(rows: &[Saved], filter: &Filter, bucket: Bucket) -> Vec<Point> {
    let mut points: BTreeMap<(u64, Key), Tally> = BTreeMap::new();
    for row in counted(rows, filter) {
        let start = row.recorded_ms - row.recorded_ms % bucket.ms();
        points
            .entry((start, key(&row.evaluation)))
            .or_default()
            .add(&row.evaluation);
    }
    points
        .into_iter()
        .map(|((start_ms, key), tally)| Point {
            start_ms,
            key,
            tally: tally.close(),
        })
        .collect()
}

/// Counts per check over the whole list.
pub fn tally(rows: &[Saved], filter: &Filter) -> BTreeMap<Key, Tally> {
    let mut all: BTreeMap<Key, Tally> = BTreeMap::new();
    for row in counted(rows, filter) {
        all.entry(key(&row.evaluation))
            .or_default()
            .add(&row.evaluation);
    }
    all.into_iter().map(|(k, t)| (k, t.close())).collect()
}

/// When a fall counts as a drop.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DropRule {
    /// The recent window, in hours.
    #[serde(default = "default_window")]
    pub window_hours: u32,
    /// The window before it, compared against, in hours.
    #[serde(default = "default_baseline")]
    pub baseline_hours: u32,
    /// Both windows need at least this many pass-or-fail scores of the check.
    #[serde(default = "default_min_scored")]
    pub min_scored: u64,
    /// How far the pass rate must fall, 0 to 1: 0.1 is ten points.
    #[serde(default = "default_fall")]
    pub fall: f64,
}
fn default_window() -> u32 {
    24
}
fn default_baseline() -> u32 {
    24 * 7
}
fn default_min_scored() -> u64 {
    20
}
fn default_fall() -> f64 {
    0.1
}
impl Default for DropRule {
    fn default() -> Self {
        Self {
            window_hours: default_window(),
            baseline_hours: default_baseline(),
            min_scored: default_min_scored(),
            fall: default_fall(),
        }
    }
}
impl DropRule {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=24 * 90).contains(&self.window_hours)
                && (1..=24 * 90).contains(&self.baseline_hours),
            "`window_hours` and `baseline_hours` are 1 to 2160 (90 days)"
        );
        ensure!(
            (1..=1_000_000).contains(&self.min_scored),
            "`min_scored` is 1 to 1000000"
        );
        ensure!(
            self.fall > 0.0 && self.fall <= 1.0,
            "`fall` is more than 0 and at most 1"
        );
        Ok(())
    }
    /// The two windows, ending at `now_ms`: (baseline start, window start).
    pub fn windows(&self, now_ms: u64) -> (u64, u64) {
        let window = u64::from(self.window_hours) * 3_600_000;
        let baseline = u64::from(self.baseline_hours) * 3_600_000;
        let start = now_ms.saturating_sub(window);
        (start.saturating_sub(baseline), start)
    }
}

/// A check whose pass rate fell.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Fall {
    #[serde(flatten)]
    pub key: Key,
    pub before: Tally,
    pub now: Tally,
}

/// The checks whose pass rate in the recent window is lower than in the window before by
/// at least `rule.fall`, with enough scores in both. Also the checks looked at.
pub fn drops(rows: &[Saved], filter: &Filter, rule: &DropRule, now_ms: u64) -> (Vec<Fall>, usize) {
    let (baseline_start, window_start) = rule.windows(now_ms);
    let (before, now): (Vec<Saved>, Vec<Saved>) = rows
        .iter()
        .filter(|r| r.recorded_ms >= baseline_start && r.recorded_ms < now_ms)
        .cloned()
        .partition(|r| r.recorded_ms < window_start);
    let before = tally(&before, filter);
    let now = tally(&now, filter);
    let enough = |t: &Tally| t.passed + t.failed >= rule.min_scored;
    let mut falls = vec![];
    for (key, recent) in &now {
        let Some(earlier) = before.get(key) else {
            continue;
        };
        if !enough(recent) || !enough(earlier) {
            continue;
        }
        if let (Some(was), Some(is)) = (earlier.pass_rate, recent.pass_rate) {
            // A small margin keeps rounding from deciding a fall right at the line.
            if was - is >= rule.fall - 1e-9 {
                falls.push(Fall {
                    key: key.clone(),
                    before: earlier.clone(),
                    now: recent.clone(),
                });
            }
        }
    }
    (falls, now.len())
}

#[cfg(test)]
#[path = "trend_tests.rs"]
mod tests;
