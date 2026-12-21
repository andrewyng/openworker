//! Opt-in conversation delivery. A receiver gets only its projected, committed items.
use crate::integrations::validate_id;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_recall: Option<AutoRecall>,
    pub provider: String,
    #[serde(default = "empty")]
    pub provider_options: Value,
}
fn empty() -> Value {
    json!({})
}
impl MemoryConfig {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            auto_recall: None,
            provider: provider.into(),
            provider_options: empty(),
        }
    }
    pub fn auto_recall(mut self, config: AutoRecall) -> Self {
        self.auto_recall = Some(config);
        self
    }
    pub fn provider_options(mut self, options: Value) -> Self {
        self.provider_options = options;
        self
    }
    pub fn validate(&self) -> Result<()> {
        if let Some(config) = self.auto_recall {
            config.validate()?;
        }
        validate_id(&self.provider)?;
        validate_options(&self.provider_options)
    }
}
// A signed URL or embedded login can carry a credential even without a key prefix.
fn sensitive_url(text: &str) -> bool {
    text.split_whitespace().any(|word| {
        word.split_once("://").is_some_and(|(_, rest)| {
            rest.contains(['?', '#'])
                || rest
                    .split('/')
                    .next()
                    .is_some_and(|host| host.contains('@'))
        })
    })
}
fn redact_text(text: &str) -> String {
    let clean = openworker_telemetry::redact(text);
    clean
        .split_inclusive(char::is_whitespace)
        .map(|word| {
            if sensitive_url(word) {
                "[REDACTED URL] "
            } else {
                word
            }
        })
        .collect()
}
pub fn validate_options(value: &Value) -> Result<()> {
    fn safe(v: &Value) -> bool {
        match v {
            Value::Object(map) => map.iter().all(|(key, v)| {
                let k = key.to_ascii_lowercase().replace(['_', '-'], "");
                !matches!(
                    k.as_str(),
                    "apikey"
                        | "token"
                        | "password"
                        | "secret"
                        | "authorization"
                        | "accesskey"
                        | "enabled"
                ) && safe(v)
            }),
            Value::Array(items) => items.iter().all(safe),
            Value::String(s) => openworker_telemetry::redact(s) == *s && !sensitive_url(s),
            _ => true,
        }
    }
    ensure!(
        value.is_object() && serde_json::to_vec(value)?.len() <= 16384 && safe(value),
        "Expected bounded provider options with secret references only"
    );
    Ok(())
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged, deny_unknown_fields)]
pub enum Choice {
    Builtin {
        #[serde(rename = "autoRecall")]
        auto_recall: AutoRecall,
    },
    Enabled(bool),
    Provider(MemoryConfig),
}

/// Optional pre-turn retrieval. The budget applies to all retained recall entries.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct AutoRecall {
    pub limit: usize,
    pub timeout_ms: u64,
    pub max_tokens: usize,
}
impl Default for AutoRecall {
    fn default() -> Self {
        Self {
            limit: 5,
            timeout_ms: 1500,
            max_tokens: 2000,
        }
    }
}
impl AutoRecall {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=20).contains(&self.limit)
                && (1..=30000).contains(&self.timeout_ms)
                && (1..=32000).contains(&self.max_tokens),
            "Invalid automatic memory recall limits"
        );
        Ok(())
    }
}
impl Choice {
    pub fn auto_recall(&self) -> Option<AutoRecall> {
        match self {
            Self::Builtin { auto_recall } => Some(*auto_recall),
            Self::Provider(p) => p.auto_recall,
            Self::Enabled(_) => None,
        }
    }
}

#[derive(Default, Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<Choice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_sinks: Option<Vec<ConversationSinkConfig>>,
}
impl Options {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
    pub fn overlay(&mut self, other: &Self) {
        if other.memory.is_some() {
            self.memory.clone_from(&other.memory)
        }
        if other.memory_scope.is_some() {
            self.memory_scope.clone_from(&other.memory_scope)
        }
        if other.conversation_sinks.is_some() {
            self.conversation_sinks
                .clone_from(&other.conversation_sinks)
        }
    }
    pub fn validate(&self) -> Result<()> {
        if let Some(Choice::Builtin { auto_recall }) = &self.memory {
            auto_recall.validate()?;
        }
        if let Some(Choice::Provider(p)) = &self.memory {
            p.validate()?
        }
        if let Some(scope) = &self.memory_scope {
            ensure!(
                crate::package::valid_memory_scope(scope),
                "Invalid memory scope"
            )
        }
        if let Some(sinks) = &self.conversation_sinks {
            ensure!(
                sinks.len() <= 16 && serde_json::to_vec(sinks)?.len() <= 32768,
                "Too many conversation sink settings"
            );
            let mut seen = BTreeSet::new();
            for s in sinks {
                validate_id(s.id())?;
                validate_id(&s.provider)?;
                validate_options(&s.provider_options)?;
                ensure!(seen.insert(s.id()), "Duplicate conversation sink ID");
                ensure!(
                    (0.0..=1.0).contains(&s.sampling_rate),
                    "Invalid conversation sampling rate"
                );
                ensure!(
                    s.include.iter().all(|f| matches!(
                        f.as_str(),
                        "userText" | "assistantText" | "toolNames" | "approvalDecisions"
                    )),
                    "Unsupported conversation field"
                );
            }
        }
        Ok(())
    }
}
fn all() -> f64 {
    1.0
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationSinkConfig {
    pub provider: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default = "empty")]
    pub provider_options: Value,
    #[serde(default)]
    pub include: BTreeSet<String>,
    #[serde(default = "all")]
    pub sampling_rate: f64,
}
impl ConversationSinkConfig {
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            id: None,
            provider_options: empty(),
            include: Default::default(),
            sampling_rate: 1.0,
        }
    }
    pub fn id(&self) -> &str {
        self.id.as_deref().unwrap_or(&self.provider)
    }
    pub fn provider_options(mut self, options: Value) -> Self {
        self.provider_options = options;
        self
    }
    pub fn include(mut self, fields: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.include = fields.into_iter().map(Into::into).collect();
        self
    }
    pub fn sampling_rate(mut self, rate: f64) -> Self {
        self.sampling_rate = rate;
        self
    }
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }
}
pub type ConfigureSink =
    Arc<dyn Fn(&ConversationSinkConfig) -> Result<Arc<dyn ConversationSink>> + Send + Sync>;
#[derive(Clone)]
pub struct Registration {
    pub version: &'static str,
    pub configure: ConfigureSink,
}
pub trait ConversationSink: Send + Sync {
    /// Acknowledge only after durable acceptance. Receivers deduplicate by delivery_id.
    fn deliver(&self, batch: TurnBatch) -> DeliveryFuture<'_>;
}
pub type DeliveryFuture<'a> = futures_util::future::BoxFuture<'a, Delivery>;
#[derive(Debug)]
pub enum Delivery {
    Ack(String),
    Retry,
    Reject,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnBatch {
    pub schema_version: u8,
    pub delivery_id: String,
    pub binding_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub sequence: i64,
    pub kind: String,
    pub timestamp_ms: i64,
    pub items: Vec<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Binding {
    pub config: ConversationSinkConfig,
    pub fingerprint: String,
}
impl Binding {
    pub fn new(config: ConversationSinkConfig, version: &str) -> Result<Self> {
        let fingerprint = crate::bundle::digest(&serde_json::to_vec(&(version, &config))?);
        Ok(Self {
            config,
            fingerprint,
        })
    }
}

use crate::store::{now_ms, Event, Session, SharedStore};
use std::time::Duration;

// Shared schema, embedded and PostgreSQL. Entries contain immutable history offsets.
// Keep only the latest acknowledged cursor per destination after delivery.
pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS conversation_outbox(
  sid TEXT NOT NULL, dest TEXT NOT NULL, seq BIGINT NOT NULL,
  reference TEXT NOT NULL, due BIGINT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
  lease TEXT, state TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY(sid,dest,seq));
CREATE INDEX IF NOT EXISTS conversation_ready ON conversation_outbox(state,due);";
pub const READY:&str="SELECT q.sid,q.dest,q.seq,q.reference,q.attempt FROM conversation_outbox q
 WHERE q.state='pending' AND q.due <= $1 AND NOT EXISTS (
 SELECT 1 FROM conversation_outbox p WHERE p.sid=q.sid AND p.dest=q.dest AND p.seq<q.seq AND p.state<>'sent')
 ORDER BY q.due,q.seq LIMIT 1";
// Stop accepting work for one backed-up destination at the first gap. Other
// streams can still progress. Keep the first missing sequence for reconciliation.
pub const INSERT: &str = "INSERT INTO conversation_outbox(sid,dest,seq,reference,due,state)
 SELECT $1,$2,$3,$4,0,
 CASE WHEN (SELECT count(*) FROM conversation_outbox
            WHERE sid=$1 AND dest=$2 AND state<>'sent') >= 1024 THEN 'gap' ELSE 'pending' END
 WHERE ($5 OR EXISTS(SELECT 1 FROM conversation_outbox WHERE sid=$1 AND dest=$2))
 AND NOT EXISTS(SELECT 1 FROM conversation_outbox WHERE sid=$1 AND dest=$2 AND state='gap')";
pub const GAP: &str =
    "UPDATE conversation_outbox SET state='gap',lease=NULL WHERE sid=$1 AND dest=$2 AND seq=$3";
pub const CLAIM:&str="UPDATE conversation_outbox SET due=$4,lease=$5,attempt=attempt+1 WHERE sid=$1 AND dest=$2 AND seq=$3";
pub const SETTLE:&str="UPDATE conversation_outbox SET state=$4,due=$5,lease=NULL WHERE sid=$1 AND dest=$2 AND seq=$3 AND lease=$6";
pub const PRUNE: &str =
    "DELETE FROM conversation_outbox WHERE sid=$1 AND dest=$2 AND seq<$3 AND state='sent'";
pub const HISTORY: &str =
    "SELECT data FROM history WHERE session_id=$1 AND seq >= $2 AND seq < $3 ORDER BY seq";
pub const HEALTH: &str =
    "SELECT state,count(*),sum(attempt) FROM conversation_outbox WHERE sid=$1 GROUP BY state";

#[derive(Serialize, Deserialize)]
pub struct Reference {
    pub dest: String,
    pub fingerprint: String,
    pub first: usize,
    pub end: usize,
    pub turn: Option<String>,
    pub time: i64,
    pub decisions: Vec<Value>,
}
pub fn pending(s: &Session, event: &Event) -> Result<Vec<Reference>> {
    let closing = event.kind == "session_closed";
    if s.integrations.conversation_sinks.is_empty()
        || !(closing || (event.kind == "turn_completed" && event.data["status"] == "completed"))
    {
        return Ok(vec![]);
    }
    let mut refs = vec![];
    for binding in &s.integrations.conversation_sinks {
        let cfg = &binding.config;
        let mut reference = Reference {
            dest: cfg.id().into(),
            fingerprint: binding.fingerprint.clone(),
            first: 0,
            end: 0,
            turn: None,
            time: now_ms() as i64,
            decisions: vec![],
        };
        if !closing {
            let Some(first) = s.integrations.capture_start else {
                continue;
            };
            let turn = event.turn_id.as_ref().context("Missing completed turn")?;
            if cfg.sampling_rate < 1.0 {
                let hash = crate::bundle::digest(&serde_json::to_vec(&(&s.id, turn, cfg.id()))?);
                let bucket = u32::from_str_radix(&hash[..8], 16)?;
                if bucket as f64 >= cfg.sampling_rate * 4294967296.0 {
                    continue;
                }
            }
            reference.first = first;
            reference.end = s.history.len();
            reference.turn = Some(turn.clone());
            if cfg.include.contains("approvalDecisions") {
                for i in s
                    .interactions
                    .iter()
                    .filter(|i| i.turn_id == *turn && i.kind == "approval" && i.response.is_some())
                {
                    reference.decisions.push(json!({"type":"approvalDecisions","interactionId":i.id,"decision":if i.response.as_deref()==Some("deny"){"denied"}else{"approved"}}));
                }
            }
        }
        refs.push(reference);
    }
    Ok(refs)
}

pub struct Job {
    pub principal: Option<String>,
    pub binding: Binding,
    pub batch: TurnBatch,
    pub attempt: i32,
    pub lease: String,
}
impl Reference {
    pub fn job(self, s: &Session, seq: i64, attempt: i32) -> Result<Job> {
        let binding = s
            .integrations
            .conversation_sinks
            .iter()
            .find(|b| b.config.id() == self.dest && b.fingerprint == self.fingerprint)
            .context("Missing pinned conversation binding")?;
        let fields = &binding.config.include;
        let mut items = vec![];
        // Stores load only the immutable range pinned by this outbox entry.
        let range = &s.history;
        ensure!(
            self.end.checked_sub(self.first) == Some(range.len()),
            "Conversation history gap"
        );
        let last = range.iter().rposition(|v| {
            v["role"] == "assistant" && v["type"] == "message" && v.get("_runtime_notice").is_none()
        });
        for (offset, v) in range.iter().enumerate() {
            if v.get("_runtime_notice").is_some() || v.get("runtime_notice").is_some() {
                continue;
            }
            let index = self.first + offset;
            if v["type"] == "function_call" && fields.contains("toolNames") {
                if let Some(name) = v["name"]
                    .as_str()
                    .filter(|name| !crate::assistant_tools::is_memory(name))
                {
                    items.push(json!({"type":"toolNames","index":index,"names":[name]}));
                }
                continue;
            }
            let kind = if offset == 0 && v["role"] == "user" {
                "userText"
            } else if last == Some(offset) {
                "assistantText"
            } else {
                continue;
            };
            if !fields.contains(kind) {
                continue;
            }
            // Only text blocks. Never serialize opaque provider data, input files or tool results.
            let content = &v["content"];
            let text = if let Some(t) = content.as_str() {
                t.to_owned()
            } else {
                content
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| {
                        matches!(
                            part["type"].as_str(),
                            Some("input_text" | "output_text" | "text")
                        )
                    })
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            if !text.is_empty() {
                items.push(json!({"type":kind,"index":index,"text":redact_text(&text)}));
            }
        }
        items.extend(self.decisions);
        let delivery_id =
            crate::bundle::digest(&serde_json::to_vec(&(1, &s.id, seq, &self.fingerprint))?);
        let batch = TurnBatch {
            schema_version: 1,
            delivery_id,
            binding_version: self.fingerprint,
            app_id: None,
            session_id: s.id.clone(),
            kind: if self.turn.is_some() {
                "turn_completed"
            } else {
                "session_closed"
            }
            .into(),
            turn_id: self.turn,
            sequence: seq,
            timestamp_ms: self.time,
            items,
        };
        Ok(Job {
            principal: None,
            binding: binding.clone(),
            batch,
            attempt: attempt + 1,
            lease: crate::id("delivery"),
        })
    }
}

pub struct Settlement {
    pub sid: String,
    pub dest: String,
    pub seq: i64,
    pub lease: String,
    pub state: &'static str,
    pub due: i64,
}
impl Job {
    pub fn settle(&self, response: Delivery) -> Settlement {
        let state = match response {
            Delivery::Ack(ref id) if id == &self.batch.delivery_id => "sent",
            Delivery::Reject => "blocked",
            _ if self.attempt >= 12 => "blocked",
            _ => "pending",
        };
        let backoff = 500i64 * (1 << self.attempt.min(10));
        Settlement {
            sid: self.batch.session_id.clone(),
            dest: self.binding.config.id().to_owned(),
            seq: self.batch.sequence,
            lease: self.lease.clone(),
            state,
            due: now_ms() as i64 + backoff + (now_ms() % 251) as i64,
        }
    }
}
/// The host owns the delivery worker. SDK clients need not stay connected.
pub fn start(
    store: SharedStore,
    integrations: Arc<crate::integrations::Configured>,
    stop: tokio_util::sync::CancellationToken,
) {
    start_checked(
        store,
        integrations,
        stop,
        Arc::new(|job| {
            ensure!(
                job.principal.is_none(),
                "Cluster delivery needs an authorized worker"
            );
            Ok(())
        }),
    );
}
pub type Authorize = Arc<dyn Fn(&Job) -> Result<()> + Send + Sync>;
pub fn start_checked(
    store: SharedStore,
    integrations: Arc<crate::integrations::Configured>,
    stop: tokio_util::sync::CancellationToken,
    authorize: Authorize,
) {
    if integrations.catalog.conversation_sinks().next().is_none() {
        return;
    }
    tokio::spawn(async move {
        let mut active = tokio::task::JoinSet::new();
        loop {
            if stop.is_cancelled() {
                break;
            }
            while active.len() < 8 {
                let claim = store.lock().unwrap().claim_conversation(now_ms() as i64);
                let Ok(Some(job)) = claim else { break };
                let host = integrations.clone();
                let db = store.clone();
                let authorize = authorize.clone();
                active.spawn(async move {
                    let response =
                        match authorize(&job).and_then(|_| host.delivery_sink(&job.binding)) {
                            Ok(sink) => tokio::time::timeout(
                                Duration::from_secs(10),
                                sink.deliver(job.batch.clone()),
                            )
                            .await
                            .unwrap_or(Delivery::Retry),
                            Err(_) => Delivery::Reject,
                        };
                    // If settlement fails the lease expires and the same ID is retried.
                    let _ = db.lock().unwrap().settle_conversation(job.settle(response));
                });
            }
            tokio::select! {
                _=stop.cancelled()=>break,
                _=active.join_next(), if !active.is_empty()=>{},
                _=tokio::time::sleep(Duration::from_millis(250))=>{}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session() -> Session {
        serde_json::from_value(json!({
            "id":"s_test","name":"test","workspace":"/work","coworker":"demo",
            "bundle_digest":"digest","schema_digest":null,"interactions":[],"turn":null,
            "sandbox":null,"closed":false,"resource_policy":crate::resource_policy::Resolved::default()
        })).unwrap()
    }
    #[test]
    fn only_selected_final_content_is_exported_and_retries_keep_the_id() {
        let mut s = session();
        s.integrations.conversation_sinks.push(
            Binding::new(
                ConversationSinkConfig::new("review").include([
                    "userText",
                    "assistantText",
                    "toolNames",
                ]),
                "1",
            )
            .unwrap(),
        );
        s.integrations.capture_start = Some(17);
        s.history = vec![
            json!({"role":"user","content":[{"type":"input_text","text":"use Bearer secretToken12345 https://local/file?sig=private-url"},{"type":"image","url":"private-image"}]}),
            json!({"role":"user","_runtime_notice":"retained_context","content":"private-prompt"}),
            json!({"type":"message","role":"assistant","content":"private-draft"}),
            json!({"type":"function_call","name":"memory_read","arguments":"private-fact"}),
            json!({"type":"function_call","name":"files__read","arguments":"private-path"}),
            json!({"type":"function_call_output","output":"private-output"}),
            json!({"role":"assistant","type":"message","content":[{"type":"output_text","text":"Done"},{"type":"reasoning","text":"private-reasoning"}]}),
        ];
        let mut event = Event {
            event_id: 71,
            turn_id: Some("t".into()),
            session_id: s.id.clone(),
            kind: "turn_completed".into(),
            data: json!({"status":"failed"}),
        };
        assert!(pending(&s, &event).unwrap().is_empty());
        event.data = json!({"status":"completed"});
        let mut r = pending(&s, &event).unwrap().pop().unwrap();
        r.end = r.first + s.history.len();
        let replay: Reference = serde_json::from_value(serde_json::to_value(&r).unwrap()).unwrap();
        let job = r.job(&s, 71, 0).unwrap();
        let raw = serde_json::to_string(&job.batch).unwrap();
        assert!(
            !raw.contains("private-")
                && !raw.contains("secretToken")
                && !raw.contains("memory_read")
        );
        assert_eq!(job.batch.items.len(), 3);
        assert_eq!(job.batch.items[0]["index"], 17);
        assert_eq!(job.batch.items[2]["text"], "Done");
        assert_eq!(job.settle(Delivery::Ack("wrong".into())).state, "pending");
        assert_eq!(
            replay.job(&s, 71, 1).unwrap().batch.delivery_id,
            job.batch.delivery_id
        );
    }
    #[test]
    fn empty_overrides_win_and_invalid_destinations_fail() {
        let mut settings: Options = serde_json::from_value(
            json!({"memory":{"provider":"notes"},"conversationSinks":[{"provider":"test"}]}),
        )
        .unwrap();
        settings.overlay(
            &serde_json::from_value(json!({"memory":false,"conversationSinks":[]})).unwrap(),
        );
        assert_eq!(settings.memory, Some(Choice::Enabled(false)));
        assert!(settings.conversation_sinks.unwrap().is_empty());
        for bad in [
            json!({"memory":{"provider":"notes","providerOptions":{"apiKey":"raw"}}}),
            json!({"memory":{"provider":"notes","providerOptions":{"endpoint":"https://user:pass@server/foo"}}}),
            json!({"conversationSinks":[{"provider":"audit"},{"provider":"audit"}]}),
            json!({"conversationSinks":[{"provider":"audit","samplingRate":1.1}]}),
            json!({"conversationSinks":[{"provider":"audit","include":["rawTranscript"]}]}),
        ] {
            assert!(serde_json::from_value::<Options>(bad)
                .unwrap()
                .validate()
                .is_err());
        }
    }
}
