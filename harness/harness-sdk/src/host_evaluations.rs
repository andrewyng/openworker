//! Acknowledged evaluation writes. No action or model call is replayed on failure.
use super::Host;
use anyhow::{ensure, Context, Result};
use openworker_observability::evaluations::{Evaluation, Input, Query, Target};
use serde::Deserialize;
use serde_json::{json, Value};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    session_id: String,
    turn_id: String,
    result: Input,
    span_id: Option<String>,
}
impl Host {
    pub(super) async fn evaluation_dispatch(&self, method: &str, p: Value) -> Result<Value> {
        let recorder = self.recording.clone().context("Recording disabled")?;
        ensure!(recorder.options.evaluations, "Evaluation storage disabled");
        if method == "observability/evaluation-record" {
            let q: Record = serde_json::from_value(p)?;
            crate::TraceQuery::turn(&q.session_id, &q.turn_id).validate()?;
            ensure!(
                self.store
                    .lock()
                    .unwrap()
                    .has_turn(&q.session_id, &q.turn_id)?,
                "Evaluation target turn unavailable"
            );
            let (e, saved) = self
                .record_evaluations(
                    recorder,
                    &q.session_id,
                    &q.turn_id,
                    q.span_id,
                    vec![q.result],
                    false,
                )
                .await?
                .pop()
                .context("Evaluation not recorded")?;
            ensure!(saved != Saved::Conflict, "Evaluation identity conflict");
            return Ok(json!({"result":e,"duplicate":saved==Saved::Duplicate}));
        }
        if method == "observability/evaluation-list" {
            let q: crate::TraceQuery = serde_json::from_value(p)?;
            q.validate()?;
            ensure!(q.limit <= 50, "Evaluation page limit is 50");
            ensure!(
                self.store
                    .lock()
                    .unwrap()
                    .has_turn(&q.session_id, &q.turn_id)?,
                "Evaluation target turn unavailable"
            );
            let query = Query {
                deployment: recorder.options.deployment.clone(),
                session_hash: openworker_runtime::bundle::digest(q.session_id.as_bytes()),
                turn_hash: openworker_runtime::bundle::digest(q.turn_id.as_bytes()),
                after: q.after,
                limit: q.limit,
            };
            let permit = self
                .recording_readers
                .clone()
                .try_acquire_owned()
                .context("Recording readers busy")?;
            let value = tokio::task::spawn_blocking(move || -> Result<Value> {
                let _permit = permit;
                Ok(json!(recorder.options.open()?.evaluations(&query)?))
            })
            .await??;
            ensure!(
                self.store
                    .lock()
                    .unwrap()
                    .has_turn(&q.session_id, &q.turn_id)?,
                "Evaluation target turn unavailable"
            );
            return Ok(value);
        }
        anyhow::bail!("Unknown evaluation operation")
    }

    /// Writes evaluations for one turn, in order, and says for each whether it is new, the
    /// same as one already there, or in conflict with one already there. A conflict stops
    /// the writing. With `any_time`, an evaluation that differs from the stored one only in
    /// its time counts as the same: a runner that saves a trial's scores again after a
    /// crash gives them a new time.
    pub(super) async fn record_evaluations(
        &self,
        recorder: std::sync::Arc<crate::instrumentation::Recording>,
        session_id: &str,
        turn_id: &str,
        span_id: Option<String>,
        results: Vec<Input>,
        any_time: bool,
    ) -> Result<Vec<(Evaluation, Saved)>> {
        // A check still running when its session was deleted does not bring its score (and
        // the reason, which can quote the conversation) back.
        ensure!(
            self.store.lock().unwrap().has_turn(session_id, turn_id)?,
            "The turn is no longer in the engine (its session was deleted), so its scores are not saved"
        );
        let session_hash = openworker_runtime::bundle::digest(session_id.as_bytes());
        let turn_hash = openworker_runtime::bundle::digest(turn_id.as_bytes());
        let permit = self
            .recording_readers
            .clone()
            .try_acquire_owned()
            .context("Recording readers busy")?;
        let done = tokio::task::spawn_blocking(move || -> Result<Vec<(Evaluation, Saved)>> {
            let _permit = permit;
            let mut store = recorder.options.open()?;
            let mut done = Vec::with_capacity(results.len());
            for result in results {
                // Trace retention is independent from result retention. A valid
                // duplicate must not need its old span to remain in raw storage.
                if let Some(old) = store.evaluation(&recorder.options.deployment, &result.id)? {
                    let same_target = old.target.session_hash == session_hash
                        && old.target.turn_hash == turn_hash
                        && old.target.span_id == span_id;
                    let created_ms = if any_time {
                        old.result.created_ms
                    } else {
                        result.created_ms
                    };
                    // The reason is a note on the verdict, not the verdict: the same score
                    // in other words (a judge asked again, a trial resumed from its file)
                    // is the same score, and the first reason is kept. So are the tokens a
                    // judge used (an ask again uses others), and a check's kind on a score
                    // saved before kinds were kept.
                    let mut evaluator = result.evaluator.clone();
                    evaluator.usage = old.result.evaluator.usage.clone();
                    if old.result.evaluator.kind.is_none() {
                        evaluator.kind = None;
                    }
                    let candidate = Evaluation {
                        result: Input {
                            created_ms,
                            explanation: old.result.explanation.clone(),
                            evaluator,
                            ..result
                        },
                        ..old.clone()
                    }
                    .redacted();
                    candidate.validate()?;
                    let saved = if same_target && candidate == old {
                        Saved::Duplicate
                    } else {
                        Saved::Conflict
                    };
                    done.push((old, saved));
                    if saved == Saved::Conflict {
                        break;
                    }
                    continue;
                }
                let trace_id = if let Some(span) = &span_id {
                    let step = store
                        .get(&recorder.options.deployment, span)?
                        .context("Evaluation span unavailable")?;
                    ensure!(
                        step.session_hash.as_deref() == Some(&session_hash)
                            && step.turn_hash.as_deref() == Some(&turn_hash),
                        "Evaluation span scope mismatch"
                    );
                    Some(step.trace_id)
                } else {
                    // A score on the whole turn goes on the turn's own trace, so that it can
                    // be delivered like a score on one step. Every step of a turn carries the
                    // same trace. With no step recorded there is no trace to name.
                    let scope = openworker_observability::query::Scope {
                        session_hash: session_hash.clone(),
                        turn_hash: turn_hash.clone(),
                    };
                    store
                        .timeline(&openworker_observability::query::Query {
                            deployment: recorder.options.deployment.clone(),
                            scopes: vec![scope],
                            after: 0,
                            through: None,
                            limit: 1,
                        })?
                        .steps
                        .into_iter()
                        .next()
                        .map(|s| s.step.trace_id)
                };
                let e = Evaluation {
                    version: 1,
                    deployment: recorder.options.deployment.clone(),
                    target: Target {
                        session_hash: session_hash.clone(),
                        turn_hash: turn_hash.clone(),
                        trace_id,
                        span_id: span_id.clone(),
                    },
                    result,
                }
                .redacted();
                e.validate()?;
                let cutoff = openworker_runtime::store::now_ms().saturating_sub(
                    u64::from(recorder.options.evaluation_retention_days) * 86_400_000,
                );
                store.prune_evaluations(&recorder.options.deployment, cutoff, 1000)?;
                let written = store
                    .record_evaluation_bounded(&e, recorder.options.max_pending_evaluations)?;
                let saved = if written == openworker_observability::Write::Duplicate {
                    Saved::Duplicate
                } else {
                    Saved::New
                };
                done.push((e, saved));
            }
            Ok(done)
        })
        .await??;
        #[cfg(feature = "evaluation-export")]
        if let Some(exporter) = &self.evaluation_exporter {
            exporter.notify();
        }
        Ok(done)
    }

    /// Saves the scores of one trial of an eval experiment, one evaluation per check, by the
    /// rule in `openworker-observability`. Without a trial it only says whether scores can be
    /// saved, so a runner can find out before its first trial.
    ///
    /// What the caller cannot fix by itself is answered with `invalid` and a message, like a
    /// wrong check: recording off, a turn that is not here, a score that is already saved
    /// and differs.
    pub(super) async fn eval_save_dispatch(&self, p: Value) -> Result<Value> {
        use openworker_observability::experiment;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Save {
            experiment: String,
            #[serde(default)]
            trial: Option<experiment::Trial>,
        }
        let q: Save = serde_json::from_value(p)?;
        let invalid = |message: String| Ok(json!({"version":1,"invalid":message}));
        let Some(recorder) = self.recording.clone().filter(|r| r.options.evaluations) else {
            return invalid("saving scores needs the engine's recording with evaluation storage switched on (the `evaluations` recording option)".into());
        };
        let Some(trial) = q.trial else {
            return Ok(json!({"version":1,"ready":true}));
        };
        let (Some(session_id), Some(turn_id)) = (trial.session_id.clone(), trial.turn_id.clone())
        else {
            return invalid("a trial needs its session and turn for its scores to be saved".into());
        };
        let now = openworker_runtime::store::now_ms();
        let results = match experiment::evaluations_of(&q.experiment, &trial, now) {
            Ok(results) => results,
            Err(error) => return invalid(error.0),
        };
        crate::TraceQuery::turn(&session_id, &turn_id).validate()?;
        if !self.store.lock().unwrap().has_turn(&session_id, &turn_id)? {
            return invalid(format!(
                "case `{}`, trial {}: the trial's turn is not in the engine",
                trial.case_id, trial.trial
            ));
        }
        let done = self
            .record_evaluations(recorder, &session_id, &turn_id, None, results, true)
            .await?;
        if let Some((old, _)) = done.iter().find(|(_, s)| *s == Saved::Conflict) {
            return invalid(format!(
                "the score of check `{}` for experiment `{}`, case `{}`, trial {} is already saved, and it differs. An experiment's name stands for one run: give this run a new name, or pass the earlier run's results file to go on with it",
                old.result.name, q.experiment, trial.case_id, trial.trial
            ));
        }
        let duplicates = done.iter().filter(|(_, s)| *s == Saved::Duplicate).count();
        Ok(json!({"version":1,"saved":done.len()-duplicates,"duplicates":duplicates}))
    }
}

/// What writing one evaluation came to.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Saved {
    New,
    Duplicate,
    Conflict,
}
