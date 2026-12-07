//! Deterministic checks over bounded tool execution evidence.
use crate::{evals::Turn, SubmissionError};
use anyhow::{ensure, Result};
use postgres::Transaction;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

const EVENT_LIMIT: usize = 256;
const MAX_SEQUENCE: usize = 20;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExpectedTool {
    pub tool: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub arguments: BTreeMap<String, Value>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "comparison", rename_all = "snake_case", deny_unknown_fields)]
pub enum Check {
    Contains {
        expected: String,
    },
    Equals {
        expected: String,
    },
    ToolCall {
        expected: ExpectedTool,
        #[serde(default, skip_serializing_if = "is_false")]
        before_reply: bool,
    },
    StrictSequence {
        expected: Vec<ExpectedTool>,
    },
}

fn is_false(value: &bool) -> bool {
    !value
}

impl Check {
    pub(crate) fn validates(&self) -> Result<()> {
        match self {
            Self::Contains { expected } | Self::Equals { expected } => ensure!(
                !expected.trim().is_empty()
                    && expected.len() <= 4000
                    && expected == &openworker_runtime::telemetry::redact(expected),
                SubmissionError::InvalidRequest
            ),
            Self::ToolCall { expected, .. } => expected.validate()?,
            Self::StrictSequence { expected } => {
                ensure!(
                    !expected.is_empty() && expected.len() <= MAX_SEQUENCE,
                    SubmissionError::InvalidRequest
                );
                for tool in expected {
                    tool.validate()?;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn is_tool(&self) -> bool {
        matches!(self, Self::ToolCall { .. } | Self::StrictSequence { .. })
    }

    pub(crate) fn text_score(&self, output: Option<&str>) -> Option<bool> {
        match self {
            Self::Contains { expected } => output.map(|value| value.contains(expected)),
            Self::Equals { expected } => output.map(|value| value == expected),
            _ => None,
        }
    }
}

impl ExpectedTool {
    fn validate(&self) -> Result<()> {
        let label = |value: &str| {
            !value.is_empty()
                && value.len() <= 80
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        };
        ensure!(
            label(&self.tool)
                && self.arguments.len() <= 16
                && self.arguments.iter().all(|(name, value)| label(name)
                    && match value {
                        Value::String(s) =>
                            s.len() <= 256
                                && !s.chars().any(char::is_control)
                                && s == &openworker_runtime::telemetry::redact(s),
                        Value::Bool(_) | Value::Number(_) | Value::Null => true,
                        _ => false,
                    }),
            SubmissionError::InvalidRequest
        );
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Assessment {
    pub passed: Option<bool>,
    pub explanation: String,
    pub event_cursor: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_hash: Option<String>,
}

impl Assessment {
    fn new(passed: Option<bool>, explanation: String, event_cursor: Option<i64>) -> Self {
        Self {
            passed,
            explanation,
            event_cursor,
            action_hash: None,
        }
    }
    pub(crate) fn unavailable() -> Self {
        Self::new(
            None,
            "Tool execution evidence was unavailable for scoring.".into(),
            None,
        )
    }
}

#[derive(Default)]
struct Call {
    tool: String,
    arguments: Option<Value>,
    started: bool,
    outcome: Option<Outcome>,
    cursor: i64,
    action_hash: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Completed,
    Failed,
    Denied,
    Unavailable,
}

pub(crate) fn capture(tx: &mut Transaction<'_>, turn: &Turn, check: &Check) -> Result<Assessment> {
    // Only selected argument values reach the comparator. The assessment
    // snapshot retains a verdict and cursor instead of tool payloads.
    let rows = tx.query("SELECT cursor,kind,data->>'name',data->>'call_id',
        CASE WHEN kind='tool_started' AND octet_length(data->>'arguments')<=8192 THEN data->'arguments' END,
        CASE WHEN kind='tool_finished' THEN CASE
            WHEN data->>'executed'='false' OR data->'result'->>'executed'='false' THEN 'denied'
            WHEN data->'result'->>'type'='tool_outcome_unknown' THEN 'unknown'
            WHEN data->>'outputBlocked'='true' OR data->'result'->>'outputBlocked'='true'
                OR data->'result'->>'isError'='true' THEN 'failed'
            WHEN data->'result' IS NULL OR data->'result'='null'::jsonb THEN 'unknown'
            ELSE 'completed' END END
        FROM events WHERE (session_id,turn_id)=($1,$2) AND (
            kind IN ('tool_started','tool_finished','turn_completed')
            OR (kind='assistant_message' AND jsonb_typeof(data->'messages')='array' AND data->'messages'<>'[]'::jsonb)
        ) ORDER BY cursor LIMIT $3", &[&turn.session_id,&turn.turn_id,&((EVENT_LIMIT+1) as i64)])?;
    if rows.len() > EVENT_LIMIT {
        return Ok(Assessment::unavailable());
    }
    let mut calls = Vec::<Call>::new();
    let mut indexes = HashMap::new();
    let mut reply = None;
    let mut terminal = false;
    for row in rows {
        let cursor: i64 = row.get(0);
        let kind: String = row.get(1);
        match kind.as_str() {
            "assistant_message" => reply = Some(cursor),
            "turn_completed" => terminal = true,
            _ => {
                let Some(name) = row.get::<_, Option<String>>(2) else {
                    return Ok(Assessment::unavailable());
                };
                let Some(id) = row.get::<_, Option<String>>(3) else {
                    return Ok(Assessment::unavailable());
                };
                let action_hash = openworker_runtime::bundle::digest(id.as_bytes());
                let index = *indexes.entry(id).or_insert_with(|| {
                    calls.push(Call {
                        tool: name.clone(),
                        cursor,
                        action_hash,
                        ..Default::default()
                    });
                    calls.len() - 1
                });
                let call = &mut calls[index];
                if call.tool != name {
                    return Ok(Assessment::unavailable());
                }
                if kind == "tool_started" {
                    if call.started || call.outcome.is_some() {
                        return Ok(Assessment::unavailable());
                    }
                    call.started = true;
                    call.arguments = row.get(4);
                } else {
                    if call.outcome.is_some() {
                        return Ok(Assessment::unavailable());
                    }
                    call.cursor = cursor;
                    call.outcome = Some(match row.get::<_, Option<String>>(5).as_deref() {
                        Some("completed") => Outcome::Completed,
                        Some("failed") => Outcome::Failed,
                        Some("denied") => Outcome::Denied,
                        _ => Outcome::Unavailable,
                    });
                }
            }
        }
    }
    if !terminal {
        return Ok(Assessment::unavailable());
    }
    Ok(assess(check, &calls, reply))
}

fn arguments_match(expected: &ExpectedTool, call: &Call) -> Option<bool> {
    if expected.arguments.is_empty() {
        return Some(true);
    }
    let arguments = call.arguments.as_ref()?.as_object()?;
    Some(
        expected
            .arguments
            .iter()
            .all(|(key, value)| arguments.get(key) == Some(value)),
    )
}

fn compare(expected: &ExpectedTool, call: &Call, reply: Option<i64>) -> Assessment {
    let cursor = Some(call.cursor);
    let result = |passed, message: &str| {
        let mut result = Assessment::new(passed, message.into(), cursor);
        result.action_hash = Some(call.action_hash.clone());
        result
    };
    if call.tool != expected.tool.replace('.', "__") {
        return result(Some(false), "The tool at this position did not match.");
    }
    match call.outcome {
        Some(Outcome::Completed) => {}
        Some(Outcome::Denied) => {
            return result(
                Some(false),
                "The matching tool call was denied or did not execute.",
            )
        }
        Some(Outcome::Failed) => {
            return result(
                Some(false),
                "The matching tool call failed or its result was blocked.",
            )
        }
        _ => {
            return result(
                None,
                "No reliable outcome was recorded for the matching tool call.",
            )
        }
    }
    match arguments_match(expected, call) {
        Some(true) => {}
        Some(false) => return result(Some(false), "The tool arguments did not match."),
        None => return result(None, "The tool arguments were unavailable for scoring."),
    }
    if reply.is_some_and(|reply| call.cursor >= reply) {
        return result(Some(false), "The matching tool completed after the reply.");
    }
    result(Some(true), "The required tool call completed successfully.")
}

fn assess(check: &Check, calls: &[Call], reply: Option<i64>) -> Assessment {
    match check {
        Check::ToolCall {
            expected,
            before_reply,
        } => {
            if *before_reply && reply.is_none() {
                return Assessment::unavailable();
            }
            let mut failure = None;
            let mut unavailable = None;
            let name = expected.tool.replace('.', "__");
            for call in calls.iter().filter(|call| call.tool == name) {
                let result = compare(expected, call, reply.filter(|_| *before_reply));
                match result.passed {
                    Some(true) => return result,
                    Some(false) => failure = Some(result),
                    None => unavailable = Some(result),
                }
            }
            unavailable.or(failure).unwrap_or_else(|| {
                Assessment::new(
                    Some(false),
                    "The required tool was never called.".into(),
                    None,
                )
            })
        }
        Check::StrictSequence { expected } => {
            if expected.len() != calls.len() {
                return Assessment::new(
                    Some(false),
                    format!(
                        "Expected {} tool calls. Recorded {}.",
                        expected.len(),
                        calls.len()
                    ),
                    None,
                );
            }
            let mut unavailable = None;
            for (index, (expected, call)) in expected.iter().zip(calls).enumerate() {
                let mut result = compare(expected, call, None);
                result.explanation = format!("Step {}. {}", index + 1, result.explanation);
                match result.passed {
                    Some(true) => {}
                    Some(false) => return result,
                    None => unavailable = Some(result),
                }
            }
            unavailable.unwrap_or_else(|| {
                let mut result = Assessment::new(
                    Some(true),
                    "All tools completed in the expected order.".into(),
                    calls.last().map(|call| call.cursor),
                );
                result.action_hash = calls.last().map(|call| call.action_hash.clone());
                result
            })
        }
        _ => Assessment::unavailable(),
    }
}
