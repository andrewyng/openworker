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
    /// For an export: keep each score's explanation. It can quote the conversation, so it
    /// leaves the local store only when asked.
    #[serde(default)]
    include_reasons: bool,
}

/// `observability/scores`: saved scores to read, newest first.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Scores {
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    turn_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    /// `pass`, `fail`, `skipped`, `error` or `scored`.
    #[serde(default)]
    outcome: Option<String>,
    #[serde(default)]
    since_ms: Option<u64>,
    #[serde(default)]
    until_ms: Option<u64>,
    #[serde(default)]
    limit: Option<u16>,
}

/// The most scores one `observability/scores` request gives, and reads.
const MAX_SCORES: u16 = 500;
/// The most bytes of scores one answer carries, well inside the 1 MiB message limit.
const MAX_ANSWER_BYTES: usize = 600_000;
const MAX_SCORES_READ: usize = 20_000;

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
        let export = self.after.is_some() || self.limit.is_some() || self.include_reasons;
        let window = self.since_ms.is_some() || self.until_ms.is_some();
        let wrong = match method {
            "observability/score-trend" => drop
                .then_some("window_hours, baseline_hours, min_scored and fall")
                .or(export.then_some("after, limit and include_reasons")),
            "observability/score-drops" => trend
                .then_some("bucket")
                .or(export.then_some("after, limit and include_reasons"))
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
    /// `observability/scores`: saved scores, newest first, with their reasons and, where
    /// the journal still holds the turn, its session and turn IDs. Reads at most
    /// [`MAX_SCORES_READ`] scores; `complete` says whether that was all of them.
    pub(super) async fn scores_dispatch(&self, p: Value) -> Result<Value> {
        use openworker_observability::evaluations::{outcome, OUTCOMES};
        let recorder = match self.score_store() {
            Ok(r) => r,
            Err(refused) => return Ok(refused),
        };
        let q: Scores = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return Ok(invalid(e)),
        };
        let limit = q.limit.unwrap_or(100);
        if !(1..=MAX_SCORES).contains(&limit) {
            return Ok(invalid(format!("`limit` is 1 to {MAX_SCORES}")));
        }
        if q.turn_id.is_some() && q.session_id.is_none() {
            return Ok(invalid("`turn_id` is read with its `session_id`"));
        }
        if let Some(o) = &q.outcome {
            if !OUTCOMES.contains(&o.as_str()) {
                return Ok(invalid(format!(
                    "`outcome` is one of {}",
                    OUTCOMES.join(", ")
                )));
            }
        }
        for id in [&q.session_id, &q.turn_id].into_iter().flatten() {
            if id.is_empty() || id.len() > 256 {
                return Ok(invalid("Invalid session or turn ID"));
            }
        }
        let since = q.since_ms.unwrap_or(0);
        let until = q.until_ms.unwrap_or_else(|| now_ms() + 1);
        if since >= until || until > i64::MAX as u64 {
            return Ok(invalid(
                "`since_ms` must be before `until_ms`, both in milliseconds since 1970",
            ));
        }
        let hash = |id: &str| openworker_runtime::bundle::digest(id.as_bytes());
        let session_hash = q.session_id.as_deref().map(hash);
        let turn_hash = q.turn_id.as_deref().map(hash);
        let (name, wanted) = (q.name.clone(), q.outcome.clone());
        let permit = self
            .recording_readers
            .clone()
            .try_acquire_owned()
            .context("Recording readers busy")?;
        let stop = self.stop.clone();
        // Read newest first, and stop at `limit` matching scores, or after reading
        // MAX_SCORES_READ (then `complete` is false: older ones were not looked at).
        let (found, complete) =
            tokio::task::spawn_blocking(move || -> Result<(Vec<Saved>, bool)> {
                let _permit = permit;
                let mut store = recorder.options.open()?;
                let deployment = &recorder.options.deployment;
                let mut kept: Vec<Saved> = vec![];
                let (mut before, mut read) = (None, 0usize);
                loop {
                    anyhow::ensure!(!stop.is_cancelled(), "Host stopped");
                    let page = store.scores_newest(deployment, since, until, before, PAGE)?;
                    let last = page.len() < PAGE as usize;
                    read += page.len();
                    for row in page {
                        before = Some((row.recorded_ms, row.cursor));
                        let (target, result) = (&row.evaluation.target, &row.evaluation.result);
                        if session_hash
                            .as_ref()
                            .is_some_and(|h| *h != target.session_hash)
                            || turn_hash.as_ref().is_some_and(|h| *h != target.turn_hash)
                            || name.as_ref().is_some_and(|n| *n != result.name)
                            || wanted.as_deref().is_some_and(|o| o != outcome(result))
                        {
                            continue;
                        }
                        kept.push(row);
                        if kept.len() == limit as usize {
                            return Ok((kept, true));
                        }
                    }
                    if last {
                        return Ok((kept, true));
                    }
                    if read >= MAX_SCORES_READ {
                        return Ok((kept, false));
                    }
                }
            })
            .await??;
        // Saved scores name turns by hash. The journal's turns give back the IDs.
        let ids = self.ids_of(&found, q.session_id.as_deref(), until);
        // An answer stays well inside one message: past the budget, the older scores of the
        // page are left out and `complete` is false.
        let mut size = 0usize;
        let mut complete = complete;
        let scores: Vec<Value> = found
            .into_iter()
            .map(|row| {
                let e = row.evaluation;
                let session = ids.get(&e.target.session_hash).cloned();
                let turn = ids.get(&e.target.turn_hash).cloned();
                json!({"id":e.result.id,"name":e.result.name,"outcome":outcome(&e.result),
                    "score":e.result.score,"explanation":e.result.explanation,
                    "evaluator":e.result.evaluator,"created_ms":e.result.created_ms,
                    "recorded_ms":row.recorded_ms,"session_id":session,"turn_id":turn,
                    "session_hash":e.target.session_hash,"turn_hash":e.target.turn_hash,
                    "dataset_case":e.result.dataset_case,"experiment":e.result.experiment})
            })
            .take_while(|row| {
                size += row.to_string().len();
                let fits = size <= MAX_ANSWER_BYTES;
                complete &= fits;
                fits
            })
            .collect();
        Ok(json!({"version":1,"scores":scores,"complete":complete}))
    }

    /// Session and turn IDs by their hashes, for the scores found, from the journal's turns,
    /// newest first, at most 5,000 of them (one session's, when it is named). A score can be
    /// saved long after its turn (a look back), so no time bound is set below. A turn the
    /// journal no longer holds stays a hash.
    fn ids_of(
        &self,
        found: &[Saved],
        session: Option<&str>,
        until: u64,
    ) -> std::collections::BTreeMap<String, String> {
        let wanted: std::collections::BTreeSet<&str> = found
            .iter()
            .flat_map(|r| {
                [
                    r.evaluation.target.session_hash.as_str(),
                    r.evaluation.target.turn_hash.as_str(),
                ]
            })
            .collect();
        self.ids_of_hashes(&wanted, session, until)
    }

    /// The session and turn IDs behind these hashes, from the journal's turns.
    fn ids_of_hashes(
        &self,
        wanted: &std::collections::BTreeSet<&str>,
        session: Option<&str>,
        until: u64,
    ) -> std::collections::BTreeMap<String, String> {
        let mut ids = std::collections::BTreeMap::new();
        if wanted.is_empty() {
            return ids;
        }
        let hash = |id: &str| openworker_runtime::bundle::digest(id.as_bytes());
        let mut before = None;
        let mut read = 0usize;
        while read < super::past_runs::MAX_SUMMARY_TURNS {
            let rows = self
                .store
                .lock()
                .unwrap()
                .list_runs(&openworker_runtime::store::RunQuery {
                    before,
                    since_ms: None,
                    until_ms: Some(until.min(i64::MAX as u64) as i64),
                    agent: None,
                    session_id: session.map(str::to_owned),
                    status: None,
                    limit: openworker_runtime::store::MAX_RUN_PAGE,
                });
            let Ok(rows) = rows else { break };
            read += rows.len();
            for row in &rows {
                for id in [&row.session_id, &row.turn_id] {
                    let h = hash(id);
                    if wanted.contains(h.as_str()) {
                        ids.insert(h, id.clone());
                    }
                }
            }
            if rows.len() < openworker_runtime::store::MAX_RUN_PAGE
                || wanted.iter().all(|h| ids.contains_key(*h))
            {
                break;
            }
            before = rows.last().map(|r| r.cursor);
        }
        ids
    }

    /// An export page with each score's turn labels (`"labels"`), while the journal holds the
    /// turn, so a tool reading the file can split scores by label as the app does. Labels make
    /// a score longer, so the page is held to the same budget again: past it, the page ends
    /// early and `next_after` goes on after the last score it gives.
    fn labelled_page<C: serde::Serialize + Copy>(
        &self,
        mut scores: Vec<Value>,
        cursors: &[C],
        mut next: Option<C>,
        until: u64,
    ) -> Value {
        let target =
            |s: &Value, key: &str| s["evaluation"]["target"][key].as_str().map(str::to_owned);
        let hashes: Vec<(Option<String>, Option<String>)> = scores
            .iter()
            .map(|s| (target(s, "session_hash"), target(s, "turn_hash")))
            .collect();
        let wanted: std::collections::BTreeSet<&str> = hashes
            .iter()
            .flat_map(|(s, t)| [s.as_deref(), t.as_deref()])
            .flatten()
            .collect();
        let ids = self.ids_of_hashes(&wanted, None, until);
        for (score, (session, turn)) in scores.iter_mut().zip(&hashes) {
            let found = session
                .as_ref()
                .and_then(|h| ids.get(h))
                .zip(turn.as_ref().and_then(|h| ids.get(h)));
            if let Some((session, turn)) = found {
                let labels = self.turn_labels(session, turn);
                if !labels.is_empty() {
                    score["labels"] = json!(labels);
                }
            }
        }
        let mut size = 0usize;
        for (i, score) in scores.iter().enumerate() {
            size += score.to_string().len();
            if i > 0 && size > MAX_ANSWER_BYTES {
                next = Some(cursors[i - 1]);
                scores.truncate(i);
                break;
            }
        }
        json!({"version":1,"scores":scores,"next_after":next})
    }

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
                let reasons = q.include_reasons;
                let (kept, cursors, next) = tokio::task::spawn_blocking(move || -> Result<(Vec<Value>, Vec<_>, Option<_>)> {
                    let _permit = permit;
                    let mut store = recorder.options.open()?;
                    let deployment = &recorder.options.deployment;
                    // Scores the filter leaves out are skipped; read on, up to ten pages, so a
                    // page is not short only because of them.
                    let (mut kept, mut cursors) = (vec![], vec![]);
                    // A page stays well inside one message: past the budget it ends early,
                    // and `next_after` goes on from the last score given.
                    let mut size = 0usize;
                    for _ in 0..10 {
                        let page = store.scores_between(deployment, since, until, after, limit)?;
                        let last = page.len() < limit as usize;
                        for row in page {
                            if kept.len() == limit as usize {
                                return Ok((kept, cursors, Some(after)));
                            }
                            let cursor = (row.recorded_ms, row.cursor);
                            if filter.keeps(&row.evaluation) {
                                let mut evaluation = row.evaluation;
                                if !reasons {
                                    evaluation.result.explanation = None;
                                }
                                let item =
                                    json!({"recorded_ms":row.recorded_ms,"evaluation":evaluation});
                                let length = item.to_string().len();
                                if !kept.is_empty() && size + length > MAX_ANSWER_BYTES {
                                    return Ok((kept, cursors, Some(after)));
                                }
                                size += length;
                                kept.push(item);
                                cursors.push(cursor);
                            }
                            after = cursor;
                        }
                        if last {
                            return Ok((kept, cursors, None));
                        }
                    }
                    Ok((kept, cursors, Some(after)))
                })
                .await??;
                Ok(self.labelled_page(kept, &cursors, next, until))
            }
            _ => anyhow::bail!("Unknown trend operation"),
        }
    }
}
