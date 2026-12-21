//! Trusted host query boundary. No model tool can call these SDK methods.
use super::Host;
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Turns {
    session_id: String,
    #[serde(default)]
    after: i64,
    #[serde(default = "limit")]
    limit: usize,
}
fn limit() -> usize {
    25
}
/// How long a read waits for a finished turn's closing step to reach the recording store.
#[cfg(feature = "recording")]
const SETTLE: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(feature = "recording")]
impl Host {
    /// Waits until the session's turn task has ended and what it recorded is written.
    pub(super) async fn settle(&self, sid: &str) {
        let until = std::time::Instant::now() + SETTLE;
        while std::time::Instant::now() < until
            && self.runtimes().iter().any(|runtime| runtime.is_busy(sid))
        {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let telemetry = self.instrumentation.clone();
        let recording = self.recording.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let left = until
                .saturating_duration_since(std::time::Instant::now())
                .max(std::time::Duration::from_millis(50));
            telemetry.flush(left);
            if let Some(recording) = recording {
                while recording.statistics.snapshot().pending > 0
                    && std::time::Instant::now() < until
                {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            }
        })
        .await;
    }
}

/// What the session's own state says about a turn, for the summary of its recorded steps.
/// Known only for the session's latest turn.
#[cfg(feature = "recording")]
pub(super) fn canonical(
    session: &openworker_runtime::store::Session,
    turn_id: &str,
) -> openworker_observability::summary::Canonical {
    let current = session.turn.as_ref().filter(|t| t.id == turn_id);
    openworker_observability::summary::Canonical {
        terminal: current.is_some_and(|t| openworker_runtime::store::terminal(&t.status)),
        expected_segments: current
            .and_then(|t| t.observation.as_ref())
            .map(|o| o.segments),
        first_started_ms: current
            .and_then(|t| t.observation.as_ref())
            .map(|o| o.first_started_at_ms),
        last_span_id: current.and_then(|t| t.observation.as_ref()).map(|o| {
            o.last_segment
                .span
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        }),
        pending_waits: current.map(|t| {
            session
                .interactions
                .iter()
                .filter(|i| i.turn_id == t.id && i.response.is_none())
                .count() as u64
        }),
    }
}
impl Host {
    pub(super) async fn observation_dispatch(&self, method: &str, p: Value) -> Result<Value> {
        ensure!(!self.stop.is_cancelled(), "Host stopped");
        if method == "observability/health" {
            ensure!(
                p.as_object().is_some_and(|o| o.is_empty()),
                "Health query accepts no parameters"
            );
            let recording: Option<Value> = None;
            #[cfg(feature = "recording")]
            let recording = self
                .recording
                .as_ref()
                .map(|r| json!(r.statistics.snapshot()))
                .or(recording);
            let evaluation_export: Option<Value> = None;
            #[cfg(feature = "evaluation-export")]
            let evaluation_export = self
                .evaluation_exporter
                .as_ref()
                .map(|e| e.health())
                .or(evaluation_export);
            #[allow(unused_mut)]
            let mut answer = json!({"journal":self.journal_health(),"evaluation_export":evaluation_export,"scope":"sdk_host","recording_enabled":self.config.recording.is_some(),"recording":recording,"telemetry":self.instrumentation.snapshot(),"exporter_enabled":self.config.telemetry.is_some()});
            #[cfg(feature = "evaluations")]
            {
                answer["judge"] = serde_json::to_value(self.judge_counts())?;
                answer["evals"] = self.watch_health();
            }
            return Ok(answer);
        }
        if method == "observability/flush" {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Flush {
                timeout_ms: u64,
            }
            let q: Flush = serde_json::from_value(p)?;
            ensure!(
                (1..=5000).contains(&q.timeout_ms),
                "Flush budget must be 1..5000ms"
            );
            let telemetry = self.instrumentation.clone();
            #[cfg(feature = "recording")]
            let recording = self.recording.clone();
            return tokio::task::spawn_blocking(move || {
                let until=std::time::Instant::now()+std::time::Duration::from_millis(q.timeout_ms);
                let exported=telemetry.flush(std::time::Duration::from_millis(q.timeout_ms));
                let drained=true;
                #[cfg(feature="recording")] let drained=if let Some(r)=recording {
                    while r.statistics.snapshot().pending>0 && std::time::Instant::now()<until { std::thread::sleep(std::time::Duration::from_millis(10)); }
                    r.statistics.snapshot().pending==0
                } else {drained};
                let _=until;
                Ok(json!({"telemetry_barrier":exported,"recording_drained":drained,"guarantee":"bounded_best_effort","evaluation_delivery":"independent_durable_queue"}))
            }).await?;
        }
        // Reading a dataset file takes nothing from a recording, so it works without one.
        #[cfg(feature = "evaluations")]
        if method == "observability/dataset-text" {
            return self.pieces_dispatch(p, super::evals::Sent::Dataset);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/dataset" {
            return self.dataset_dispatch(p, super::evals::Sent::Dataset);
        }
        // Counting an experiment's results takes nothing from a recording either.
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-trials" {
            return self.pieces_dispatch(p, super::evals::Sent::Trials);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-report" {
            return self.dataset_dispatch(p, super::evals::Sent::Trials);
        }
        // Comparing two reports takes nothing from a recording either.
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-compare" {
            return self.pieces_dispatch(p, super::evals::Sent::Reports);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-comparison" {
            return self.dataset_dispatch(p, super::evals::Sent::Reports);
        }
        // So is setting variants' reports side by side.
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-bench-check" {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Check {
                experiment: String,
                names: Vec<String>,
            }
            let answer = match serde_json::from_value::<Check>(p) {
                Err(e) => serde_json::json!({"version":1,"invalid":e.to_string()}),
                Ok(q) => match openworker_observability::benchmark::check_variants(
                    Some(&q.experiment),
                    &q.names,
                ) {
                    Ok(()) => serde_json::json!({"version":1}),
                    Err(e) => serde_json::json!({"version":1,"invalid":e.0}),
                },
            };
            return Ok(answer);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-bench" {
            return self.pieces_dispatch(p, super::evals::Sent::Variants);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-bench-table" {
            return self.dataset_dispatch(p, super::evals::Sent::Variants);
        }
        // Checks on live turns work with recording off; only saving their scores needs it.
        #[cfg(feature = "evaluations")]
        if method == "observability/evals-watch" {
            return self.watch_dispatch(p);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/evals-trial" {
            return self.trial_dispatch(p);
        }
        if method == "observability/journal-delete" {
            return self.journal_delete_dispatch(p);
        }
        // Labels live in the journal, with or without recording.
        if method == "observability/labels-agent" {
            return self.labels_agent_dispatch(p);
        }
        if matches!(
            method,
            "observability/labels-session" | "observability/label-turn"
        ) {
            if matches!(self.config.storage, super::Storage::Postgres { .. }) {
                return Ok(
                    serde_json::json!({"version":1,"invalid":"Labels are kept in the local journal; this harness keeps its sessions in PostgreSQL"}),
                );
            }
            return if method == "observability/labels-session" {
                self.labels_session_dispatch(p)
            } else {
                self.label_turn_dispatch(p)
            };
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/case-from-turn" {
            return self.case_from_turn_dispatch(p);
        }
        // Past turns across sessions read the journal only, so recording may be off.
        #[cfg(feature = "evaluations")]
        if method == "observability/runs" {
            return self.runs_dispatch(p);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/run-summary" {
            return self.run_summary_dispatch(p);
        }
        // Trends answer in words when scores are not saved, so they come before the check.
        #[cfg(feature = "evaluations")]
        if matches!(
            method,
            "observability/score-trend"
                | "observability/score-drops"
                | "observability/score-export"
        ) {
            return self.trend_dispatch(method, p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/past-report" {
            use openworker_observability::past;
            let checked: past::Checked = match serde_json::from_value(p) {
                Ok(c) => c,
                Err(e) => return Ok(json!({"version":1,"invalid":e.to_string()})),
            };
            return Ok(match past::report(checked) {
                Ok(report) => {
                    json!({"version":1,"text":report.text(),"passed_all":report.passed_all(),"report":report})
                }
                Err(message) => json!({"version":1,"invalid":message}),
            });
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/rule-save" {
            return self.rule_save_dispatch(p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/scores" {
            return self.scores_dispatch(p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/evals-report" {
            return self.report_dispatch(p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/evals-status" {
            ensure!(
                p.as_object().is_some_and(|o| o.is_empty()),
                "The live-check status takes no parameters"
            );
            return Ok(self.evals_status());
        }
        // Conversations read the journal, so recording may be off; not a PostgreSQL one.
        #[cfg(feature = "evaluations")]
        if matches!(
            method,
            "observability/conversation-end"
                | "observability/conversations"
                | "observability/score-conversation"
        ) && matches!(self.config.storage, super::Storage::Postgres { .. })
        {
            return Ok(
                serde_json::json!({"version":1,"invalid":"Conversations are read from the local journal; this harness keeps its sessions in PostgreSQL"}),
            );
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/conversation-end" {
            return self.conversation_end_dispatch(p);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/conversations" {
            return self.conversations_dispatch(p);
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/score-conversation" {
            return self.score_conversation_dispatch(p).await;
        }
        // So do saved experiment reports.
        #[cfg(feature = "evaluations")]
        if matches!(method, "observability/eval-experiment-put") {
            return self.pieces_dispatch(p, super::evals::Sent::Saved);
        }
        #[cfg(feature = "evaluations")]
        if matches!(
            method,
            "observability/eval-experiment-save"
                | "observability/eval-experiments"
                | "observability/eval-experiment"
                | "observability/eval-experiment-delete"
        ) {
            return self.experiments_dispatch(method, p).await;
        }
        // Saving scores answers in words when recording is off, so it comes before the check.
        #[cfg(feature = "evaluations")]
        if method == "observability/eval-save" {
            return self.eval_save_dispatch(p).await;
        }
        // Listing turns, run records and checks read the working journal. Recorded steps add
        // times and the reviewer's tokens when recording is on; without it they are labelled
        // as not recorded, and the rest still works.
        if method == "observability/turns" {
            let q: Turns = serde_json::from_value(p)?;
            ensure!(
                (1..=100).contains(&q.limit) && q.after >= 0,
                "Invalid turn page"
            );
            let store = self.store.lock().unwrap();
            let session = store.metadata(&q.session_id)?;
            // Existing journal reads are bounded at 500 events / 512 KiB. An
            // empty page can still have a next cursor; do not scan unbounded history.
            let events = store.events(&q.session_id, q.after)?;
            let end = store.cursor(&q.session_id)?;
            let mut after = q.after;
            let mut turns = Vec::new();
            for e in events {
                after = e.event_id;
                if e.kind == "turn_accepted" {
                    if let Some(id) = e.turn_id {
                        let current = session.turn.as_ref().filter(|t| t.id == id);
                        turns.push(json!({"session_id":session.id,"turn_id":id,"status":current.map(|t| &t.status),"agent":session.coworker,"name":session.name}));
                        if turns.len() == q.limit {
                            break;
                        }
                    }
                }
            }
            return Ok(
                json!({"turns":turns,"next_cursor":(after < end).then_some(after),"through":end}),
            );
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/run-record" {
            return self.run_record_dispatch(p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/score" {
            return self.score_dispatch(p).await;
        }
        #[cfg(feature = "evaluations")]
        if method == "observability/score-files" {
            return self.pieces_dispatch(p, super::evals::Sent::Listings);
        }
        ensure!(self.config.recording.is_some(), "Recording is disabled");
        #[cfg(feature = "evaluations")]
        if method.starts_with("observability/evaluation-") {
            return self.evaluation_dispatch(method, p).await;
        }
        #[cfg(feature = "recording")]
        if method == "observability/evidence" {
            return self.evidence_dispatch(p);
        }
        if method == "observability/children" {
            let q: crate::TraceQuery = serde_json::from_value(p)?;
            q.validate()?;
            let children = self
                .store
                .lock()
                .unwrap()
                .observation_children(&q.session_id, &q.turn_id)?;
            return Ok(json!({"children":children,"coverage":"captured_spawn_origins_only"}));
        }
        #[cfg(feature = "recording")]
        if method == "observability/subtree-summary" {
            use openworker_observability::{
                query::{Query, Scope, MAX_SUMMARY_STEPS},
                summary,
            };
            use openworker_runtime::observation_links::{subtree, Run};
            let q: crate::TraceQuery = serde_json::from_value(p)?;
            q.validate()?;
            ensure!(
                q.after == 0,
                "Subtree summary cannot start at a page offset"
            );
            let selection = {
                let store = self.store.lock().unwrap();
                ensure!(
                    store.has_turn(&q.session_id, &q.turn_id)?,
                    "Trace target turn unavailable"
                );
                subtree(
                    Run {
                        session_id: q.session_id.clone(),
                        turn_id: q.turn_id.clone(),
                    },
                    |r| store.observation_children(&r.session_id, &r.turn_id),
                )?
            };
            let recording = self
                .recording
                .clone()
                .ok_or_else(|| anyhow::anyhow!("Recording unavailable"))?;
            let read = Query {
                deployment: recording.options.deployment.clone(),
                scopes: selection
                    .runs
                    .iter()
                    .map(|r| Scope {
                        session_hash: openworker_runtime::bundle::digest(r.session_id.as_bytes()),
                        turn_hash: openworker_runtime::bundle::digest(r.turn_id.as_bytes()),
                    })
                    .collect(),
                after: 0,
                through: q.through,
                limit: MAX_SUMMARY_STEPS,
            };
            let permit = self
                .recording_readers
                .clone()
                .try_acquire_owned()
                .map_err(|_| anyhow::anyhow!("Recording readers busy"))?;
            let page = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                recording.options.open()?.timeline(&read)
            })
            .await??;
            for run in &selection.runs {
                ensure!(
                    self.store
                        .lock()
                        .unwrap()
                        .has_turn(&run.session_id, &run.turn_id)?,
                    "Trace target unavailable"
                );
            }
            return Ok(
                json!({"selection":selection,"summary":summary::build(&page,summary::Canonical::default())}),
            );
        }
        #[cfg(feature = "recording")]
        if matches!(method, "observability/timeline" | "observability/summary") {
            use openworker_observability::{
                query::{Query, Scope, MAX_SUMMARY_STEPS},
                summary,
            };
            let q: crate::TraceQuery = serde_json::from_value(p)?;
            q.validate()?;
            ensure!(
                self.store
                    .lock()
                    .unwrap()
                    .has_turn(&q.session_id, &q.turn_id)?,
                "Trace target turn unavailable"
            );
            let session = self.store.lock().unwrap().metadata(&q.session_id)?;
            let canonical = canonical(&session, &q.turn_id);
            let recording = self
                .recording
                .clone()
                .ok_or_else(|| anyhow::anyhow!("Recording unavailable"))?;
            let is_summary = method == "observability/summary";
            ensure!(
                !is_summary || q.after == 0,
                "Summary cannot start at a page offset"
            );
            let read = Query {
                deployment: recording.options.deployment.clone(),
                scopes: vec![Scope {
                    session_hash: openworker_runtime::bundle::digest(q.session_id.as_bytes()),
                    turn_hash: openworker_runtime::bundle::digest(q.turn_id.as_bytes()),
                }],
                after: q.after,
                through: q.through,
                limit: if is_summary {
                    MAX_SUMMARY_STEPS
                } else {
                    q.limit
                },
            };
            // The engine reports a turn as finished before it stores the turn's closing step.
            // A read from the start that does not have that step yet waits for it, once.
            let closing_step = (q.after == 0 && q.through.is_none() && canonical.terminal)
                .then(|| canonical.last_span_id.clone())
                .flatten();
            let mut waited = false;
            let page = loop {
                let permit = self
                    .recording_readers
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| anyhow::anyhow!("Recording readers busy"))?;
                let (recording, read) = (recording.clone(), read.clone());
                let page = tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    recording.options.open()?.timeline(&read)
                })
                .await??;
                let missing = page.next.is_none()
                    && closing_step
                        .as_ref()
                        .is_some_and(|id| !page.steps.iter().any(|s| &s.step.span_id == id));
                if waited || !missing {
                    break page;
                }
                waited = true;
                self.settle(&q.session_id).await;
            };
            // Recheck after a potentially slow independent database read.
            self.store.lock().unwrap().metadata(&q.session_id)?;
            let run = json!({"session_id":q.session_id,"turn_id":q.turn_id});
            return if is_summary {
                Ok(json!({"run":run,"summary":summary::build(&page,canonical)}))
            } else {
                Ok(
                    json!({"run":run,"page":page,"coverage":{"guarantee":"best_effort","order":"recording_cursor","snapshot_across_requests":false}}),
                )
            };
        }
        anyhow::bail!("Unsupported observability operation or capability")
    }
}
