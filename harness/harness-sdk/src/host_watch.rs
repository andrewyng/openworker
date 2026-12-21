//! Checks on live turns (`evaluate`). The app registers rules on an agent once; when a turn of
//! that agent ends, the host picks the rules that cover it, scores the turn in the
//! background, saves the scores, and counts what it did. What a rule may hold, sampling, and
//! how a live score is saved are in `openworker_observability::watch`.
//!
//! A rule with checks written as code is left to the app: the host tells it which turn to
//! score (an `evals_turn` message on the application channel), and the app sends the
//! verdict back to be saved and counted. So is `onFail`: the host sends a failed verdict.
//!
//! Scoring never touches the turn: it runs after the turn has ended, one turn at a time,
//! from a bounded queue. A turn that finds the queue full is not scored, and is counted.
use super::Host;
use anyhow::Result;
use openworker_observability::{
    scorers::{self, Item, ScoreOutcome, Verdict},
    watch::{self, Rule},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::{broadcast, mpsc};

/// Turns waiting to be scored. One more is dropped and counted.
const QUEUE: usize = 256;
/// Trial folders remembered, newest kept, and for how long.
const MAX_TRIAL_FOLDERS: usize = 256;
const TRIAL_FOLDER_KEPT: std::time::Duration = std::time::Duration::from_secs(86_400);
/// Trial sessions remembered, newest kept.
const MAX_TRIAL_SESSIONS: usize = 10_000;
/// Messages to the app waiting on the application channel. Past this, a message is not sent
/// and is counted: an app that does not read them must not cut the channel.
const MAX_WAITING_MESSAGES: usize = 64;

/// What the host knows about live checks.
#[derive(Default)]
pub(super) struct Watching {
    pub(super) rules: BTreeMap<String, Vec<Rule>>,
    pub(super) counts: BTreeMap<(String, String), Counts>,
    /// Folders the eval runner made its trials in, newest last, with when it said so. A
    /// session working in one is a trial. Kept a day, at most [`MAX_TRIAL_FOLDERS`].
    trial_roots: std::collections::VecDeque<(String, std::time::Instant)>,
    trial_sessions: BTreeSet<String>,
    trial_order: std::collections::VecDeque<String>,
    trial_sessions_loaded: bool,
    queue: Option<mpsc::Sender<Job>>,
    /// Turn endings the watcher may have missed: the engine's event stream overflowed.
    missed_streams: u64,
    /// Jobs being scored now.
    running: u64,
    /// Turns and conversations handed to the app to score with its checks written as code,
    /// by invocation ID, with when. Forgotten when the app reports, after
    /// [`WITH_APP_KEPT`], or past [`MAX_WITH_APP`].
    with_app: BTreeMap<String, std::time::Instant>,
}

/// How long a turn handed to the app counts as being scored there.
const WITH_APP_KEPT: std::time::Duration = std::time::Duration::from_secs(300);
const MAX_WITH_APP: usize = 1000;

impl Watching {
    fn forget_old(&mut self) {
        let now = std::time::Instant::now();
        self.with_app
            .retain(|_, at| now.duration_since(*at) < WITH_APP_KEPT);
    }
}

/// Per agent and rule, since the harness started.
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
pub(super) struct Counts {
    /// Ended turns of the agent's sessions that this rule covers before sampling.
    pub ended: u64,
    /// Not scored: the turn did not meet the rule's `when`.
    pub not_matched: u64,
    /// Not scored: the session was not in the rule's sample.
    pub not_sampled: u64,
    /// Not scored: the session is a trial of the eval runner, which scores it itself.
    pub trials: u64,
    /// Not scored: the session is a sub-agent's; its run is judged inside its parent's turn.
    pub sub_runs: u64,
    /// Not scored: the queue was full.
    pub dropped: u64,
    pub scored: u64,
    pub passed: u64,
    pub failed: u64,
    pub errored: u64,
    pub insufficient: u64,
    /// Scores saved, and scores that could not be saved.
    pub saved: u64,
    pub save_failed: u64,
    /// Turns handed to the app (checks written as code, or `onFail`), and messages that
    /// could not be sent because the app was not reading them.
    pub sent_to_app: u64,
    pub not_sent: u64,
    /// Why the last turn that could not be scored was not, in words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// The rule's conversation checks.
    pub conversations: super::conversations::Counts,
}

impl Watching {
    pub(super) fn queue_sender(&self) -> Option<mpsc::Sender<Job>> {
        self.queue.clone()
    }
}

pub(super) struct Job {
    pub agent: String,
    pub rule: Rule,
    pub session_id: String,
    pub turn_id: String,
    /// Set for a conversation; otherwise the job is the turn.
    pub conversation: Option<super::conversations::Job>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WatchRequest {
    agent: String,
    #[serde(default)]
    rules: Vec<Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrialRequest {
    dir: String,
    open: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    agent: String,
    rule: String,
    session_id: String,
    turn_id: String,
    #[serde(default)]
    verdict: Option<Verdict>,
    /// Set when the app could not score the turn.
    #[serde(default)]
    error: Option<String>,
}

fn invalid(message: impl Into<String>) -> Result<Value> {
    Ok(json!({"version":1,"invalid":message.into()}))
}

/// A path as one text, for comparing folders: resolved, without the Windows long-path
/// prefix, and in one case on Windows.
fn plain(path: &Path) -> String {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = path.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    let text = text.trim_end_matches(['/', '\\']).to_owned();
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}
fn inside(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with(['/', '\\']))
}

impl Host {
    fn trial_file(&self) -> PathBuf {
        self.config.state_dir.join("evals-trial-sessions.json")
    }

    /// `observability/evals-watch`: the rules of one agent. They replace the agent's rules;
    /// none stops watching it.
    pub(super) fn watch_dispatch(&self, p: Value) -> Result<Value> {
        let q: WatchRequest = serde_json::from_value(p)?;
        if self.runtime(&q.agent).is_err() {
            return invalid(format!(
                "there is no agent `{}`",
                scorers::clean(&q.agent, 80)
            ));
        }
        let mut rules = Vec::with_capacity(q.rules.len());
        for (n, rule) in q.rules.into_iter().enumerate() {
            match serde_json::from_value::<Rule>(rule) {
                Ok(rule) => rules.push(rule),
                Err(error) => return invalid(format!("rule {}: {error}", n + 1)),
            }
        }
        if let Err(error) = watch::validate(&rules) {
            return invalid(error.0);
        }
        // What cannot work is refused now, not found out turn by turn.
        if rules.iter().any(|r| r.conversation.is_some())
            && matches!(self.config.storage, super::Storage::Postgres { .. })
        {
            return invalid("conversation checks read the local journal; this harness keeps its sessions in PostgreSQL");
        }
        let declared = self.label_keys(&q.agent);
        for rule in &rules {
            for key in rule.when.iter().flat_map(|w| w.labels.keys()) {
                if !declared.contains(key) {
                    return invalid(format!(
                        "rule `{}`: the label `{}` is not declared on the agent (labelKeys)",
                        rule.name,
                        scorers::clean(key, 60)
                    ));
                }
            }
        }
        if rules.iter().any(|r| r.save) {
            let ready = self
                .recording
                .as_ref()
                .is_some_and(|r| r.options.evaluations);
            if !ready {
                return invalid("`save` needs the engine's recording with evaluation storage switched on (the `evaluations` recording option)");
            }
        }
        let judged: Vec<&Item> = rules
            .iter()
            .flat_map(|r| {
                r.turn
                    .iter()
                    .chain(r.conversation.iter().flat_map(|c| c.checks.iter()))
            })
            .filter(|i| i.judge.is_some())
            .collect();
        if !judged.is_empty() {
            let settings = self.config.evals.as_ref().and_then(|e| e.judge.as_ref());
            if judged.iter().any(|i| {
                i.judge.as_ref().unwrap().model.is_none()
                    && settings.and_then(|s| s.model.as_ref()).is_none()
            }) {
                return invalid("a judge check needs a model: name one in the check, or give the harness a judge model (evals.judge.model)");
            }
            let evidence = self
                .config
                .evals
                .as_ref()
                .and_then(|e| e.evidence.as_ref())
                .or_else(|| {
                    self.config
                        .recording
                        .as_ref()
                        .and_then(|r| r.evidence.as_ref())
                });
            if !evidence.is_some_and(|e| e.user_input || e.assistant_output) {
                return invalid("a judge reads the user's message and the replies, and the evidence switches keep them out of run records: switch on userInput or assistantOutput");
            }
        }
        let mut watching = self.watching.lock().unwrap();
        if rules.is_empty() {
            watching.rules.remove(&q.agent);
        } else {
            watching.rules.insert(q.agent.clone(), rules.clone());
        }
        for rule in &rules {
            watching
                .counts
                .entry((q.agent.clone(), rule.name.clone()))
                .or_default();
        }
        drop(watching);
        self.conversation_rules_set(&q.agent, &rules);
        Ok(json!({"version":1,"rules":rules.len()}))
    }

    /// `observability/evals-trial`: the eval runner names each trial's folder before the
    /// trial runs. Sessions working in it are trials: live checks skip them, and they are
    /// remembered as trials. A folder is forgotten after a day, or with `open: false`.
    pub(super) fn trial_dispatch(&self, p: Value) -> Result<Value> {
        let q: TrialRequest = serde_json::from_value(p)?;
        let path = Path::new(&q.dir);
        if !path.is_absolute() {
            return invalid("the trials' folder must be an absolute path");
        }
        let dir = plain(path);
        let mut watching = self.watching.lock().unwrap();
        watching
            .trial_roots
            .retain(|(d, at)| *d != dir && at.elapsed() < TRIAL_FOLDER_KEPT);
        if q.open {
            watching
                .trial_roots
                .push_back((dir, std::time::Instant::now()));
            while watching.trial_roots.len() > MAX_TRIAL_FOLDERS {
                watching.trial_roots.pop_front();
            }
        }
        Ok(json!({"version":1}))
    }

    /// Whether a session is an agent-team member that another agent started.
    pub(super) fn is_sub_run(
        &self,
        session_id: &str,
        session: &openworker_runtime::store::Session,
    ) -> bool {
        session.agent_team.as_ref().is_some_and(|member| {
            self.store
                .lock()
                .unwrap()
                .agent_team(session_id, "snapshot", &json!({}), None)
                .ok()
                .and_then(|doc| {
                    serde_json::from_value::<openworker_runtime::agent_team::Document>(doc).ok()
                })
                .is_some_and(|doc| doc.trace_origins.contains_key(&member.agent_id))
        })
    }

    /// Whether a session is a trial of the eval runner: it works in an open trial folder, or
    /// was found to before.
    pub(super) fn is_trial(&self, session_id: &str, workspace: &str) -> bool {
        let mut watching = self.watching.lock().unwrap();
        if !watching.trial_sessions_loaded {
            watching.trial_sessions_loaded = true;
            if let Some(list) = std::fs::read(self.trial_file())
                .ok()
                .and_then(|b| serde_json::from_slice::<Vec<String>>(&b).ok())
            {
                for id in list.into_iter().take(MAX_TRIAL_SESSIONS) {
                    if watching.trial_sessions.insert(id.clone()) {
                        watching.trial_order.push_back(id);
                    }
                }
            }
        }
        if watching.trial_sessions.contains(session_id) {
            return true;
        }
        if watching.trial_roots.is_empty() {
            return false;
        }
        let place = plain(Path::new(workspace));
        if !watching
            .trial_roots
            .iter()
            .any(|(root, _)| inside(&place, root))
        {
            return false;
        }
        watching.trial_sessions.insert(session_id.to_owned());
        watching.trial_order.push_back(session_id.to_owned());
        while watching.trial_order.len() > MAX_TRIAL_SESSIONS {
            if let Some(old) = watching.trial_order.pop_front() {
                watching.trial_sessions.remove(&old);
            }
        }
        let list: Vec<&String> = watching.trial_order.iter().collect();
        let path = self.trial_file();
        let beside = path.with_extension("json.new");
        if std::fs::write(&beside, serde_json::to_vec(&list).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&beside, &path);
        }
        true
    }

    /// `observability/evals-report`: the app scored a turn it was handed (checks written as
    /// code), or could not. The host counts it and saves the scores when the rule says so.
    pub(super) async fn report_dispatch(&self, p: Value) -> Result<Value> {
        let q: Report = serde_json::from_value(p)?;
        crate::TraceQuery::turn(&q.session_id, &q.turn_id).validate()?;
        let rule = {
            let watching = self.watching.lock().unwrap();
            watching
                .rules
                .get(&q.agent)
                .and_then(|rules| rules.iter().find(|r| r.name == q.rule))
                .cloned()
        };
        let Some(rule) = rule else {
            return invalid(format!(
                "agent `{}` has no rule `{}`",
                scorers::clean(&q.agent, 80),
                scorers::clean(&q.rule, 80)
            ));
        };
        self.watching
            .lock()
            .unwrap()
            .with_app
            .remove(&format!("{}/{}/{}", q.session_id, q.turn_id, q.rule));
        let verdict = match (q.verdict, q.error) {
            (Some(verdict), None) => verdict,
            (None, Some(error)) => {
                self.count(&q.agent, &rule.name, |c| {
                    c.scored += 1;
                    c.errored += 1;
                    c.last_error = Some(scorers::clean(&openworker_telemetry::redact(&error), 300));
                });
                return Ok(json!({"version":1}));
            }
            _ => return invalid("a report has a verdict or an error"),
        };
        if verdict.session_id != q.session_id || verdict.turn_id != q.turn_id {
            return invalid("the verdict is for another turn");
        }
        if !self
            .store
            .lock()
            .unwrap()
            .has_turn(&q.session_id, &q.turn_id)?
        {
            return invalid("the turn is not in the engine");
        }
        let saved = self.finish(&q.agent, &rule, &verdict).await;
        Ok(json!({"version":1,"saved":saved}))
    }

    /// `observability/rule-save`: saves the scores of a verdict an app made on a past turn
    /// for a rule, under the IDs live checks use, so a turn checked live and again later is
    /// saved once. Answers how many were new, already there, and already there with
    /// another result (those are kept as they were). Without a verdict it only says whether
    /// scores can be saved, so a look back with saving on is refused before any check (or
    /// judge call) is made.
    pub(super) async fn rule_save_dispatch(&self, p: Value) -> Result<Value> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Save {
            agent: String,
            rule: String,
            verdict: Option<Verdict>,
        }
        let q: Save = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let Some(recorder) = self.recording.clone().filter(|r| r.options.evaluations) else {
            return invalid("saving scores needs the engine's recording with evaluation storage switched on (the `evaluations` recording option)");
        };
        if q.agent.is_empty() || q.agent.len() > 256 || q.rule.is_empty() || q.rule.len() > 64 {
            return invalid("an agent and a rule name are needed");
        }
        let Some(verdict) = q.verdict else {
            return Ok(json!({"version":1,"ready":true}));
        };
        let (session, turn) = (&verdict.session_id, &verdict.turn_id);
        crate::TraceQuery::turn(session, turn).validate()?;
        if !self.store.lock().unwrap().has_turn(session, turn)? {
            return invalid("the turn is not in the engine");
        }
        let results = watch::evaluations_of(&q.agent, &q.rule, &verdict);
        let wanted = results.len();
        let done = self
            .record_evaluations(recorder, session, turn, None, results, true)
            .await?;
        let count = |s: super::evaluations::Saved| done.iter().filter(|(_, x)| *x == s).count();
        Ok(
            json!({"version":1,"saved":count(super::evaluations::Saved::New),
            "already_saved":count(super::evaluations::Saved::Duplicate),
            "saved_differently":count(super::evaluations::Saved::Conflict),
            // Writing stops at a score saved differently; the turn's later ones are not saved.
            "not_saved":wanted - done.len()}),
        )
    }

    pub(super) fn count(&self, agent: &str, rule: &str, change: impl FnOnce(&mut Counts)) {
        let mut watching = self.watching.lock().unwrap();
        change(
            watching
                .counts
                .entry((agent.to_owned(), rule.to_owned()))
                .or_default(),
        );
    }

    /// Counts a verdict, and saves its scores when the rule says so. Returns the number saved.
    async fn finish(&self, agent: &str, rule: &Rule, verdict: &Verdict) -> u64 {
        self.count(agent, &rule.name, |c| {
            c.scored += 1;
            match verdict.outcome {
                ScoreOutcome::Pass => c.passed += 1,
                ScoreOutcome::Fail => c.failed += 1,
                ScoreOutcome::Error => c.errored += 1,
                ScoreOutcome::InsufficientEvidence => c.insufficient += 1,
            }
        });
        if !rule.save {
            return 0;
        }
        let Some(recorder) = self.recording.clone().filter(|r| r.options.evaluations) else {
            return 0;
        };
        let results = watch::evaluations_of(agent, &rule.name, verdict);
        let wanted = results.len() as u64;
        let done = self
            .record_evaluations(
                recorder,
                &verdict.session_id,
                &verdict.turn_id,
                None,
                results,
                true,
            )
            .await;
        let saved = done.as_ref().map_or(0, |d| {
            d.iter()
                .filter(|(_, s)| *s != super::evaluations::Saved::Conflict)
                .count() as u64
        });
        self.count(agent, &rule.name, |c| {
            c.saved += saved;
            c.save_failed += wanted - saved;
        });
        saved
    }

    /// Sends a message to the app on the application channel, unless the app is not reading
    /// them; then it is counted.
    pub(super) fn tell_app(&self, agent: &str, rule: &str, message: Value) {
        // A turn to score, not a verdict to pass on: the app reports back when it is done.
        let to_score = message["verdict"]
            .is_null()
            .then(|| message["invocation_id"].as_str().map(str::to_owned))
            .flatten();
        let sent = self.callbacks.events.len() < MAX_WAITING_MESSAGES
            && self.callbacks.events.send(message).is_ok();
        if let (true, Some(id)) = (sent, to_score) {
            let mut watching = self.watching.lock().unwrap();
            watching.forget_old();
            if watching.with_app.len() < MAX_WITH_APP {
                watching.with_app.insert(id, std::time::Instant::now());
            }
        }
        self.count(agent, rule, |c| {
            if sent {
                c.sent_to_app += 1
            } else {
                c.not_sent += 1
            }
        });
    }

    /// `observability/evals-status`: whether live checks have work left, right now: turns
    /// waiting in the queue, a job being scored, or turns handed to the app that it has not
    /// reported on. It never waits; the SDKs ask again until it is idle.
    pub(super) fn evals_status(&self) -> Value {
        let mut watching = self.watching.lock().unwrap();
        watching.forget_old();
        let waiting = watching.queue.as_ref().map_or(0, |q| QUEUE - q.capacity());
        let (running, with_app) = (watching.running, watching.with_app.len());
        json!({"version":1,"idle":waiting == 0 && running == 0 && with_app == 0,
            "waiting":waiting,"running":running,"with_app":with_app})
    }

    /// For `observability/health`: per agent and rule, since the harness started.
    pub(super) fn watch_health(&self) -> Value {
        let watching = self.watching.lock().unwrap();
        let rules: Vec<Value> = watching
            .counts
            .iter()
            .map(|((agent, rule), counts)| {
                let active = watching
                    .rules
                    .get(agent)
                    .is_some_and(|rules| rules.iter().any(|r| &r.name == rule));
                json!({"agent":agent,"rule":rule,"active":active,"counts":counts})
            })
            .collect();
        let waiting = watching.queue.as_ref().map_or(0, |q| QUEUE - q.capacity());
        let summary = json!({"rules":rules,"waiting":waiting,"running":watching.running,"with_app":watching.with_app.len(),"missed_streams":watching.missed_streams,"trial_folders_open":watching.trial_roots.len()});
        drop(watching);
        let mut summary = summary;
        summary["conversations"] = self.conversation_health();
        summary
    }

    /// A turn ended: queue it for every rule of its agent that covers it.
    fn turn_ended(&self, session_id: &str, turn_id: &str) {
        let (no_rules, no_trials) = {
            let watching = self.watching.lock().unwrap();
            (watching.rules.is_empty(), watching.trial_roots.is_empty())
        };
        if no_rules && no_trials {
            return;
        }
        let Ok(session) = self.store.lock().unwrap().metadata(session_id) else {
            return;
        };
        if no_rules {
            // Only remembered, so a run summary can leave the eval runner's turns out.
            if session.agent_team.is_none() {
                self.is_trial(session_id, &session.workspace);
            }
            return;
        }
        let (rules, queue) = {
            let watching = self.watching.lock().unwrap();
            let Some(rules) = watching.rules.get(&session.coworker).cloned() else {
                return;
            };
            (rules, watching.queue.clone())
        };
        let agent = session.coworker.clone();
        let sub_run = self.is_sub_run(session_id, &session);
        let trial = !sub_run && self.is_trial(session_id, &session.workspace);
        self.conversation_turn_ended(&agent, session_id);
        let labels = if rules
            .iter()
            .any(|r| r.when.as_ref().is_some_and(|w| !w.labels.is_empty()))
        {
            self.turn_labels(session_id, turn_id)
        } else {
            Default::default()
        };
        // Rules with conversation checks only have nothing to do per turn.
        for rule in rules
            .into_iter()
            .filter(|r| !r.turn.is_empty() || !r.code.is_empty())
        {
            if rule.when.as_ref().is_some_and(|w| !w.labelled(&labels)) {
                self.count(&agent, &rule.name, |c| {
                    c.ended += 1;
                    c.not_matched += 1
                });
                continue;
            }
            self.count(&agent, &rule.name, |c| c.ended += 1);
            if sub_run {
                self.count(&agent, &rule.name, |c| c.sub_runs += 1);
                continue;
            }
            if trial {
                self.count(&agent, &rule.name, |c| c.trials += 1);
                continue;
            }
            if !watch::sampled(&rule, session_id) {
                self.count(&agent, &rule.name, |c| c.not_sampled += 1);
                continue;
            }
            let name = rule.name.clone();
            let queued = queue.as_ref().is_some_and(|q| {
                q.try_send(Job {
                    agent: agent.clone(),
                    rule,
                    session_id: session_id.to_owned(),
                    turn_id: turn_id.to_owned(),
                    conversation: None,
                })
                .is_ok()
            });
            if !queued {
                self.count(&agent, &name, |c| c.dropped += 1);
            }
        }
    }

    /// Scores one queued turn for one rule.
    async fn score_job(&self, job: Job) {
        let Job {
            agent,
            rule,
            session_id,
            turn_id,
            conversation,
        } = job;
        if let Some(conversation) = conversation {
            self.score_conversation_job(&agent, &rule, &session_id, conversation)
                .await;
            return;
        }
        let message = |verdict: Option<&Verdict>| {
            let mut message = json!({
                "kind":"evals_turn","owner":"evals",
                "invocation_id":format!("{session_id}/{turn_id}/{}", rule.name),
                "agent":agent,"rule":rule.name,"session_id":session_id,"turn_id":turn_id,
            });
            if let Some(verdict) = verdict {
                message["verdict"] = serde_json::to_value(verdict).unwrap_or(Value::Null);
            }
            message
        };
        let record = self
            .run_record(&session_id, &turn_id)
            .await
            .map_err(|e| format!("The run record could not be read: {e}"));
        if let (Some(tool), Ok(record)) = (
            rule.when.as_ref().and_then(|w| w.tool_called.as_deref()),
            &record,
        ) {
            if !watch::When::calls(record, tool) {
                self.count(&agent, &rule.name, |c| c.not_matched += 1);
                return;
            }
        }
        // Checks written as code run in the app: it is handed the whole rule.
        if !rule.code.is_empty() {
            self.tell_app(&agent, &rule.name, message(None));
            return;
        }
        let verdict = async {
            let record = record?;
            let items = self.answer_judges(&record, rule.turn.clone()).await?;
            scorers::run(&record, &items, None, openworker_runtime::store::now_ms())
                .map_err(|e| e.0)
        }
        .await;
        let verdict = match verdict {
            Ok(verdict) => verdict,
            Err(error) => {
                self.count(&agent, &rule.name, |c| {
                    c.scored += 1;
                    c.errored += 1;
                    c.last_error = Some(scorers::clean(&openworker_telemetry::redact(&error), 300));
                });
                return;
            }
        };
        self.finish(&agent, &rule, &verdict).await;
        if rule.notify && verdict.outcome == ScoreOutcome::Fail {
            self.tell_app(&agent, &rule.name, message(Some(&verdict)));
        }
    }
}

/// Starts watching turns end, and the task that scores them. Called when the host opens;
/// it does nothing until an agent has rules.
pub(super) fn start(host: &Arc<Host>) {
    let (tx, rx) = mpsc::channel(QUEUE);
    host.watching.lock().unwrap().queue = Some(tx);
    spawn_scorer(host, rx);
    spawn_watcher(host);
}

/// Watches every agent's turns end.
fn spawn_watcher(host: &Arc<Host>) {
    let weak = Arc::downgrade(host);
    let mut rx = host.events.subscribe();
    let stop = host.stop.clone();
    tokio::spawn(async move {
        loop {
            let event = tokio::select! {
                _ = stop.cancelled() => break,
                e = rx.recv() => e,
            };
            let Some(host) = weak.upgrade() else { break };
            match event {
                Ok(e)
                    if matches!(
                        e.kind.as_str(),
                        "turn_completed" | "turn_failed" | "turn_cancelled"
                    ) =>
                {
                    if let Some(turn) = &e.turn_id {
                        host.turn_ended(&e.session_id, turn);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    host.watching.lock().unwrap().missed_streams += 1;
                }
                Err(broadcast::error::RecvError::Closed) => break,
                Ok(_) => {}
            }
        }
    });
}

/// Scores queued turns, one at a time.
fn spawn_scorer(host: &Arc<Host>, mut rx: mpsc::Receiver<Job>) {
    let weak = Arc::downgrade(host);
    let stop = host.stop.clone();
    tokio::spawn(async move {
        loop {
            let job = tokio::select! {
                _ = stop.cancelled() => break,
                job = rx.recv() => job,
            };
            let Some(job) = job else { break };
            let Some(host) = weak.upgrade() else { break };
            host.watching.lock().unwrap().running += 1;
            host.score_job(job).await;
            host.watching.lock().unwrap().running -= 1;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_folder_inside_a_trial_folder_is_a_trial() {
        assert!(inside("/tmp/evals-1/case-a", "/tmp/evals-1"));
        assert!(inside("/tmp/evals-1", "/tmp/evals-1"));
        assert!(!inside("/tmp/evals-10/case-a", "/tmp/evals-1"));
        assert!(!inside("/tmp/other", "/tmp/evals-1"));
        assert!(inside(r"c:\t\evals\case", r"c:\t\evals"));
    }
}
