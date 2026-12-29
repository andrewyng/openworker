//! Totals over many turns: how many ran, how long they took, the tokens they used, and which
//! failed, per agent, per model and per tool. Built from the working journal only, so it
//! works with recording off and for as long as the journal keeps the turns.
//!
//! Times come from the time the journal saved each entry. Journals written before entries
//! kept a time have turns with no time: they are counted, but have no duration, and a time
//! window leaves them out.

use crate::run_record::{classify, Outcome};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// The journal entry kinds a summary reads.
pub const KINDS: &[&str] = &[
    "model_request",
    "model_usage",
    "tool_started",
    "tool_finished",
];

/// What a turn is, for counting apart: real use, a trial of the eval runner, or a run of an
/// agent-team member started by another agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Real,
    Trial,
    SubRun,
}

/// How a call must have gone for a turn to count as calling a tool.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallOutcome {
    /// The call ran and did not fail.
    #[default]
    Succeeded,
    /// The call ran, failed or not.
    Ran,
    /// The model asked for it, even if it was refused, denied or never ran.
    Attempted,
}

/// The entry kinds [`called`] reads.
pub const CALL_KINDS: &[&str] = &["tool_started", "tool_finished"];

/// Whether a turn's tool entries hold a call of `tool` that went as `outcome` asks. The
/// tool is named with a dot (`shop.refund`) or as the model saw it (`shop__refund`).
pub fn called(entries: &[Entry], tool: &str, outcome: CallOutcome) -> bool {
    let named = |data: &Value| {
        let name = data["name"].as_str().unwrap_or_default();
        name == tool
            || data["remote_tool"].as_str() == Some(tool)
            || name.replacen("__", ".", 1) == tool
            || tool.replacen('.', "__", 1) == name
    };
    let mut started: BTreeMap<&str, bool> = BTreeMap::new();
    for entry in entries {
        let id = entry.data["call_id"].as_str().unwrap_or_default();
        match entry.kind.as_str() {
            "tool_started" => {
                started.insert(id, named(&entry.data));
            }
            "tool_finished" => {
                let is = started.remove(id).unwrap_or(false) || named(&entry.data);
                if !is {
                    continue;
                }
                let went = match classify(Some(&entry.data)) {
                    Outcome::Ok => true,
                    Outcome::Error => outcome != CallOutcome::Succeeded,
                    _ => outcome == CallOutcome::Attempted,
                };
                if went {
                    return true;
                }
            }
            _ => {}
        }
    }
    // A call with a start and no end: asked for, its outcome unknown.
    outcome == CallOutcome::Attempted && started.values().any(|is| *is)
}

/// One entry of a turn, with the time it was saved when the journal kept one.
#[derive(Clone, Debug)]
pub struct Entry {
    pub kind: String,
    pub data: Value,
    pub at_ms: Option<i64>,
}

/// One turn to count.
#[derive(Clone, Debug)]
pub struct Turn {
    pub agent: String,
    pub model: Option<String>,
    pub kind: Kind,
    /// `None` while the turn runs.
    pub status: Option<String>,
    pub started_ms: Option<i64>,
    pub ended_ms: Option<i64>,
    pub entries: Vec<Entry>,
}

/// Token totals. A count stays `None` until a provider reported it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tokens {
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub reasoning: Option<u64>,
}

impl Tokens {
    fn add(&mut self, data: &Value) {
        let plus = |current: Option<u64>, more: Option<u64>| match more {
            None => current,
            Some(more) => Some(current.unwrap_or(0).saturating_add(more)),
        };
        let input = data["input_tokens"].as_u64();
        let output = data["output_tokens"].as_u64();
        self.input = plus(self.input, input);
        self.output = plus(self.output, output);
        let cache = data["cache_read_input_tokens"]
            .as_u64()
            .filter(|c| input.is_some_and(|i| *c <= i));
        self.cache_read = plus(self.cache_read, cache);
        let reasoning = data["reasoning_output_tokens"]
            .as_u64()
            .filter(|r| output.is_some_and(|o| *r <= o));
        self.reasoning = plus(self.reasoning, reasoning);
    }
    fn merge(&mut self, other: &Tokens) {
        let plus = |a: Option<u64>, b: Option<u64>| match (a, b) {
            (None, None) => None,
            (a, b) => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
        };
        self.input = plus(self.input, other.input);
        self.output = plus(self.output, other.output);
        self.cache_read = plus(self.cache_read, other.cache_read);
        self.reasoning = plus(self.reasoning, other.reasoning);
    }
}

/// Durations in milliseconds: how many were measured, and their middle, slow end and longest.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Durations {
    pub measured: u64,
    pub total_ms: u64,
    pub p50_ms: Option<u64>,
    pub p95_ms: Option<u64>,
    pub max_ms: Option<u64>,
}

fn durations(mut all: Vec<u64>) -> Durations {
    all.sort_unstable();
    // Nearest rank: the smallest value with at least p% of values at or below it.
    let rank = |p: u64| -> Option<u64> {
        if all.is_empty() {
            return None;
        }
        let at = ((p * all.len() as u64).div_ceil(100)).max(1) as usize - 1;
        all.get(at).copied()
    };
    Durations {
        measured: all.len() as u64,
        total_ms: all.iter().fold(0u64, |a, b| a.saturating_add(*b)),
        p50_ms: rank(50),
        p95_ms: rank(95),
        max_ms: all.last().copied(),
    }
}

/// Totals for one group of turns: all of them, one agent, or one model.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Totals {
    pub runs: u64,
    /// Turns that have not ended yet.
    pub running: u64,
    /// Ended turns by the status they ended with: completed, failed, cancelled, ...
    pub by_status: BTreeMap<String, u64>,
    /// Ended turns whose status is not `completed`.
    pub not_completed: u64,
    pub duration: Durations,
    /// Model calls made for the agent's own work, and the tokens they used.
    pub model_calls: u64,
    pub tokens: Tokens,
    /// Model calls made for other purposes (compaction, the reviewer, ...), and their tokens.
    pub other_model_calls: u64,
    pub other_tokens: Tokens,
    pub tool_calls: u64,
    pub tool_errors: u64,
    pub tools_denied: u64,
}

/// Totals for one tool.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolTotals {
    pub calls: u64,
    pub errors: u64,
    pub denied: u64,
    /// Not run: the call never reached the tool.
    pub not_run: u64,
    pub duration: Durations,
}

/// The summary of a list of turns.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Summary {
    pub all: Totals,
    /// Turns counted apart from real use; they are not in `all` or in the groups below.
    pub trials: u64,
    pub sub_runs: u64,
    pub agents: BTreeMap<String, Totals>,
    /// By the model the session was set to use. Calls for other purposes count under the
    /// session's model too, in `other_model_calls`.
    pub models: BTreeMap<String, Totals>,
    pub tools: BTreeMap<String, ToolTotals>,
}

/// Count these turns. `with_trials` and `with_sub_runs` add those turns to the totals;
/// without them they are only counted.
pub fn summarize(turns: &[Turn], with_trials: bool, with_sub_runs: bool) -> Summary {
    let mut counting = Counting::new(with_trials, with_sub_runs);
    for turn in turns {
        counting.add(turn);
    }
    counting.finish()
}

/// Counts turns one at a time, so a long window never holds every turn's entries at once.
#[derive(Debug, Default)]
pub struct Counting {
    with_trials: bool,
    with_sub_runs: bool,
    summary: Summary,
    all_times: Vec<u64>,
    agent_times: BTreeMap<String, Vec<u64>>,
    model_times: BTreeMap<String, Vec<u64>>,
    tool_times: BTreeMap<String, Vec<u64>>,
}

impl Counting {
    pub fn new(with_trials: bool, with_sub_runs: bool) -> Self {
        Self {
            with_trials,
            with_sub_runs,
            ..Self::default()
        }
    }

    /// Whether a turn of this kind goes into the totals. One that does not is only counted,
    /// so its entries need not be read.
    pub fn wants(&self, kind: Kind) -> bool {
        match kind {
            Kind::Real => true,
            Kind::Trial => self.with_trials,
            Kind::SubRun => self.with_sub_runs,
        }
    }

    pub fn add(&mut self, turn: &Turn) {
        match turn.kind {
            Kind::Trial => self.summary.trials += 1,
            Kind::SubRun => self.summary.sub_runs += 1,
            Kind::Real => {}
        }
        if !self.wants(turn.kind) {
            return;
        }
        let (one, tools) = count(turn);
        let took = match (turn.started_ms, turn.ended_ms) {
            (Some(start), Some(end)) if turn.status.is_some() && end >= start => {
                Some((end - start) as u64)
            }
            _ => None,
        };
        let model = turn.model.clone().unwrap_or_else(|| "unknown".into());
        let summary = &mut self.summary;
        for (totals, times) in [
            (&mut summary.all, &mut self.all_times),
            (
                summary.agents.entry(turn.agent.clone()).or_default(),
                self.agent_times.entry(turn.agent.clone()).or_default(),
            ),
            (
                summary.models.entry(model.clone()).or_default(),
                self.model_times.entry(model).or_default(),
            ),
        ] {
            add(totals, &one);
            times.extend(took);
        }
        for (name, (tool, times)) in tools {
            let into = summary.tools.entry(name.clone()).or_default();
            into.calls += tool.calls;
            into.errors += tool.errors;
            into.denied += tool.denied;
            into.not_run += tool.not_run;
            self.tool_times.entry(name).or_default().extend(times);
        }
    }

    pub fn finish(mut self) -> Summary {
        let mut summary = self.summary;
        summary.all.duration = durations(std::mem::take(&mut self.all_times));
        for (agent, times) in self.agent_times {
            if let Some(totals) = summary.agents.get_mut(&agent) {
                totals.duration = durations(times);
            }
        }
        for (model, times) in self.model_times {
            if let Some(totals) = summary.models.get_mut(&model) {
                totals.duration = durations(times);
            }
        }
        for (tool, times) in self.tool_times {
            if let Some(totals) = summary.tools.get_mut(&tool) {
                totals.duration = durations(times);
            }
        }
        summary
    }
}

fn add(into: &mut Totals, one: &Totals) {
    into.runs += one.runs;
    into.running += one.running;
    for (status, n) in &one.by_status {
        *into.by_status.entry(status.clone()).or_default() += n;
    }
    into.not_completed += one.not_completed;
    into.model_calls += one.model_calls;
    into.tokens.merge(&one.tokens);
    into.other_model_calls += one.other_model_calls;
    into.other_tokens.merge(&one.other_tokens);
    into.tool_calls += one.tool_calls;
    into.tool_errors += one.tool_errors;
    into.tools_denied += one.tools_denied;
}

type ToolCount = (ToolTotals, Vec<u64>);

/// One turn's totals, and its calls per tool with their durations.
fn count(turn: &Turn) -> (Totals, BTreeMap<String, ToolCount>) {
    let mut one = Totals {
        runs: 1,
        ..Totals::default()
    };
    match &turn.status {
        None => one.running = 1,
        Some(status) => {
            one.by_status.insert(status.clone(), 1);
            if status != "completed" {
                one.not_completed = 1;
            }
        }
    }
    let mut requests = 0u64;
    let mut reported = 0u64;
    // Call ID -> (tool name, start time).
    let mut started: BTreeMap<String, (Option<String>, Option<i64>)> = BTreeMap::new();
    let mut tools: BTreeMap<String, ToolCount> = BTreeMap::new();
    for entry in &turn.entries {
        match entry.kind.as_str() {
            "model_request" => requests += 1,
            "model_usage" => match entry.data["purpose"].as_str() {
                None | Some("main") => {
                    reported += 1;
                    one.tokens.add(&entry.data);
                }
                Some(_) => {
                    one.other_model_calls += 1;
                    one.other_tokens.add(&entry.data);
                }
            },
            "tool_started" => {
                if let Some(id) = entry.data["call_id"].as_str() {
                    started.insert(
                        id.to_owned(),
                        (entry.data["name"].as_str().map(str::to_owned), entry.at_ms),
                    );
                }
            }
            "tool_finished" => {
                let id = entry.data["call_id"].as_str().unwrap_or_default();
                let (name, start) = started.remove(id).unwrap_or((None, None));
                let name = name
                    .or_else(|| entry.data["name"].as_str().map(str::to_owned))
                    .unwrap_or_else(|| "unknown".into());
                let (tool, times) = tools.entry(name).or_default();
                tool.calls += 1;
                one.tool_calls += 1;
                match classify(Some(&entry.data)) {
                    Outcome::Error => {
                        tool.errors += 1;
                        one.tool_errors += 1;
                    }
                    Outcome::Denied => {
                        tool.denied += 1;
                        one.tools_denied += 1;
                    }
                    Outcome::NotRun => tool.not_run += 1,
                    Outcome::Ok | Outcome::Unknown => {}
                }
                if let (Some(start), Some(end)) = (start, entry.at_ms) {
                    if end >= start {
                        times.push((end - start) as u64);
                    }
                }
            }
            _ => {}
        }
    }
    // A journal written before `model_request` was kept has usage entries only.
    one.model_calls = requests.max(reported);
    (one, tools)
}

#[cfg(test)]
#[path = "run_summary_tests.rs"]
mod tests;
