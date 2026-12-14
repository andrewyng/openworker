//! Checks on live turns, registered once on an agent: [`crate::agents::Harness::evaluate`].
//!
//! The engine watches the agent's turns end and scores them itself, in the background, with
//! the ready-made checks and judges of each rule; it saves the scores when the rule says so.
//! This side keeps what only the app can run: checks written as code, and `on_fail`. When a
//! rule has checks written as code, the engine hands each turn to the app, which scores it
//! here and sends the verdict back to be saved and counted.
use crate::{scoring::Scorer, Error, HarnessClient, Notification, Result, TraceQuery};
use openworker_observability::scorers::{ScoreOutcome, Verdict};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;

/// Called with the verdict of a turn that failed. It runs on the SDK's own task: keep it
/// short, and hand long work to a task of your own.
pub type OnFail = Arc<dyn Fn(&Verdict) + Send + Sync>;
/// Called with the verdict of a conversation that failed, and how it ended.
pub type OnConversationFail = Arc<dyn Fn(&Verdict, &ConversationEnd) + Send + Sync>;

/// How a conversation that failed ended.
#[derive(Clone, Debug)]
pub struct ConversationEnd {
    /// Its turns, in order. The verdict's `turn_id` is the last one.
    pub turns: Vec<String>,
    pub ended_by: openworker_observability::conversation::EndedBy,
}

/// Checks on whole conversations of a session, made once a conversation ends: by
/// [`crate::agents::Session::end_conversation`], idle time, or its turn cap.
#[derive(Clone)]
pub struct ConversationChecks {
    checks: Vec<Scorer>,
    idle_minutes: Option<u32>,
    max_turns: Option<u32>,
    min_turns: Option<u32>,
    max_pieces: Option<u32>,
}
impl ConversationChecks {
    /// Ready-made checks and judges. A ready-made check sees the conversation as one run:
    /// every turn's tool calls and replies in order, the first turn's request, the last
    /// turn's final reply and status. A judge reads each turn's message and final reply.
    pub fn new(checks: impl IntoIterator<Item = Scorer>) -> Self {
        Self {
            checks: checks.into_iter().collect(),
            idle_minutes: None,
            max_turns: None,
            min_turns: None,
            max_pieces: None,
        }
    }
    /// A conversation ends when no turn has run for this long. Default 30, 1 to 1440.
    pub fn idle_minutes(mut self, minutes: u32) -> Self {
        self.idle_minutes = Some(minutes);
        self
    }
    /// A conversation ends when it has this many turns. Default 50, 2 to 200.
    pub fn max_turns(mut self, turns: u32) -> Self {
        self.max_turns = Some(turns);
        self
    }
    /// Conversations with fewer turns are not checked. Default 2.
    pub fn min_turns(mut self, turns: u32) -> Self {
        self.min_turns = Some(turns);
        self
    }
    /// The most judge calls for one `every_turn` judge on one conversation. Default 10.
    pub fn max_pieces(mut self, pieces: u32) -> Self {
        self.max_pieces = Some(pieces);
        self
    }
    fn wire(&self) -> Result<Value> {
        let mut checks = Vec::with_capacity(self.checks.len());
        for scorer in &self.checks {
            match scorer.live_item()? {
                Some(item) => checks.push(item),
                None => {
                    return Err(Error::InvalidInput(
                        "a check written as code cannot be run on a conversation; use ready-made checks and judges".into(),
                    ))
                }
            }
        }
        let mut value = json!({"checks": checks});
        for (key, set) in [
            ("idle_minutes", self.idle_minutes),
            ("max_turns", self.max_turns),
            ("min_turns", self.min_turns),
            ("max_pieces", self.max_pieces),
        ] {
            if let Some(set) = set {
                value[key] = json!(set);
            }
        }
        Ok(value)
    }
}

/// One rule: the checks made on every turn of the agent it covers, and what to do with the
/// result.
#[derive(Clone)]
pub struct EvalRule {
    name: String,
    turn: Vec<Scorer>,
    sample: Option<f64>,
    save: bool,
    on_fail: Option<OnFail>,
    conversation: Option<ConversationChecks>,
    on_conversation_fail: Option<OnConversationFail>,
    when_labels: BTreeMap<String, String>,
    when_tool: Option<String>,
}
impl EvalRule {
    /// Covers only turns carrying these labels (a conversation: one of its turns). Names
    /// must be declared on the agent.
    pub fn when_labels(
        mut self,
        labels: impl IntoIterator<Item = (impl Into<String>, impl Into<String>)>,
    ) -> Self {
        self.when_labels = labels
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        self
    }
    /// Covers only turns (or conversations) in which this tool was called, by the name the
    /// model called or the registered name.
    pub fn when_tool_called(mut self, tool: impl Into<String>) -> Self {
        self.when_tool = Some(tool.into());
        self
    }
    /// A rule with these checks on each turn (none, for a rule with conversation checks
    /// only). Its name is used in counts and in saved scores: 1 to 64 letters, digits, `.`,
    /// `_` or `-`.
    pub fn new(name: impl Into<String>, turn: impl IntoIterator<Item = Scorer>) -> Self {
        Self {
            name: name.into(),
            turn: turn.into_iter().collect(),
            sample: None,
            save: false,
            on_fail: None,
            conversation: None,
            on_conversation_fail: None,
            when_labels: BTreeMap::new(),
            when_tool: None,
        }
    }
    /// Checks on each conversation once it ends.
    pub fn conversation(mut self, checks: ConversationChecks) -> Self {
        self.conversation = Some(checks);
        self
    }
    /// Called with the verdict of every conversation that fails. Without it, `on_fail` is
    /// called for conversations too.
    pub fn on_conversation_fail(
        mut self,
        call: impl Fn(&Verdict, &ConversationEnd) + Send + Sync + 'static,
    ) -> Self {
        self.on_conversation_fail = Some(Arc::new(call));
        self
    }
    /// Score only this share of sessions, from more than 0 to 1. A session is in or out for
    /// good: chosen from its ID.
    pub fn sample(mut self, share: f64) -> Self {
        self.sample = Some(share);
        self
    }
    /// Save every score in the recording's evaluation store (needs recording with the
    /// `evaluations` option).
    pub fn save(mut self) -> Self {
        self.save = true;
        self
    }
    /// Called with the verdict of every turn that fails.
    pub fn on_fail(mut self, call: impl Fn(&Verdict) + Send + Sync + 'static) -> Self {
        self.on_fail = Some(Arc::new(call));
        self
    }
    pub(crate) fn name(&self) -> &str {
        &self.name
    }
    pub(crate) fn turn_checks(&self) -> &[Scorer] {
        &self.turn
    }
    pub(crate) fn when(&self) -> (&BTreeMap<String, String>, Option<&str>) {
        (&self.when_labels, self.when_tool.as_deref())
    }
}

struct Held {
    turn: Vec<Scorer>,
    on_fail: Option<OnFail>,
    on_conversation_fail: Option<OnConversationFail>,
}

/// The app's side of live checks: one per harness.
pub(crate) struct ClientWatch {
    rules: Mutex<BTreeMap<(String, String), Held>>,
    stop: tokio_util::sync::CancellationToken,
}
impl Drop for ClientWatch {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
impl ClientWatch {
    pub fn new(client: &HarnessClient) -> Arc<Self> {
        let state = Arc::new(Self {
            rules: Default::default(),
            stop: Default::default(),
        });
        let mut events = client.subscribe();
        let weak = Arc::downgrade(&state);
        let client = client.clone();
        let stop = state.stop.clone();
        tokio::spawn(async move {
            loop {
                let event = tokio::select! {_=stop.cancelled()=>break,e=events.recv()=>e};
                let Some(state) = weak.upgrade() else { break };
                match event {
                    Ok(Notification::Application(v))
                        if v["kind"] == "evals_turn" && v["owner"] == "evals" =>
                    {
                        let client = client.clone();
                        tokio::spawn(async move { state.turn(&client, v).await });
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                    _ => {}
                }
            }
        });
        state
    }

    /// Sends one agent's rules to the engine, replacing its earlier ones.
    pub async fn register(
        &self,
        client: &HarnessClient,
        agent: &str,
        rules: Vec<EvalRule>,
    ) -> Result<()> {
        let mut wire = Vec::with_capacity(rules.len());
        for rule in &rules {
            let mut turn = vec![];
            let mut code = vec![];
            for scorer in &rule.turn {
                match scorer.live_item()? {
                    Some(item) => turn.push(item),
                    None => code.push(scorer.code_name()),
                }
            }
            let mut value = json!({"name": rule.name, "turn": turn});
            if let Some(conversation) = &rule.conversation {
                value["conversation"] = conversation.wire()?;
            }
            if !rule.when_labels.is_empty() || rule.when_tool.is_some() {
                let mut when = json!({});
                if !rule.when_labels.is_empty() {
                    when["labels"] = json!(rule.when_labels);
                }
                if let Some(tool) = &rule.when_tool {
                    when["tool_called"] = json!(tool);
                }
                value["when"] = when;
            }
            if !code.is_empty() {
                value["code"] = json!(code);
            }
            if let Some(share) = rule.sample {
                value["sample"] = json!(share);
            }
            if rule.save {
                value["save"] = json!(true);
            }
            if rule.on_fail.is_some() || rule.on_conversation_fail.is_some() {
                value["notify"] = json!(true);
            }
            wire.push(value);
        }
        let request = json!({"agent": agent, "rules": wire});
        let answer = client
            .request("observability/evals-watch", request.clone())
            .await?;
        if let Some(message) = answer["invalid"].as_str() {
            return Err(Error::InvalidInput(message.to_owned()));
        }
        {
            let mut held = self.rules.lock().unwrap();
            held.retain(|(a, _), _| a != agent);
            for rule in rules {
                held.insert(
                    (agent.to_owned(), rule.name),
                    Held {
                        turn: rule.turn,
                        on_fail: rule.on_fail,
                        on_conversation_fail: rule.on_conversation_fail,
                    },
                );
            }
        }
        // Sent again when a managed engine is restarted.
        let mut bindings = client.inner.registrations.lock().unwrap();
        bindings.retain(|v| !(v["_method"] == "observability/evals-watch" && v["agent"] == agent));
        let mut binding = request;
        binding["_method"] = json!("observability/evals-watch");
        bindings.push(binding);
        Ok(())
    }

    /// A turn the engine handed over: a failed verdict for `on_fail`, or a turn to score here.
    async fn turn(&self, client: &HarnessClient, v: Value) {
        let (Some(agent), Some(rule), Some(session), Some(turn)) = (
            v["agent"].as_str(),
            v["rule"].as_str(),
            v["session_id"].as_str(),
            v["turn_id"].as_str(),
        ) else {
            return;
        };
        let (scorers, on_fail, on_conversation_fail) = {
            let held = self.rules.lock().unwrap();
            let Some(held) = held.get(&(agent.to_owned(), rule.to_owned())) else {
                return;
            };
            (
                held.turn.clone(),
                held.on_fail.clone(),
                held.on_conversation_fail.clone(),
            )
        };
        if v["scope"] == "conversation" {
            let Ok(verdict) = serde_json::from_value::<Verdict>(v["verdict"].clone()) else {
                return;
            };
            let end = ConversationEnd {
                turns: serde_json::from_value(v["turns"].clone()).unwrap_or_default(),
                ended_by: serde_json::from_value(v["ended_by"].clone())
                    .unwrap_or(openworker_observability::conversation::EndedBy::App),
            };
            match (on_conversation_fail, on_fail) {
                (Some(call), _) => call(&verdict, &end),
                (None, Some(call)) => call(&verdict),
                _ => {}
            }
            return;
        }
        if !v["verdict"].is_null() {
            if let (Ok(verdict), Some(call)) = (
                serde_json::from_value::<Verdict>(v["verdict"].clone()),
                on_fail,
            ) {
                call(&verdict);
            }
            return;
        }
        let observability = crate::recording::Observability::new(client.clone());
        let scored = async {
            let record = observability
                .run_record(TraceQuery::turn(session, turn))
                .await?;
            observability
                .run_scorers(&record, None, &scorers, None)
                .await
        }
        .await;
        let mut report = json!({"agent":agent,"rule":rule,"session_id":session,"turn_id":turn});
        match &scored {
            Ok(verdict) => report["verdict"] = json!(verdict),
            Err(error) => report["error"] = json!(error.to_string()),
        }
        let _ = client.request("observability/evals-report", report).await;
        if let (Ok(verdict), Some(call)) = (scored, on_fail) {
            if verdict.outcome == ScoreOutcome::Fail {
                call(&verdict);
            }
        }
    }
}
