//! Checks on whole conversations (`evaluate` with `conversation`). The rules (where a
//! conversation ends, what a judge reads, how pieces add up) are in
//! `openworker_observability::conversation`. Here the host finds conversations that ended,
//! claims each once, scores it in the background, and keeps what it did.
//!
//! The search is driven by the journal, not by the app being open: when the harness starts,
//! and every few minutes, the sessions with recent turns are cut into conversations, and
//! those that ended and were not judged are queued. What was claimed is kept in the state
//! folder, so a conversation is judged once across restarts.
use super::Host;
use anyhow::Result;
use openworker_observability::{
    conversation::{self, EndedBy, Settings, Stretch, TurnTime},
    judge::{self, Judge, Made},
    run_record::RunRecord,
    scorers::{self, Given, Item, ScoreOutcome, Verdict},
    watch::{self, Rule},
};
use openworker_runtime::store::{RunQuery, RunRow, MAX_RUN_PAGE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;

/// Conversations that ended longer ago than this are not judged after a restart.
const CATCH_UP_MS: i64 = 7 * 86_400_000;
/// How often sessions are looked at for conversations that ended by idle time.
const SWEEP_EVERY: std::time::Duration = std::time::Duration::from_secs(300);
/// Sessions with more turns are not cut into conversations; they are counted.
const MAX_SESSION_TURNS: usize = 10_000;
/// Sessions looked at in one sweep; the rest wait for the next.
const MAX_SWEPT_SESSIONS: usize = 500;
/// Turns one `scoreConversation` call takes.
const MAX_SCORED_TURNS: usize = conversation::MAX_TURNS as usize;

/// What is kept in the state folder.
#[derive(Default, Serialize, Deserialize)]
struct Kept {
    /// When each rule (`agent` and `rule`) was first given conversation checks. A
    /// conversation that ended before is not judged.
    #[serde(default)]
    since: BTreeMap<String, i64>,
    /// Conversations claimed, with when they ended. Forgotten once older than the catch-up.
    #[serde(default)]
    claimed: BTreeMap<String, i64>,
    /// The turns after which the app ended a conversation, per session, with when it did.
    #[serde(default)]
    ends: BTreeMap<String, Vec<(String, i64)>>,
}

/// What the host knows about conversations.
#[derive(Default)]
pub(super) struct Conversations {
    kept: Kept,
    loaded: bool,
    /// Sessions whose last conversation may still end.
    pending: BTreeSet<String>,
    sweeps: u64,
    last_sweep_ms: Option<i64>,
    too_long: u64,
    /// Wakes the sweep before its next turn, when rules were set.
    wake: Arc<tokio::sync::Notify>,
}

/// Per agent and rule, since the harness started.
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
pub(super) struct Counts {
    /// Conversations that ended, by how.
    pub ended: u64,
    pub ended_by_app: u64,
    pub ended_by_idle: u64,
    pub ended_by_turn_cap: u64,
    /// Not checked: fewer turns than `min_turns`, not in the sample, a trial, a sub-agent's,
    /// or the queue was full (tried again at the next sweep).
    pub too_short: u64,
    pub not_matched: u64,
    pub not_sampled: u64,
    pub trials: u64,
    pub sub_runs: u64,
    pub dropped: u64,
    pub scored: u64,
    pub passed: u64,
    pub failed: u64,
    pub errored: u64,
    pub insufficient: u64,
    pub saved: u64,
    pub save_failed: u64,
}

/// A conversation waiting to be scored.
pub(super) struct Job {
    pub turns: Vec<String>,
    pub background: Vec<String>,
    pub ended_by: EndedBy,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EndRequest {
    session_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListRequest {
    session_id: String,
    #[serde(default)]
    idle_minutes: Option<u32>,
    #[serde(default)]
    max_turns: Option<u32>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScoreRequest {
    session_id: String,
    #[serde(default)]
    from_turn_id: Option<String>,
    #[serde(default)]
    to_turn_id: Option<String>,
    items: Vec<Item>,
    #[serde(default)]
    max_pieces: Option<u32>,
}

fn invalid(message: impl Into<String>) -> Result<Value> {
    Ok(json!({"version":1,"invalid":message.into()}))
}
fn now_ms() -> i64 {
    openworker_runtime::store::now_ms() as i64
}
fn claim_key(agent: &str, rule: &str, session: &str, stretch: &Stretch) -> String {
    let text = format!(
        "{agent}\n{rule}\n{session}\n{}\n{}",
        stretch.turns.first().map_or("", String::as_str),
        stretch.turns.last().map_or("", String::as_str)
    );
    let digest = openworker_runtime::bundle::digest(text.as_bytes());
    digest[..digest.len().min(32)].to_owned()
}

impl Host {
    fn conversations_file(&self) -> PathBuf {
        self.config.state_dir.join("evals-conversations.json")
    }

    /// The kept state, read from the state folder the first time.
    fn conversations(&self) -> std::sync::MutexGuard<'_, Conversations> {
        let mut held = self.conversations.lock().unwrap();
        if !held.loaded {
            held.loaded = true;
            if let Some(kept) = std::fs::read(self.conversations_file())
                .ok()
                .and_then(|b| serde_json::from_slice::<Kept>(&b).ok())
            {
                held.kept = kept;
            }
        }
        held
    }

    fn keep_conversations(&self, held: &mut Conversations) {
        let forget = now_ms() - CATCH_UP_MS - 86_400_000;
        held.kept.claimed.retain(|_, ended| *ended >= forget);
        held.kept.ends.retain(|_, ends| {
            ends.retain(|(_, at)| *at >= forget);
            !ends.is_empty()
        });
        let path = self.conversations_file();
        let beside = path.with_extension("json.new");
        if std::fs::write(&beside, serde_json::to_vec(&held.kept).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&beside, &path);
        }
    }

    fn count_conversation(&self, agent: &str, rule: &str, change: impl FnOnce(&mut Counts)) {
        let mut watching = self.watching.lock().unwrap();
        change(
            &mut watching
                .counts
                .entry((agent.to_owned(), rule.to_owned()))
                .or_default()
                .conversations,
        );
    }

    /// An agent's rules were set: rules with conversation checks start counting from now,
    /// and the agent's sessions with recent turns are looked at.
    pub(super) fn conversation_rules_set(&self, agent: &str, rules: &[Rule]) {
        let with: Vec<&Rule> = rules.iter().filter(|r| r.conversation.is_some()).collect();
        if with.is_empty() {
            return;
        }
        let now = now_ms();
        let recent = self.recent_sessions(Some(agent), now - CATCH_UP_MS);
        let mut held = self.conversations();
        for rule in with {
            held.kept
                .since
                .entry(format!("{agent}\n{}", rule.name))
                .or_insert(now);
        }
        held.pending.extend(recent);
        self.keep_conversations(&mut held);
        held.wake.notify_one();
    }

    /// Sessions with a turn that started after `since`, newest first.
    fn recent_sessions(&self, agent: Option<&str>, since: i64) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut before = None;
        let store = self.store.lock().unwrap();
        while found.len() < MAX_SWEPT_SESSIONS * 4 {
            let Ok(page) = store.list_runs(&RunQuery {
                before,
                since_ms: Some(since),
                agent: agent.map(str::to_owned),
                limit: MAX_RUN_PAGE,
                ..RunQuery::default()
            }) else {
                break;
            };
            let Some(last) = page.last() else { break };
            before = Some(last.cursor);
            let full = page.len() == MAX_RUN_PAGE;
            found.extend(page.into_iter().map(|r| r.session_id));
            if !full {
                break;
            }
        }
        found
    }

    /// A session's turns, oldest first, or `None` when it has too many to cut.
    fn session_turns(&self, session_id: &str) -> Result<Option<Vec<RunRow>>> {
        let mut rows = vec![];
        let mut before = None;
        let store = self.store.lock().unwrap();
        loop {
            let page = store.list_runs(&RunQuery {
                before,
                session_id: Some(session_id.to_owned()),
                limit: MAX_RUN_PAGE,
                ..RunQuery::default()
            })?;
            let full = page.len() == MAX_RUN_PAGE;
            before = page.last().map(|r| r.cursor);
            rows.extend(page);
            if rows.len() > MAX_SESSION_TURNS {
                return Ok(None);
            }
            if !full {
                break;
            }
        }
        rows.reverse();
        Ok(Some(rows))
    }

    fn app_ends(&self, session_id: &str) -> BTreeSet<String> {
        self.conversations()
            .kept
            .ends
            .get(session_id)
            .map(|ends| ends.iter().map(|(turn, _)| turn.clone()).collect())
            .unwrap_or_default()
    }

    /// A turn of an agent with conversation checks ended: its session is looked at now, for
    /// a conversation the app ended or that reached its turn cap.
    pub(super) fn conversation_turn_ended(&self, agent: &str, session_id: &str) {
        let has = self
            .watching
            .lock()
            .unwrap()
            .rules
            .get(agent)
            .is_some_and(|rules| rules.iter().any(|r| r.conversation.is_some()));
        if has {
            self.conversations().pending.insert(session_id.to_owned());
            self.sweep_session(session_id);
        }
    }

    /// Looks at every session that may hold a conversation that ended.
    fn sweep(&self) {
        let sessions: Vec<String> = {
            let mut held = self.conversations();
            held.sweeps += 1;
            held.last_sweep_ms = Some(now_ms());
            held.pending
                .iter()
                .take(MAX_SWEPT_SESSIONS)
                .cloned()
                .collect()
        };
        for session in sessions {
            if !self.sweep_session(&session) {
                self.conversations().pending.remove(&session);
            }
        }
    }

    /// Cuts one session into conversations for each rule of its agent, and queues those that
    /// ended and were not claimed. Returns whether a conversation of it may still end.
    fn sweep_session(&self, session_id: &str) -> bool {
        let Ok(session) = self.store.lock().unwrap().metadata(session_id) else {
            return false;
        };
        let agent = session.coworker.clone();
        let (rules, queue) = {
            let watching = self.watching.lock().unwrap();
            let rules: Vec<Rule> = watching
                .rules
                .get(&agent)
                .map(|r| {
                    r.iter()
                        .filter(|r| r.conversation.is_some())
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            (rules, watching.queue_sender())
        };
        if rules.is_empty() {
            return false;
        }
        let rows = match self.session_turns(session_id) {
            Ok(Some(rows)) => rows,
            Ok(None) => {
                self.conversations().too_long += 1;
                return false;
            }
            Err(_) => return true,
        };
        let turns: Vec<TurnTime> = rows
            .iter()
            .map(|r| TurnTime {
                turn_id: r.turn_id.clone(),
                started_ms: r.started_ms,
                ended_ms: r.ended_ms,
                running: r.end_cursor.is_none(),
            })
            .collect();
        let ends = self.app_ends(session_id);
        let now = now_ms();
        let sub_run = self.is_sub_run(session_id, &session);
        let trial = !sub_run && self.is_trial(session_id, &session.workspace);
        let mut open = false;
        let mut changed = false;
        for rule in rules {
            let settings = rule.conversation.clone().unwrap_or_default();
            let since = self
                .conversations()
                .kept
                .since
                .get(&format!("{agent}\n{}", rule.name))
                .copied()
                .unwrap_or(now);
            for stretch in conversation::split(
                &turns,
                &ends,
                settings.idle_minutes,
                settings.max_turns,
                now,
            ) {
                let (Some(ended_by), true) = (stretch.ended_by, stretch.ready) else {
                    open = true;
                    continue;
                };
                // Conversations that ended before the rule was given them, or too long ago.
                let ended = stretch.ended_ms.unwrap_or(now);
                if ended < since || ended < now - CATCH_UP_MS {
                    continue;
                }
                let key = claim_key(&agent, &rule.name, session_id, &stretch);
                {
                    let mut held = self.conversations();
                    if held.kept.claimed.contains_key(&key) {
                        continue;
                    }
                    held.kept.claimed.insert(key.clone(), ended);
                }
                changed = true;
                self.count_conversation(&agent, &rule.name, |c| {
                    c.ended += 1;
                    match ended_by {
                        EndedBy::App => c.ended_by_app += 1,
                        EndedBy::Idle => c.ended_by_idle += 1,
                        EndedBy::TurnCap => c.ended_by_turn_cap += 1,
                    }
                });
                let labelled = || {
                    rule.when.as_ref().is_none_or(|w| {
                        w.labels.is_empty()
                            || stretch
                                .turns
                                .iter()
                                .any(|t| w.labelled(&self.turn_labels(session_id, t)))
                    })
                };
                let skipped: Option<fn(&mut Counts)> =
                    if stretch.turns.len() < settings.min_turns as usize {
                        Some(|c| c.too_short += 1)
                    } else if !labelled() {
                        Some(|c| c.not_matched += 1)
                    } else if sub_run {
                        Some(|c| c.sub_runs += 1)
                    } else if trial {
                        Some(|c| c.trials += 1)
                    } else if !watch::sampled(&rule, session_id) {
                        Some(|c| c.not_sampled += 1)
                    } else {
                        None
                    };
                if let Some(count) = skipped {
                    self.count_conversation(&agent, &rule.name, count);
                    continue;
                }
                let queued = queue.as_ref().is_some_and(|q| {
                    q.try_send(super::watch::Job {
                        agent: agent.clone(),
                        rule: rule.clone(),
                        session_id: session_id.to_owned(),
                        turn_id: stretch.turns.last().cloned().unwrap_or_default(),
                        conversation: Some(Job {
                            turns: stretch.turns.clone(),
                            background: stretch.background.clone(),
                            ended_by,
                        }),
                    })
                    .is_ok()
                });
                if !queued {
                    // Not claimed after all: the next sweep tries again.
                    self.conversations().kept.claimed.remove(&key);
                    self.count_conversation(&agent, &rule.name, |c| c.dropped += 1);
                    open = true;
                }
            }
        }
        if changed {
            let mut held = self.conversations();
            self.keep_conversations(&mut held);
        }
        open
    }

    /// The app closed a session: its conversation ends after its latest turn, when its agent
    /// has conversation checks.
    pub(super) fn conversation_closed(&self, session_id: &str) {
        let Ok(session) = self.store.lock().unwrap().metadata(session_id) else {
            return;
        };
        let has = self
            .watching
            .lock()
            .unwrap()
            .rules
            .get(&session.coworker)
            .is_some_and(|rules| rules.iter().any(|r| r.conversation.is_some()));
        if has && session.turn.is_some() {
            let _ = self.conversation_end_dispatch(json!({"session_id":session_id}));
        }
    }

    /// `observability/conversation-end`: the app ends the session's conversation after its
    /// latest turn. A turn still running ends the conversation when it ends.
    pub(super) fn conversation_end_dispatch(&self, p: Value) -> Result<Value> {
        let q: EndRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let Ok(session) = self.store.lock().unwrap().metadata(&q.session_id) else {
            return invalid(format!(
                "There is no session `{}`",
                scorers::clean(&q.session_id, 80)
            ));
        };
        let Some(turn) = session.turn else {
            return invalid("The session has no turns yet: there is no conversation to end");
        };
        {
            let mut held = self.conversations();
            let ends = held.kept.ends.entry(q.session_id.clone()).or_default();
            if !ends.iter().any(|(t, _)| *t == turn.id) {
                ends.push((turn.id.clone(), now_ms()));
            }
            held.pending.insert(q.session_id.clone());
            self.keep_conversations(&mut held);
        }
        self.sweep_session(&q.session_id);
        Ok(json!({"version":1,"after_turn_id":turn.id}))
    }

    /// `observability/conversations`: how a session is cut into conversations, with these
    /// settings (default 30 minutes and 50 turns) and the ends the app gave.
    pub(super) fn conversations_dispatch(&self, p: Value) -> Result<Value> {
        let q: ListRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let settings = Settings {
            idle_minutes: q.idle_minutes.unwrap_or(30),
            max_turns: q.max_turns.unwrap_or(50),
            min_turns: 1,
            checks: vec![Item::default()],
            ..Settings::default()
        };
        if !(1..=1440).contains(&settings.idle_minutes) {
            return invalid("`idle_minutes` is 1 to 1440");
        }
        if !(2..=conversation::MAX_TURNS).contains(&settings.max_turns) {
            return invalid(format!("`max_turns` is 2 to {}", conversation::MAX_TURNS));
        }
        if self.store.lock().unwrap().metadata(&q.session_id).is_err() {
            return invalid(format!(
                "There is no session `{}`",
                scorers::clean(&q.session_id, 80)
            ));
        }
        let Some(rows) = self.session_turns(&q.session_id)? else {
            return invalid(format!(
                "The session has more than {MAX_SESSION_TURNS} turns"
            ));
        };
        let turns: Vec<TurnTime> = rows
            .iter()
            .map(|r| TurnTime {
                turn_id: r.turn_id.clone(),
                started_ms: r.started_ms,
                ended_ms: r.ended_ms,
                running: r.end_cursor.is_none(),
            })
            .collect();
        let found = conversation::split(
            &turns,
            &self.app_ends(&q.session_id),
            settings.idle_minutes,
            settings.max_turns,
            now_ms(),
        );
        Ok(json!({"version":1,"conversations":found}))
    }

    /// `observability/score-conversation`: scores a stretch of a session's ended turns as one
    /// conversation (default: all of them, at most 200). Nothing is saved.
    /// The run records of a stretch of a session's turns, `from` to `to` (both ended), oldest
    /// first. Refused in words when a turn is unknown, the stretch is empty or too long, or
    /// a turn is still running.
    pub(super) async fn stretch_records(
        &self,
        session_id: &str,
        from: &str,
        to: &str,
    ) -> Result<Vec<RunRecord>, String> {
        let rows = self
            .session_turns(session_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("The session has more than {MAX_SESSION_TURNS} turns"))?;
        let place = |id: &str| {
            rows.iter().position(|r| r.turn_id == id).ok_or_else(|| {
                format!(
                    "There is no turn `{}` in the session",
                    scorers::clean(id, 80)
                )
            })
        };
        let (first, last) = (place(from)?, place(to)?);
        if first > last {
            return Err(
                "The stretch holds no turns: `from_turn_id` comes after the last turn".into(),
            );
        }
        if last - first + 1 > MAX_SCORED_TURNS {
            return Err(format!(
                "A conversation read at once has at most {MAX_SCORED_TURNS} turns"
            ));
        }
        if let Some(running) = rows[first..=last].iter().find(|r| r.end_cursor.is_none()) {
            return Err(format!("The turn `{}` has not ended", running.turn_id));
        }
        let mut records = Vec::with_capacity(last - first + 1);
        for row in &rows[first..=last] {
            records.push(
                self.run_record(session_id, &row.turn_id)
                    .await
                    .map_err(|e| {
                        format!(
                            "The run record of turn `{}` could not be read: {e}",
                            row.turn_id
                        )
                    })?,
            );
        }
        Ok(records)
    }

    /// The judges of a conversation scored as one run, answered by reading it in pieces as
    /// [`conversation::plan`] says. Other checks are passed on as they are.
    pub(super) async fn answer_conversation_judges(
        &self,
        records: &[RunRecord],
        items: Vec<Item>,
    ) -> Result<Vec<Item>, String> {
        let mut answered = Vec::with_capacity(items.len());
        for item in items {
            let Some(written) = item.judge.clone() else {
                answered.push(item);
                continue;
            };
            let name = item.name.clone().unwrap_or_else(|| "judge".into());
            let given = self
                .judge_conversation(records, &[], &name, &written, 10)
                .await?;
            answered.push(Item {
                result: Some(given),
                optional: item.optional,
                ..Item::default()
            });
        }
        Ok(answered)
    }

    pub(super) async fn score_conversation_dispatch(&self, p: Value) -> Result<Value> {
        let q: ScoreRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let settings = Settings {
            checks: q.items.clone(),
            max_pieces: q.max_pieces.unwrap_or(10),
            ..Settings::default()
        };
        if let Err(e) = conversation::validate(&settings, &BTreeSet::new()) {
            return invalid(e.0);
        }
        if self.store.lock().unwrap().metadata(&q.session_id).is_err() {
            return invalid(format!(
                "There is no session `{}`",
                scorers::clean(&q.session_id, 80)
            ));
        }
        let Some(rows) = self.session_turns(&q.session_id)? else {
            return invalid(format!(
                "The session has more than {MAX_SESSION_TURNS} turns"
            ));
        };
        let place = |id: &Option<String>, default: usize| -> Result<usize, String> {
            match id {
                None => Ok(default),
                Some(id) => rows.iter().position(|r| &r.turn_id == id).ok_or_else(|| {
                    format!(
                        "There is no turn `{}` in the session",
                        scorers::clean(id, 80)
                    )
                }),
            }
        };
        let (from, to) = match (
            place(&q.from_turn_id, 0),
            place(&q.to_turn_id, rows.len().saturating_sub(1)),
        ) {
            (Ok(from), Ok(to)) => (from, to),
            (Err(e), _) | (_, Err(e)) => return invalid(e),
        };
        if rows.is_empty() || from > to {
            return invalid("The stretch holds no turns: `from_turn_id` comes after `to_turn_id`, or the session has none");
        }
        if to - from + 1 > MAX_SCORED_TURNS {
            return invalid(format!("A conversation scored at once has at most {MAX_SCORED_TURNS} turns; give `from_turn_id` and `to_turn_id`"));
        }
        if let Some(running) = rows[from..=to].iter().find(|r| r.end_cursor.is_none()) {
            return invalid(format!("The turn `{}` has not ended", running.turn_id));
        }
        let turns: Vec<String> = rows[from..=to].iter().map(|r| r.turn_id.clone()).collect();
        let background: Vec<String> = rows
            [from.saturating_sub(conversation::BACKGROUND_TURNS)..from]
            .iter()
            .map(|r| r.turn_id.clone())
            .collect();
        match self
            .conversation_verdict(
                &q.session_id,
                &turns,
                &background,
                q.items,
                settings.max_pieces,
            )
            .await
        {
            Ok(verdict) => Ok(json!({"version":1,"verdict":verdict,"turns":turns})),
            Err(e) => invalid(e),
        }
    }

    /// Scores one conversation: ready-made checks on its turns as one run, judges on what
    /// [`conversation::plan`] gives them.
    pub(super) async fn conversation_verdict(
        &self,
        session_id: &str,
        turns: &[String],
        background: &[String],
        items: Vec<Item>,
        max_pieces: u32,
    ) -> Result<Verdict, String> {
        let mut records = Vec::with_capacity(turns.len());
        for turn in turns {
            records.push(
                self.run_record(session_id, turn).await.map_err(|e| {
                    format!("The run record of turn `{turn}` could not be read: {e}")
                })?,
            );
        }
        let mut before = Vec::with_capacity(background.len());
        for turn in background {
            if let Ok(record) = self.run_record(session_id, turn).await {
                before.push(record);
            }
        }
        let one = conversation::merged(&records);
        let mut answered = Vec::with_capacity(items.len());
        for item in items {
            let Some(written) = item.judge.clone() else {
                answered.push(item);
                continue;
            };
            let name = item.name.clone().unwrap_or_else(|| "judge".into());
            let given = self
                .judge_conversation(&records, &before, &name, &written, max_pieces as usize)
                .await?;
            answered.push(Item {
                result: Some(given),
                optional: item.optional,
                ..Item::default()
            });
        }
        scorers::run(&one, &answered, None, openworker_runtime::store::now_ms()).map_err(|e| e.0)
    }

    async fn judge_conversation(
        &self,
        turns: &[RunRecord],
        background: &[RunRecord],
        name: &str,
        written: &Judge,
        max_pieces: usize,
    ) -> Result<Given, String> {
        let setup = self.judge_setup(turns.last().expect("a conversation has turns"))?;
        let model = written.model.clone().or(setup.model.clone()).ok_or_else(|| {
            "a judge check needs a model: name one in the check (`model`), or give the harness a judge model (evals.judge.model)".to_owned()
        })?;
        let mut made = Made {
            model: model.label(),
            rule_digest: judge::rule_digest(written),
            version: judge::VERSION.into(),
            ..Made::default()
        };
        let finish = |combined: conversation::Combined,
                      needs,
                      made: &Made,
                      seen: Option<(usize, usize, usize)>| {
            let mut given = judge::result(
                name,
                written,
                combined.outcome,
                combined.reason,
                combined.grade,
                needs,
                made,
            );
            if let (Some(settings), Some((seen, total, pieces))) = (given.settings.as_mut(), seen) {
                settings["turns_seen"] = json!(seen);
                settings["turns_total"] = json!(total);
                settings["pieces"] = json!(pieces);
            }
            if let (Some(settings), Some(about)) = (given.settings.as_mut(), written.about) {
                settings["about"] = json!(about);
            }
            given
        };
        let plan = match conversation::plan(turns, background, written, setup.max_input, max_pieces)
        {
            Ok(plan) => plan,
            Err(judge::Unjudgeable(reason)) => {
                self.judge_unjudgeable();
                return Ok(finish(
                    conversation::Combined {
                        outcome: ScoreOutcome::InsufficientEvidence,
                        reason,
                        grade: None,
                    },
                    vec![],
                    &made,
                    None,
                ));
            }
        };
        let mut answers = Vec::with_capacity(plan.pieces.len());
        // Asked several times, each piece has its own agreement; all are kept, in order.
        let mut agreements = vec![];
        for piece in &plan.pieces {
            let answer = self
                .ask_judge_trials(
                    &setup.runtime,
                    &piece.prompt,
                    written,
                    &model,
                    &setup.budget,
                    setup.max_output,
                    &mut made,
                )
                .await;
            agreements.extend(made.agreement.take());
            // A fail is enough: the rest need not be read.
            let failed = matches!(&answer, Ok(r) if r.outcome == ScoreOutcome::Fail);
            answers.push(answer);
            if failed {
                break;
            }
        }
        if !agreements.is_empty() {
            made.agreement = Some(agreements.join(", "));
        }
        let read = conversation::Plan {
            pieces: plan.pieces[..answers.len()].to_vec(),
            ..plan.clone()
        };
        let combined = conversation::combine(&read, &answers, written.about);
        let needs = if combined.outcome == ScoreOutcome::Pass {
            plan.pieces[0].prompt.needs.clone()
        } else {
            vec![]
        };
        Ok(finish(
            combined,
            needs,
            &made,
            Some((plan.turns_seen, plan.turns_total, answers.len())),
        ))
    }

    /// Scores one queued conversation for one rule, counts it, saves its scores when the
    /// rule says so, and tells the app when it failed and the rule has `onFail`.
    pub(super) async fn score_conversation_job(
        &self,
        agent: &str,
        rule: &Rule,
        session_id: &str,
        job: Job,
    ) {
        let settings = rule.conversation.clone().unwrap_or_default();
        if let Some(tool) = rule.when.as_ref().and_then(|w| w.tool_called.as_deref()) {
            let mut called = false;
            for turn in &job.turns {
                if let Ok(record) = self.run_record(session_id, turn).await {
                    if watch::When::calls(&record, tool) {
                        called = true;
                        break;
                    }
                }
            }
            if !called {
                self.count_conversation(agent, &rule.name, |c| c.not_matched += 1);
                return;
            }
        }
        let verdict = self
            .conversation_verdict(
                session_id,
                &job.turns,
                &job.background,
                settings.checks.clone(),
                settings.max_pieces,
            )
            .await;
        let verdict = match verdict {
            Ok(verdict) => verdict,
            Err(error) => {
                self.count_conversation(agent, &rule.name, |c| {
                    c.scored += 1;
                    c.errored += 1;
                });
                self.count(agent, &rule.name, |c| {
                    c.last_error = Some(scorers::clean(&openworker_telemetry::redact(&error), 300))
                });
                return;
            }
        };
        self.count_conversation(agent, &rule.name, |c| {
            c.scored += 1;
            match verdict.outcome {
                ScoreOutcome::Pass => c.passed += 1,
                ScoreOutcome::Fail => c.failed += 1,
                ScoreOutcome::Error => c.errored += 1,
                ScoreOutcome::InsufficientEvidence => c.insufficient += 1,
            }
        });
        if rule.save {
            if let Some(recorder) = self.recording.clone().filter(|r| r.options.evaluations) {
                let mut results = watch::evaluations_of(agent, &rule.name, &verdict);
                for result in results.iter_mut() {
                    result.id = conversation::evaluation_id(
                        agent,
                        &rule.name,
                        session_id,
                        &job.turns,
                        &result.name,
                    );
                }
                let wanted = results.len() as u64;
                let done = self
                    .record_evaluations(recorder, session_id, &verdict.turn_id, None, results, true)
                    .await;
                let saved = done.as_ref().map_or(0, |d| {
                    d.iter()
                        .filter(|(_, s)| *s != super::evaluations::Saved::Conflict)
                        .count() as u64
                });
                self.count_conversation(agent, &rule.name, |c| {
                    c.saved += saved;
                    c.save_failed += wanted - saved;
                });
            }
        }
        if rule.notify && verdict.outcome == ScoreOutcome::Fail {
            let message = json!({
                "kind":"evals_turn","owner":"evals","scope":"conversation",
                "invocation_id":format!("{session_id}/{}/{}", job.turns.join(","), rule.name),
                "agent":agent,"rule":rule.name,"session_id":session_id,"turn_id":verdict.turn_id,
                "turns":job.turns,"ended_by":job.ended_by,"verdict":verdict,
            });
            self.tell_app(agent, &rule.name, message);
        }
    }

    /// For `observability/health`.
    pub(super) fn conversation_health(&self) -> Value {
        let held = self.conversations();
        json!({"waiting_sessions":held.pending.len(),"claimed":held.kept.claimed.len(),
            "sweeps":held.sweeps,"last_sweep_ms":held.last_sweep_ms,"too_long_sessions":held.too_long})
    }
}

/// Looks for conversations that ended, at start and every few minutes. Called when the host
/// opens; it does nothing until an agent has conversation checks.
pub(super) fn start(host: &Arc<Host>) {
    let weak = Arc::downgrade(host);
    let stop = host.stop.clone();
    let wake = host.conversations.lock().unwrap().wake.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_EVERY);
        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tick.tick() => {}
                _ = wake.notified() => {}
            }
            let Some(host) = weak.upgrade() else { break };
            let busy = !host.conversations.lock().unwrap().pending.is_empty();
            if busy {
                let _ = tokio::task::spawn_blocking(move || host.sweep()).await;
            }
        }
    });
}
