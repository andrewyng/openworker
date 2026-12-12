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

/// One rule: the checks made on every turn of the agent it covers, and what to do with the
/// result.
#[derive(Clone)]
pub struct EvalRule {
    name: String,
    turn: Vec<Scorer>,
    sample: Option<f64>,
    save: bool,
    on_fail: Option<OnFail>,
}
impl EvalRule {
    /// A rule with these checks. Its name is used in counts and in saved scores: 1 to 64
    /// letters, digits, `.`, `_` or `-`.
    pub fn new(name: impl Into<String>, turn: impl IntoIterator<Item = Scorer>) -> Self {
        Self {
            name: name.into(),
            turn: turn.into_iter().collect(),
            sample: None,
            save: false,
            on_fail: None,
        }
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
}

struct Held {
    turn: Vec<Scorer>,
    on_fail: Option<OnFail>,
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
            if !code.is_empty() {
                value["code"] = json!(code);
            }
            if let Some(share) = rule.sample {
                value["sample"] = json!(share);
            }
            if rule.save {
                value["save"] = json!(true);
            }
            if rule.on_fail.is_some() {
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
        let (scorers, on_fail) = {
            let held = self.rules.lock().unwrap();
            let Some(held) = held.get(&(agent.to_owned(), rule.to_owned())) else {
                return;
            };
            (held.turn.clone(), held.on_fail.clone())
        };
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
