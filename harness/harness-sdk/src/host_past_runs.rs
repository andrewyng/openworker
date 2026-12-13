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
    #[serde(default)]
    before: Option<i64>,
    limit: usize,
}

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
        Ok(())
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

impl Host {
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
        };
        if let Err(message) = filter.validate() {
            return Ok(invalid(message));
        }
        if !(1..=MAX_RUN_PAGE).contains(&q.limit) {
            return Ok(invalid(format!("`limit` is 1 to {MAX_RUN_PAGE}")));
        }
        // Trials and sub-runs are told apart here, not in the journal, so a page left short
        // by them reads on, up to ten pages' worth of turns.
        let mut sub_runs = BTreeMap::new();
        let mut runs = vec![];
        let mut before = q.before;
        let mut read = 0usize;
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
                let labels = self.turn_labels(&row.session_id, &row.turn_id);
                if !filter.labels.iter().all(|(k, v)| labels.get(k) == Some(v)) {
                    continue;
                }
                let duration = match (row.started_ms, row.ended_ms) {
                    (Some(s), Some(e)) if e >= s => Some(e - s),
                    _ => None,
                };
                runs.push(json!({"session_id":row.session_id,"turn_id":row.turn_id,"agent":row.agent,"model":row.model,
                    "status":row.status.as_deref().unwrap_or("running"),"started_ms":row.started_ms,
                    "ended_ms":row.ended_ms,"duration_ms":duration,"kind":kind,"labels":labels}));
            }
            if stopped_at.is_some() {
                // The next page starts at the first turn not given: cursors are exclusive.
                break before;
            }
            if rows.len() < q.limit {
                break None;
            }
            if runs.len() == q.limit || read >= q.limit * 10 {
                break before;
            }
        };
        Ok(json!({"version":1,"runs":runs,"next_before":next}))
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
                if !filter.labels.is_empty() {
                    let labels = self.turn_labels(&row.session_id, &row.turn_id);
                    if !filter.labels.iter().all(|(k, v)| labels.get(k) == Some(v)) {
                        continue;
                    }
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
