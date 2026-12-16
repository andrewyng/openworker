//! Past turns across sessions, from the working journal: `observability/runs` lists them,
//! newest first, and `observability/run-summary` adds them up over a time window. Both
//! work with recording off.

use super::Host;
use anyhow::{ensure, Result};
use openworker_observability::run_summary::{self, Kind};
use openworker_runtime::store::{RunQuery, RunRow, MAX_RUN_PAGE};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// The most turns one summary reads. A window with more says the summary is not complete.
/// The most helpers' turns a tool filter reads for one turn.
const MAX_HELPERS: usize = 50;
pub(super) const MAX_SUMMARY_TURNS: usize = 5_000;

/// Which turns to list or add up. Every filter narrows; none means every turn.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    #[serde(default)]
    since_ms: Option<i64>,
    #[serde(default)]
    until_ms: Option<i64>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    /// Also the eval runner's trials, and turns of agent-team members another agent
    /// started. Both are left out unless asked for.
    #[serde(default)]
    include_trials: bool,
    #[serde(default)]
    include_sub_runs: bool,
    /// Only turns carrying every one of these labels.
    #[serde(default)]
    labels: BTreeMap<String, String>,
    /// Only turns that called this tool, as `tool_outcome` asks (default: it succeeded).
    #[serde(default)]
    tool_called: Option<String>,
    #[serde(default)]
    tool_outcome: Option<run_summary::CallOutcome>,
    /// Only turns with a saved score of this name that is a fail.
    #[serde(default)]
    failed_check: Option<String>,
    /// Only turns whose request or replies contain this text, without regard to case.
    #[serde(default)]
    contains: Option<String>,
    /// Only the sessions a live rule with this name and `sample` share would cover: the
    /// same draw as live checks, so a past check and a live one cover the same sessions.
    #[serde(default)]
    sample: Option<Sample>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    #[serde(default)]
    since_ms: Option<i64>,
    #[serde(default)]
    until_ms: Option<i64>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    include_trials: bool,
    #[serde(default)]
    include_sub_runs: bool,
    #[serde(default)]
    labels: BTreeMap<String, String>,
    /// Only turns that called this tool, as `tool_outcome` asks (default: it succeeded).
    #[serde(default)]
    tool_called: Option<String>,
    #[serde(default)]
    tool_outcome: Option<run_summary::CallOutcome>,
    /// Only turns with a saved score of this name that is a fail.
    #[serde(default)]
    failed_check: Option<String>,
    /// Only turns whose request or replies contain this text, without regard to case.
    #[serde(default)]
    contains: Option<String>,
    /// Only the sessions a live rule with this name and `sample` share would cover: the
    /// same draw as live checks, so a past check and a live one cover the same sessions.
    #[serde(default)]
    sample: Option<Sample>,
    /// Give each turn the start of its request and of its last reply, so a person can tell
    /// turns apart.
    #[serde(default)]
    preview: bool,
    #[serde(default)]
    before: Option<i64>,
    limit: usize,
}

/// A rule's sample: its name and the share of sessions it covers.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample {
    rule: String,
    share: f64,
}
impl Sample {
    fn keeps(&self, session_id: &str) -> bool {
        let rule = openworker_observability::watch::Rule {
            name: self.rule.clone(),
            sample: Some(self.share),
            ..Default::default()
        };
        openworker_observability::watch::sampled(&rule, session_id)
    }
}

/// How many characters a preview keeps of a request and of a reply.
const PREVIEW_CHARS: usize = 80;

const STATUSES: &[&str] = &[
    "running",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
    "truncated",
    "blocked",
];

/// A request the app got wrong, answered in words: the SDKs raise it as invalid input.
fn invalid(message: impl std::fmt::Display) -> Value {
    json!({"version":1,"invalid":message.to_string()})
}

impl Filter {
    fn validate(&self) -> std::result::Result<(), String> {
        let check = |ok: bool, message: String| if ok { Ok(()) } else { Err(message) };
        if let (Some(since), Some(until)) = (self.since_ms, self.until_ms) {
            check(since < until, "`since_ms` must be before `until_ms`".into())?;
        }
        check(
            self.since_ms.is_none_or(|t| t >= 0) && self.until_ms.is_none_or(|t| t >= 0),
            "Times are milliseconds since 1970, and not negative".into(),
        )?;
        if let Some(status) = &self.status {
            check(
                STATUSES.contains(&status.as_str()),
                format!("Unknown status `{status}`; one of {}", STATUSES.join(", ")),
            )?;
        }
        if let Some(agent) = &self.agent {
            check(
                !agent.is_empty() && agent.len() <= 256,
                "Invalid agent name".into(),
            )?;
        }
        check(
            self.labels.len() <= super::labels::MAX_LABELS,
            format!("At most {} labels", super::labels::MAX_LABELS),
        )?;
        if let Some(id) = &self.session_id {
            check(
                !id.is_empty() && id.len() <= 256,
                "Invalid session ID".into(),
            )?;
        }
        let text = |value: &Option<String>, max: usize, what: &str| {
            check(
                value.as_deref().is_none_or(|v| {
                    !v.trim().is_empty()
                        && v.chars().count() <= max
                        && !v.chars().any(char::is_control)
                }),
                format!("`{what}` is 1 to {max} characters of text"),
            )
        };
        text(&self.tool_called, 256, "tool_called")?;
        text(&self.failed_check, 200, "failed_check")?;
        text(&self.contains, 200, "contains")?;
        check(
            self.tool_outcome.is_none() || self.tool_called.is_some(),
            "`tool_outcome` says how a call of `tool_called` went; give the tool too".into(),
        )?;
        if let Some(sample) = &self.sample {
            check(
                sample.share > 0.0 && sample.share <= 1.0,
                "`sample.share` is more than 0 and at most 1".into(),
            )?;
            check(
                !sample.rule.is_empty() && sample.rule.len() <= 64,
                "`sample.rule` is the rule's name".into(),
            )?;
        }
        Ok(())
    }
    /// Whether a turn must be read to know if it is kept: the filters on its tools, scores
    /// and text. A search with them reads at most [`MAX_SUMMARY_TURNS`] turns.
    fn reads_turns(&self) -> bool {
        self.tool_called.is_some() || self.failed_check.is_some() || self.contains.is_some()
    }
    fn query(&self, before: Option<i64>, limit: usize) -> RunQuery {
        RunQuery {
            before,
            since_ms: self.since_ms,
            until_ms: self.until_ms,
            agent: self.agent.clone(),
            session_id: self.session_id.clone(),
            status: self.status.clone(),
            limit,
        }
    }
    fn keeps(&self, kind: Kind) -> bool {
        match kind {
            Kind::Real => true,
            Kind::Trial => self.include_trials,
            Kind::SubRun => self.include_sub_runs,
        }
    }
}

/// What reading turns for the filters needs: what checks may read, and the store of saved
/// scores when `failed_check` is given.
struct Reading {
    policy: openworker_observability::run_record::Policy,
    #[cfg(feature = "recording")]
    scores: Option<(Box<dyn openworker_observability::Store>, String)>,
}

impl Host {
    /// Opens what the filters read, or says in words why they cannot be used here.
    fn reading(&self, filter: &Filter) -> std::result::Result<Reading, Value> {
        let policy = self.evidence_policy();
        if filter.contains.is_some() && !policy.user_input && !policy.assistant_output {
            return Err(invalid("`contains` searches what checks may read, and they read no message text here: turn on the evidence switches userInput or assistantOutput"));
        }
        #[cfg(feature = "recording")]
        let scores = match (&filter.failed_check, &self.recording) {
            (None, _) => None,
            (Some(_), Some(recording)) if recording.options.evaluations => {
                match recording.options.open() {
                    Ok(store) => Some((store, recording.options.deployment.clone())),
                    Err(e) => return Err(invalid(format!("The saved scores could not be opened: {e}"))),
                }
            }
            (Some(_), _) => {
                return Err(invalid("`failed_check` reads saved scores, and this harness does not save them: turn on recording with evaluations, and `save` on the rules"))
            }
        };
        #[cfg(not(feature = "recording"))]
        if filter.failed_check.is_some() {
            return Err(invalid(
                "`failed_check` reads saved scores, and this harness does not save them",
            ));
        }
        Ok(Reading {
            policy,
            #[cfg(feature = "recording")]
            scores,
        })
    }

    /// Whether a turn meets the filters that read it: its tools, its saved scores, its text.
    fn turn_matches(&self, filter: &Filter, row: &RunRow, reading: &mut Reading) -> Result<bool> {
        if let Some(tool) = &filter.tool_called {
            let outcome = filter.tool_outcome.unwrap_or_default();
            let store = self.store.lock().unwrap();
            let calls = |session: &str, turn: &str, span| -> Result<bool> {
                let entries: Vec<run_summary::Entry> = store
                    .turn_entries(session, turn, span, run_summary::CALL_KINDS)?
                    .into_iter()
                    .map(|e| run_summary::Entry {
                        kind: e.kind,
                        data: e.data,
                        at_ms: e.created_ms,
                    })
                    .collect();
                Ok(run_summary::called(&entries, tool, outcome))
            };
            let mut found = calls(&row.session_id, &row.turn_id, (row.cursor, row.end_cursor))?;
            // A helper the turn started works in its own session: its calls are the turn's
            // too, as a live rule's `when` counts them.
            if !found {
                let helpers = store
                    .observation_children(&row.session_id, &row.turn_id)
                    .unwrap_or_default();
                for helper in helpers.into_iter().take(MAX_HELPERS) {
                    if let Some(turn) = helper.child_turn_id {
                        if calls(&helper.child_session_id, &turn, (0, None))? {
                            found = true;
                            break;
                        }
                    }
                }
            }
            if !found {
                return Ok(false);
            }
        }
        #[cfg(feature = "recording")]
        if let (Some(check), Some((store, deployment))) =
            (&filter.failed_check, &mut reading.scores)
        {
            if !failed(store.as_mut(), deployment, row, check)? {
                return Ok(false);
            }
        }
        if let Some(text) = &filter.contains {
            let (input, replies) = self.turn_texts(row, &reading.policy)?;
            let needle = text.to_lowercase();
            if !input
                .iter()
                .chain(replies.iter())
                .any(|t| t.to_lowercase().contains(&needle))
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// A turn's request and replies, as far as checks may read them.
    fn turn_texts(
        &self,
        row: &RunRow,
        policy: &openworker_observability::run_record::Policy,
    ) -> Result<(Option<String>, Vec<String>)> {
        let store = self.store.lock().unwrap();
        let input = if policy.user_input {
            let current = store
                .metadata(&row.session_id)?
                .turn
                .filter(|t| t.id == row.turn_id)
                .map(|t| t.text);
            match current {
                Some(text) => Some(text),
                None => store.turn_request(&row.session_id, &row.turn_id)?,
            }
        } else {
            None
        };
        let replies = if policy.assistant_output {
            store
                .turn_entries(
                    &row.session_id,
                    &row.turn_id,
                    (row.cursor, row.end_cursor),
                    &["assistant_message"],
                )?
                .into_iter()
                .map(|e| {
                    let mut text = String::new();
                    for message in e.data["messages"].as_array().into_iter().flatten() {
                        for part in message["content"].as_array().into_iter().flatten() {
                            // Reasoning parts are never read.
                            if part["type"] == "output_text" {
                                text.push_str(part["text"].as_str().unwrap_or(""));
                            }
                        }
                    }
                    text
                })
                .filter(|t| !t.is_empty())
                .collect()
        } else {
            vec![]
        };
        Ok((input, replies))
    }

    /// The start of a turn's request and of its last reply, as far as checks may read
    /// them, with keys and tokens masked.
    fn preview(&self, row: &RunRow, reading: &Reading) -> Result<Value> {
        let (input, replies) = self.turn_texts(row, &reading.policy)?;
        let short = |text: &str| {
            let text = openworker_telemetry::redact(text);
            let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
            let mut kept: String = flat
                .chars()
                .filter(|c| !c.is_control())
                .take(PREVIEW_CHARS)
                .collect();
            if flat.chars().count() > PREVIEW_CHARS {
                kept.push('…');
            }
            kept
        };
        Ok(json!({"input":input.as_deref().map(short),"reply":replies.last().map(|r| short(r))}))
    }

    /// Past runs are read from the local journal; a harness that keeps its sessions in
    /// PostgreSQL is told so in words.
    fn local_journal_only(&self) -> Option<Value> {
        matches!(self.config.storage, super::Storage::Postgres { .. }).then(|| {
            invalid("Listing and adding up past runs reads the local journal; a harness that keeps its sessions in PostgreSQL cannot do it yet")
        })
    }

    /// Real use, a trial of the eval runner, or a run another agent started.
    fn run_kind(&self, row: &RunRow, sub_runs: &mut BTreeMap<String, bool>) -> Kind {
        if row.team_member {
            let sub = *sub_runs.entry(row.session_id.clone()).or_insert_with(|| {
                let session = self.store.lock().unwrap().metadata(&row.session_id);
                session.is_ok_and(|s| self.is_sub_run(&row.session_id, &s))
            });
            if sub {
                return Kind::SubRun;
            }
        }
        if self.is_trial(
            &row.session_id,
            row.workspace.as_deref().unwrap_or_default(),
        ) {
            Kind::Trial
        } else {
            Kind::Real
        }
    }

    /// `observability/runs`: one page of past turns, newest first. A page can hold fewer
    /// turns than asked when trials or sub-runs were left out; `next_before` goes on.
    pub(super) fn runs_dispatch(&self, p: Value) -> Result<Value> {
        if let Some(refused) = self.local_journal_only() {
            return Ok(refused);
        }
        let q: List = match serde_json::from_value(p) {
            Ok(q) => q,
            Err(e) => return Ok(invalid(e)),
        };
        let filter = Filter {
            since_ms: q.since_ms,
            until_ms: q.until_ms,
            agent: q.agent,
            status: q.status,
            session_id: q.session_id,
            include_trials: q.include_trials,
            include_sub_runs: q.include_sub_runs,
            labels: q.labels,
            tool_called: q.tool_called,
            tool_outcome: q.tool_outcome,
            failed_check: q.failed_check,
            contains: q.contains,
            sample: q.sample,
        };
        if let Err(message) = filter.validate() {
            return Ok(invalid(message));
        }
        let mut reading = match self.reading(&filter) {
            Ok(reading) => reading,
            Err(refused) => return Ok(refused),
        };
        let max_read = if filter.reads_turns() {
            MAX_SUMMARY_TURNS
        } else {
            q.limit * 10
        };
        if !(1..=MAX_RUN_PAGE).contains(&q.limit) {
            return Ok(invalid(format!("`limit` is 1 to {MAX_RUN_PAGE}")));
        }
        // Trials and sub-runs are told apart here, not in the journal, so a page left short
        // by them reads on, up to ten pages' worth of turns.
        let mut sub_runs = BTreeMap::new();
        let mut runs = vec![];
        let mut before = q.before;
        let mut read = 0usize;
        let mut not_sampled = 0usize;
        let next = loop {
            let rows = self
                .store
                .lock()
                .unwrap()
                .list_runs(&filter.query(before, q.limit))?;
            read += rows.len();
            let mut stopped_at = None;
            for row in &rows {
                if runs.len() == q.limit {
                    stopped_at = Some(row.cursor);
                    break;
                }
                before = Some(row.cursor);
                let kind = self.run_kind(row, &mut sub_runs);
                if !filter.keeps(kind) {
                    continue;
                }
                if filter
                    .sample
                    .as_ref()
                    .is_some_and(|s| !s.keeps(&row.session_id))
                {
                    not_sampled += 1;
                    continue;
                }
                let labels = self.turn_labels(&row.session_id, &row.turn_id);
                if !filter.labels.iter().all(|(k, v)| labels.get(k) == Some(v)) {
                    continue;
                }
                if !self.turn_matches(&filter, row, &mut reading)? {
                    continue;
                }
                let duration = match (row.started_ms, row.ended_ms) {
                    (Some(s), Some(e)) if e >= s => Some(e - s),
                    _ => None,
                };
                let mut run = json!({"session_id":row.session_id,"turn_id":row.turn_id,"agent":row.agent,"model":row.model,
                    "status":row.status.as_deref().unwrap_or("running"),"started_ms":row.started_ms,
                    "ended_ms":row.ended_ms,"duration_ms":duration,"kind":kind,"labels":labels});
                if q.preview {
                    run["preview"] = self.preview(row, &reading)?;
                }
                runs.push(run);
            }
            if stopped_at.is_some() {
                // The next page starts at the first turn not given: cursors are exclusive.
                break before;
            }
            if rows.len() < q.limit {
                break None;
            }
            if runs.len() == q.limit || read >= max_read {
                break before;
            }
        };
        Ok(
            json!({"version":1,"runs":runs,"next_before":next,"turns_read":read,"not_sampled":not_sampled}),
        )
    }

    /// `observability/run-summary`: turns of a time window added up, by agent, model and
    /// tool. Reads at most [`MAX_SUMMARY_TURNS`] turns, newest first; `complete` says
    /// whether that was all of them.
    pub(super) fn run_summary_dispatch(&self, p: Value) -> Result<Value> {
        if let Some(refused) = self.local_journal_only() {
            return Ok(refused);
        }
        let filter: Filter = match serde_json::from_value(p) {
            Ok(filter) => filter,
            Err(e) => return Ok(invalid(e)),
        };
        if let Err(message) = filter.validate() {
            return Ok(invalid(message));
        }
        let mut reading = match self.reading(&filter) {
            Ok(reading) => reading,
            Err(refused) => return Ok(refused),
        };
        let mut counting =
            run_summary::Counting::new(filter.include_trials, filter.include_sub_runs);
        let mut read = 0usize;
        let mut before = None;
        let mut complete = true;
        let mut sub_runs = BTreeMap::new();
        'pages: loop {
            ensure!(!self.stop.is_cancelled(), "Host stopped");
            let rows = self
                .store
                .lock()
                .unwrap()
                .list_runs(&filter.query(before, MAX_RUN_PAGE))?;
            for row in &rows {
                if read >= MAX_SUMMARY_TURNS {
                    complete = false;
                    break 'pages;
                }
                let kind = self.run_kind(row, &mut sub_runs);
                read += 1;
                if filter
                    .sample
                    .as_ref()
                    .is_some_and(|s| !s.keeps(&row.session_id))
                {
                    continue;
                }
                if !filter.labels.is_empty() {
                    let labels = self.turn_labels(&row.session_id, &row.turn_id);
                    if !filter.labels.iter().all(|(k, v)| labels.get(k) == Some(v)) {
                        continue;
                    }
                }
                if !self.turn_matches(&filter, row, &mut reading)? {
                    continue;
                }
                let entries = if counting.wants(kind) {
                    let found = self.store.lock().unwrap().turn_entries(
                        &row.session_id,
                        &row.turn_id,
                        (row.cursor, row.end_cursor),
                        run_summary::KINDS,
                    )?;
                    found
                        .into_iter()
                        .map(|e| run_summary::Entry {
                            kind: e.kind,
                            data: e.data,
                            at_ms: e.created_ms,
                        })
                        .collect()
                } else {
                    vec![]
                };
                counting.add(&run_summary::Turn {
                    agent: row.agent.clone().unwrap_or_else(|| "unknown".into()),
                    model: row.model.clone(),
                    kind,
                    status: row.status.clone(),
                    started_ms: row.started_ms,
                    ended_ms: row.ended_ms,
                    entries,
                });
            }
            if rows.len() < MAX_RUN_PAGE {
                break;
            }
            before = rows.last().map(|r| r.cursor);
        }
        let summary = counting.finish();
        Ok(
            json!({"version":1,"since_ms":filter.since_ms,"until_ms":filter.until_ms,
            "turns_read":read,"complete":complete,"limit":MAX_SUMMARY_TURNS,"summary":summary}),
        )
    }
}

/// Whether a turn has a saved score of this name that is a fail.
#[cfg(feature = "recording")]
fn failed(
    store: &mut dyn openworker_observability::Store,
    deployment: &str,
    row: &RunRow,
    check: &str,
) -> Result<bool> {
    use openworker_observability::evaluations::{outcome, Query};
    let mut after = 0;
    // A turn has few scores; this reads at most 20 pages of them.
    for _ in 0..20 {
        let page = store.evaluations(&Query {
            deployment: deployment.to_owned(),
            session_hash: openworker_runtime::bundle::digest(row.session_id.as_bytes()),
            turn_hash: openworker_runtime::bundle::digest(row.turn_id.as_bytes()),
            after,
            limit: 50,
        })?;
        if page
            .results
            .iter()
            .any(|r| r.evaluation.result.name == check && outcome(&r.evaluation.result) == "fail")
        {
            return Ok(true);
        }
        match page.next {
            Some(next) => after = next,
            None => break,
        }
    }
    Ok(false)
}
