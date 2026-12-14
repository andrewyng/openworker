//! A benchmark: the same cases run once per setup ("variant", such as a model or a prompt),
//! and one table that sets the runs side by side. Each variant is an ordinary experiment of
//! the runner; this adds them up.
//!
//! For each variant the table gives its pass rate, how many cases passed every trial, the
//! middle (p50) and slow (p95) time of a trial, tokens per trial and, when the app gave a
//! price for the variant's model, cost per trial. Each later variant is set against the
//! first: the change in pass rate, whether that change could be chance, and what else was
//! not the same in how they ran.
//!
//! Nothing here reads a price list. A cost is shown only for a model the app gave a price
//! for, in the app's own unit.
use crate::{
    experiment::{self, Difference, Report},
    scorers::{clean, need, Invalid},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u8 = 1;
/// At most this many variants in one benchmark.
pub const MAX_VARIANTS: usize = 20;
const MAX_PRICES: usize = 200;
const MAX_PRICE: f64 = 1_000_000.0;

/// What a million tokens of a model cost, in the app's unit (such as US dollars).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Price {
    pub input_per_million: f64,
    pub output_per_million: f64,
}

/// One variant's run, under its name.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Variant {
    pub name: String,
    pub report: Report,
}

/// What a benchmark is made from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub variants: Vec<Variant>,
    /// Prices by model, as the report names the model.
    #[serde(default)]
    pub prices: BTreeMap<String, Price>,
}

/// The change from the first variant.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgainstFirst {
    /// Pass rate minus the first variant's, from -1 to 1.
    pub pass_rate_change: f64,
    /// True when the change is less than twice the two pass rates' combined standard
    /// error, so it could come from chance alone. More trials make this smaller. The error
    /// is counted as if each side had one more passed and one more failed trial, so that
    /// 0% or 100% from a few trials still counts as uncertain. No change is chance too:
    /// these trials cannot tell the two apart.
    pub could_be_chance: bool,
    /// The smallest change of pass rate, from 0 to 1, that these trials could tell from
    /// chance.
    #[serde(default)]
    pub visible_change: f64,
    /// What else was not the same in how the two ran: the agent, the model, the tools,
    /// labels, trials per case, the pass mark.
    pub differences: Vec<Difference>,
    /// Cases that passed in fewer, or more, of their trials than with the first variant.
    pub worse: usize,
    pub better: usize,
}

/// One row of the table.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Row {
    pub name: String,
    pub experiment: String,
    /// The model the variant's trials ran on, when they all ran on one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub trials: usize,
    pub trials_passed: usize,
    pub trials_errored: usize,
    pub pass_rate: f64,
    pub standard_error: f64,
    pub cases: usize,
    pub cases_passed_every_trial: usize,
    /// Over the trials whose time is known: half took at most `p50_ms`, nineteen in twenty
    /// at most `p95_ms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p50_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p95_ms: Option<u64>,
    /// Over the trials whose tokens are known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens_per_trial: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens_per_trial: Option<f64>,
    /// Every model call of the trial's turn (an approval reviewer's too), priced at the
    /// app's price for the agent's model, over the trials whose tokens are known. Cached
    /// input counts as plain input. Absent without a price, or when the trials ran on more
    /// than one model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_per_trial: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_total: Option<f64>,
    /// Why there is no cost, when there is none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_unknown: Option<String>,
    /// Absent for the first variant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub against_first: Option<AgainstFirst>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Benchmark {
    pub schema_version: u8,
    pub dataset_digest: String,
    /// The cases every variant ran.
    pub cases: usize,
    pub rows: Vec<Row>,
}

fn name_ok(name: &str) -> bool {
    experiment::name_ok(name)
}

/// The value below which `share` of the sorted values fall (nearest rank).
fn percentile(sorted: &[u64], share: f64) -> Option<u64> {
    if sorted.is_empty() {
        return None;
    }
    let rank = (share * sorted.len() as f64).ceil().max(1.0) as usize;
    Some(sorted[rank.min(sorted.len()) - 1])
}

fn row(variant: &Variant, prices: &BTreeMap<String, Price>) -> Row {
    let report = &variant.report;
    let t = &report.totals;
    let trials: Vec<&experiment::TrialReport> =
        report.cases.iter().flat_map(|c| c.trials.iter()).collect();
    let mut times: Vec<u64> = trials.iter().filter_map(|t| t.duration_ms).collect();
    times.sort_unstable();
    let counted: Vec<(u64, u64)> = trials
        .iter()
        .filter_map(|t| Some((t.input_tokens?, t.output_tokens?)))
        .collect();
    let per = |sum: u64| (!counted.is_empty()).then(|| sum as f64 / counted.len() as f64);
    let input: u64 = counted.iter().map(|c| c.0).sum();
    let output: u64 = counted.iter().map(|c| c.1).sum();
    let model = match report.setups.as_slice() {
        [one] => Some(one.setup.model.clone()),
        _ => None,
    };
    let (cost_total, cost_unknown) = match (&model, report.setups.len()) {
        (_, 0) => (
            None,
            Some("the report does not say which model ran".to_owned()),
        ),
        (None, _) => (
            None,
            Some("the trials ran on more than one model".to_owned()),
        ),
        (Some(model), _) => match prices.get(model) {
            None => (
                None,
                Some(format!(
                    "no price was given for the model `{}`",
                    clean(model, 120)
                )),
            ),
            Some(_) if counted.is_empty() => (None, Some("no trial has token counts".to_owned())),
            Some(price) => (
                Some(
                    input as f64 * price.input_per_million / 1e6
                        + output as f64 * price.output_per_million / 1e6,
                ),
                None,
            ),
        },
    };
    Row {
        name: variant.name.clone(),
        experiment: report.experiment.clone(),
        model,
        trials: t.trials,
        trials_passed: t.trials_passed,
        trials_errored: t.trials_errored,
        pass_rate: t.pass_rate,
        standard_error: t.standard_error,
        cases: t.cases,
        cases_passed_every_trial: t.cases_passed_every_trial,
        p50_ms: percentile(&times, 0.5),
        p95_ms: percentile(&times, 0.95),
        input_tokens_per_trial: per(input),
        output_tokens_per_trial: per(output),
        cost_per_trial: cost_total.map(|c| c / counted.len() as f64),
        cost_total,
        cost_unknown,
        against_first: None,
    }
}

/// Checks variants' names before anything runs: 2 to 20, each used once, each written like
/// an experiment's name. With an experiment's name, also that each variant's experiment
/// (`<experiment>-<variant>`) can be named.
pub fn check_variants(experiment: Option<&str>, names: &[String]) -> Result<(), Invalid> {
    need((2..=MAX_VARIANTS).contains(&names.len()), || {
        format!("a benchmark sets 2 to {MAX_VARIANTS} variants side by side")
    })?;
    let mut seen = BTreeSet::new();
    for name in names {
        need(name_ok(name), || {
            format!(
                "`{}` cannot name a variant: 1 to 80 letters, digits, `.`, `_` or `-`, starting with a letter or digit",
                clean(name, 80)
            )
        })?;
        need(seen.insert(name.as_str()), || {
            format!("the variant `{name}` is given twice")
        })?;
        if let Some(experiment) = experiment {
            let own = format!("{experiment}-{name}");
            need(experiment::name_ok(&own), || {
                format!(
                    "the variant `{name}` runs as the experiment `{}`, which cannot be named: at most 80 characters, written like a case ID",
                    clean(&own, 120)
                )
            })?;
        }
    }
    Ok(())
}

/// Sets the variants' reports side by side. Refused when they did not run the same cases
/// of the same dataset, since their numbers would not be comparable.
pub fn benchmark(input: Input) -> Result<Benchmark, Invalid> {
    let variants = &input.variants;
    need((2..=MAX_VARIANTS).contains(&variants.len()), || {
        format!("a benchmark sets 2 to {MAX_VARIANTS} variants side by side")
    })?;
    need(input.prices.len() <= MAX_PRICES, || {
        format!("at most {MAX_PRICES} prices")
    })?;
    for (model, price) in &input.prices {
        need((1..=256).contains(&model.len()), || {
            "a price is given for a model, by the name the report shows".to_owned()
        })?;
        for value in [price.input_per_million, price.output_per_million] {
            need(
                value.is_finite() && (0.0..=MAX_PRICE).contains(&value),
                || {
                    format!(
                        "the price of `{}` is a number from 0 to {MAX_PRICE} per million tokens",
                        clean(model, 120)
                    )
                },
            )?;
        }
    }
    check_variants(
        None,
        &variants.iter().map(|v| v.name.clone()).collect::<Vec<_>>(),
    )?;
    let first = &variants[0];
    let cases = |r: &Report| -> BTreeSet<String> { r.cases.iter().map(|c| c.id.clone()).collect() };
    let first_cases = cases(&first.report);
    for variant in &variants[1..] {
        need(
            variant.report.dataset_digest == first.report.dataset_digest,
            || {
                format!(
                    "the variant `{}` ran another dataset than `{}`: a benchmark compares runs of the same cases",
                    variant.name, first.name
                )
            },
        )?;
        let theirs = cases(&variant.report);
        if theirs != first_cases {
            let missing: Vec<&String> = first_cases.difference(&theirs).take(5).collect();
            let extra: Vec<&String> = theirs.difference(&first_cases).take(5).collect();
            return Err(Invalid(format!(
                "the variant `{}` ran other cases than `{}` (missing: {}; more: {}): a benchmark compares runs of the same cases",
                variant.name,
                first.name,
                if missing.is_empty() { "none".to_owned() } else { missing.iter().map(|s| clean(s, 80)).collect::<Vec<_>>().join(", ") },
                if extra.is_empty() { "none".to_owned() } else { extra.iter().map(|s| clean(s, 80)).collect::<Vec<_>>().join(", ") },
            )));
        }
    }
    let mut rows = Vec::with_capacity(variants.len());
    for (n, variant) in variants.iter().enumerate() {
        let mut row = row(variant, &input.prices);
        if n > 0 {
            let comparison = experiment::compare(&first.report, &variant.report)?;
            let a = &first.report.totals;
            let b = &variant.report.totals;
            let change = b.pass_rate - a.pass_rate;
            row.against_first = Some(AgainstFirst {
                pass_rate_change: change,
                could_be_chance: experiment::could_be_chance(
                    (a.trials_passed, a.trials),
                    (b.trials_passed, b.trials),
                ),
                visible_change: experiment::visible_change(
                    (a.trials_passed, a.trials),
                    (b.trials_passed, b.trials),
                ),
                // The variant's own name label is expected to differ.
                differences: comparison
                    .differences
                    .into_iter()
                    .filter(|d| d.what != "label variant")
                    .collect(),
                worse: comparison.worse,
                better: comparison.better,
            });
        }
        rows.push(row);
    }
    Ok(Benchmark {
        schema_version: SCHEMA_VERSION,
        dataset_digest: first.report.dataset_digest.clone(),
        cases: first_cases.len(),
        rows,
    })
}

fn seconds(ms: Option<u64>) -> String {
    ms.map_or("-".into(), |ms| format!("{:.1} s", ms as f64 / 1000.0))
}

/// The benchmark as text for a person: a table, then each variant against the first.
pub fn text(benchmark: &Benchmark) -> String {
    let mut lines = vec![format!(
        "Benchmark of {} variant(s) on {} case(s), dataset {}.",
        benchmark.rows.len(),
        benchmark.cases,
        &benchmark.dataset_digest[..16.min(benchmark.dataset_digest.len())]
    )];
    let header = [
        "variant",
        "pass",
        "+/-",
        "every trial",
        "errors",
        "p50",
        "p95",
        "tokens/trial",
        "cost/trial",
    ];
    let mut table: Vec<Vec<String>> = vec![header.iter().map(|h| h.to_string()).collect()];
    for row in &benchmark.rows {
        let tokens = match (row.input_tokens_per_trial, row.output_tokens_per_trial) {
            (Some(i), Some(o)) => format!("{:.0} in, {:.0} out", i, o),
            _ => "-".into(),
        };
        table.push(vec![
            row.name.clone(),
            format!("{:.0}%", row.pass_rate * 100.0),
            format!("{:.0} pts", row.standard_error * 100.0),
            format!("{}/{}", row.cases_passed_every_trial, row.cases),
            row.trials_errored.to_string(),
            seconds(row.p50_ms),
            seconds(row.p95_ms),
            tokens,
            row.cost_per_trial.map_or("-".into(), |c| format!("{c:.4}")),
        ]);
    }
    let widths: Vec<usize> = (0..header.len())
        .map(|c| {
            table
                .iter()
                .map(|r| r[c].chars().count())
                .max()
                .unwrap_or(0)
        })
        .collect();
    for r in &table {
        let cells: Vec<String> = r
            .iter()
            .zip(&widths)
            .map(|(cell, w)| format!("{cell:<w$}"))
            .collect();
        lines.push(cells.join("  ").trim_end().to_owned());
    }
    let first = &benchmark.rows[0].name;
    for row in &benchmark.rows {
        if let Some(against) = &row.against_first {
            let points = against.pass_rate_change * 100.0;
            let verdict = if against.pass_rate_change.abs() <= 1e-9 {
                // The same pass rate does not show the two are alike.
                format!(
                    ": the same pass rate. With these trials a change smaller than {:.0} points would not show: run more trials to tell them apart",
                    against.visible_change * 100.0
                )
            } else if against.could_be_chance {
                ", which could be chance: run more trials to tell".to_owned()
            } else {
                String::new()
            };
            let mut line = format!(
                "{} against {first}: {}{:.0} points{verdict}; {} case(s) worse, {} better.",
                row.name,
                if points >= 0.0 { "+" } else { "" },
                points,
                against.worse,
                against.better
            );
            if !against.differences.is_empty() {
                line.push_str(" Not the same: ");
                line.push_str(
                    &against
                        .differences
                        .iter()
                        .map(experiment::difference_words)
                        .collect::<Vec<_>>()
                        .join("; "),
                );
                line.push('.');
            }
            lines.push(line);
        }
    }
    for row in &benchmark.rows {
        if let Some(why) = &row.cost_unknown {
            lines.push(format!("{}: no cost, as {why}.", row.name));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
#[path = "benchmark_tests.rs"]
mod tests;
