//! The journal's lifetime: `observability/journal-delete` deletes one session's journal,
//! and `sessionRetentionDays` deletes sessions idle for longer, once an hour.

use super::Host;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc, time::Duration};

/// How often idle sessions are looked for.
const EVERY: Duration = Duration::from_secs(3600);
/// The most sessions deleted in one round.
const ROUND: usize = 1_000;

/// What the retention job did since the harness started.
#[derive(Clone, Debug, Default, Serialize)]
pub(super) struct Counts {
    pub rounds: u64,
    pub deleted: u64,
    /// Idle sessions kept because they could not be deleted (running, in a team, or under
    /// compliance capture), and why the last one was. A helper (sub-agent) is not counted:
    /// it goes with the conversation that started it.
    pub kept: u64,
    pub last_kept_reason: Option<String>,
    pub last_error: Option<String>,
    /// Sessions found kept once are not asked about again until the harness restarts.
    #[serde(skip)]
    skipped: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delete {
    session_id: String,
}

fn invalid(message: impl std::fmt::Display) -> Value {
    json!({"version":1,"invalid":message.to_string()})
}

impl Host {
    /// `observability/journal-delete`: delete one ended session's journal. A session that
    /// cannot be deleted is refused in words.
    pub(super) fn journal_delete_dispatch(&self, p: Value) -> Result<Value> {
        if matches!(self.config.storage, super::Storage::Postgres { .. }) {
            return Ok(invalid(
                "Deleting a session is offered for the local journal; this harness keeps its sessions in PostgreSQL",
            ));
        }
        let q: Delete = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return Ok(invalid(e)),
        };
        let mut store = self.store.lock().unwrap();
        if store.metadata(&q.session_id).is_err() {
            return Ok(invalid(format!("There is no session `{}`", q.session_id)));
        }
        let done = store.delete_session(&q.session_id)?;
        drop(store);
        match done.refused {
            Some(why) => Ok(invalid(format!("The session was kept: {why}"))),
            None => {
                self.journal.lock().unwrap().deleted += done.sessions.len().max(1) as u64;
                // Only the recording build adds to the answer.
                #[cfg_attr(not(feature = "recording"), allow(unused_mut))]
                let mut answer = json!({"version":1,"deleted":true,"entries":done.entries,
                    "sessions":done.sessions});
                // What was recorded about the sessions goes with them: their steps and their
                // saved scores. A store that cannot is named, and the journal stays deleted.
                #[cfg(feature = "recording")]
                if let Some(recording) = &self.recording {
                    let forgotten = recording.options.open().and_then(|mut store| {
                        let (mut steps, mut scores) = (0, 0);
                        for id in &done.sessions {
                            let hash = openworker_runtime::bundle::digest(id.as_bytes());
                            let (s, e) =
                                store.forget_session(&recording.options.deployment, &hash)?;
                            steps += s;
                            scores += e;
                        }
                        Ok((steps, scores))
                    });
                    match forgotten {
                        Ok((steps, scores)) => {
                            answer["recorded_steps"] = json!(steps);
                            answer["scores"] = json!(scores);
                        }
                        Err(e) => answer["recording_kept"] = json!(e.to_string()),
                    }
                }
                Ok(answer)
            }
        }
    }

    /// For `observability/health`.
    pub(super) fn journal_health(&self) -> Value {
        json!({"session_retention_days":self.config.session_retention_days,"retention":*self.journal.lock().unwrap()})
    }

    /// One round: delete sessions idle for longer than the retention, up to [`ROUND`].
    fn prune_sessions(&self, days: u32) {
        let cutoff = openworker_runtime::store::now_ms() as i64 - i64::from(days) * 86_400_000;
        let mut counts = self.journal.lock().unwrap();
        counts.rounds += 1;
        let skipped = counts.skipped.len();
        drop(counts);
        let found = self
            .store
            .lock()
            .unwrap()
            .sessions_idle_before(cutoff, ROUND + skipped);
        let ids = match found {
            Ok(ids) => ids,
            Err(e) => {
                self.journal.lock().unwrap().last_error = Some(e.to_string());
                return;
            }
        };
        for id in ids {
            if self.stop.is_cancelled() {
                return;
            }
            if self.journal.lock().unwrap().skipped.contains(&id) {
                continue;
            }
            let done = {
                let mut store = self.store.lock().unwrap();
                // Gone already: a helper deleted with its conversation earlier this round.
                if store.metadata(&id).is_err() {
                    continue;
                }
                store.delete_session(&id)
            };
            let mut counts = self.journal.lock().unwrap();
            match done {
                Ok(done) if done.deleted => counts.deleted += done.sessions.len().max(1) as u64,
                // A helper goes with the conversation that started it, when that one is old
                // enough: it is not kept for a reason of its own.
                Ok(done) if done.part_of.is_some() => {
                    counts.skipped.insert(id);
                }
                Ok(done) => {
                    counts.kept += 1;
                    counts.last_kept_reason = done.refused;
                    counts.skipped.insert(id);
                }
                Err(e) => {
                    counts.last_error = Some(e.to_string());
                    counts.skipped.insert(id);
                }
            }
        }
    }
}

/// Starts the retention job when `sessionRetentionDays` is set: now, then once an hour.
pub(super) fn start(host: &Arc<Host>) {
    let Some(days) = host.config.session_retention_days else {
        return;
    };
    let weak = Arc::downgrade(host);
    let stop = host.stop.clone();
    tokio::spawn(async move {
        loop {
            let Some(host) = weak.upgrade() else { break };
            let round = host.clone();
            let _ = tokio::task::spawn_blocking(move || round.prune_sessions(days)).await;
            drop(host);
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(EVERY) => {}
            }
        }
    });
}

#[cfg(feature = "evaluations")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FromTurn {
    session_id: String,
    turn_id: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    checks: Option<Vec<Value>>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    expected: Option<String>,
    /// Save the turn's request alone, even when the session had turns before it.
    #[serde(default)]
    only_this_turn: bool,
}

#[cfg(feature = "evaluations")]
impl Host {
    /// `observability/case-from-turn`: one line of a dataset file made from an ended turn:
    /// its request as `input`, the checks given (or `finished`), and `source` naming the
    /// turn. The line is checked as the dataset reader would; the app writes it.
    pub(super) fn case_from_turn_dispatch(&self, p: Value) -> Result<Value> {
        use openworker_observability::dataset;
        if matches!(self.config.storage, super::Storage::Postgres { .. }) {
            return Ok(invalid(
                "Saving a turn as a case reads the local journal; this harness keeps its sessions in PostgreSQL",
            ));
        }
        let q: FromTurn = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return Ok(invalid(e)),
        };
        if let Err(e) = crate::TraceQuery::turn(&q.session_id, &q.turn_id).validate() {
            return Ok(invalid(e));
        }
        let store = self.store.lock().unwrap();
        if !store.has_turn(&q.session_id, &q.turn_id).unwrap_or(false) {
            return Ok(invalid(format!(
                "There is no turn `{}` in session `{}`",
                q.turn_id, q.session_id
            )));
        }
        let session = store.metadata(&q.session_id)?;
        if session
            .turn
            .as_ref()
            .is_some_and(|t| t.id == q.turn_id && !openworker_runtime::store::terminal(&t.status))
        {
            return Ok(invalid(
                "The turn has not ended; save it as a case once it has",
            ));
        }
        let Some(input) = store.turn_request(&q.session_id, &q.turn_id)? else {
            return Ok(invalid(
                "The journal does not have this turn's request text",
            ));
        };
        // A turn later in a conversation is replayed with the messages before it, so the
        // agent has what the user said earlier.
        let mut messages = vec![];
        if !q.only_this_turn {
            let rows = store.list_runs(&openworker_runtime::store::RunQuery {
                before: None,
                since_ms: None,
                until_ms: None,
                agent: None,
                session_id: Some(q.session_id.clone()),
                status: None,
                limit: openworker_runtime::store::MAX_RUN_PAGE,
            })?;
            let Some(at) = rows.iter().position(|r| r.turn_id == q.turn_id) else {
                return Ok(invalid(
                    "This turn is too far into its session to save with the turns before it; save it with `only_this_turn`",
                ));
            };
            // Newest first: this turn and the ones before it, oldest first.
            let earlier: Vec<_> = rows[at..].iter().rev().collect();
            if earlier.len() > dataset::MAX_MESSAGES {
                return Ok(invalid(format!(
                    "The conversation had {} messages up to this turn; a case holds at most {}. Save it with `only_this_turn`",
                    earlier.len(),
                    dataset::MAX_MESSAGES
                )));
            }
            if earlier.len() > 1 {
                for row in earlier {
                    match store.turn_request(&q.session_id, &row.turn_id)? {
                        Some(text) => messages.push(text),
                        None => {
                            return Ok(invalid(
                                "The journal does not have the request of an earlier turn of this session; save the turn with `only_this_turn`",
                            ))
                        }
                    }
                }
            }
        }
        drop(store);
        let id = q.id.unwrap_or_else(|| {
            let digest = openworker_runtime::bundle::digest(
                format!("{}\n{}", q.session_id, q.turn_id).as_bytes(),
            );
            format!("turn-{}", &digest[..12])
        });
        let mut line = json!({"id":id,
            "checks":q.checks.unwrap_or_else(|| vec![json!({"type":"finished"})]),
            "source":{"session_id":q.session_id,"turn_id":q.turn_id}});
        // A case has `input` (one message) or `messages` (a conversation), not both.
        if messages.is_empty() {
            line["input"] = json!(input);
        } else {
            line["messages"] = json!(messages);
        }
        if !q.tags.is_empty() {
            line["tags"] = json!(q.tags);
        }
        if let Some(expected) = q.expected {
            line["expected"] = json!(expected);
        }
        let text = line.to_string();
        match dataset::parse(&format!("{text}\n")) {
            Ok(_) => Ok(json!({"version":1,"line":text,"messages":messages.len().max(1)})),
            Err(problems) => Ok(invalid(
                problems
                    .iter()
                    .map(|p| p.message.clone())
                    .collect::<Vec<_>>()
                    .join("; "),
            )),
        }
    }
}
