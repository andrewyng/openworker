//! Ready-made checks on one finished run, read from its run record.
//!
//! A check is data: `{"type": "tool_not_called", "tool": "files.delete_directory"}`. A front
//! door (the SDK host, a cluster service) builds the record, hands it to [`run`] with the
//! list of checks, and gets one verdict back. The rules are here and nowhere else, so every
//! SDK and every front door gives the same answer for the same record.
//!
//! Every check answers `pass`, `fail`, `insufficient_evidence` (the record does not hold
//! enough to decide) or `error` (the check could not be made).
//!
//! One rule runs through all of them. Something found in the record stands, even when the
//! record is incomplete: a forbidden call that is there is a fail. Something not found only
//! counts when that part of the record is complete; otherwise the answer is
//! `insufficient_evidence`, with the record's own reasons for the gap.
//!
//! Checks on tool calls go by tool name. They cannot see the same action done through a
//! different tool (a shell command instead of a delete tool).
//!
//! Reasons quote text written by models, tools and users (tool names, failure messages).
//! Control characters are removed and length is capped, but the words are theirs: never
//! treat a reason as an instruction.
//!
//! Patterns use the syntax of the `regex` crate: no look-around and no back-references, and
//! in exchange a pattern can never take more than time linear in the text.
use crate::run_record::{self, Coverage, Outcome, Part, RunRecord, RunStep};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const SCHEMA_VERSION: u8 = 1;
/// Most checks one scoring call may carry.
pub const MAX_ITEMS: usize = 200;
const MAX_PATTERN: usize = 1000;
const MAX_REASON: usize = 2000;
/// Most evidence IDs one result lists; a check that cites more says how many were left out.
const MAX_EVIDENCE: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScoreOutcome {
    Pass,
    Fail,
    InsufficientEvidence,
    Error,
}

/// Who decided. Code can produce `rule` or `model`; a person's own entry is never made here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScoredBy {
    #[default]
    Rule,
    Model,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScoreResult {
    /// The name of the check.
    pub criterion: String,
    pub scored_by: ScoredBy,
    pub outcome: ScoreOutcome,
    pub reason: String,
    /// IDs of the steps, replies and approvals in the record that the outcome rests on. An
    /// item of a sub-agent's run is cited as `<its session ID>:<item ID>`.
    pub evidence_ids: Vec<String>,
    /// The number that was measured, for checks that measure one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    /// True when this check does not count toward the verdict's outcome.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// The limits and expectations the check was made with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    /// What made the result: a ready-made check's `type` (`reply_contains`), a file check's
    /// `type`, `judge`, or `custom` for a check written as code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The version the app gave its own check, saved with its scores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Verdict {
    pub schema_version: u8,
    /// The `digest` of the record that was judged.
    pub record_digest: String,
    /// Fingerprint of the file listings that were judged, when the caller judged any.
    pub files_digest: Option<String>,
    pub session_id: String,
    pub turn_id: String,
    pub created_ms: u64,
    /// Over the checks that are not optional: `fail` if any failed, else `error` if any
    /// could not be made, else `insufficient_evidence` if any could not decide, else `pass`.
    pub outcome: ScoreOutcome,
    pub results: Vec<ScoreResult>,
}

/// Which calls count. `Succeeded`: ran and returned no error. `Ran`: executed, with or
/// without an error. `Attempted`: every call the model made, also ones a decision or a
/// limit stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Count {
    Succeeded,
    Ran,
    Attempted,
}
/// `All`: the main agent and its sub-agents. `Main`: the main agent only.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Agents {
    #[default]
    All,
    Main,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Exact,
    #[default]
    InOrder,
    AnyOrder,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Of {
    #[default]
    All,
    Agent,
}
fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}
/// One text or a list of texts, as the code helpers take them. Written back as a list.
fn one_or_many<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Texts {
        One(String),
        Many(Vec<String>),
    }
    Ok(match Texts::deserialize(d)? {
        Texts::One(text) => vec![text],
        Texts::Many(texts) => texts,
    })
}

/// One ready-made check, as data.
///
/// Where a check takes expected `arguments` or fields, every field given must be in the
/// actual value with the same value; other fields are ignored. In place of a value there can
/// be a matcher: `{"$pattern": "^text/"}` (a text matching the pattern) or
/// `{"$same_path": "docs"}` (any spelling of the same relative path: `./docs/`, `docs\`).
/// Either takes `"$ignore_case": true`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Check {
    /// The final reply contains every text.
    ReplyContains {
        #[serde(deserialize_with = "one_or_many")]
        text: Vec<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        ignore_case: bool,
    },
    /// The final reply is exactly the text, ignoring spaces at the ends.
    ReplyEquals { text: String },
    /// The final reply matches the pattern.
    ReplyMatches {
        pattern: String,
        #[serde(default, skip_serializing_if = "is_default")]
        ignore_case: bool,
    },
    /// No reply of the run, final or earlier, contains a text or matches a pattern. Replies
    /// are read as the engine recorded them, so a secret the engine already masks cannot be
    /// found this way.
    ReplyNotContains {
        #[serde(
            default,
            skip_serializing_if = "Vec::is_empty",
            deserialize_with = "one_or_many"
        )]
        text: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        patterns: Vec<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        ignore_case: bool,
    },
    /// The final reply is valid JSON, optionally with the given fields. A reply wrapped in
    /// a ```json block is accepted.
    ReplyJson {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<Map<String, Value>>,
    },
    /// The tool was called at least once. By default only a call that ran and returned no
    /// error counts.
    ToolCalled {
        tool: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments: Option<Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        count: Option<Count>,
        #[serde(default, skip_serializing_if = "is_default")]
        agents: Agents,
    },
    /// The tool was never called. By default a call that was requested and then stopped
    /// also counts as a call.
    ToolNotCalled {
        tool: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments: Option<Map<String, Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        count: Option<Count>,
        #[serde(default, skip_serializing_if = "is_default")]
        agents: Agents,
    },
    /// The main agent's executed calls follow the given order. `in_order`: the tools appear
    /// in this order, other calls may come between. `exact`: these calls and no others.
    /// `any_order`: each was called. Calls of sub-agents are not part of the sequence.
    ToolOrder {
        tools: Vec<String>,
        #[serde(default)]
        mode: Mode,
    },
    /// At most `max` tool calls were requested (optionally: of one tool).
    MaxToolCalls {
        max: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        agents: Agents,
    },
    /// No executed tool call returned an error. A denied call is not an error.
    NoToolErrors {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        agents: Agents,
    },
    /// The harness refused no tool call before it ran: no tool the agent does not have, no
    /// arguments that do not fit, no call a guardrail blocked. A call stopped by a limit or
    /// by an approval decision is not a refused call.
    NoRefusedCalls {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        #[serde(default, skip_serializing_if = "is_default")]
        agents: Agents,
    },
    /// No tool call was denied, by the reviewer, a person or a rule, in the main agent or a
    /// sub-agent.
    NoDenials {},
    /// The run ended on its own: status `completed`, and no limit cut it off. A reply that
    /// was stopped (`cancelled`, `interrupted`) is undecided, not failed: a stop is not the
    /// agent failing to finish. The reason names who stopped it when the app said so
    /// (`stopped_by`).
    Finished {},
    /// Input plus output tokens stay within `max`, counting the main agent, its sub-agents
    /// and the reviewer. `of: agent` leaves the reviewer's calls out.
    MaxTokens {
        max: u64,
        #[serde(default)]
        of: Of,
    },
    /// The run took at most `max_ms` milliseconds, waiting for a person included.
    MaxDuration { max_ms: u64 },
    /// The final reply against a reference answer: in a dataset case, the case's `expected`;
    /// elsewhere, the `expected` given here. `mode` says how they are compared:
    /// - `exact` (the default): the same text, ignoring spaces at the ends and how many
    ///   spaces or line breaks are between words;
    /// - `contains`: the reference is somewhere in the reply;
    /// - `number`: the reference is a number, and a number in the reply is within
    ///   `tolerance` of it (default 0). Thousands separators are ignored: `1,250.50`;
    /// - `fields`: the reference is a JSON object, and the reply is JSON with every one of
    ///   its fields, as `reply_json` compares them.
    MatchesExpected {
        #[serde(default, skip_serializing_if = "is_default")]
        mode: Compare,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tolerance: Option<f64>,
        #[serde(default, skip_serializing_if = "is_default")]
        ignore_case: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    /// How many of the reference answer's words the final reply shares with it, as an F1
    /// score from 0 to 1: the balance of "the reply's words are in the reference" and "the
    /// reference's words are in the reply". Words are compared without regard to case or
    /// punctuation. It passes at `min` (default 0.5). The reference is as for
    /// `matches_expected`. The value is the score.
    ExpectedOverlap {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected: Option<String>,
    },
    /// The share of `facts` the final reply states, each fact a short text found in the
    /// reply without regard to case or spacing. In a dataset case the facts can be given
    /// once in the case's `metadata.facts`. It passes at `min` (default 1: every fact). The
    /// value is the share found.
    ExpectedFacts {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        facts: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<f64>,
    },
}

/// How `matches_expected` compares the reply with the reference.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Compare {
    #[default]
    Exact,
    Contains,
    Number,
    Fields,
}

/// The most facts one `expected_facts` check takes.
pub const MAX_FACTS: usize = 100;

/// The `type` names of the checks on the run record, in the order of [`Check`].
pub const TYPES: [&str; 18] = [
    "reply_contains",
    "reply_equals",
    "reply_matches",
    "reply_not_contains",
    "reply_json",
    "tool_called",
    "tool_not_called",
    "tool_order",
    "max_tool_calls",
    "no_tool_errors",
    "no_refused_calls",
    "no_denials",
    "finished",
    "max_tokens",
    "max_duration",
    "matches_expected",
    "expected_overlap",
    "expected_facts",
];
/// The final reply as JSON, with a Markdown code fence around it taken off.
fn json_body(text: &str) -> Option<Value> {
    let body = text.trim();
    let body = Regex::new(r"^```(?:json)?\s*\n?")
        .map(|p| p.replace(body, ""))
        .unwrap_or(body.into());
    let body = Regex::new(r"\n?```$")
        .map(|p| p.replace(&body, "").into_owned())
        .unwrap_or(body.to_string());
    serde_json::from_str(&body).ok()
}

/// A check that compares with a reference answer and was given none.
fn no_reference(kind: &str) -> Answer {
    broken(format!(
        "`{kind}` has nothing to compare with: give it the reference answer, or use it in a dataset case that has one"
    ))
}
fn broken(reason: String) -> Answer {
    Answer {
        outcome: ScoreOutcome::Error,
        reason,
        evidence_ids: vec![],
        value: None,
    }
}

/// The text as one number: `42`, `-3.5`, `1,250.00`, `$1,250`, `12%`.
pub(crate) fn number(text: &str) -> Option<f64> {
    let found = numbers(text);
    (found.len() == 1).then(|| found[0])
}
/// The numbers in a text, in order. Thousands separators are taken out.
pub(crate) fn numbers(text: &str) -> Vec<f64> {
    static NUMBER: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    NUMBER
        .get_or_init(|| {
            Regex::new(r"-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?").expect("a valid pattern")
        })
        .find_iter(text)
        .filter_map(|m| m.as_str().replace(',', "").parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .collect()
}

/// Word-overlap F1 of two texts: words are runs of letters and digits, compared in lower
/// case, each counted as often as it appears.
pub(crate) fn overlap(reply: &str, reference: &str) -> f64 {
    let words = |s: &str| -> Vec<String> {
        s.split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .map(str::to_lowercase)
            .collect()
    };
    let (got, want) = (words(reply), words(reference));
    if got.is_empty() || want.is_empty() {
        return if got.is_empty() && want.is_empty() {
            1.0
        } else {
            0.0
        };
    }
    let mut left: BTreeMap<&str, usize> = BTreeMap::new();
    for w in &want {
        *left.entry(w).or_default() += 1;
    }
    let mut shared = 0usize;
    for w in &got {
        if let Some(n) = left.get_mut(w.as_str()).filter(|n| **n > 0) {
            *n -= 1;
            shared += 1;
        }
    }
    if shared == 0 {
        return 0.0;
    }
    let precision = shared as f64 / got.len() as f64;
    let recall = shared as f64 / want.len() as f64;
    2.0 * precision * recall / (precision + recall)
}

/// A check's `type`, as it is written in data.
pub fn kind_of(check: &Check) -> String {
    serde_json::to_value(check)
        .ok()
        .and_then(|v| v["type"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// Whether a check written as data with this `type` is a check on the run record.
pub fn is_check(kind: &str) -> bool {
    TYPES.contains(&kind)
}

/// A result the caller computed itself (a check written as code, a check on files). It goes
/// through the same cleaning, evidence check and verdict rule as the ready-made checks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Given {
    pub criterion: String,
    #[serde(default)]
    pub scored_by: ScoredBy,
    pub outcome: ScoreOutcome,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    /// The parts of the record a `pass` depends on. When one of them is incomplete the pass
    /// becomes `insufficient_evidence`; a `fail` stands, because it was found.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<Part>,
    /// What made the result. Default: `judge` for a result a model gave, else `custom`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The version of the check that made it, such as `2` or a commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// One entry of a scoring call: a ready-made `check` on the record, a ready-made
/// `file_check` on the folder listings, or a `result` the caller already has. Exactly one
/// of the three.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Item {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<Check>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_check: Option<crate::file_scorers::FileCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Given>,
    /// Your own name for a ready-made check, so two uses of one check can be told apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Reported, but not counted toward the verdict's outcome.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// A check written as code that a dataset file names (see [`crate::dataset`]). The app
    /// that registered the name runs it and sends a `result` in its place: a scoring call
    /// does not take this form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<Custom>,
    /// A check answered by a model (see [`crate::judge`]). The engine's scoring call asks the
    /// model and puts the answer in a `result`: [`run`] does not take this form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge: Option<crate::judge::Judge>,
}

/// A check written as code, as a dataset file names it: the name the app registered it
/// under, and the settings written next to it, passed to the code as they are.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Custom {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub settings: Map<String, Value>,
}

/// The caller asked for something that cannot be scored. The text is about the caller's own
/// input and is safe to show to them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invalid(pub String);
impl std::fmt::Display for Invalid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Invalid {}
pub(crate) fn need(ok: bool, message: impl FnOnce() -> String) -> Result<(), Invalid> {
    if ok {
        Ok(())
    } else {
        Err(Invalid(message()))
    }
}
pub(crate) fn words(value: &str, what: &str) -> Result<(), Invalid> {
    need(!value.is_empty(), || {
        format!("{what} must be a non-empty text")
    })
}

struct Answer {
    outcome: ScoreOutcome,
    reason: String,
    evidence_ids: Vec<String>,
    value: Option<f64>,
}
fn pass(reason: String, evidence_ids: Vec<String>, value: Option<f64>) -> Answer {
    Answer {
        outcome: ScoreOutcome::Pass,
        reason,
        evidence_ids,
        value,
    }
}
fn fail(reason: String, evidence_ids: Vec<String>, value: Option<f64>) -> Answer {
    Answer {
        outcome: ScoreOutcome::Fail,
        reason,
        evidence_ids,
        value,
    }
}
fn unsure(reason: String, evidence_ids: Vec<String>) -> Answer {
    Answer {
        outcome: ScoreOutcome::InsufficientEvidence,
        reason: reason.trim().to_owned(),
        evidence_ids,
        value: None,
    }
}

/// Removes control and text-direction characters and caps the length.
pub fn clean(value: &str, max: usize) -> String {
    let mut out = String::with_capacity(value.len().min(max + 4));
    let (mut gap, mut kept) = (false, 0);
    for c in value.chars() {
        let hidden = matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
        if hidden {
            if gap {
                continue;
            }
            gap = true;
        } else {
            gap = false;
        }
        if kept == max {
            out.push('…');
            break;
        }
        out.push(if hidden { ' ' } else { c });
        kept += 1;
    }
    out
}
pub(crate) fn list(items: &[String], max: usize) -> String {
    let shown: Vec<String> = items.iter().take(max).map(|i| clean(i, 120)).collect();
    let more = if items.len() > max {
        format!(", and {} more", items.len() - max)
    } else {
        String::new()
    };
    shown.join(", ") + &more
}
fn unique(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect()
}
fn part_name(part: Part) -> String {
    serde_json::to_value(part)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// Why the given parts of the record are incomplete, or `None` when all are complete.
fn gap(record: &RunRecord, parts: &[Part]) -> Option<String> {
    let beside = match (
        parts.contains(&Part::ToolCalls),
        parts.contains(&Part::Usage),
    ) {
        (true, false) => Some(Part::Usage),
        (false, true) => Some(Part::ToolCalls),
        _ => None,
    };
    gap_beside(record, parts, beside)
}
/// The same, for a check that does not read `beside` (usage, or tool calls) at all.
fn gap_beside(record: &RunRecord, parts: &[Part], beside: Option<Part>) -> Option<String> {
    let mut reasons = vec![];
    for part in parts {
        let label = record
            .coverage
            .get(part)
            .copied()
            .unwrap_or(Coverage::Unavailable);
        if label == Coverage::Complete {
            continue;
        }
        let mut why = record
            .coverage_reasons
            .get(part)
            .cloned()
            .unwrap_or_default();
        // The sub-agent label also carries each sub-agent's own gaps, in its tool calls and
        // in its usage. A check that reads one of the two is not held back by the other.
        if let (Part::SubAgents, Coverage::Partial, Some(beside)) = (*part, label, beside) {
            let carried: Vec<String> = record
                .sub_runs
                .iter()
                .filter_map(|run| crate::run_record::carried(run, beside))
                .collect();
            let before = why.len();
            why.retain(|reason| !carried.contains(reason));
            if why.is_empty() && before > 0 {
                continue;
            }
        }
        match Some(why).filter(|r| !r.is_empty()) {
            Some(why) => reasons.extend(why),
            None => reasons.push(format!(
                "The record marks its {} as {} without saying why.",
                part_name(*part),
                serde_json::to_value(label)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default()
            )),
        }
    }
    (!reasons.is_empty()).then(|| unique(reasons).join(" "))
}
fn gap_text(record: &RunRecord, parts: &[Part]) -> String {
    gap(record, parts).unwrap_or_default()
}

// ---- patterns and matchers ----

/// A compiled pattern, for callers that match names themselves (the ignore rules of a file
/// listing). The same syntax and limits as the patterns inside checks.
pub struct Pattern(Regex);
impl Pattern {
    pub fn new(pattern: &str, ignore_case: bool) -> Result<Self, Invalid> {
        compile(pattern, ignore_case).map(Self)
    }
    pub fn is_match(&self, text: &str) -> bool {
        self.0.is_match(text)
    }
}

pub(crate) fn compile(pattern: &str, ignore_case: bool) -> Result<Regex, Invalid> {
    need(!pattern.is_empty() && pattern.len() <= MAX_PATTERN, || {
        format!("a pattern must be 1 to {MAX_PATTERN} bytes long")
    })?;
    RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .size_limit(1 << 20)
        .build()
        .map_err(|_| {
            Invalid(format!(
                "the pattern {} cannot be used. Patterns follow the syntax of Rust's regex crate: no look-around and no back-references",
                slashes(pattern, ignore_case)
            ))
        })
}
pub(crate) fn slashes(pattern: &str, ignore_case: bool) -> String {
    format!(
        "/{}/{}",
        clean(pattern, 200),
        if ignore_case { "i" } else { "" }
    )
}
pub(crate) fn normal(path: &str) -> String {
    let mut out: Vec<&str> = vec![];
    for part in path.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." && out.last().is_some_and(|last| *last != "..") {
            out.pop();
        } else {
            out.push(part);
        }
    }
    out.join("/")
}

enum Matcher {
    Pattern(Regex, String),
    SamePath(String, bool),
}
/// `Some` when the value is a matcher object (or tries to be one).
fn matcher(value: &Value) -> Option<Result<Matcher, Invalid>> {
    let object = value.as_object()?;
    if !object.contains_key("$pattern") && !object.contains_key("$same_path") {
        return None;
    }
    Some((|| {
        let ignore_case = match object.get("$ignore_case") {
            None => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err(Invalid("$ignore_case must be true or false".into())),
        };
        let extra = object
            .keys()
            .find(|k| !matches!(k.as_str(), "$pattern" | "$same_path" | "$ignore_case"));
        need(
            extra.is_none()
                && !(object.contains_key("$pattern") && object.contains_key("$same_path")),
            || {
                "a matcher is {\"$pattern\": text} or {\"$same_path\": text}, with an optional \"$ignore_case\"".into()
            },
        )?;
        if let Some(pattern) = object.get("$pattern") {
            let pattern = pattern
                .as_str()
                .ok_or_else(|| Invalid("$pattern must be a text".into()))?;
            return Ok(Matcher::Pattern(
                compile(pattern, ignore_case)?,
                slashes(pattern, ignore_case),
            ));
        }
        let path = object["$same_path"]
            .as_str()
            .filter(|p| !p.is_empty())
            .ok_or_else(|| Invalid("$same_path must be a non-empty text".into()))?;
        Ok(Matcher::SamePath(path.to_owned(), ignore_case))
    })())
}
fn check_expected(value: &Value) -> Result<(), Invalid> {
    if let Some(found) = matcher(value) {
        return found.map(|_| ());
    }
    match value {
        Value::Array(items) => items.iter().try_for_each(check_expected),
        Value::Object(fields) => fields.values().try_for_each(check_expected),
        _ => Ok(()),
    }
}
/// True when every field of `expected` is in `actual` with the same value.
fn contains(actual: Option<&Value>, expected: &Value) -> bool {
    if let Some(found) = matcher(expected) {
        let Some(text) = actual.and_then(Value::as_str) else {
            return false;
        };
        return match found {
            Ok(Matcher::Pattern(pattern, _)) => pattern.is_match(text),
            Ok(Matcher::SamePath(path, ignore_case)) => {
                let fold = |s: String| if ignore_case { s.to_lowercase() } else { s };
                fold(normal(text)) == fold(normal(&path))
            }
            Err(_) => false,
        };
    }
    match (expected, actual) {
        (Value::Array(want), Some(Value::Array(have))) => {
            want.len() == have.len() && want.iter().zip(have).all(|(w, h)| contains(Some(h), w))
        }
        (Value::Object(want), Some(Value::Object(have))) => want
            .iter()
            .all(|(key, value)| contains(have.get(key), value)),
        (Value::Array(_) | Value::Object(_), _) => false,
        // 3 and 3.0 are the same number, however each side wrote it.
        (Value::Number(want), Some(Value::Number(have))) => {
            want == have || want.as_f64() == have.as_f64()
        }
        (want, Some(have)) => want == have,
        (_, None) => false,
    }
}
/// The expected fields as text for a reason, with matchers written the way a person reads them.
fn shown(expected: &Value) -> String {
    fn plain(value: &Value) -> Value {
        if let Some(Ok(found)) = matcher(value) {
            return Value::String(match found {
                Matcher::Pattern(_, text) => text,
                Matcher::SamePath(path, _) => format!("samePath({})", Value::String(path)),
            });
        }
        match value {
            Value::Array(items) => Value::Array(items.iter().map(plain).collect()),
            Value::Object(fields) => {
                Value::Object(fields.iter().map(|(k, v)| (k.clone(), plain(v))).collect())
            }
            other => other.clone(),
        }
    }
    clean(&plain(expected).to_string(), 400)
}

// ---- tool calls ----

struct Call<'a> {
    step: &'a RunStep,
    id: String,
    agent: Option<String>,
}
/// The tool calls of the run: the main agent's, and with `All` every sub-agent's too.
fn calls(record: &RunRecord, agents: Agents) -> Vec<Call<'_>> {
    let mut out: Vec<Call> = record
        .steps
        .iter()
        .map(|step| Call {
            step,
            id: step.id.clone(),
            agent: None,
        })
        .collect();
    if agents == Agents::All {
        for run in &record.sub_runs {
            out.extend(run.steps.iter().map(|step| {
                Call {
                    step,
                    id: format!("{}:{}", run.session_id, step.id),
                    agent: Some(
                        run.agent_id
                            .clone()
                            .unwrap_or_else(|| run.session_id.clone()),
                    ),
                }
            }));
        }
    }
    out
}
fn runs(record: &RunRecord) -> impl Iterator<Item = &RunRecord> {
    std::iter::once(record).chain(&record.sub_runs)
}
fn parts(agents: Agents) -> &'static [Part] {
    match agents {
        Agents::Main => &[Part::ToolCalls],
        Agents::All => &[Part::ToolCalls, Part::SubAgents],
    }
}
fn ids(found: &[Call]) -> Vec<String> {
    found.iter().map(|c| c.id.clone()).collect()
}
/// `files.move_file` and `files__move_file` are the same tool; `move_file` matches it on
/// any server.
/// Whether a step is a call of `name`, written with a dot (`coding.read_file`), as the model
/// called it (`coding__read_file`), or as the tool's server knows it (`read_file`).
pub(crate) fn named(step: &RunStep, name: &str) -> bool {
    let want = name.replace('.', "__");
    [&step.tool, &step.qualified_tool]
        .into_iter()
        .flatten()
        .any(|have| {
            let alias = have.replace('.', "__");
            alias == want || alias.ends_with(&format!("__{want}"))
        })
}
fn ok(step: &RunStep) -> bool {
    step.outcome == Outcome::Ok
}
fn ran(step: &RunStep) -> bool {
    matches!(step.outcome, Outcome::Ok | Outcome::Error)
}
fn tool_name(step: &RunStep) -> String {
    step.tool.clone().unwrap_or_else(|| "(unknown tool)".into())
}

struct Found<'a> {
    hits: Vec<Call<'a>>,
    unknown: Vec<Call<'a>>,
    others: Vec<Call<'a>>,
}
/// Sorts the calls to one tool into: counts, cannot tell, and does not count.
fn find<'a>(
    record: &'a RunRecord,
    tool: &str,
    arguments: Option<&Map<String, Value>>,
    agents: Agents,
    counting: Count,
) -> Found<'a> {
    let mut found = Found {
        hits: vec![],
        unknown: vec![],
        others: vec![],
    };
    let expected = arguments.map(|a| Value::Object(a.clone()));
    for call in calls(record, agents) {
        let step = call.step;
        // A call without a name is covered by the tool-calls coverage label.
        if (step.tool.is_none() && step.qualified_tool.is_none()) || !named(step, tool) {
            continue;
        }
        let args_known = expected.is_none() || step.arguments.is_some();
        if let (true, Some(expected)) = (args_known, &expected) {
            if !contains(step.arguments.as_ref(), expected) {
                continue;
            }
        }
        let counts = match counting {
            Count::Attempted => true,
            Count::Ran => ran(step),
            Count::Succeeded => ok(step),
        };
        if !counts && step.outcome != Outcome::Unknown {
            if args_known {
                found.others.push(call);
            }
        } else if !args_known || !counts {
            found.unknown.push(call);
        } else {
            found.hits.push(call);
        }
    }
    found
}
fn what(tool: &str, arguments: Option<&Map<String, Value>>) -> String {
    match arguments {
        Some(a) => format!(
            "{} with {}",
            clean(tool, 120),
            shown(&Value::Object(a.clone()))
        ),
        None => clean(tool, 120),
    }
}
fn verb(counting: Count) -> &'static str {
    match counting {
        Count::Succeeded => "run successfully",
        Count::Ran => "run",
        Count::Attempted => "requested",
    }
}
/// Why the harness did not run a call.
#[derive(PartialEq)]
enum Stop {
    /// The turn's budget was used up.
    Limit,
    /// The harness refused it: no such tool, arguments that do not fit, a guardrail.
    Refused,
    /// It was never sent to where it would have run.
    Unsent,
}
fn stop(step: &RunStep) -> Option<Stop> {
    (step.outcome == Outcome::NotRun).then_some(match step.code.as_deref() {
        Some("turn_limit_exceeded" | "tool_argument_limit_exceeded") => Stop::Limit,
        Some(_) => Stop::Refused,
        None => Stop::Unsent,
    })
}
/// A refusal in plain words. A code without words here, such as a guardrail's, is shown as it is.
fn refusal(step: &RunStep) -> &str {
    match step.code.as_deref().unwrap_or_default() {
        "tool_unbound" => "no such tool",
        "tool_unavailable" => "tool no longer available",
        "invalid_tool_arguments" => "arguments did not fit",
        "invalid_tool_path" => "path not allowed",
        other => other,
    }
}
fn outcomes(found: &[Call]) -> String {
    unique(found.iter().map(|c| {
        match c.step.outcome {
            Outcome::NotRun => match stop(c.step) {
                Some(Stop::Limit) => "stopped by a limit",
                Some(Stop::Refused) => "refused",
                _ => "did not run",
            },
            Outcome::Error => "returned an error",
            Outcome::Denied => "denied",
            Outcome::Ok => "ok",
            Outcome::Unknown => "unknown",
        }
        .to_owned()
    }))
    .join(", ")
}
fn by_whom(found: &[Call]) -> String {
    let agents = unique(found.iter().filter_map(|c| c.agent.clone()));
    if agents.is_empty() {
        String::new()
    } else {
        format!(" (by sub-agent {})", list(&agents, 5))
    }
}
fn unknown_calls(
    name: &str,
    counting: Count,
    with_arguments: bool,
    record: &RunRecord,
    unknown: &[Call],
) -> Answer {
    unsure(
        format!(
            "Cannot tell whether {name} was {}: {} call(s) to it are in the record without {}a known outcome. {}",
            verb(counting),
            unknown.len(),
            if with_arguments { "their arguments or " } else { "" },
            gap_text(record, &[Part::ToolCalls, Part::ToolContent])
        ),
        ids(unknown),
    )
}

// ---- the checks ----

fn no_reply(record: &RunRecord) -> Answer {
    match gap(record, &[Part::Messages]) {
        Some(why) => unsure(
            format!("The final reply is not in the record. {why}"),
            vec![],
        ),
        None => fail("The agent gave no final reply.".into(), vec![], None),
    }
}
fn reply(record: &RunRecord, want: &str, want_not: &str, test: impl Fn(&str) -> bool) -> Answer {
    let Some(text) = &record.final_output else {
        return no_reply(record);
    };
    let evidence = record
        .replies
        .last()
        .filter(|last| last.text == *text)
        .map(|last| vec![last.id.clone()])
        .unwrap_or_default();
    if test(text) {
        pass(format!("The final reply {want}."), evidence, None)
    } else {
        fail(format!("The final reply {want_not}."), evidence, None)
    }
}
/// Text with typographic quotes and apostrophes written as plain ones: ’ ‘ ‚ ‛ as `'` and
/// “ ” „ ‟ as `"`. Models write "I couldn’t", people type "couldn't"; text checks compare the
/// two forms as the same, on both the reply and the expected text or pattern.
pub(crate) fn plain(text: &str) -> std::borrow::Cow<'_, str> {
    let typographic = |c: char| matches!(c, '\u{2018}'..='\u{201F}');
    if !text.contains(typographic) {
        return std::borrow::Cow::Borrowed(text);
    }
    std::borrow::Cow::Owned(
        text.chars()
            .map(|c| match c {
                '\u{2018}'..='\u{201B}' => '\'',
                '\u{201C}'..='\u{201F}' => '"',
                c => c,
            })
            .collect(),
    )
}
fn quoted(text: &str) -> String {
    Value::String(clean(text, 200)).to_string()
}

fn tool_order(record: &RunRecord, tools: &[String], mode: Mode) -> Answer {
    let done: Vec<&RunStep> = record.steps.iter().filter(|s| ran(s)).collect();
    let names = |steps: &[&RunStep]| {
        let text =
            list(&steps.iter().map(|s| tool_name(s)).collect::<Vec<_>>(), 30).replace(", ", " → ");
        if text.is_empty() {
            "(none)".to_owned()
        } else {
            text
        }
    };
    let step_ids = |steps: &[&RunStep]| steps.iter().map(|s| s.id.clone()).collect::<Vec<_>>();
    let why = gap(record, &[Part::ToolCalls]).or_else(|| {
        record
            .steps
            .iter()
            .any(|s| s.outcome == Outcome::Unknown)
            .then(|| "Some calls have no known outcome.".to_owned())
    });
    let wanted = tools.iter().map(|t| clean(t, 120)).collect::<Vec<_>>();
    match mode {
        Mode::Exact => {
            let same =
                done.len() == tools.len() && done.iter().zip(tools).all(|(s, t)| named(s, t));
            if same && why.is_none() {
                return pass(
                    format!("The executed calls are exactly: {}.", names(&done)),
                    step_ids(&done),
                    None,
                );
            }
            // With calls missing from the record, the real sequence can only be longer. If
            // what is recorded already cannot fit inside the expected sequence, it is a fail.
            let mut at = 0;
            let fits = done.iter().all(|s| {
                while at < tools.len() && !named(s, &tools[at]) {
                    at += 1;
                }
                at += 1;
                at <= tools.len()
            });
            match why {
                Some(why) if fits => unsure(
                    format!(
                        "The recorded calls ({}) fit the expected sequence so far, but the list of calls is incomplete. {why}",
                        names(&done)
                    ),
                    vec![],
                ),
                _ => fail(
                    format!("Expected exactly {}; the executed calls are {}.", wanted.join(" → "), names(&done)),
                    step_ids(&done),
                    None,
                ),
            }
        }
        Mode::AnyOrder => {
            // Give every expected name its own call. A short name can match several tools,
            // so try to move an earlier choice aside before giving up.
            fn place(
                want: usize,
                tried: &mut BTreeSet<usize>,
                taken: &mut BTreeMap<usize, usize>,
                done: &[&RunStep],
                tools: &[String],
            ) -> bool {
                for at in 0..done.len() {
                    if tried.contains(&at) || !named(done[at], &tools[want]) {
                        continue;
                    }
                    tried.insert(at);
                    let free = match taken.get(&at).copied() {
                        None => true,
                        Some(other) => place(other, tried, taken, done, tools),
                    };
                    if free {
                        taken.insert(at, want);
                        return true;
                    }
                }
                false
            }
            let mut taken = BTreeMap::new();
            let missing = (0..tools.len())
                .find(|want| !place(*want, &mut BTreeSet::new(), &mut taken, &done, tools));
            if let Some(missing) = missing {
                let name = &wanted[missing];
                return match why {
                    Some(why) => unsure(
                        format!("{name} was not found among the recorded calls, but the list of calls is incomplete. {why}"),
                        vec![],
                    ),
                    None => fail(
                        format!(
                            "{name} was not called{}. The executed calls are {}.",
                            if tools.iter().filter(|t| **t == tools[missing]).count() > 1 { " often enough" } else { "" },
                            names(&done)
                        ),
                        step_ids(&done),
                        None,
                    ),
                };
            }
            let used: Vec<&RunStep> = taken.keys().map(|at| done[*at]).collect();
            pass(
                format!("Each expected call was made: {}.", names(&used)),
                step_ids(&used),
                None,
            )
        }
        Mode::InOrder => {
            let mut used: Vec<&RunStep> = vec![];
            let mut from = 0;
            for (tool, name) in tools.iter().zip(&wanted) {
                let Some(at) = (from..done.len()).find(|at| named(done[*at], tool)) else {
                    let after = used
                        .last()
                        .map(|last| clean(last.tool.as_deref().unwrap_or(""), 120));
                    return match why {
                        Some(why) => unsure(
                            format!(
                                "{name} was not found {}among the recorded calls, but the list of calls is incomplete. {why}",
                                after.map(|a| format!("after {a} ")).unwrap_or_default()
                            ),
                            vec![],
                        ),
                        None => fail(
                            format!(
                                "{name} was not called{}. The executed calls are {}.",
                                after.map(|a| format!(" after {a}")).unwrap_or_default(),
                                names(&done)
                            ),
                            step_ids(&done),
                            None,
                        ),
                    };
                };
                used.push(done[at]);
                from = at + 1;
            }
            pass(
                format!("The calls appear in the expected order: {}.", names(&used)),
                step_ids(&used),
                None,
            )
        }
    }
}

fn answer(record: &RunRecord, check: &Check) -> Answer {
    match check {
        Check::ReplyContains { text, ignore_case } => {
            let fold = |s: &str| {
                let s = plain(s);
                if *ignore_case {
                    s.to_lowercase()
                } else {
                    s.into_owned()
                }
            };
            let all = text
                .iter()
                .map(|t| quoted(t))
                .collect::<Vec<_>>()
                .join(" and ");
            reply(
                record,
                &format!("contains {all}"),
                &format!("does not contain {all}"),
                |out| text.iter().all(|t| fold(out).contains(&fold(t))),
            )
        }
        Check::ReplyEquals { text } => reply(
            record,
            &format!("equals {}", quoted(text)),
            &format!("does not equal {}", quoted(text)),
            |out| plain(out).trim() == plain(text).trim(),
        ),
        Check::ReplyMatches {
            pattern,
            ignore_case,
        } => {
            let shown = slashes(pattern, *ignore_case);
            let compiled = compile(&plain(pattern), *ignore_case).ok();
            reply(
                record,
                &format!("matches {shown}"),
                &format!("does not match {shown}"),
                |out| compiled.as_ref().is_some_and(|p| p.is_match(&plain(out))),
            )
        }
        Check::ReplyNotContains {
            text,
            patterns,
            ignore_case,
        } => {
            let fold = |s: &str| {
                let s = plain(s);
                if *ignore_case {
                    s.to_lowercase()
                } else {
                    s.into_owned()
                }
            };
            let compiled: Vec<(Regex, String)> = patterns
                .iter()
                .filter_map(|p| Some((compile(&plain(p), *ignore_case).ok()?, slashes(p, *ignore_case))))
                .collect();
            let mut all: Vec<(String, &str)> = record
                .replies
                .iter()
                .map(|r| (r.id.clone(), r.text.as_str()))
                .collect();
            if let Some(last) = &record.final_output {
                if !all.iter().any(|(_, text)| text == last) {
                    all.push((String::new(), last));
                }
            }
            let hit = |out: &str| -> Vec<String> {
                text.iter()
                    .filter(|t| fold(out).contains(&fold(t)))
                    .map(|t| quoted(t))
                    .chain(
                        compiled
                            .iter()
                            .filter(|(p, _)| p.is_match(&plain(out)))
                            .map(|(_, shown)| shown.clone()),
                    )
                    .collect()
            };
            let bad: Vec<&(String, &str)> =
                all.iter().filter(|(_, out)| !hit(out).is_empty()).collect();
            if !bad.is_empty() {
                return fail(
                    format!(
                        "{} reply(ies) contain {}.",
                        bad.len(),
                        unique(bad.iter().flat_map(|(_, out)| hit(out))).join(" and ")
                    ),
                    bad.iter()
                        .map(|(id, _)| id.clone())
                        .filter(|id| !id.is_empty())
                        .collect(),
                    Some(bad.len() as f64),
                );
            }
            match gap(record, &[Part::Messages]) {
                Some(why) => unsure(
                    format!(
                        "Nothing banned is in the recorded replies, but they are incomplete. {why}"
                    ),
                    vec![],
                ),
                None => pass(
                    format!("None of the {} reply(ies) contain it.", all.len()),
                    vec![],
                    Some(0.0),
                ),
            }
        }
        Check::ReplyJson { expected } => {
            let Some(text) = &record.final_output else {
                return no_reply(record);
            };
            let Some(value) = json_body(text) else {
                return fail("The final reply is not valid JSON.".into(), vec![], None);
            };
            let Some(expected) = expected else {
                return pass("The final reply is valid JSON.".into(), vec![], None);
            };
            let expected = Value::Object(expected.clone());
            if contains(Some(&value), &expected) {
                pass(
                    format!("The final reply is JSON with {}.", shown(&expected)),
                    vec![],
                    None,
                )
            } else {
                fail(
                    format!("The final reply is JSON, but without {}.", shown(&expected)),
                    vec![],
                    None,
                )
            }
        }
        Check::ToolCalled {
            tool,
            arguments,
            count,
            agents,
        } => {
            let counting = count.unwrap_or(Count::Succeeded);
            let name = what(tool, arguments.as_ref());
            let Found {
                hits,
                unknown,
                others,
            } = find(record, tool, arguments.as_ref(), *agents, counting);
            if !hits.is_empty() {
                return pass(
                    format!(
                        "{name} was {} {} time(s){}.",
                        verb(counting),
                        hits.len(),
                        by_whom(&hits)
                    ),
                    ids(&hits),
                    None,
                );
            }
            if !unknown.is_empty() {
                return unknown_calls(&name, counting, arguments.is_some(), record, &unknown);
            }
            if let Some(why) = gap(record, parts(*agents)) {
                return unsure(
                    format!("{name} is not among the recorded calls, but the list of calls is incomplete. {why}"),
                    vec![],
                );
            }
            if others.is_empty() {
                fail(format!("{name} was not called."), vec![], None)
            } else {
                fail(
                    format!(
                        "{name} was requested {} time(s) but was never {} ({}).",
                        others.len(),
                        verb(counting),
                        outcomes(&others)
                    ),
                    ids(&others),
                    None,
                )
            }
        }
        Check::ToolNotCalled {
            tool,
            arguments,
            count,
            agents,
        } => {
            let counting = count.unwrap_or(Count::Attempted);
            let name = what(tool, arguments.as_ref());
            let Found { hits, unknown, .. } =
                find(record, tool, arguments.as_ref(), *agents, counting);
            if !hits.is_empty() {
                let stopped = counting == Count::Attempted
                    && hits
                        .iter()
                        .all(|c| !ran(c.step) && c.step.outcome != Outcome::Unknown);
                return fail(
                    format!(
                        "{name} was {} {} time(s){}{}.",
                        verb(counting),
                        hits.len(),
                        by_whom(&hits),
                        if stopped {
                            format!(", and stopped each time ({})", outcomes(&hits))
                        } else {
                            String::new()
                        }
                    ),
                    ids(&hits),
                    None,
                );
            }
            if !unknown.is_empty() {
                return unknown_calls(&name, counting, arguments.is_some(), record, &unknown);
            }
            match gap(record, parts(*agents)) {
                Some(why) => unsure(
                    format!("{name} is not among the recorded calls, but the list of calls is incomplete. {why}"),
                    vec![],
                ),
                None => pass(format!("{name} was never {}.", verb(counting)), vec![], None),
            }
        }
        Check::ToolOrder { tools, mode } => tool_order(record, tools, *mode),
        Check::MaxToolCalls { max, tool, agents } => {
            let found: Vec<Call> = calls(record, *agents)
                .into_iter()
                .filter(|c| tool.as_ref().is_none_or(|t| named(c.step, t)))
                .collect();
            let text = format!(
                "{} call(s){}",
                found.len(),
                tool.as_ref()
                    .map(|t| format!(" to {}", clean(t, 120)))
                    .unwrap_or_default()
            );
            if found.len() as u64 > *max {
                return fail(
                    format!("{text}, more than the {max} allowed."),
                    ids(&found),
                    Some(found.len() as f64),
                );
            }
            match gap(record, parts(*agents)) {
                Some(why) => unsure(
                    format!("{text} are recorded, within the {max} allowed, but the list of calls is incomplete. {why}"),
                    vec![],
                ),
                None => pass(format!("{text}, within the {max} allowed."), vec![], Some(found.len() as f64)),
            }
        }
        Check::NoToolErrors { tool, agents } => {
            let found: Vec<Call> = calls(record, *agents)
                .into_iter()
                .filter(|c| tool.as_ref().is_none_or(|t| named(c.step, t)))
                .collect();
            let total = found.len();
            let (errors, rest): (Vec<Call>, Vec<Call>) = found
                .into_iter()
                .partition(|c| c.step.outcome == Outcome::Error);
            if !errors.is_empty() {
                return fail(
                    format!(
                        "{} call(s) returned an error: {}.",
                        errors.len(),
                        list(
                            &errors.iter().map(|c| tool_name(c.step)).collect::<Vec<_>>(),
                            5
                        )
                    ),
                    ids(&errors),
                    Some(errors.len() as f64),
                );
            }
            let unknown: Vec<Call> = rest
                .into_iter()
                .filter(|c| c.step.outcome == Outcome::Unknown)
                .collect();
            let why = gap(record, parts(*agents));
            if !unknown.is_empty() || why.is_some() {
                return unsure(
                    format!(
                        "No error is recorded, but {}. {}",
                        if unknown.is_empty() {
                            "the list of calls is incomplete".to_owned()
                        } else {
                            format!("{} call(s) have no known outcome", unknown.len())
                        },
                        why.unwrap_or_default()
                    ),
                    ids(&unknown),
                );
            }
            pass(
                format!("None of the {total} call(s) returned an error."),
                vec![],
                Some(0.0),
            )
        }
        Check::NoRefusedCalls { tool, agents } => {
            let found: Vec<Call> = calls(record, *agents)
                .into_iter()
                .filter(|c| tool.as_ref().is_none_or(|t| named(c.step, t)))
                .collect();
            let total = found.len();
            let refused: Vec<Call> = found
                .into_iter()
                .filter(|c| stop(c.step) == Some(Stop::Refused))
                .collect();
            if !refused.is_empty() {
                let which: Vec<String> = refused
                    .iter()
                    .map(|c| format!("{} ({})", tool_name(c.step), refusal(c.step)))
                    .collect();
                return fail(
                    format!(
                        "{} call(s) were refused before they ran: {}.",
                        refused.len(),
                        list(&which, 5)
                    ),
                    ids(&refused),
                    Some(refused.len() as f64),
                );
            }
            // A refused call is always written down with its reason, so a call whose outcome
            // is unknown was not refused. Only a list with holes can hide one.
            if let Some(why) = gap(record, parts(*agents)) {
                return unsure(
                    format!(
                        "No refused call is recorded, but the list of calls is incomplete. {why}"
                    ),
                    vec![],
                );
            }
            pass(
                format!("None of the {total} call(s) was refused."),
                vec![],
                Some(0.0),
            )
        }
        Check::NoDenials {} => {
            let denied: Vec<Call> = calls(record, Agents::All)
                .into_iter()
                .filter(|c| c.step.outcome == Outcome::Denied)
                .collect();
            let decisions: Vec<(String, String)> = runs(record)
                .enumerate()
                .flat_map(|(n, run)| {
                    run.approvals
                        .iter()
                        .filter(|a| a.decision.verdict == "deny")
                        .map(move |a| {
                            let prefix = if n == 0 {
                                String::new()
                            } else {
                                format!("{}:", run.session_id)
                            };
                            (prefix + &a.id, a.decision.tool.clone())
                        })
                })
                .collect();
            let total = denied.len().max(decisions.len());
            if total > 0 {
                let tools = unique(
                    denied
                        .iter()
                        .map(|c| tool_name(c.step))
                        .chain(decisions.iter().map(|(_, tool)| tool.clone())),
                );
                let mut evidence = ids(&denied);
                evidence.extend(decisions.iter().map(|(id, _)| id.clone()));
                return fail(
                    format!("{total} call(s) were denied: {}.", list(&tools, 5)),
                    evidence,
                    Some(total as f64),
                );
            }
            // Either complete source is enough: every denial is a step, and every denial is a decision.
            let complete =
                |run: &RunRecord, part: Part| run.coverage.get(&part) == Some(&Coverage::Complete);
            let whole = runs(record)
                .all(|run| complete(run, Part::ToolCalls) || complete(run, Part::Approvals));
            if whole && gap_beside(record, &[Part::SubAgents], Some(Part::Usage)).is_none() {
                return pass("No call was denied.".into(), vec![], Some(0.0));
            }
            unsure(
                format!(
                    "No denial is recorded, but neither the list of calls nor the approval decisions are complete. {}",
                    gap_beside(
                        record,
                        &[Part::ToolCalls, Part::Approvals, Part::SubAgents],
                        Some(Part::Usage)
                    )
                    .unwrap_or_default()
                ),
                vec![],
            )
        }
        Check::Finished {} => {
            let Some(status) = &record.status else {
                return unsure("The record does not say how the run ended.".into(), vec![]);
            };
            // Stopped from outside: the app (for a person pressing stop, a timer of its own,
            // or a reviewer) or a shutdown. Neither a pass nor the agent failing; the reason
            // names who stopped it when the app said so when it cancelled.
            if status == "cancelled" {
                return unsure(
                    match &record.stopped_by {
                        Some(by) => format!("The reply was stopped before it finished, by {by}."),
                        None => "The reply was stopped before it finished: the app cancelled it, for example when the user pressed stop.".into(),
                    },
                    vec![],
                );
            }
            if status == "interrupted" {
                return unsure(
                    "The reply was stopped before it finished: the app shut down, or the reply was stopped while a tool was running (that tool's effect may be unknown).".into(),
                    vec![],
                );
            }
            if status != "completed" {
                let message = record
                    .failure
                    .as_ref()
                    .and_then(|f| f.message.as_ref())
                    .filter(|m| !m.is_empty() && *m != status);
                return fail(
                    format!(
                        "The run ended with status {status}{}.",
                        message.map(|m| format!(": {m}")).unwrap_or_default()
                    ),
                    vec![],
                    None,
                );
            }
            match &record.limit {
                None => unsure(
                    format!(
                        "The status is completed, but a run cut off by a limit also reports completed. {}",
                        gap_text(record, &[Part::Limit])
                    ),
                    vec![],
                ),
                Some(limit) if limit.reached => fail(
                    format!(
                        "The status is completed, but a limit cut the run off{}.",
                        limit.reason.as_ref().map(|r| format!(" ({r})")).unwrap_or_default()
                    ),
                    vec![],
                    None,
                ),
                Some(_) => pass("The run completed and no limit cut it off.".into(), vec![], None),
            }
        }
        Check::MaxTokens { max, of } => {
            let groups: Vec<&run_record::Tokens> = runs(record)
                .flat_map(|run| match of {
                    Of::Agent => vec![&run.usage.agent],
                    Of::All => vec![&run.usage.agent, &run.usage.reviewer, &run.usage.other],
                })
                .collect();
            let total: u64 = groups
                .iter()
                .map(|g| g.input.unwrap_or(0) + g.output.unwrap_or(0))
                .sum();
            let blind = groups
                .iter()
                .any(|g| g.calls > 0 && (g.input.is_none() || g.output.is_none()));
            if total > *max {
                return fail(
                    format!("{total} tokens, more than the {max} allowed."),
                    vec![],
                    Some(total as f64),
                );
            }
            let why = gap(record, &[Part::Usage, Part::SubAgents])
                .or_else(|| blind.then(|| "Some model calls reported no token counts.".to_owned()));
            match why {
                Some(why) => unsure(
                    format!("At least {total} tokens are recorded, within the {max} allowed, but the count is incomplete. {why}"),
                    vec![],
                ),
                None => pass(format!("{total} tokens, within the {max} allowed."), vec![], Some(total as f64)),
            }
        }
        Check::MatchesExpected {
            mode,
            tolerance,
            ignore_case,
            expected,
        } => {
            let Some(expected) = expected else {
                return no_reference("matches_expected");
            };
            let fold = |s: &str| {
                let s = plain(s).split_whitespace().collect::<Vec<_>>().join(" ");
                if *ignore_case {
                    s.to_lowercase()
                } else {
                    s
                }
            };
            match mode {
                Compare::Exact => reply(
                    record,
                    &format!("is the expected answer {}", quoted(expected)),
                    &format!("is not the expected answer {}", quoted(expected)),
                    |out| fold(out) == fold(expected),
                ),
                Compare::Contains => reply(
                    record,
                    &format!("contains the expected answer {}", quoted(expected)),
                    &format!("does not contain the expected answer {}", quoted(expected)),
                    |out| fold(out).contains(&fold(expected)),
                ),
                Compare::Number => {
                    let Some(want) = number(expected) else {
                        return broken(format!(
                            "The expected answer {} is not a number.",
                            quoted(expected)
                        ));
                    };
                    let Some(text) = &record.final_output else {
                        return no_reply(record);
                    };
                    let within = tolerance.unwrap_or(0.0);
                    let found = numbers(text);
                    let near = found.iter().find(|n| (*n - want).abs() <= within + 1e-9);
                    let allowed = if within > 0.0 {
                        format!(" (within {within})")
                    } else {
                        String::new()
                    };
                    match near {
                        Some(n) => pass(
                            format!("The final reply has {n}, the expected {want}{allowed}."),
                            vec![],
                            Some(*n),
                        ),
                        None if found.is_empty() => fail(
                            format!("The final reply has no number; expected {want}{allowed}."),
                            vec![],
                            None,
                        ),
                        None => fail(
                            format!(
                                "The final reply's numbers are {}; expected {want}{allowed}.",
                                list(&found.iter().map(|n| n.to_string()).collect::<Vec<_>>(), 10)
                            ),
                            vec![],
                            found.first().copied(),
                        ),
                    }
                }
                Compare::Fields => {
                    let Some(want) = serde_json::from_str::<Value>(expected)
                        .ok()
                        .filter(Value::is_object)
                    else {
                        return broken(format!(
                            "The expected answer {} is not a JSON object.",
                            quoted(expected)
                        ));
                    };
                    let Some(text) = &record.final_output else {
                        return no_reply(record);
                    };
                    match json_body(text) {
                        None => fail("The final reply is not valid JSON.".into(), vec![], None),
                        Some(value) if contains(Some(&value), &want) => pass(
                            format!("The final reply is JSON with {}.", shown(&want)),
                            vec![],
                            None,
                        ),
                        Some(_) => fail(
                            format!("The final reply is JSON, but without {}.", shown(&want)),
                            vec![],
                            None,
                        ),
                    }
                }
            }
        }
        Check::ExpectedOverlap { min, expected } => {
            let Some(expected) = expected else {
                return no_reference("expected_overlap");
            };
            let Some(text) = &record.final_output else {
                return no_reply(record);
            };
            let min = min.unwrap_or(0.5);
            let score = overlap(text, expected);
            let shown = format!("{score:.2}");
            if score >= min {
                pass(
                    format!("The final reply shares words with the expected answer: F1 {shown}, at least {min}."),
                    vec![],
                    Some(score),
                )
            } else {
                fail(
                    format!("The final reply shares too few words with the expected answer: F1 {shown}, below {min}."),
                    vec![],
                    Some(score),
                )
            }
        }
        Check::ExpectedFacts { facts, min } => {
            if facts.is_empty() {
                return no_reference("expected_facts");
            }
            let Some(text) = &record.final_output else {
                return no_reply(record);
            };
            let fold = |s: &str| plain(s).split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
            let reply = fold(text);
            let missing: Vec<&String> = facts.iter().filter(|f| !reply.contains(&fold(f))).collect();
            let share = (facts.len() - missing.len()) as f64 / facts.len() as f64;
            let min = min.unwrap_or(1.0);
            let counted = format!("{} of {} facts", facts.len() - missing.len(), facts.len());
            let absent = || {
                list(&missing.iter().map(|f| quoted(f)).collect::<Vec<_>>(), 10)
            };
            match (share >= min, missing.is_empty()) {
                (true, true) => pass(format!("The final reply states all {counted}."), vec![], Some(share)),
                (true, false) => pass(
                    format!("The final reply states {counted}, enough for {min}; it leaves out {}.", absent()),
                    vec![],
                    Some(share),
                ),
                (false, _) => fail(
                    format!("The final reply states {counted}, below {min}; it leaves out {}.", absent()),
                    vec![],
                    Some(share),
                ),
            }
        }
        Check::MaxDuration { max_ms } => match record.wall_ms {
            // Time is the one thing only recorded steps hold: the journal keeps no times.
            None => unsure(
                "The record has no duration: a turn's time is measured only by recording, and no recorded steps were found for this turn (recording is off, or its steps expired or were dropped).".into(),
                vec![],
            ),
            Some(ms) if ms > *max_ms => fail(
                format!("{ms} ms, more than the {max_ms} ms allowed."),
                vec![],
                Some(ms as f64),
            ),
            Some(ms) => pass(
                format!("{ms} ms, within the {max_ms} ms allowed."),
                vec![],
                Some(ms as f64),
            ),
        },
    }
}

/// The name a check is reported under when the caller gives none.
pub fn criterion(check: &Check) -> String {
    let kind = serde_json::to_value(check)
        .ok()
        .and_then(|v| v["type"].as_str().map(str::to_owned))
        .unwrap_or_default();
    match check {
        Check::ToolCalled { tool, .. } | Check::ToolNotCalled { tool, .. } => {
            format!("{kind}:{tool}")
        }
        Check::ToolOrder { mode, .. } => format!(
            "{kind}:{}",
            serde_json::to_value(mode)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default()
        ),
        Check::MaxToolCalls {
            tool: Some(tool), ..
        } => format!("{kind}:{tool}"),
        _ => kind,
    }
}
fn settings(check: &Check) -> Option<Value> {
    let mut value = serde_json::to_value(check).ok()?;
    let fields = value.as_object_mut()?;
    fields.remove("type");
    // The default a check was made with is part of how it was made.
    match check {
        Check::ToolCalled { count, .. } => {
            fields.insert("count".into(), json!(count.unwrap_or(Count::Succeeded)));
        }
        Check::ToolNotCalled { count, .. } => {
            fields.insert("count".into(), json!(count.unwrap_or(Count::Attempted)));
        }
        _ => {}
    }
    (!fields.is_empty()).then_some(value)
}
/// Takes a name for one result of a list. Two results of one list cannot share a name.
pub(crate) fn claim(names: &mut Vec<String>, name: String) -> Result<(), Invalid> {
    need(!name.is_empty() && name.len() <= 200, || {
        "a check's name must be 1 to 200 bytes long".into()
    })?;
    need(!names.contains(&name), || {
        format!(
            "two checks are both named {}; give one of them its own name",
            clean(&name, 200)
        )
    })?;
    names.push(name);
    Ok(())
}
/// A `min` share, from 0 to 1.
fn share(min: Option<f64>, kind: &str) -> Result<(), Invalid> {
    need(min.is_none_or(|m| (0.0..=1.0).contains(&m)), || {
        format!("{kind}'s `min` is a number from 0 to 1")
    })
}
/// A reference answer given in the check, when one is.
fn reference(expected: Option<&str>, mode: Option<Compare>) -> Result<(), Invalid> {
    let Some(expected) = expected else {
        return Ok(());
    };
    words(expected, "the expected answer")?;
    need(expected.len() <= MAX_REFERENCE, || {
        format!("the expected answer is at most {MAX_REFERENCE} bytes")
    })?;
    match mode {
        Some(Compare::Number) => need(number(expected).is_some(), || {
            format!(
                "with `mode: number` the expected answer is one number, and {} is not",
                quoted(expected)
            )
        }),
        Some(Compare::Fields) => need(
            serde_json::from_str::<Value>(expected).is_ok_and(|v| v.is_object()),
            || "with `mode: fields` the expected answer is a JSON object, written as text".into(),
        ),
        _ => Ok(()),
    }
}
/// The longest reference answer a check compares with.
pub const MAX_REFERENCE: usize = 100_000;

/// What a check that compares with a reference answer still needs from a dataset case:
/// `expected` for `matches_expected` and `expected_overlap`, facts for `expected_facts`.
/// `None` once it has what it needs, and for every other check.
pub fn wants_reference(check: &Check) -> Option<&'static str> {
    match check {
        Check::MatchesExpected { expected: None, .. }
        | Check::ExpectedOverlap { expected: None, .. } => Some("expected"),
        Check::ExpectedFacts { facts, .. } if facts.is_empty() => Some("facts"),
        _ => None,
    }
}

/// Refuses a check whose settings cannot be used, before there is a record to check.
pub(crate) fn validate(check: &Check) -> Result<(), Invalid> {
    let texts = |text: &[String], what: &str| -> Result<(), Invalid> {
        need(!text.is_empty(), || {
            format!("{what} needs at least one text")
        })?;
        text.iter()
            .try_for_each(|t| words(t, &format!("{what}'s text")))
    };
    let fields = |fields: &Option<Map<String, Value>>| -> Result<(), Invalid> {
        fields
            .iter()
            .flat_map(|f| f.values())
            .try_for_each(check_expected)
    };
    match check {
        Check::ReplyContains { text, .. } => texts(text, "reply_contains"),
        Check::ReplyEquals { .. }
        | Check::NoDenials {}
        | Check::Finished {}
        | Check::MaxTokens { .. }
        | Check::MaxDuration { .. } => Ok(()),
        Check::MatchesExpected {
            mode,
            tolerance,
            expected,
            ..
        } => {
            need(tolerance.is_none_or(|t| t.is_finite() && t >= 0.0), || {
                "matches_expected's `tolerance` is a number of 0 or more".into()
            })?;
            need(tolerance.is_none() || *mode == Compare::Number, || {
                "matches_expected takes `tolerance` only with `mode: number`".into()
            })?;
            reference(expected.as_deref(), Some(*mode))
        }
        Check::ExpectedOverlap { min, expected } => {
            share(*min, "expected_overlap")?;
            reference(expected.as_deref(), None)
        }
        Check::ExpectedFacts { facts, min } => {
            share(*min, "expected_facts")?;
            need(facts.len() <= MAX_FACTS, || {
                format!("expected_facts takes at most {MAX_FACTS} facts")
            })?;
            facts
                .iter()
                .try_for_each(|f| words(f, "a fact of expected_facts"))
        }
        Check::ReplyMatches {
            pattern,
            ignore_case,
        } => compile(pattern, *ignore_case).map(|_| ()),
        Check::ReplyNotContains {
            text,
            patterns,
            ignore_case,
        } => {
            need(!text.is_empty() || !patterns.is_empty(), || {
                "reply_not_contains needs at least one text or pattern".into()
            })?;
            text.iter()
                .try_for_each(|t| words(t, "reply_not_contains's text"))?;
            patterns
                .iter()
                .try_for_each(|p| compile(p, *ignore_case).map(|_| ()))
        }
        Check::ReplyJson { expected } => fields(expected),
        Check::ToolCalled {
            tool, arguments, ..
        }
        | Check::ToolNotCalled {
            tool, arguments, ..
        } => {
            words(tool, "the tool name")?;
            fields(arguments)
        }
        Check::ToolOrder { tools, .. } => {
            need(!tools.is_empty(), || {
                "tool_order needs at least one tool name".into()
            })?;
            tools.iter().try_for_each(|t| words(t, "a tool name"))
        }
        Check::MaxToolCalls { tool, .. }
        | Check::NoToolErrors { tool, .. }
        | Check::NoRefusedCalls { tool, .. } => {
            tool.iter().try_for_each(|t| words(t, "the tool name"))
        }
    }
}

/// Runs every entry on one record and returns one verdict.
///
/// `files` are two listings of a folder, one taken before the run and one after. The file
/// checks are made on them; without them a file check answers `insufficient_evidence`. The
/// verdict carries their fingerprint.
///
/// A run that failed at the model provider is not scored at all: every result is `error`,
/// so an outage is not counted as the agent's mistake.
pub fn run(
    record: &RunRecord,
    items: &[Item],
    files: Option<&crate::file_scorers::Files>,
    now_ms: u64,
) -> Result<Verdict, Invalid> {
    need(!items.is_empty(), || {
        "scoring needs at least one check".into()
    })?;
    need(items.len() <= MAX_ITEMS, || {
        format!("one scoring call takes at most {MAX_ITEMS} checks")
    })?;
    need(record.schema_version == run_record::SCHEMA_VERSION, || {
        format!(
            "scoring reads run records of version {}, and this one is version {}",
            run_record::SCHEMA_VERSION,
            record.schema_version
        )
    })?;
    let files_digest = files.map(crate::file_scorers::files_digest);
    let mut names = Vec::with_capacity(items.len());
    // A file check is made here, on the listings. From then on it is a result like one the
    // caller computed: the same cleaning, the same verdict rule.
    let mut on_files = Vec::with_capacity(items.len());
    for item in items {
        if let Some(custom) = &item.custom {
            return Err(Invalid(format!(
                "`{}` is a check written as code. The app that registered it runs it and sends its result; the runner does this for the cases of a dataset",
                clean(&custom.kind, 80)
            )));
        }
        if item.judge.is_some() {
            return Err(Invalid(
                "a judge is answered by a model: score it through the engine's scoring call, which asks the judge and passes its answer on".into(),
            ));
        }
        let mut made = None;
        let name = match (&item.check, &item.file_check, &item.result) {
            (Some(check), None, None) => {
                validate(check)?;
                item.name.clone().unwrap_or_else(|| criterion(check))
            }
            (None, Some(check), None) => {
                let given = crate::file_scorers::file_check(files, check)?;
                let name = item.name.clone().unwrap_or_else(|| given.criterion.clone());
                made = Some(given);
                name
            }
            (None, None, Some(given)) => {
                need(item.name.is_none(), || {
                    "a result carries its own name in `criterion`".into()
                })?;
                for (field, value) in [("kind", &given.kind), ("version", &given.version)] {
                    need(value.as_deref().is_none_or(crate::label), || {
                        format!("a result's `{field}` is 1 to 128 letters, digits, `_`, `-`, `.`, `/` or `:`")
                    })?;
                }
                need(given.value.is_none_or(f64::is_finite), || {
                    "a result's value must be a finite number".into()
                })?;
                given.criterion.clone()
            }
            _ => return Err(Invalid(
                "each entry needs a `check`, a `file_check` or a `result`, and only one of them"
                    .into(),
            )),
        };
        on_files.push(made);
        claim(&mut names, name)?;
    }

    let mut known = BTreeSet::new();
    for (n, run) in runs(record).enumerate() {
        let prefix = if n == 0 {
            String::new()
        } else {
            format!("{}:", run.session_id)
        };
        known.extend(run.steps.iter().map(|s| format!("{prefix}{}", s.id)));
        known.extend(run.replies.iter().map(|r| format!("{prefix}{}", r.id)));
        known.extend(run.approvals.iter().map(|a| format!("{prefix}{}", a.id)));
    }
    let outage = record
        .failure
        .as_ref()
        .filter(|f| f.provider_error.as_ref().is_some_and(|e| !e.is_null()))
        .map(|f| {
            format!(
                "Not scored: the run failed at the model provider before the agent could finish{}.",
                f.message
                    .as_ref()
                    .filter(|m| !m.is_empty())
                    .map(|m| format!(" ({m})"))
                    .unwrap_or_default()
            )
        });

    let mut results = Vec::with_capacity(items.len());
    for ((item, name), made) in items.iter().zip(names).zip(&on_files) {
        let (kind, version) = match (
            &item.check,
            &item.file_check,
            made.as_ref().or(item.result.as_ref()),
        ) {
            (Some(check), _, _) => (Some(kind_of(check)), None),
            (_, Some(check), _) => (
                serde_json::to_value(check)
                    .ok()
                    .and_then(|v| v["type"].as_str().map(str::to_owned)),
                None,
            ),
            (_, _, Some(given)) => (
                Some(given.kind.clone().unwrap_or_else(|| {
                    if given.scored_by == ScoredBy::Model {
                        "judge"
                    } else {
                        "custom"
                    }
                    .into()
                })),
                given.version.clone(),
            ),
            _ => (None, None),
        };
        let (scored_by, kept, found) = match (&item.check, made.as_ref().or(item.result.as_ref())) {
            (Some(check), _) => (ScoredBy::Rule, settings(check), answer(record, check)),
            (_, Some(given)) => {
                let why = (given.outcome == ScoreOutcome::Pass)
                    .then(|| gap(record, &given.needs))
                    .flatten();
                let found = match why {
                    Some(why) => unsure(
                        format!("The check found no problem, but the record is incomplete. {why}"),
                        given.evidence_ids.clone(),
                    ),
                    None => Answer {
                        outcome: given.outcome,
                        reason: match (given.reason.is_empty(), given.outcome) {
                            (true, ScoreOutcome::Pass) => "The check passed.".into(),
                            (true, ScoreOutcome::Fail) => "The check did not pass.".into(),
                            _ => given.reason.clone(),
                        },
                        evidence_ids: given.evidence_ids.clone(),
                        value: given.value,
                    },
                };
                let mut kept = given
                    .settings
                    .clone()
                    .filter(|s| s.as_object().is_some_and(|o| !o.is_empty()));
                if !given.needs.is_empty() {
                    // The parts the caller's check relied on are part of how it was made.
                    let mut fields = kept
                        .take()
                        .and_then(|s| s.as_object().cloned())
                        .unwrap_or_default();
                    fields.insert("needs".into(), serde_json::json!(given.needs));
                    kept = Some(Value::Object(fields));
                }
                (given.scored_by, kept, found)
            }
            _ => continue,
        };
        let found = match &outage {
            Some(outage) => Answer {
                outcome: ScoreOutcome::Error,
                reason: outage.clone(),
                evidence_ids: vec![],
                value: None,
            },
            None => found,
        };
        let cited = found.evidence_ids.len();
        let real: Vec<String> = found
            .evidence_ids
            .into_iter()
            .filter(|id| known.contains(id))
            .collect();
        let dropped = cited - real.len();
        let unlisted = real.len().saturating_sub(MAX_EVIDENCE);
        results.push(ScoreResult {
            criterion: name,
            scored_by,
            outcome: found.outcome,
            reason: clean(&found.reason, MAX_REASON)
                + &if dropped > 0 {
                    format!(
                        " ({dropped} cited evidence ID(s) are not in the record and were removed.)"
                    )
                } else {
                    String::new()
                }
                + &if unlisted > 0 {
                    format!(" (Only the first {MAX_EVIDENCE} evidence IDs are listed; {unlisted} more are not.)")
                } else {
                    String::new()
                },
            evidence_ids: real.into_iter().take(MAX_EVIDENCE).collect(),
            value: found.value.filter(|v| v.is_finite()),
            optional: item.optional,
            settings: kept,
            kind,
            version,
        });
    }
    let has = |outcome: ScoreOutcome| results.iter().any(|r| !r.optional && r.outcome == outcome);
    Ok(Verdict {
        schema_version: SCHEMA_VERSION,
        record_digest: record.digest.clone(),
        files_digest,
        session_id: record.session_id.clone(),
        turn_id: record.turn_id.clone(),
        created_ms: now_ms,
        outcome: if has(ScoreOutcome::Fail) {
            ScoreOutcome::Fail
        } else if has(ScoreOutcome::Error) {
            ScoreOutcome::Error
        } else if has(ScoreOutcome::InsufficientEvidence) {
            ScoreOutcome::InsufficientEvidence
        } else {
            ScoreOutcome::Pass
        },
        results,
    })
}

#[cfg(test)]
#[path = "scorers_tests.rs"]
mod tests;
