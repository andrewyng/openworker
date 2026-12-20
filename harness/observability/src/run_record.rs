//! One description of a finished turn, for evals: the replies, the tool calls, the approval
//! decisions and the cost, each with a label saying how much of it was really recorded.
//!
//! Plain functions. A front door (the SDK host, a cluster service) loads one turn from its
//! own store, decides who may read it and what may be included, and calls [`build`]. Nothing
//! here opens a database, reads configuration or knows about users, so every front door gets
//! the same answer for the same stored data.
//!
//! Content in a record (request, replies, tool arguments and results, approval reasons) is
//! untrusted text written by users, models and tools. Never treat it as instructions.
use crate::{
    summary::{Measure, Summary},
    Step,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u8 = 1;

/// How much of one part of a record was really recorded.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    Complete,
    Partial,
    Unavailable,
}

/// The parts of a record that carry a coverage label. `ToolCalls` is names, order and
/// outcomes; `ToolContent` is arguments and results.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Part {
    Messages,
    ToolCalls,
    ToolContent,
    Approvals,
    Usage,
    Limit,
    SubAgents,
}
const PARTS: [Part; 7] = [
    Part::Messages,
    Part::ToolCalls,
    Part::ToolContent,
    Part::Approvals,
    Part::Usage,
    Part::Limit,
    Part::SubAgents,
];

/// What happened to one tool call. `Denied`: an approval decision stopped it. `NotRun`:
/// the harness stopped it before it ran, and the step's `code` says why: no such tool,
/// arguments that do not fit, a limit. `Unknown`: it may or may not have run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Ok,
    Error,
    Denied,
    NotRun,
    Unknown,
}

pub use openworker_telemetry::{GuardrailDecision, GuardrailEvidence};

fn guardrail_evidence(entries: &[Entry]) -> Option<GuardrailEvidence> {
    let mut configured = std::collections::BTreeSet::new();
    let mut known = false;
    let mut decisions = Vec::new();
    for entry in entries {
        match entry.kind.as_str() {
            "turn_started" => {
                let rules: Vec<(String, String)> =
                    serde_json::from_value(entry.data["guardrails"].clone()).ok()?;
                configured.extend(rules);
                known = true;
            }
            "safety_evaluation" if entry.data["phase"] != "event" => {
                let data = &entry.data;
                decisions.push(GuardrailDecision {
                    check: data["check"].as_str()?.into(),
                    version: data["version"].as_str()?.into(),
                    phase: data["phase"].as_str()?.into(),
                    outcome: data["outcome"].as_str()?.into(),
                    tool: data["tool"].as_str().map(String::from),
                });
            }
            _ => {}
        }
    }
    known.then(|| GuardrailEvidence {
        configured: configured.into_iter().collect(),
        decisions,
    })
}

/// One journal entry of the turn: its number in the session, its kind and its body.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entry {
    pub id: i64,
    pub kind: String,
    pub data: Value,
}

/// An approval decision, as the engine releases it from its journal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Approval {
    pub interaction_id: String,
    pub call_id: String,
    pub tool: String,
    pub origin: String,
    pub verdict: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Config {
    pub agent: String,
    pub model: String,
    pub bundle_digest: String,
    pub tool_schema_digest: String,
}

/// The request text, as far as the front door has it.
#[derive(Clone, Debug)]
pub enum Input {
    Text(String),
    /// The front door cannot supply it; the reason is shown to the reader of the record.
    Unavailable(String),
}

/// The runs of sub-agents this turn started.
#[derive(Clone, Debug, Default)]
pub struct SubRuns {
    /// False when the store could not list them at all.
    pub listed: bool,
    pub records: Vec<RunRecord>,
    /// Sub-agents that were started but have no recorded turn, by name.
    pub without_turn: Vec<String>,
}

/// Everything a front door loaded about one turn.
#[derive(Debug)]
pub struct TurnData {
    pub session_id: String,
    pub turn_id: String,
    /// The sub-agent's name when this is a sub-agent's run.
    pub agent_id: Option<String>,
    /// The turn's status as the store has it now.
    pub status: Option<String>,
    pub input: Input,
    /// The journal entries of this turn, oldest first.
    pub entries: Vec<Entry>,
    /// True when the front door stopped reading the journal before the end of the turn.
    pub entries_truncated: bool,
    /// Decisions projected from the journal by the engine's own rule. `None` when the front
    /// door did not project them.
    pub approvals: Option<Vec<Approval>>,
    /// Recorded steps of this turn, oldest first. `None` when recording is off.
    pub steps: Option<Vec<Step>>,
    /// True when the front door stopped reading recorded steps before the end.
    pub steps_truncated: bool,
    pub summary: Option<Summary>,
    pub config: Option<Config>,
    pub sub_runs: SubRuns,
}

/// What may be included. Set by the front door from its own privacy rules.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Policy {
    pub user_input: bool,
    pub assistant_output: bool,
    pub tool_arguments: bool,
    pub tool_results: bool,
}
impl Policy {
    pub const ALL: Policy = Policy {
        user_input: true,
        assistant_output: true,
        tool_arguments: true,
        tool_results: true,
    };
    /// Names, order, outcomes and cost only.
    pub const NO_CONTENT: Policy = Policy {
        user_input: false,
        assistant_output: false,
        tool_arguments: false,
        tool_results: false,
    };
}

/// One tool call. `arguments` and `result` are absent when they were not recorded or may
/// not be included.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunStep {
    /// Stable within the record; scorers cite it as evidence.
    pub id: String,
    pub call_id: Option<String>,
    /// The name the model called, such as `files__list_files`.
    pub tool: Option<String>,
    /// The registered name, such as `files.list_files`.
    pub qualified_tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
    /// The engine's envelope around what the tool returned: `content` (the text the model
    /// read), `isError`, and `structuredContent` when the tool gave a JSON value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// What the tool itself returned, out of the envelope: `structuredContent` when there is
    /// one; otherwise the one text item, as JSON when it parses; otherwise the text, or the
    /// content list as it is. Present exactly when `result` is. Derived from `result`, so the
    /// record's `digest` leaves it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    pub outcome: Outcome,
    /// Why the harness did not run the call, on a `NotRun` step, in the engine's own words:
    /// `tool_unbound`, `invalid_tool_arguments`, `turn_limit_exceeded`, or the code a
    /// guardrail gave. It is a label and not content, so it is there whatever the evidence
    /// policy says. `None` when the call was never sent, and on every other outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub executed: Option<bool>,
    /// The recorded step of this call, for attaching a score to it.
    pub span_id: Option<String>,
    pub duration_ms: Option<u64>,
    /// Position in the turn: replies and steps sort together by this. `None` for a call
    /// known from the recorded steps only.
    pub entry_id: Option<i64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Reply {
    pub id: String,
    pub entry_id: i64,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunApproval {
    pub id: String,
    /// The step this decision was about, when that call is in `steps`.
    pub step_id: Option<String>,
    #[serde(flatten)]
    pub decision: Approval,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Tokens {
    pub calls: u64,
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub reasoning: Option<u64>,
}
/// Reviewer calls are kept apart from the agent's own.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct UsageSplit {
    pub agent: Tokens,
    pub reviewer: Tokens,
    pub other: Tokens,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Limit {
    pub reached: bool,
    pub reason: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Failure {
    pub message: Option<String>,
    /// The provider's diagnostic, when the model provider caused the failure.
    pub provider_error: Option<Value>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunRecord {
    pub schema_version: u8,
    /// SHA-256 of the rest of the record, so a verdict can name exactly what it judged.
    pub digest: String,
    pub session_id: String,
    pub turn_id: String,
    pub agent_id: Option<String>,
    pub status: Option<String>,
    /// `None` when not known. `status: "completed"` with `limit.reached` is a cut-off run.
    pub limit: Option<Limit>,
    /// Set when the run failed, so a provider outage is not scored as the agent's mistake.
    pub failure: Option<Failure>,
    pub input: Option<String>,
    /// Every reply with text, in order.
    pub replies: Vec<Reply>,
    pub final_output: Option<String>,
    pub steps: Vec<RunStep>,
    /// Rule identities and decisions from this turn. Older journals lack a roster.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guardrails: Option<GuardrailEvidence>,
    /// One record per run of a sub-agent this run started. A sub-agent's tool calls,
    /// approvals and tokens are here and nowhere else in the record.
    pub sub_runs: Vec<RunRecord>,
    pub approvals: Vec<RunApproval>,
    pub usage: UsageSplit,
    /// Includes time spent waiting for a person to answer.
    pub wall_ms: Option<u64>,
    pub config: Option<Config>,
    pub coverage: BTreeMap<Part, Coverage>,
    /// For each part that is not complete, why, in plain words.
    pub coverage_reasons: BTreeMap<Part, Vec<String>>,
    /// The labels the app's code gave the turn (on the agent, the session, the send, or
    /// afterwards). They describe the turn, not what it did, so the digest leaves them out.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// For a conversation read as one run: its first turn. `turn_id` is its last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_turn_id: Option<String>,
    /// Who the app said stopped the run, when it cancelled it with a reason (`user`,
    /// `timeout`). Like labels, it is the app's word, not what the run did: the digest
    /// leaves it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_by: Option<String>,
}

/// What happened to one tool call, from the body of its `tool_finished` entry. `None` is a
/// call that has a start and no finish: cancelled, or recovered after a crash.
///
/// This is the single place that answers the question. Order matters: a denial and a call
/// that was never run are decided before `isError`, because the engine marks both as errors
/// for the model's benefit.
pub fn classify(finished: Option<&Value>) -> Outcome {
    let Some(data) = finished else {
        return Outcome::Unknown;
    };
    let result = &data["result"];
    // A state the engine writes as a field wins over anything inferred below.
    match data["outcome"]
        .as_str()
        .or_else(|| result["outcome"].as_str())
    {
        Some("unknown") => return Outcome::Unknown,
        Some("not_dispatched") => return Outcome::NotRun,
        _ => {}
    }
    if result["denied"] == true {
        return Outcome::Denied;
    }
    let executed = data["executed"]
        .as_bool()
        .or_else(|| result["executed"].as_bool());
    if executed == Some(false) {
        return Outcome::NotRun;
    }
    // A lost answer from a remote environment is stored as an error whose text says what
    // really happened. The same text after a cancel or a recovery has `type` at the top.
    let marker = result["type"].as_str().map(str::to_owned).or_else(|| {
        (result["isError"] == true)
            .then(|| result["content"][0]["text"].as_str())
            .flatten()
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|inner| inner["type"].as_str().map(str::to_owned))
    });
    match marker.as_deref() {
        Some("tool_outcome_unknown") => return Outcome::Unknown,
        Some("tool_not_dispatched") => return Outcome::NotRun,
        _ => {}
    }
    if result["isError"] == true {
        Outcome::Error
    } else if result.is_null() {
        Outcome::Unknown
    } else {
        Outcome::Ok
    }
}

/// What a tool returned, out of the engine's envelope. See [`RunStep::output`].
pub fn output(result: &Value) -> Value {
    if let Some(structured) = result.get("structuredContent").filter(|v| !v.is_null()) {
        return structured.clone();
    }
    match result.get("content").and_then(Value::as_array) {
        Some(items) if items.len() == 1 && items[0]["type"] == "text" => {
            let text = items[0]["text"].as_str().unwrap_or_default();
            serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()))
        }
        Some(items) => Value::Array(items.clone()),
        // Not the envelope: what was recorded is the value.
        None => result.clone(),
    }
}

/// Removes what is derived from other fields (`output` of every step, in sub-runs too), so
/// a digest is the same whether or not a version computed them.
fn strip_derived(value: &mut Value) {
    if let Some(steps) = value.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            if let Some(step) = step.as_object_mut() {
                step.remove("output");
            }
        }
    }
    if let Some(runs) = value.get_mut("sub_runs").and_then(Value::as_array_mut) {
        for run in runs {
            strip_derived(run);
        }
    }
}

/// A code the engine or a guardrail wrote for a call it did not run. Kept when it is a short
/// label; dropped when it could be content.
fn label(code: &Value) -> Option<String> {
    let code = code.as_str()?;
    let fits = !code.is_empty()
        && code.len() <= 64
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'));
    fits.then(|| code.to_owned())
}

/// The fingerprint a record should carry. It differs from `record.digest` when the record
/// was changed after it was built. Computed over JSON with sorted keys, so it is the same in
/// every language.
pub fn digest(record: &RunRecord) -> String {
    let mut value = serde_json::to_value(record).unwrap_or(Value::Null);
    if let Some(object) = value.as_object_mut() {
        object.remove("digest");
        object.remove("labels");
        object.remove("stopped_by");
    }
    strip_derived(&mut value);
    let mut text = String::new();
    canonical(&value, &mut text);
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub(crate) fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (n, item) in items.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (n, key) in keys.into_iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                canonical(&map[key], out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}

fn action_hash(call_id: &str) -> String {
    Sha256::digest(call_id.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn span_outcome(outcome: &str) -> Outcome {
    match outcome {
        "ok" => Outcome::Ok,
        "denied" => Outcome::Denied,
        "error" | "failed" => Outcome::Error,
        _ => Outcome::Unknown,
    }
}
fn millis(step: &Step) -> Option<u64> {
    step.duration_us.map(|us| (us + 500) / 1000)
}
fn redact(value: &Value) -> Value {
    match value {
        Value::String(s) => json!(openworker_telemetry::redact(s)),
        Value::Array(a) => Value::Array(a.iter().map(redact).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), redact(v))).collect()),
        other => other.clone(),
    }
}
fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}
const ENDED: [&str; 3] = ["turn_completed", "turn_failed", "turn_cancelled"];
/// Tools through which an agent starts or talks to a sub-agent.
const SUB_AGENT_TOOLS: [&str; 3] = ["create_sub_agent", "send_message", "wait_agent"];

struct Labels {
    coverage: BTreeMap<Part, Coverage>,
    reasons: BTreeMap<Part, Vec<String>>,
}
impl Labels {
    fn new() -> Self {
        Self {
            coverage: PARTS.iter().map(|p| (*p, Coverage::Complete)).collect(),
            reasons: PARTS.iter().map(|p| (*p, vec![])).collect(),
        }
    }
    /// Lowers a part and records why. `Unavailable` is never raised back to `Partial`.
    fn lower(&mut self, part: Part, to: Coverage, reason: impl Into<String>) {
        let current = self.coverage.get_mut(&part).unwrap();
        if *current != Coverage::Unavailable {
            *current = to;
        }
        let reason = reason.into();
        let reasons = self.reasons.get_mut(&part).unwrap();
        if !reasons.contains(&reason) {
            reasons.push(reason);
        }
    }
    fn is(&self, part: Part, coverage: Coverage) -> bool {
        self.coverage[&part] == coverage
    }
}

/// The reason a parent's record carries for a sub-agent's gap in `part`, or `None` when the
/// sub-agent's record is complete there. One place, because the checks read it back.
pub(crate) fn carried(run: &RunRecord, part: Part) -> Option<String> {
    if run.coverage.get(&part) == Some(&Coverage::Complete) {
        return None;
    }
    let fallback = match part {
        Part::Usage => "its usage is incomplete.",
        _ => "its list of tool calls is incomplete.",
    };
    let reason = run
        .coverage_reasons
        .get(&part)
        .and_then(|r| r.first())
        .map_or(fallback, String::as_str);
    let name = run.agent_id.as_deref().unwrap_or(&run.session_id);
    Some(format!("Sub-agent {name}: {reason}"))
}

/// Token counts of one turn as the journal holds them.
struct JournalUsage {
    agent: Tokens,
    /// Calls for other purposes, such as compacting the conversation.
    other: Tokens,
    /// The agent's model calls that were sent and reported no usage.
    unreported: u64,
}

/// Counts the agent's model calls (`model_request`, one per call sent) and adds up the usage
/// each call reported (`model_usage`). A `model_usage` entry with a purpose, such as
/// compaction, belongs to another kind of call and has no `model_request` of its own. The
/// rules for cached and reasoning tokens are the engine's (`provider::Usage::reported`).
fn journal_usage(entries: &[Entry]) -> JournalUsage {
    let mut agent = Tokens::default();
    let mut other = Tokens::default();
    let mut requests = 0u64;
    let mut reported = 0u64;
    let add = |bucket: &mut Tokens, data: &Value| {
        let n = |key: &str| data[key].as_u64();
        let (input, output) = (n("input_tokens"), n("output_tokens"));
        let plus = |current: Option<u64>, more: Option<u64>| match more {
            None => current,
            Some(more) => Some(current.unwrap_or(0).saturating_add(more)),
        };
        bucket.input = plus(bucket.input, input);
        bucket.output = plus(bucket.output, output);
        let cache_read = n("cache_read_input_tokens").filter(|c| input.is_some_and(|i| *c <= i));
        bucket.cache_read = plus(bucket.cache_read, cache_read);
        let reasoning = n("reasoning_output_tokens").filter(|r| output.is_some_and(|o| *r <= o));
        bucket.reasoning = plus(bucket.reasoning, reasoning);
    };
    for entry in entries {
        match entry.kind.as_str() {
            "model_request" => requests += 1,
            "model_usage" => match entry.data["purpose"].as_str() {
                None | Some("main") => {
                    reported += 1;
                    add(&mut agent, &entry.data);
                }
                Some(_) => {
                    other.calls += 1;
                    add(&mut other, &entry.data);
                }
            },
            _ => {}
        }
    }
    // A journal written before `model_request` was kept has usage entries only.
    agent.calls = requests.max(reported);
    JournalUsage {
        agent,
        other,
        unreported: requests.saturating_sub(reported),
    }
}

/// Build the record of one turn. Never fails: what is missing is labelled as missing, never
/// reported as "nothing happened".
pub fn build(turn: TurnData, policy: Policy) -> RunRecord {
    let guardrails = guardrail_evidence(&turn.entries);
    use Coverage::{Partial, Unavailable};
    let mut labels = Labels::new();

    // 1. Recorded steps: span IDs and durations, and the calls to tools the engine runs
    // itself, which are not in the journal. A call that waits (for a sub-agent, say) has two
    // spans with one fingerprint: keep the last for its outcome, the first for its place.
    let trace = turn.steps.as_deref().unwrap_or(&[]);
    let mut spans: BTreeMap<&str, &Step> = BTreeMap::new();
    let mut span_at: BTreeMap<&str, usize> = BTreeMap::new();
    let mut last_at: BTreeMap<&str, usize> = BTreeMap::new();
    for (index, step) in trace.iter().enumerate() {
        if step.operation != "tool.execute" {
            continue;
        }
        if let Some(hash) = step.action_hash.as_deref() {
            spans.insert(hash, step);
            span_at.entry(hash).or_insert(index);
            last_at.insert(hash, index);
        }
    }

    // 2. Steps. One per call ID, in the order the calls first appear in the journal.
    let mut steps: Vec<RunStep> = vec![];
    let mut blocked = 0;
    for entry in &turn.entries {
        if entry.kind != "tool_started" && entry.kind != "tool_finished" {
            continue;
        }
        let Some(call_id) = text(&entry.data["call_id"]) else {
            continue;
        };
        let at = match steps
            .iter()
            .position(|s| s.call_id.as_deref() == Some(&call_id))
        {
            Some(at) => at,
            None => {
                let span = spans.get(action_hash(&call_id).as_str()).copied();
                steps.push(RunStep {
                    id: format!("tool:{call_id}"),
                    call_id: Some(call_id),
                    tool: text(&entry.data["name"]),
                    qualified_tool: None,
                    arguments: None,
                    result: None,
                    output: None,
                    outcome: span.map_or(Outcome::Unknown, |s| span_outcome(&s.outcome)),
                    code: None,
                    executed: span.map(|_| true),
                    span_id: span.map(|s| s.span_id.clone()),
                    duration_ms: span.and_then(millis),
                    entry_id: Some(entry.id),
                });
                steps.len() - 1
            }
        };
        let step = &mut steps[at];
        if entry.kind == "tool_started" {
            step.qualified_tool = text(&entry.data["remote_tool"]).or(step.qualified_tool.take());
            if policy.tool_arguments && !entry.data["arguments"].is_null() {
                step.arguments = Some(redact(&entry.data["arguments"]));
            }
        } else {
            step.outcome = classify(Some(&entry.data));
            step.code = (step.outcome == Outcome::NotRun)
                .then(|| label(&entry.data["result"]["code"]))
                .flatten();
            step.executed = match step.outcome {
                Outcome::Denied | Outcome::NotRun => Some(false),
                Outcome::Unknown => None,
                _ => entry.data["executed"].as_bool().or(Some(true)),
            };
            let withheld = entry.data["outputBlocked"] == true
                || entry.data["result"]["outputBlocked"] == true;
            if withheld {
                blocked += 1;
            } else if policy.tool_results && !entry.data["result"].is_null() {
                let result = redact(&entry.data["result"]);
                step.output = Some(output(&result));
                step.result = Some(result);
            }
        }
    }
    // A call that was denied or stopped has no start entry. Its arguments and its registered
    // name are in the approval entry of the same call.
    for entry in &turn.entries {
        if entry.kind != "interaction_required" && entry.kind != "interaction_resolved" {
            continue;
        }
        let call = &entry.data["call"];
        let Some(step) = call["call_id"]
            .as_str()
            .and_then(|id| steps.iter_mut().find(|s| s.call_id.as_deref() == Some(id)))
        else {
            continue;
        };
        if step.qualified_tool.is_none() {
            step.qualified_tool = text(&entry.data["remote_tool"]);
        }
        if step.arguments.is_none() && policy.tool_arguments {
            // The model's own text: an object when it parses, otherwise kept as written.
            step.arguments = match &call["arguments"] {
                Value::String(raw) => Some(redact(
                    &serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!(raw)),
                )),
                Value::Null => None,
                other => Some(redact(other)),
            };
        }
    }
    if turn.entries_truncated {
        for part in [
            Part::Messages,
            Part::ToolCalls,
            Part::ToolContent,
            Part::Approvals,
        ] {
            labels.lower(part, Partial, "Reading of the journal stopped before the end of the turn; later entries are missing.");
        }
    }
    let in_journal: BTreeSet<String> = steps
        .iter()
        .filter_map(|s| s.call_id.as_deref().map(action_hash))
        .collect();
    let extra: Vec<(&str, &Step)> = spans
        .iter()
        .filter(|(hash, _)| !in_journal.contains(**hash))
        .map(|(hash, step)| (*hash, *step))
        .collect();
    if !extra.is_empty() {
        let mut at = 0usize;
        let mut placed: Vec<(usize, usize, RunStep)> = vec![];
        for (n, step) in steps.drain(..).enumerate() {
            if let Some(hash) = step.call_id.as_deref().map(action_hash) {
                at = span_at.get(hash.as_str()).copied().unwrap_or(at);
            }
            placed.push((at, n + 1, step));
        }
        // The engine closes a call that parks the turn (`wait_agent`, `team_wait_agent`) as
        // "waiting". Such a call ran. It also came back when the turn went on after it,
        // which shows as a later model call or tool call.
        let went_on = |hash: &str| {
            trace[last_at[hash] + 1..]
                .iter()
                .any(|s| s.operation == "tool.execute" || s.operation.starts_with("model."))
        };
        for (hash, span) in &extra {
            placed.push((
                span_at[hash],
                0,
                RunStep {
                    id: format!("span:{}", span.span_id),
                    call_id: None,
                    tool: span.tool.clone(),
                    qualified_tool: None,
                    arguments: None,
                    result: None,
                    output: None,
                    outcome: if span.outcome == "waiting" && went_on(hash) {
                        Outcome::Ok
                    } else {
                        span_outcome(&span.outcome)
                    },
                    code: None,
                    executed: Some(true),
                    span_id: Some(span.span_id.clone()),
                    duration_ms: millis(span),
                    entry_id: None,
                },
            ));
        }
        placed.sort_by_key(|(at, n, _)| (*at, *n));
        steps = placed.into_iter().map(|(_, _, step)| step).collect();
        let names: BTreeSet<&str> = extra
            .iter()
            .map(|(_, span)| span.tool.as_deref().unwrap_or("unnamed"))
            .collect();
        labels.lower(Part::ToolContent, Partial, format!(
            "{} call(s) to tools the engine runs itself ({}) are known from the recorded steps only, without arguments or results.",
            extra.len(), names.into_iter().collect::<Vec<_>>().join(", ")));
    }
    // The journal has no entry for a tool the engine runs itself, such as create_sub_agent.
    // Without recorded steps such a call is invisible; say so when sub-agents prove one happened.
    let sub_agents_seen =
        !turn.sub_runs.records.is_empty() || !turn.sub_runs.without_turn.is_empty();
    if turn.steps.is_none() && sub_agents_seen {
        labels.lower(Part::ToolCalls, Partial, "This run started sub-agents, but recording is off, so the calls that started them (tools the engine runs itself) are not listed.");
    } else if turn.steps_truncated {
        labels.lower(Part::ToolCalls, Partial, "Reading of the recorded steps stopped before the end; durations and calls to tools the engine runs itself may be missing.");
    }
    let no_outcome = steps
        .iter()
        .filter(|s| s.outcome == Outcome::Unknown)
        .count();
    if no_outcome > 0 {
        labels.lower(
            Part::ToolCalls,
            Partial,
            format!(
                "{no_outcome} call(s) have no known outcome: the tool may or may not have run."
            ),
        );
    }
    if !policy.tool_arguments && !policy.tool_results {
        labels.lower(
            Part::ToolContent,
            Unavailable,
            "Tool arguments and tool results may not be included (policy).",
        );
    } else {
        if !policy.tool_arguments {
            labels.lower(
                Part::ToolContent,
                Partial,
                "Tool arguments may not be included (policy).",
            );
        } else {
            let not_run = steps
                .iter()
                .filter(|s| {
                    s.entry_id.is_some()
                        && s.arguments.is_none()
                        && matches!(s.outcome, Outcome::Denied | Outcome::NotRun)
                })
                .count();
            if not_run > 0 {
                labels.lower(
                    Part::ToolContent,
                    Partial,
                    format!("{not_run} call(s) that did not run have no recorded arguments."),
                );
            }
        }
        if !policy.tool_results {
            labels.lower(
                Part::ToolContent,
                Partial,
                "Tool results may not be included (policy).",
            );
        } else if blocked > 0 {
            labels.lower(
                Part::ToolContent,
                Partial,
                format!(
                    "{blocked} tool result(s) were blocked by a safety check and are withheld."
                ),
            );
        }
    }

    // 3. How the turn ended.
    let mut status: Option<String> = None;
    let mut ended = false;
    let mut unknown_outcomes = 0u64;
    let mut limit: Option<Limit> = None;
    let mut error: Option<String> = None;
    let mut provider_error: Option<Value> = None;
    for entry in &turn.entries {
        if entry.kind == "turn_budget_exceeded" {
            limit = Some(Limit {
                reached: true,
                reason: text(&entry.data["reason"]),
            });
        }
        if !entry.kind.starts_with("turn_") {
            continue;
        }
        status = text(&entry.data["status"]).or(status);
        unknown_outcomes += entry.data["outcome_unknown_count"].as_u64().unwrap_or(0);
        if ENDED.contains(&entry.kind.as_str()) {
            ended = true;
            error = text(&entry.data["error"]).or(error);
            if !entry.data["provider_error"].is_null() {
                provider_error = Some(redact(&entry.data["provider_error"]));
            }
            if entry.data["limited"] == true {
                limit = Some(Limit {
                    reached: true,
                    reason: text(&entry.data["stop_reason"]),
                });
            }
        }
    }
    let status = status.or(turn.status.clone());
    if unknown_outcomes > 0 {
        labels.lower(Part::ToolCalls, Partial, format!(
            "After a cancel or a crash recovery, {unknown_outcomes} tool outcome(s) are unknown: the tool may or may not have run."));
    }
    let failed = status.as_deref() == Some("failed");
    let failure = (failed || error.is_some() || provider_error.is_some()).then(|| Failure {
        message: error.as_deref().map(openworker_telemetry::redact),
        provider_error: provider_error.clone(),
    });
    // An engine that journals a call to a tool the agent does not have, before it fails the
    // turn, leaves nothing out: the call that ended the turn is one of the steps.
    let cause_recorded = turn
        .entries
        .iter()
        .any(|e| e.kind == "tool_finished" && e.data["result"]["code"] == "tool_unbound");
    if failed && provider_error.is_none() && !cause_recorded {
        labels.lower(Part::ToolCalls, Partial, format!(
            "The run failed{}. A tool call the model asked for at that moment, such as a call to a tool the agent does not have, is not recorded.",
            error.as_deref().map(|e| format!(" ({})", openworker_telemetry::redact(e))).unwrap_or_default()));
    }
    if ended {
        limit = limit.or(Some(Limit {
            reached: false,
            reason: None,
        }));
    } else {
        for part in [Part::Messages, Part::ToolCalls] {
            labels.lower(
                part,
                Partial,
                "The turn has no recorded end: it may still be running or waiting for an answer.",
            );
        }
        if limit.is_none() {
            labels.lower(
                Part::Limit,
                Unavailable,
                "The turn has no recorded end, so whether a limit stopped it is not known.",
            );
        }
    }

    // 4. Messages.
    let mut replies: Vec<Reply> = vec![];
    if policy.assistant_output {
        for entry in turn
            .entries
            .iter()
            .filter(|e| e.kind == "assistant_message")
        {
            let mut parts = String::new();
            for message in entry.data["messages"].as_array().into_iter().flatten() {
                for part in message["content"].as_array().into_iter().flatten() {
                    // Reasoning and provider-private parts never leave the journal.
                    if part["type"] == "output_text" {
                        parts.push_str(part["text"].as_str().unwrap_or(""));
                    }
                }
            }
            if !parts.is_empty() {
                replies.push(Reply {
                    id: format!("reply:{}", entry.id),
                    entry_id: entry.id,
                    text: openworker_telemetry::redact(&parts),
                });
            }
        }
    }
    let last_tool = steps.iter().filter_map(|s| s.entry_id).max().unwrap_or(0);
    let final_output = replies
        .last()
        .filter(|r| r.entry_id > last_tool)
        .map(|r| r.text.clone());
    let input = match (&turn.input, policy.user_input) {
        (Input::Text(value), true) => Some(openworker_telemetry::redact(value)),
        (Input::Unavailable(reason), true) => {
            labels.lower(Part::Messages, Partial, reason.clone());
            None
        }
        (_, false) => None,
    };
    match (policy.user_input, policy.assistant_output) {
        (false, false) => labels.lower(
            Part::Messages,
            Unavailable,
            "The request and the replies may not be included (policy).",
        ),
        (false, true) => labels.lower(
            Part::Messages,
            Partial,
            "The request text may not be included (policy).",
        ),
        (true, false) => labels.lower(
            Part::Messages,
            Partial,
            "The agent's replies may not be included (policy).",
        ),
        (true, true) => {}
    }

    // 5. Usage and time. Reviewer calls are kept apart: they share the agent's call limit.
    // The agent's tokens come from the journal, which keeps every model call's reported usage
    // in the same write as the turn's state. Recorded steps may be dropped under load and
    // expire after the recording's retention, so they are used only for what the journal
    // does not hold: time, and the reviewer's calls.
    let mut usage = UsageSplit::default();
    let mut wall_ms = None;
    let journal = journal_usage(&turn.entries);
    usage.agent = journal.agent.clone();
    usage.other = journal.other.clone();
    // A call whose reply a guardrail blocked and the engine asked again reports no usage to
    // the journal. Recorded steps count every call. When they hold the agent's calls in full,
    // and at least as many as the journal, they are the better count for this turn.
    let recorded_agent = turn.summary.as_ref().and_then(|summary| {
        let mut tokens = Tokens::default();
        let mut found = false;
        for group in summary
            .models
            .iter()
            .filter(|g| g.purpose.as_deref() == Some("main"))
        {
            let u = group.usage.as_ref()?;
            if u.input.unknown > 0 || u.output.unknown > 0 || u.input.overflow || u.output.overflow
            {
                return None;
            }
            found = true;
            tokens.calls += group.calls;
            let sum = |current: Option<u64>, m: &Measure| match m.total {
                None => current,
                Some(total) => Some(current.unwrap_or(0) + total),
            };
            tokens.input = sum(tokens.input, &u.input);
            tokens.output = sum(tokens.output, &u.output);
            tokens.cache_read = sum(tokens.cache_read, &u.cache_read);
            tokens.reasoning = sum(tokens.reasoning, &u.reasoning);
        }
        let whole = !(summary.coverage.scan_truncated || summary.coverage.group_truncated);
        (found && whole).then_some(tokens)
    });
    let journal_short = match &recorded_agent {
        Some(recorded) if journal.unreported > 0 && recorded.calls >= journal.agent.calls => {
            usage.agent = recorded.clone();
            false
        }
        _ => journal.unreported > 0,
    };
    if journal_short {
        labels.lower(
            Part::Usage,
            Partial,
            format!(
                "{} of the agent's model calls reported no token usage (a call that failed may report none), so the totals are a lower bound.",
                journal.unreported
            ),
        );
    }
    if turn.entries_truncated {
        labels.lower(
            Part::Usage,
            Partial,
            "The journal of this turn was too large to read to the end, so the token totals are a lower bound.",
        );
    }
    match &turn.summary {
        None => {
            // Reviewer decisions name their origin; each one is one reviewer call.
            let reviews = turn
                .approvals
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .filter(|a| a.origin == "reviewer")
                .count() as u64;
            if reviews > 0 {
                usage.reviewer.calls = reviews;
                labels.lower(
                    Part::Usage,
                    Partial,
                    "The reviewer's token counts are kept only by recording, and recording is off.",
                );
            }
        }
        Some(summary) => {
            wall_ms = summary.wall_elapsed_us.map(|us| (us + 500) / 1000);
            let mut unknown = false;
            for group in &summary.models {
                // The agent's calls and compaction are counted from the journal above. The
                // reviewer and any other purpose are known from recorded steps only.
                let bucket = match group.purpose.as_deref() {
                    Some("main") | Some("compaction") => continue,
                    Some("auto_approver") => &mut usage.reviewer,
                    _ => &mut usage.other,
                };
                bucket.calls += group.calls;
                match &group.usage {
                    None => unknown = true,
                    Some(u) => {
                        let sum = |current: Option<u64>, m: &Measure| match m.total {
                            None => current,
                            Some(total) => Some(current.unwrap_or(0) + total),
                        };
                        bucket.input = sum(bucket.input, &u.input);
                        bucket.output = sum(bucket.output, &u.output);
                        bucket.cache_read = sum(bucket.cache_read, &u.cache_read);
                        bucket.reasoning = sum(bucket.reasoning, &u.reasoning);
                        unknown |= u.input.unknown > 0 || u.output.unknown > 0;
                    }
                }
            }
            if unknown {
                labels.lower(
                    Part::Usage,
                    Partial,
                    "Some reviewer or other model calls did not report token usage, so the totals are a lower bound.",
                );
            }
            if summary.coverage.scan_truncated || summary.coverage.group_truncated {
                labels.lower(
                    Part::Usage,
                    Partial,
                    "The recorded steps of this turn were truncated, so the reviewer's and other totals may be a lower bound.",
                );
            }
        }
    }

    // 6. Approval decisions.
    let step_ids: BTreeSet<&str> = steps.iter().map(|s| s.id.as_str()).collect();
    let approvals: Vec<RunApproval> = match &turn.approvals {
        None => {
            labels.lower(
                Part::Approvals,
                Unavailable,
                "Approval decisions were not read from the journal for this record.",
            );
            vec![]
        }
        Some(decisions) => decisions
            .iter()
            .enumerate()
            .map(|(n, decision)| {
                let step = format!("tool:{}", decision.call_id);
                RunApproval {
                    id: format!("approval:{}", n + 1),
                    step_id: step_ids.contains(step.as_str()).then_some(step),
                    decision: Approval {
                        reason: decision.reason.as_deref().map(openworker_telemetry::redact),
                        ..decision.clone()
                    },
                }
            })
            .collect(),
    };

    // 7. Sub-agents.
    let used: BTreeSet<&str> = steps
        .iter()
        .filter_map(|s| s.tool.as_deref())
        .filter(|tool| SUB_AGENT_TOOLS.contains(tool))
        .collect();
    let used_list = used.iter().copied().collect::<Vec<_>>().join(", ");
    for name in &turn.sub_runs.without_turn {
        labels.lower(
            Part::SubAgents,
            Partial,
            format!("Sub-agent {name} was started, but no turn of it is recorded."),
        );
    }
    if !turn.sub_runs.listed {
        if !used.is_empty() {
            labels.lower(
                Part::SubAgents,
                Unavailable,
                format!(
                "This run used sub-agents ({used_list}), but the store could not list their runs."),
            );
        } else if !labels.is(Part::ToolCalls, Coverage::Complete) {
            labels.lower(Part::SubAgents, Partial, "Whether this run started sub-agents is not known, because its list of tool calls is incomplete.");
        }
    } else if used.contains("send_message") {
        labels.lower(Part::SubAgents, Partial, "A sub-agent was sent more work (send_message). The store lists only the first turn of each sub-agent, so later turns may be missing.");
    }
    for run in &turn.sub_runs.records {
        for part in [Part::ToolCalls, Part::Usage] {
            if let Some(reason) = carried(run, part) {
                labels.lower(Part::SubAgents, Partial, reason);
            }
        }
    }

    let mut record = RunRecord {
        schema_version: SCHEMA_VERSION,
        digest: String::new(),
        session_id: turn.session_id,
        turn_id: turn.turn_id,
        agent_id: turn.agent_id,
        status,
        limit,
        failure,
        input,
        replies,
        final_output,
        steps,
        guardrails,
        sub_runs: turn.sub_runs.records,
        approvals,
        usage,
        wall_ms,
        config: turn.config,
        coverage: labels.coverage,
        coverage_reasons: labels.reasons,
        labels: BTreeMap::new(),
        from_turn_id: None,
        stopped_by: None,
    };
    record.digest = digest(&record);
    record
}

#[cfg(test)]
#[path = "run_record_tests.rs"]
mod tests;
