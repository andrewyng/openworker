//! Saved scores over time: a trend per check, the checks whose pass rate fell, a file of
//! saved scores, and a timer that tells your code when a check starts to drop.

use crate::recording::Observability;
pub use openworker_observability::evaluations::Source;
pub use openworker_observability::trend::{Bucket, DropRule, Fall, Key, Point, Tally};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path, sync::Arc, time::Duration};

/// Which saved scores count. Every field narrows.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ScoreFilter {
    /// One check's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Scores of one runner experiment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub experiment: Option<String>,
    /// Only scores of live turns, which belong to no experiment.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub live_only: bool,
    /// Who scored: code, a model, or a person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
    /// For [`Observability::export_scores`] only: keep each score's explanation (the
    /// check's reason). It can quote the conversation, so a file leaves it out unless asked.
    #[serde(skip)]
    pub include_reasons: bool,
}

/// Which saved scores to read with [`Observability::scores`]. Every field narrows.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ScoreQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Needs `session_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    /// One check's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `pass`, `fail`, `skipped`, `error`, or `scored` for a number, category or text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    /// Saved at or after, and before; milliseconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<u64>,
    /// 1 to 500; 100 when not given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u16>,
}

/// One saved score, as [`Observability::scores`] gives it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SavedScore {
    pub id: String,
    pub name: String,
    /// `pass`, `fail`, `skipped`, `error` or `scored`.
    pub outcome: String,
    pub score: Option<openworker_observability::evaluations::Score>,
    /// The check's reason, with keys and tokens masked. Kept in the local store only.
    pub explanation: Option<String>,
    /// What made it: `kind` (`custom`, `judge`, a check's type), `version`, `source`, and a
    /// judge's model and tokens.
    pub evaluator: openworker_observability::evaluations::Evaluator,
    pub created_ms: u64,
    pub recorded_ms: u64,
    /// The turn it is about, while the journal still holds that turn; else `None`, and the
    /// hashes (SHA-256 of the IDs) remain.
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub session_hash: String,
    pub turn_hash: String,
    pub dataset_case: Option<String>,
    pub experiment: Option<String>,
}

/// See [`Observability::scores`].
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SavedScores {
    /// Newest first.
    pub scores: Vec<SavedScore>,
    /// `false` when it stopped after reading 20,000 scores of the window without finding
    /// `limit` that match, or when the answer reached its size limit (about 600 KB): narrow
    /// the query to read the rest.
    pub complete: bool,
}

/// Counts per check and hour or day.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScoreTrend {
    pub since_ms: u64,
    pub until_ms: u64,
    pub bucket: Bucket,
    /// Oldest first; a check with no scores in an hour or day has no point there.
    pub points: Vec<Point>,
    pub scores_read: usize,
    /// `false` when the window held more than 50,000 scores: the oldest were counted.
    pub complete: bool,
}

/// Checks whose pass rate fell.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScoreDrops {
    pub baseline_start_ms: u64,
    pub window_start_ms: u64,
    pub now_ms: u64,
    pub drops: Vec<Fall>,
    pub checks_looked_at: usize,
    pub scores_read: usize,
    pub complete: bool,
}

fn refused_in_words(answer: Value) -> crate::Result<Value> {
    match answer["invalid"].as_str() {
        Some(message) => Err(crate::Error::InvalidInput(message.to_owned())),
        None => Ok(answer),
    }
}

fn with_filter(mut wire: Value, filter: &ScoreFilter) -> crate::Result<Value> {
    let filter =
        serde_json::to_value(filter).map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
    if let (Some(into), Some(from)) = (wire.as_object_mut(), filter.as_object()) {
        into.extend(from.clone());
    }
    Ok(wire)
}

impl Observability {
    /// Saved scores per check, by hour or day (UTC), from `since_ms` to `until_ms` (now by
    /// default). At most 90 days.
    pub async fn score_trend(
        &self,
        since_ms: u64,
        until_ms: Option<u64>,
        bucket: Bucket,
        filter: &ScoreFilter,
    ) -> crate::Result<ScoreTrend> {
        let mut wire = json!({"since_ms":since_ms,"bucket":bucket});
        if let Some(until) = until_ms {
            wire["until_ms"] = until.into();
        }
        let answer = self
            .client
            .request("observability/score-trend", with_filter(wire, filter)?)
            .await?;
        serde_json::from_value(refused_in_words(answer)?)
            .map_err(|e| crate::Error::Remote(e.to_string()))
    }

    /// The checks whose pass rate in the last `rule.window_hours` is lower than in the
    /// `rule.baseline_hours` before, by at least `rule.fall`.
    pub async fn score_drops(
        &self,
        rule: &DropRule,
        filter: &ScoreFilter,
    ) -> crate::Result<ScoreDrops> {
        let wire =
            serde_json::to_value(rule).map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let answer = self
            .client
            .request("observability/score-drops", with_filter(wire, filter)?)
            .await?;
        serde_json::from_value(refused_in_words(answer)?)
            .map_err(|e| crate::Error::Remote(e.to_string()))
    }

    /// Saved scores, newest first: each with its outcome in a word, its reason and what made
    /// it, and the session and turn it is about while the journal holds them. Needs
    /// recording with `evaluations`.
    pub async fn scores(&self, query: &ScoreQuery) -> crate::Result<SavedScores> {
        let wire =
            serde_json::to_value(query).map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let answer = self.client.request("observability/scores", wire).await?;
        serde_json::from_value(refused_in_words(answer)?)
            .map_err(|e| crate::Error::Remote(e.to_string()))
    }

    /// Writes the saved scores of a window to `path`, one JSON object per line, oldest
    /// first: `{"recorded_ms":…,"evaluation":{…},"labels":{…}}`, with the labels of the
    /// score's turn while the journal holds it. Replaces the file. Returns how many.
    /// Explanations are left out unless the filter says `include_reasons`.
    pub async fn export_scores(
        &self,
        path: &Path,
        since_ms: u64,
        until_ms: Option<u64>,
        filter: &ScoreFilter,
    ) -> crate::Result<usize> {
        use std::io::Write;
        let io = |e: std::io::Error| crate::Error::InvalidInput(format!("{}: {e}", path.display()));
        let beside = path.with_extension("jsonl.part");
        let mut file = std::io::BufWriter::new(std::fs::File::create(&beside).map_err(io)?);
        let mut after: Option<Value> = None;
        let mut written = 0usize;
        let result = async {
            loop {
                let mut wire = json!({"since_ms":since_ms});
                if let Some(until) = until_ms {
                    wire["until_ms"] = until.into();
                }
                if let Some(after) = &after {
                    wire["after"] = after.clone();
                }
                if filter.include_reasons {
                    wire["include_reasons"] = true.into();
                }
                let answer = self
                    .client
                    .request("observability/score-export", with_filter(wire, filter)?)
                    .await?;
                let answer = refused_in_words(answer)?;
                for score in answer["scores"].as_array().into_iter().flatten() {
                    serde_json::to_writer(&mut file, score)
                        .map_err(|e| crate::Error::Remote(e.to_string()))?;
                    file.write_all(b"\n").map_err(io)?;
                    written += 1;
                }
                match &answer["next_after"] {
                    Value::Null => break,
                    next => after = Some(next.clone()),
                }
            }
            file.flush().map_err(io)?;
            drop(file);
            std::fs::rename(&beside, path).map_err(io)?;
            Ok(written)
        }
        .await;
        if result.is_err() {
            let _ = std::fs::remove_file(&beside);
        }
        result
    }

    /// Asks for drops every `every` (the first time now) and calls `on_drop` once for each
    /// check that starts to drop; it is called again only after the check recovered. Stops
    /// when the returned handle is dropped or stopped. A failed ask is passed to `on_error`.
    pub fn on_drop(
        &self,
        rule: DropRule,
        filter: ScoreFilter,
        every: Duration,
        on_drop: impl Fn(&Fall) + Send + Sync + 'static,
        on_error: impl Fn(&crate::Error) + Send + Sync + 'static,
    ) -> crate::Result<DropWatch> {
        rule.validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        if every < Duration::from_secs(1) {
            return Err(crate::Error::InvalidInput(
                "Drops are asked for at most once a second".into(),
            ));
        }
        let me = self.clone();
        let stop = tokio_util::sync::CancellationToken::new();
        let stopped = stop.clone();
        let (on_drop, on_error) = (Arc::new(on_drop), Arc::new(on_error));
        tokio::spawn(async move {
            let mut dropping: BTreeSet<Key> = BTreeSet::new();
            loop {
                match me.score_drops(&rule, &filter).await {
                    Ok(found) => {
                        let now: BTreeSet<Key> =
                            found.drops.iter().map(|f| f.key.clone()).collect();
                        for fall in &found.drops {
                            if !dropping.contains(&fall.key) {
                                on_drop(fall);
                            }
                        }
                        dropping = now;
                    }
                    Err(e) => on_error(&e),
                }
                tokio::select! {
                    _ = stopped.cancelled() => return,
                    _ = tokio::time::sleep(every) => {}
                }
            }
        });
        Ok(DropWatch { stop })
    }
}

/// Stops asking for drops when stopped or dropped.
pub struct DropWatch {
    stop: tokio_util::sync::CancellationToken,
}
impl DropWatch {
    pub fn stop(&self) {
        self.stop.cancel();
    }
}
impl Drop for DropWatch {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
