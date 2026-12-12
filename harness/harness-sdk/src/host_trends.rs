//! Saved scores over time: `observability/score-trend` counts them per check by hour or day,
//! `observability/score-drops` finds checks whose pass rate fell, and
//! `observability/score-export` pages through them for a file. All read the recording's
//! evaluation store.

use super::Host;
use anyhow::{Context, Result};
use openworker_observability::trend::{self, Bucket, DropRule, Filter, Saved, MAX_ROWS};
use serde::Deserialize;
use serde_json::{json, Value};

/// One page of a store read.
const PAGE: u16 = 1_000;
/// The longest time a trend or an export covers.
const MAX_SPAN_MS: u64 = 90 * 86_400_000;

fn invalid(message: impl std::fmt::Display) -> Value {
    json!({"version":1,"invalid":message.to_string()})
}

/// Every option of the three requests. Each request refuses the ones it does not use.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Options {
    #[serde(default)]
    since_ms: Option<u64>,
    #[serde(default)]
    until_ms: Option<u64>,
    #[serde(default)]
    bucket: Option<Bucket>,
    #[serde(default)]
    window_hours: Option<u32>,
    #[serde(default)]
    baseline_hours: Option<u32>,
    #[serde(default)]
    min_scored: Option<u64>,
    #[serde(default)]
    fall: Option<f64>,
    /// `next_after` of the page before.
    #[serde(default)]
    after: Option<(u64, u64)>,
    #[serde(default)]
    limit: Option<u16>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    experiment: Option<String>,
    #[serde(default)]
    live_only: bool,
    #[serde(default)]
    source: Option<openworker_observability::evaluations::Source>,
}

impl Options {
    fn filter(&self) -> Filter {
        Filter {
            name: self.name.clone(),
            experiment: self.experiment.clone(),
            live_only: self.live_only,
            source: self.source.clone(),
        }
    }
    /// Refuses options another request uses.
    fn only(&self, method: &str) -> std::result::Result<(), String> {
        let trend = self.bucket.is_some();
        let drop = self.window_hours.is_some()
            || self.baseline_hours.is_some()
            || self.min_scored.is_some()
            || self.fall.is_some();
        let export = self.after.is_some() || self.limit.is_some();
        let window = self.since_ms.is_some() || self.until_ms.is_some();
        let wrong = match method {
            "observability/score-trend" => drop
                .then_some("window_hours, baseline_hours, min_scored and fall")
                .or(export.then_some("after and limit")),
            "observability/score-drops" => trend
                .then_some("bucket")
                .or(export.then_some("after and limit"))
                .or(window.then_some(
                    "since_ms and until_ms: the windows come from window_hours and baseline_hours",
                )),
            _ => trend
                .then_some("bucket")
                .or(drop.then_some("window_hours, baseline_hours, min_scored and fall")),
        };
        match wrong {
            Some(names) => Err(format!("This request does not take {names}")),
            None => Ok(()),
        }
    }
}

fn now_ms() -> u64 {
    openworker_runtime::store::now_ms()
}

/// `until` or now, and whether the window is one this request may read.
fn window(since_ms: u64, until_ms: Option<u64>) -> std::result::Result<u64, String> {
    let until = until_ms.unwrap_or_else(|| now_ms() + 1);
    if since_ms >= until {
        return Err("`since_ms` must be before `until_ms`".into());
    }
    if until - since_ms > MAX_SPAN_MS {
        return Err("A window covers at most 90 days".into());
    }
    if until > i64::MAX as u64 {
        return Err("Times are milliseconds since 1970".into());
    }
    Ok(until)
}

impl Host {
    /// The recording that keeps scores, or why there is none, in words.
    fn score_store(
        &self,
    ) -> std::result::Result<std::sync::Arc<crate::instrumentation::Recording>, Value> {
        match &self.recording {
            Some(r) if r.options.evaluations => Ok(r.clone()),
            _ => Err(invalid(
                "Trends read saved scores; turn on recording with `evaluations`, and save scores (a rule's `save`, the runner's saved scores, or recordEvaluation)",
            )),
        }
    }

    /// Scores saved in a window, up to `MAX_ROWS`, and whether that was all of them.
    async fn scores_in(
        &self,
        recorder: std::sync::Arc<crate::instrumentation::Recording>,
        since_ms: u64,
        until_ms: u64,
    ) -> Result<(Vec<Saved>, bool)> {
        let permit = self
            .recording_readers
            .clone()
            .try_acquire_owned()
            .context("Recording readers busy")?;
        let stop = self.stop.clone();
        tokio::task::spawn_blocking(move || -> Result<(Vec<Saved>, bool)> {
            let _permit = permit;
            let mut store = recorder.options.open()?;
            let deployment = &recorder.options.deployment;
            let mut rows = vec![];
            let mut after = (0, 0);
            loop {
                anyhow::ensure!(!stop.is_cancelled(), "Host stopped");
                let page = store.scores_between(deployment, since_ms, until_ms, after, PAGE)?;
                let last = page.len() < PAGE as usize;
                if let Some(end) = page.last() {
                    after = (end.recorded_ms, end.cursor);
                }
                // Counting needs no explanation, judge model or token use: keep less in memory.
                rows.extend(page.into_iter().map(|mut row| {
                    let result = &mut row.evaluation.result;
                    result.explanation = None;
                    result.evaluator.model = None;
                    result.evaluator.usage = None;
                    row
                }));
                if rows.len() >= MAX_ROWS {
                    rows.truncate(MAX_ROWS);
                    return Ok((rows, last));
                }
                if last {
                    return Ok((rows, true));
                }
            }
        })
        .await?
    }

    pub(super) async fn trend_dispatch(&self, method: &str, p: Value) -> Result<Value> {
        let recorder = match self.score_store() {
            Ok(r) => r,
            Err(refused) => return Ok(refused),
        };
        let q: Options = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return Ok(invalid(e)),
        };
        if let Err(message) = q.only(method) {
            return Ok(invalid(message));
        }
        let filter = q.filter();
        if let Err(message) = filter.validate() {
            return Ok(invalid(message));
        }
        let since_ms = || q.since_ms.ok_or("`since_ms` is required".to_owned());
        match method {
            "observability/score-trend" => {
                let (since, until) = match since_ms().and_then(|s| Ok((s, window(s, q.until_ms)?)))
                {
                    Ok(w) => w,
                    Err(message) => return Ok(invalid(message)),
                };
                let bucket = q.bucket.unwrap_or(Bucket::Hour);
                let (rows, complete) = self.scores_in(recorder, since, until).await?;
                let points = trend::trend(&rows, &filter, bucket);
                Ok(
                    json!({"version":1,"since_ms":since,"until_ms":until,"bucket":bucket,
                    "points":points,"scores_read":rows.len(),"complete":complete}),
                )
            }
            "observability/score-drops" => {
                let base = DropRule::default();
                let rule = DropRule {
                    window_hours: q.window_hours.unwrap_or(base.window_hours),
                    baseline_hours: q.baseline_hours.unwrap_or(base.baseline_hours),
                    min_scored: q.min_scored.unwrap_or(base.min_scored),
                    fall: q.fall.unwrap_or(base.fall),
                };
                if let Err(e) = rule.validate() {
                    return Ok(invalid(e));
                }
                let now = now_ms();
                let (since, window_start) = rule.windows(now);
                let (rows, complete) = self.scores_in(recorder, since, now).await?;
                let (falls, checked) = trend::drops(&rows, &filter, &rule, now);
                Ok(
                    json!({"version":1,"window_start_ms":window_start,"baseline_start_ms":since,"now_ms":now,
                    "drops":falls,"checks_looked_at":checked,"scores_read":rows.len(),"complete":complete}),
                )
            }
            "observability/score-export" => {
                let limit = q.limit.unwrap_or(PAGE);
                if !(1..=PAGE).contains(&limit) {
                    return Ok(invalid(format!("`limit` is 1 to {PAGE}")));
                }
                let (since, until) = match since_ms().and_then(|s| Ok((s, window(s, q.until_ms)?)))
                {
                    Ok(w) => w,
                    Err(message) => return Ok(invalid(message)),
                };
                let permit = self
                    .recording_readers
                    .clone()
                    .try_acquire_owned()
                    .context("Recording readers busy")?;
                let mut after = q.after.unwrap_or((0, 0));
                tokio::task::spawn_blocking(move || -> Result<Value> {
                    let _permit = permit;
                    let mut store = recorder.options.open()?;
                    let deployment = &recorder.options.deployment;
                    // Scores the filter leaves out are skipped; read on, up to ten pages, so a
                    // page is not short only because of them.
                    let mut kept = vec![];
                    for _ in 0..10 {
                        let page = store.scores_between(deployment, since, until, after, limit)?;
                        let last = page.len() < limit as usize;
                        for row in page {
                            if kept.len() == limit as usize {
                                return Ok(json!({"version":1,"scores":kept,"next_after":after}));
                            }
                            after = (row.recorded_ms, row.cursor);
                            if filter.keeps(&row.evaluation) {
                                kept.push(json!({"recorded_ms":row.recorded_ms,"evaluation":row.evaluation}));
                            }
                        }
                        if last {
                            return Ok(json!({"version":1,"scores":kept,"next_after":null}));
                        }
                    }
                    Ok(json!({"version":1,"scores":kept,"next_after":after}))
                })
                .await?
            }
            _ => anyhow::bail!("Unknown trend operation"),
        }
    }
}
