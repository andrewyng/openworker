//! Labels: small names and values the app's code attaches to turns, to pick and group them
//! (`feature: billing`, `channel: web`). Written at four levels: on the agent, on a session,
//! on one send, and on a past turn. A narrower level wins.
//!
//! Label names are declared once on the agent, so a typo is refused rather than matching
//! nothing. Each turn's labels are kept in the journal with its request, before the turn
//! starts: a session's and the agent's labels as they were when it was sent, and the send's
//! own. A helper's turn, which the engine starts, carries the labels of the turn that
//! started the helper.
use super::Host;
use anyhow::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(super) type Labels = BTreeMap<String, String>;

/// Names declared on one agent, and every one of its turns' labels at the agent level.
#[derive(Clone, Default)]
pub(super) struct AgentLabels {
    pub keys: BTreeSet<String>,
    pub labels: Labels,
}

pub(super) const MAX_LABELS: usize = 16;
const MAX_KEYS: usize = 32;
const MAX_KEY: usize = 40;
const MAX_VALUE: usize = 100;

fn key_ok(key: &str) -> bool {
    (1..=MAX_KEY).contains(&key.len())
        && key.as_bytes()[0].is_ascii_lowercase()
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Checks a label value: short text, no control characters, nothing that looks like an
/// email address or a secret.
fn value_ok(key: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.chars().count() > MAX_VALUE || value.chars().any(char::is_control)
    {
        return Err(format!(
            "the label `{key}` takes 1 to {MAX_VALUE} characters without control characters"
        ));
    }
    if let Some((name, domain)) = value.split_once('@') {
        if !name.is_empty() && domain.contains('.') {
            return Err(format!(
                "the label `{key}` looks like an email address; labels must not hold personal data"
            ));
        }
    }
    if openworker_telemetry::redact(value) != value {
        return Err(format!(
            "the label `{key}` looks like a secret; labels must not hold secrets"
        ));
    }
    Ok(())
}

/// Whether the app's word for who stopped a reply is short, plain text with no personal
/// data or secret in it, as a label's value is.
pub(super) fn stop_reason_ok(by: &str) -> bool {
    value_ok("by", by).is_ok()
}

/// Reads labels written by the app: an object of declared names and text values.
pub(super) fn checked(value: &Value, keys: &BTreeSet<String>) -> Result<Labels, String> {
    let Some(object) = value.as_object() else {
        return Err("labels are an object of names and text values".into());
    };
    if object.len() > MAX_LABELS {
        return Err(format!("at most {MAX_LABELS} labels"));
    }
    let mut labels = Labels::new();
    for (key, value) in object {
        if !keys.contains(key) {
            return Err(if keys.is_empty() {
                format!("the label `{}` is not declared: declare label names on the agent (labelKeys) first", clean(key, 60))
            } else {
                format!(
                    "the label `{}` is not declared on the agent; its names are: {}",
                    clean(key, 60),
                    keys.iter().cloned().collect::<Vec<_>>().join(", ")
                )
            });
        }
        let Some(text) = value.as_str() else {
            return Err(format!("the label `{key}` takes a text value"));
        };
        value_ok(key, text)?;
        labels.insert(key.clone(), text.to_owned());
    }
    Ok(labels)
}

/// Text written by the app, shortened and without control characters, to quote back.
fn clean(text: &str, max: usize) -> String {
    text.chars().filter(|c| !c.is_control()).take(max).collect()
}

fn invalid(message: impl Into<String>) -> Result<Value> {
    Ok(json!({"version":1,"invalid":message.into()}))
}
fn parse(text: Option<String>) -> Labels {
    text.and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentRequest {
    agent: String,
    #[serde(default)]
    keys: Vec<String>,
    #[serde(default)]
    labels: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionRequest {
    session_id: String,
    labels: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TurnRequest {
    session_id: String,
    turn_id: String,
    #[serde(default)]
    labels: Option<Value>,
}

impl Host {
    /// The names declared on an agent.
    pub(super) fn label_keys(&self, agent: &str) -> BTreeSet<String> {
        self.labels
            .lock()
            .unwrap()
            .get(agent)
            .map(|a| a.keys.clone())
            .unwrap_or_default()
    }

    /// `observability/labels-agent`: the label names an agent's turns may carry, and the
    /// labels every one of its turns gets. They replace the agent's earlier ones.
    pub(super) fn labels_agent_dispatch(&self, p: Value) -> Result<Value> {
        let q: AgentRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        if self.runtime(&q.agent).is_err() {
            return invalid(format!("there is no agent `{}`", clean(&q.agent, 80)));
        }
        if q.keys.len() > MAX_KEYS {
            return invalid(format!("an agent declares at most {MAX_KEYS} label names"));
        }
        let mut keys = BTreeSet::new();
        for key in q.keys {
            if !key_ok(&key) {
                return invalid(format!("`{}` cannot name a label: 1 to {MAX_KEY} lowercase letters, digits or `_`, starting with a letter", clean(&key, 60)));
            }
            if !keys.insert(key.clone()) {
                return invalid(format!("the label name `{key}` is declared twice"));
            }
        }
        // A rule given to the agent keeps the names it picks turns by.
        #[cfg(feature = "evaluations")]
        {
            let watching = self.watching.lock().unwrap();
            for rule in watching.rules.get(&q.agent).into_iter().flatten() {
                for key in rule.when.iter().flat_map(|w| w.labels.keys()) {
                    if !keys.contains(key) {
                        return invalid(format!(
                            "the rule `{}` picks turns by the label `{key}`; keep its name, or give the agent its rules again first",
                            rule.name
                        ));
                    }
                }
            }
        }
        if matches!(self.config.storage, super::Storage::Postgres { .. })
            && (!keys.is_empty() || !q.labels.is_null())
        {
            return invalid("Labels are kept in the local journal; this harness keeps its sessions in PostgreSQL");
        }
        let labels = if q.labels.is_null() {
            Labels::new()
        } else {
            match checked(&q.labels, &keys) {
                Ok(labels) => labels,
                Err(e) => return invalid(e),
            }
        };
        self.labels
            .lock()
            .unwrap()
            .insert(q.agent, AgentLabels { keys, labels });
        Ok(json!({"version":1}))
    }

    /// `observability/labels-session`: labels every later turn of the session gets.
    pub(super) fn labels_session_dispatch(&self, p: Value) -> Result<Value> {
        let q: SessionRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let Ok(session) = self.store.lock().unwrap().metadata(&q.session_id) else {
            return invalid(format!(
                "There is no session `{}`",
                clean(&q.session_id, 80)
            ));
        };
        let labels = match checked(&q.labels, &self.label_keys(&session.coworker)) {
            Ok(labels) => labels,
            Err(e) => return invalid(e),
        };
        self.store
            .lock()
            .unwrap()
            .set_session_labels(&q.session_id, &serde_json::to_string(&labels)?)?;
        Ok(json!({"version":1}))
    }

    /// `observability/label-turn`: adds labels to a past turn (a value given again replaces
    /// the turn's), or with no labels reads them. Rules that already scored the turn are not
    /// run again.
    pub(super) fn label_turn_dispatch(&self, p: Value) -> Result<Value> {
        let q: TurnRequest = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return invalid(e.to_string()),
        };
        let Ok(session) = self.store.lock().unwrap().metadata(&q.session_id) else {
            return invalid(format!(
                "There is no session `{}`",
                clean(&q.session_id, 80)
            ));
        };
        let store = self.store.lock().unwrap();
        if !store.has_turn(&q.session_id, &q.turn_id).unwrap_or(false) {
            return invalid(format!(
                "There is no turn `{}` in the session",
                clean(&q.turn_id, 80)
            ));
        }
        // A helper's turn reads the labels of the turn that started it, as every reader does.
        drop(store);
        let mut labels = self.turn_labels(&q.session_id, &q.turn_id);
        let mut store = self.store.lock().unwrap();
        let Some(more) = q.labels else {
            return Ok(json!({"version":1,"labels":labels}));
        };
        let more = match checked(&more, &self.label_keys(&session.coworker)) {
            Ok(more) => more,
            Err(e) => return invalid(e),
        };
        labels.extend(more);
        if labels.len() > MAX_LABELS {
            return invalid(format!("a turn carries at most {MAX_LABELS} labels"));
        }
        if !store.set_turn_labels(&q.session_id, &q.turn_id, &serde_json::to_string(&labels)?)? {
            return invalid(
                "The journal does not hold this turn's request, so it cannot carry labels",
            );
        }
        Ok(json!({"version":1,"labels":labels}))
    }

    /// Keeps the labels of the turn a send starts, before the turn starts: the agent's, the
    /// session's and the send's own, the narrower winning. Refused, in words, for a label
    /// written wrongly.
    pub(super) fn keep_send_labels(
        &self,
        session_id: &str,
        submission_id: &str,
        agent: &str,
        message: Option<&Value>,
    ) -> Result<()> {
        let declared = self
            .labels
            .lock()
            .unwrap()
            .get(agent)
            .cloned()
            .unwrap_or_default();
        let message = match message.filter(|v| !v.is_null()) {
            Some(value) => {
                checked(value, &declared.keys).map_err(openworker_runtime::protocol::Refused)?
            }
            None => Labels::new(),
        };
        let mut store = self.store.lock().unwrap();
        let mut labels = declared.labels;
        labels.extend(parse(store.session_labels(session_id)?));
        labels.extend(message);
        if labels.is_empty() {
            return Ok(());
        }
        if labels.len() > MAX_LABELS {
            return Err(openworker_runtime::protocol::Refused(format!(
                "a turn carries at most {MAX_LABELS} labels"
            ))
            .into());
        }
        store.put_send_labels(session_id, submission_id, &serde_json::to_string(&labels)?)
    }

    /// The labels a turn carries. A helper's (sub-agent's) first turn, the task it was started
    /// with, has none of its own: the engine starts it, not the app. It carries the labels of
    /// the turn that started the helper, so `office: london` holds for the helper's work too.
    /// A helper's later turns (messages from the lead) are not charged to the spawn, as the
    /// trace links say, and carry only labels given with `labelTurn`.
    pub(super) fn turn_labels(&self, session_id: &str, turn_id: &str) -> Labels {
        let (mut session, mut turn) = (session_id.to_owned(), turn_id.to_owned());
        // A helper's helper goes up once more; the bound only stops a loop.
        for _ in 0..8 {
            let own = parse(
                self.store
                    .lock()
                    .unwrap()
                    .turn_labels(&session, &turn)
                    .ok()
                    .flatten(),
            );
            if !own.is_empty() {
                return own;
            }
            match self.started_by(&session, &turn) {
                Some(origin) => (session, turn) = origin,
                None => return own,
            }
        }
        Labels::new()
    }

    /// The session and turn that started a helper with this turn as its first task; `None`
    /// for any other turn.
    fn started_by(&self, session_id: &str, turn_id: &str) -> Option<(String, String)> {
        let mut store = self.store.lock().unwrap();
        let member = store.metadata(session_id).ok()?.agent_team?;
        let doc = store
            .agent_team(session_id, "snapshot", &json!({}), None)
            .ok()?;
        let doc = serde_json::from_value::<openworker_runtime::agent_team::Document>(doc).ok()?;
        let origin = doc.trace_origins.get(&member.agent_id)?;
        let (parent, parent_turn) = (&origin.parent_session_id, &origin.parent_turn_id);
        let first_task = store
            .observation_children(parent, parent_turn)
            .ok()?
            .into_iter()
            .any(|c| {
                c.child_session_id == session_id && c.child_turn_id.as_deref() == Some(turn_id)
            });
        first_task.then(|| (parent.clone(), parent_turn.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn labels_are_declared_short_and_hold_no_personal_data() {
        let keys: BTreeSet<String> = ["feature".to_owned(), "tier".to_owned()].into();
        assert_eq!(
            checked(&json!({"feature":"billing"}), &keys).unwrap()["feature"],
            "billing"
        );
        for (wrong, words) in [
            (json!({"featur":"billing"}), "not declared"),
            (json!({"feature":3}), "text value"),
            (json!({"feature":""}), "1 to"),
            (json!({"feature":"x".repeat(101)}), "1 to"),
            (json!({"feature":"a\nb"}), "control"),
            (json!({"feature":"dana@example.com"}), "email"),
            (
                json!({"feature":"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"}),
                "secret",
            ),
            (json!(["feature"]), "an object"),
        ] {
            let error = checked(&wrong, &keys).unwrap_err();
            assert!(error.contains(words), "{wrong}: {error}");
        }
        assert!(checked(&json!({"feature":"a"}), &BTreeSet::new())
            .unwrap_err()
            .contains("labelKeys"));
        assert!(key_ok("feature_2") && !key_ok("Feature") && !key_ok("2x") && !key_ok("a-b"));
    }
}
