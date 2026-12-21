use anyhow::{bail, Context, Result};
use fs2::FileExt;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs::OpenOptions, path::Path};

/// A caller-selected transcript position is invalid. Storage adapters preserve
/// this type so tools can request a corrected cursor without hiding I/O errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HistoryCursorError {
    Index,
    Offset,
}
impl std::fmt::Display for HistoryCursorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Index => "Invalid history cursor",
            Self::Offset => "Invalid transcript character offset",
        })
    }
}
impl std::error::Error for HistoryCursorError {}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Interaction {
    /// Already-checked, bounded denial context needed after recovery. No raw
    /// policy error or tool arguments are copied here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    pub id: String,
    pub turn_id: String,
    pub kind: String,
    pub call: Value,
    pub bundle_digest: String,
    pub schema_digest: String,
    pub response: Option<String>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub remote_tool: Option<String>,
    #[serde(default)]
    pub policy_digest: String,
    pub resource_policy_digest: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Turn {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steering: Vec<SteeringNotice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_error: Option<crate::provider::Diagnostic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction_addendum: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approver_context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<crate::compaction::Instructions>,
    #[serde(default)]
    pub output: crate::turn_options::OutputOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_safety_result: Option<Value>,
    #[serde(default)]
    pub safety: crate::safety::Config,
    #[serde(default)]
    pub safety_retries: u32,
    #[serde(default)]
    pub budget: crate::budget::State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation: Option<TurnObservation>,
    pub id: String,
    pub submission_id: String,
    pub text: String,
    pub status: String,
    pub iterations: u32,
    pub queue: Vec<Value>,
    #[serde(default)]
    pub provider_attempts: u32,
    #[serde(default)]
    pub compactions: u32,
    #[serde(default)]
    pub continuations: u32,
    #[serde(default)]
    pub reviewer_denials: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SteeringNotice {
    pub id: String,
    pub digest: String,
    pub text: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TurnObservation {
    pub first_started_at_ms: u64,
    pub last_segment: crate::telemetry::TraceContext,
    pub segments: u32,
}
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as u64
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Session {
    /// Private execution binding selected only by service admission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_environment: Option<crate::environment::Binding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow_workspace_reads: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow_workspace_writes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "crate::integrations::Admission::is_empty"
    )]
    pub integrations: crate::integrations::Admission,
    #[serde(default)]
    pub safety_models: std::collections::BTreeMap<String, crate::connections::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compliance: Option<crate::compliance::Config>,
    #[serde(default)]
    pub safety: crate::safety::Config,
    #[serde(default)]
    pub agent_team: Option<crate::agent_team::Membership>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<crate::environment::Binding>,
    /// Trusted team adapter receipt; never accepted from session API arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_workspace: Option<crate::team_workspace::Receipt>,
    /// Adapter concurrency token, not a model-visible permission or identity.
    /// SQLite's exclusive local adapter leaves this at zero.
    #[serde(default, skip_serializing_if = "revision_is_zero")]
    pub storage_revision: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approval_grants: Vec<crate::permissions::SessionGrant>,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub model_provider: crate::provider::Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_selection: Option<crate::connections::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_selection: Option<crate::connections::Selection>,
    #[serde(default)]
    pub review_context_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_approver_context: Option<String>,
    #[serde(default)]
    pub scripted: bool,
    pub workspace: String,
    pub coworker: String,
    pub bundle_digest: String,
    pub schema_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_fingerprints: Option<std::collections::BTreeMap<String, String>>,
    /// A changed definition needs a fresh decision before approval shortcuts apply.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub tools_requiring_approval: std::collections::BTreeSet<String>,
    // Canonical items live in append-only rows, never in session metadata.
    #[serde(default, skip_serializing)]
    pub history: Vec<Value>,
    pub interactions: Vec<Interaction>,
    pub turn: Option<Turn>,
    pub sandbox: Option<String>,
    /// Trusted parent ownership for a shared legacy local OpenShell sandbox.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_parent: Option<String>,
    pub closed: bool,
    #[serde(default)]
    pub compaction_config: crate::compaction::Config,
    #[serde(default)]
    pub compaction: Option<crate::compaction::State>,
    #[serde(default)]
    pub last_usage: Option<crate::provider::Usage>,
    #[serde(default)]
    pub provider_blocked: bool,
    #[serde(default)]
    pub compaction_action: Option<String>,
    #[serde(default)]
    pub permissions: crate::permissions::Config,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub approval_mode_overridden: bool,
    #[serde(default)]
    pub execution_backend: crate::execution::Backend,
    #[serde(default)]
    pub direct_processes: std::collections::BTreeMap<String, crate::direct::Identity>,
    #[serde(default)]
    pub tool_policy: crate::tool_policy::ResolvedPolicy,
    #[serde(default)]
    pub package: crate::package::Manifest,
    #[serde(default)]
    pub skills: Vec<String>,
    /// Key to (content digest, display label), committed with the corresponding history entry.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub retained_context: std::collections::BTreeMap<String, (String, String)>,
    #[serde(default)]
    pub loaded_skills: std::collections::BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<crate::planning::Plan>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedules: Vec<crate::assistant_tools::Schedule>,
    pub resource_policy: crate::resource_policy::Resolved,
}
fn revision_is_zero(revision: &i64) -> bool {
    *revision == 0
}
impl Session {
    pub fn enforcement(&self) -> &'static str {
        if self.resource_policy.servers.is_empty() {
            return self.execution_backend.enforcement();
        }
        let host = self
            .resource_policy
            .servers
            .values()
            .any(|p| *p == crate::resource_policy::Placement::Host);
        match (host, self.resource_policy.needs_sandbox()) {
            (true, true) => "mixed",
            (true, false) => "none",
            _ => "full",
        }
    }
    pub fn tool_backend(&self, server: Option<&str>) -> crate::execution::Backend {
        server.map_or(self.execution_backend, |id| {
            self.resource_policy.backend(id)
        })
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub event_id: i64,
    pub session_id: String,
    pub turn_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub data: Value,
}
/// Persistence boundary consumed by the existing native runtime.
///
/// This first seam preserves the synchronous local SDK contract. Implementations
/// must atomically commit canonical state/history with each returned event and
/// refuse modified history prefixes. Distributed adapters additionally need owner
/// fencing and bounded database I/O; implementing this trait alone does not make
/// the runtime safe for shared workers. `recover` may only touch sessions owned
/// exclusively by this store instance. No automatic replay of tool effects.
pub trait StateStore: Send {
    fn claim_conversation(&mut self, _now: i64) -> Result<Option<crate::conversation::Job>> {
        Ok(None)
    }
    fn settle_conversation(&mut self, _result: crate::conversation::Settlement) -> Result<()> {
        bail!("Conversation delivery unsupported")
    }
    fn conversation_health(&self, _sid: &str) -> Result<Value> {
        bail!("Conversation delivery unsupported")
    }
    /// Stable, store-assigned app owner for cluster policies.
    fn session_app(&self, _sid: &str) -> Result<Option<String>> {
        Ok(None)
    }

    fn supports_input_attachments(&self) -> bool {
        false
    }

    fn input_attachment(
        &mut self,
        _sid: &str,
        _id: &str,
        _request: crate::attachments::Upload,
    ) -> Result<crate::attachments::Blob> {
        bail!("Input attachments unsupported by this store")
    }

    fn has_turn(&self, sid: &str, tid: &str) -> Result<bool> {
        Ok(self.metadata(sid)?.turn.is_some_and(|t| t.id == tid))
    }

    /// Turns across sessions, newest first: when each started and ended, its status and
    /// its agent.
    fn list_runs(&self, _query: &RunQuery) -> Result<Vec<RunRow>> {
        bail!("Listing runs is not offered by this store")
    }

    /// Delete a session's journal: its entries, conversation, attempts, submissions and
    /// attachments, with those of the helpers (sub-agents) it started and its agent team's
    /// record. Refused, in words, while it or a helper is running, for a helper alone, for
    /// a member of a team, and under compliance capture.
    fn delete_session(&mut self, _sid: &str) -> Result<DeletedSession> {
        bail!("Deleting sessions is not offered by this store")
    }

    /// The text the user sent to start a turn, as the journal kept it.
    fn turn_request(&self, _sid: &str, _tid: &str) -> Result<Option<String>> {
        bail!("Reading a turn's request is not offered by this store")
    }

    /// Labels: a JSON object of names and values, checked by the caller. A session's labels
    /// replace its earlier ones.
    fn set_session_labels(&mut self, _sid: &str, _labels: &str) -> Result<()> {
        bail!("Labels are not offered by this store")
    }
    fn session_labels(&self, _sid: &str) -> Result<Option<String>> {
        Ok(None)
    }
    /// The labels of the turn a send starts, kept before the turn is accepted. A send made
    /// again with the same submission keeps the first.
    fn put_send_labels(&mut self, _sid: &str, _submission_id: &str, _labels: &str) -> Result<()> {
        bail!("Labels are not offered by this store")
    }
    fn turn_labels(&self, _sid: &str, _tid: &str) -> Result<Option<String>> {
        Ok(None)
    }
    /// Replaces a turn's labels. `false` when the journal has no request for the turn.
    fn set_turn_labels(&mut self, _sid: &str, _tid: &str, _labels: &str) -> Result<bool> {
        bail!("Labels are not offered by this store")
    }

    /// Who the app said stopped a turn (`user`, `timeout`), kept when it cancels the turn. The
    /// first one given is kept. A store without it forgets it: a stop is never refused for it.
    fn set_turn_stop(&mut self, _sid: &str, _tid: &str, _by: &str) -> Result<()> {
        Ok(())
    }
    fn turn_stop(&self, _sid: &str, _tid: &str) -> Result<Option<String>> {
        Ok(None)
    }

    /// Sessions whose last journal entry was saved before `cutoff_ms`, oldest first.
    /// Sessions with no time on their last entry are left out.
    fn sessions_idle_before(&self, _cutoff_ms: i64, _limit: usize) -> Result<Vec<String>> {
        bail!("Listing idle sessions is not offered by this store")
    }

    /// The entries of one turn of these kinds, oldest first, with the time each was saved.
    /// `span` is the turn's first entry and its last, or `None` while it runs.
    fn turn_entries(
        &self,
        _sid: &str,
        _tid: &str,
        _span: (i64, Option<i64>),
        _kinds: &[&str],
    ) -> Result<Vec<TimedEntry>> {
        bail!("Reading a turn's entries by kind is not offered by this store")
    }

    fn observation_children(
        &self,
        _sid: &str,
        _tid: &str,
    ) -> Result<Vec<crate::observation_links::ChildLink>> {
        bail!("Spawn trace queries unsupported")
    }
    /// Metadata for sessions that may hold pending observer receipts. Adapters
    /// with an outbox table should narrow this so idle observer passes stay cheap.
    fn observer_sessions(&self) -> Result<Vec<Session>> {
        self.list_metadata()
    }
    fn pending_observers(&self, _sid: &str) -> Result<Vec<Value>> {
        Ok(vec![])
    }
    fn settle_observer(&mut self, _sid: &str, _receipt: &Value, _success: bool) -> Result<()> {
        bail!("Observer delivery unsupported")
    }
    fn compliance_sessions(&self, after: &str) -> Result<Vec<Session>> {
        let mut s = self.list_metadata()?;
        s.retain(|s| s.compliance.is_some() && s.id.as_str() > after);
        s.sort_by(|a, b| a.id.cmp(&b.id));
        s.truncate(100);
        Ok(s)
    }
    fn claim_compliance_export(
        &mut self,
        _sid: &str,
        _sink: &str,
        _binding: &str,
        _token: &str,
    ) -> Result<Option<crate::compliance::delivery::Batch>> {
        bail!("Compliance export unavailable")
    }
    fn settle_compliance_export(
        &mut self,
        _sid: &str,
        _sink: &str,
        _token: &str,
        _success: bool,
    ) -> Result<()> {
        bail!("Compliance export unavailable")
    }
    fn compliance_delivery_health(&self, _sid: &str) -> Result<Value> {
        bail!("Compliance export unavailable")
    }
    fn compliance_page(&self, _sid: &str, _query: crate::compliance::Query) -> Result<Value> {
        bail!("Compliance query unsupported by storage adapter")
    }
    fn supports_agent_teams(&self) -> bool {
        false
    }
    fn agent_team(
        &mut self,
        _sid: &str,
        _operation: &str,
        _args: &Value,
        _call: Option<(&str, &Value)>,
    ) -> Result<Value> {
        bail!("Agent team storage unavailable")
    }
    fn supports_memory_management(&self) -> bool {
        false
    }
    fn manage_memory(
        &mut self,
        _sid: &str,
        _command: crate::assistant_tools::MemoryCommand,
    ) -> Result<crate::assistant_tools::MemoryBank> {
        bail!("This storage adapter does not support application memory management")
    }
    fn assistant_call(
        &mut self,
        _sid: &str,
        _tid: &str,
        _call: &Value,
        _args: &Value,
    ) -> Result<Event> {
        bail!("This storage adapter does not implement memory/scheduling tools")
    }
    /// Latest durable SDK run receipt, optionally for a particular submission.
    /// Receipts use the ordinary fenced journal, not a second persistence path.
    fn agent_run(&self, _sid: &str, _submission: Option<&str>) -> Result<Option<Value>> {
        bail!("SDK run receipts unsupported by this store")
    }
    fn team_create(&mut self, _request: crate::team_service::Create) -> Result<Value> {
        bail!("Team storage unavailable")
    }
    fn team_snapshot(&self, _id: &str) -> Result<Value> {
        bail!("Team storage unavailable")
    }
    fn team_command(&mut self, _id: &str, _command: crate::team_service::Command) -> Result<Value> {
        bail!("Team storage unavailable")
    }
    fn team_events(&self, _id: &str, _after: i64) -> Result<Value> {
        bail!("Team storage unavailable")
    }
    fn team_tick(&mut self) -> Result<()> {
        Ok(())
    }
    fn team_next(&self, _sid: &str) -> Result<Option<(String, String)>> {
        Ok(None)
    }
    fn team_cancellations(&self) -> Result<Vec<(String, String)>> {
        Ok(vec![])
    }
    fn team_cancel_settled(&mut self, _sid: &str, _tid: &str) -> Result<()> {
        Ok(())
    }
    fn supports_teams(&self) -> bool {
        false
    }
    fn team_context(&self, _sid: &str) -> Result<Option<crate::teams::Context>> {
        Ok(None)
    }
    fn team_call(
        &mut self,
        _sid: &str,
        _turn_id: &str,
        _call: &Value,
        _args: &Value,
    ) -> Result<Event> {
        bail!("Teams are not supported by this store")
    }
    fn environment(&self, _id: &str) -> Result<crate::environment::Record> {
        bail!("Remote environments unsupported by this store")
    }
    fn reserve_attachment(
        &mut self,
        _sid: &str,
        _server: &str,
    ) -> Result<(crate::environment::Attachment, bool)> {
        bail!("Remote attachments unsupported by this store")
    }
    fn settle_attachment(
        &mut self,
        _sid: &str,
        _id: &str,
        _released: bool,
        _unknown: bool,
    ) -> Result<()> {
        bail!("Remote attachments unsupported by this store")
    }
    fn abandon_attachments(&mut self, _sid: &str) -> Result<()> {
        bail!("Remote attachments unsupported by this store")
    }
    fn uncertain_calls(&self, _sid: &str) -> Result<Vec<Value>> {
        Ok(vec![])
    }
    fn control(&self, _sid: &str, _key: &str) -> Result<crate::control::Record> {
        bail!("Durable server controls are not supported by this store")
    }
    fn settle_control(
        &mut self,
        _sid: &str,
        _key: &str,
        _rejected: bool,
        _reason: &str,
    ) -> Result<Event> {
        bail!("Durable server controls are not supported by this store")
    }
    fn get(&self, id: &str) -> Result<Session>;
    fn metadata(&self, id: &str) -> Result<Session>;
    fn list(&self) -> Result<Vec<Session>>;
    fn list_metadata(&self) -> Result<Vec<Session>>;
    fn recent_messages(&self, sid: &str) -> Result<(Vec<Value>, bool)>;
    fn save(&mut self, s: &Session, kind: &str, data: Value) -> Result<Event>;
    fn append_event(&mut self, sid: &str, kind: &str, data: Value) -> Result<Event>;
    fn start_attempt(&mut self, sid: &str, id: &str, number: u32) -> Result<Event>;
    fn attempt_delta(&mut self, sid: &str, id: &str, text: &str) -> Result<Event>;
    fn finish_attempt(
        &mut self,
        sid: &str,
        id: &str,
        status: &str,
        kind: Option<crate::provider::Failure>,
    ) -> Result<Event>;
    fn interrupt_attempts(&mut self, sid: &str) -> Result<()>;
    fn attempts(&self, sid: &str) -> Result<Vec<Value>>;
    fn history_page(&self, sid: &str, after: usize) -> Result<Value>;
    fn transcript_excerpt(&self, sid: &str, after: usize, offset: usize) -> Result<Value>;
    fn accept(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
    ) -> Result<(Session, bool, Option<Event>)>;
    fn accept_with_limits(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
    ) -> Result<(Session, bool, Option<Event>)> {
        anyhow::ensure!(
            limits.is_none(),
            "Storage adapter does not support turn limits"
        );
        self.accept(sid, key, text)
    }
    fn accept_with_safety(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
    ) -> Result<(Session, bool, Option<Event>)> {
        anyhow::ensure!(
            safety.is_none(),
            "Storage adapter does not support turn safety overrides"
        );
        self.accept_with_limits(sid, key, text, limits)
    }
    fn accept_with_context(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
        context: crate::turn_options::Context,
    ) -> Result<(Session, bool, Option<Event>)> {
        anyhow::ensure!(
            context == Default::default(),
            "Storage adapter does not support turn context"
        );
        self.accept_with_safety(sid, key, text, limits, safety)
    }
    fn cursor(&self, sid: &str) -> Result<i64>;
    fn has_submission(&self, sid: &str, key: &str) -> Result<bool>;
    fn events(&self, sid: &str, after: i64) -> Result<Vec<Event>>;
    fn recover(&mut self) -> Result<()>;
}

/// The most turns one page of [`StateStore::list_runs`] gives.
pub const MAX_RUN_PAGE: usize = 500;
/// The most entries [`StateStore::turn_entries`] gives for one turn.
pub const MAX_TURN_ENTRIES: usize = 20_000;

/// Which turns to list. Every field narrows the list; none lists every turn.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunQuery {
    /// Only turns started before this cursor (a row's `cursor`): the next page.
    #[serde(default)]
    pub before: Option<i64>,
    /// Only turns started at or after this time, and before `until_ms`. Turns saved before
    /// the journal kept times have none, and are left out by either.
    #[serde(default)]
    pub since_ms: Option<i64>,
    #[serde(default)]
    pub until_ms: Option<i64>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// `completed`, `failed`, `cancelled`, ..., or `running` for a turn that has not ended.
    #[serde(default)]
    pub status: Option<String>,
    pub limit: usize,
}
/// One turn in a list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRow {
    /// Pass as `before` for the next page.
    pub cursor: i64,
    pub session_id: String,
    pub turn_id: String,
    pub agent: Option<String>,
    pub started_ms: Option<i64>,
    pub ended_ms: Option<i64>,
    /// The status the turn ended with; `None` while it runs.
    pub status: Option<String>,
    /// The model the session was set to use.
    pub model: Option<String>,
    pub workspace: Option<String>,
    /// The session is a member of an agent team.
    pub team_member: bool,
    /// The turn's last entry, once it ended.
    pub end_cursor: Option<i64>,
}
/// What deleting a session did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeletedSession {
    pub deleted: bool,
    /// Journal entries deleted, of every session deleted.
    pub entries: usize,
    /// Why the session was kept, when it was.
    pub refused: Option<String>,
    /// Every session deleted: the one asked for first, then the helpers (sub-agents) it
    /// started, which go with it.
    #[serde(default)]
    pub sessions: Vec<String>,
    /// For a helper's session, kept: the conversation that started it. Deleting that one
    /// deletes the helper too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part_of: Option<String>,
}
impl DeletedSession {
    fn refused(why: impl Into<String>) -> Self {
        Self {
            deleted: false,
            entries: 0,
            refused: Some(why.into()),
            sessions: vec![],
            part_of: None,
        }
    }
}

/// A journal entry with the time it was saved, when the journal kept one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TimedEntry {
    pub id: i64,
    pub kind: String,
    pub data: Value,
    pub created_ms: Option<i64>,
}

pub type SharedStore = std::sync::Arc<std::sync::Mutex<Box<dyn StateStore>>>;
#[path = "scoped_store.rs"]
mod scoped_store;
#[cfg(test)]
#[path = "store_times_tests.rs"]
mod times_tests;
pub use scoped_store::ScopedStore;

pub struct Store {
    db: Connection,
    _lock: Option<std::fs::File>,
}
#[path = "sqlite_agent_team.rs"]
mod sqlite_agent_team;
#[path = "sqlite_assistant.rs"]
mod sqlite_assistant;
#[path = "sqlite_compliance.rs"]
mod sqlite_compliance;
#[path = "sqlite_observers.rs"]
mod sqlite_observers;
#[path = "sqlite_teams.rs"]
mod sqlite_teams;
pub fn terminal(s: &str) -> bool {
    matches!(
        s,
        "completed" | "failed" | "cancelled" | "interrupted" | "truncated" | "blocked"
    )
}

/// The milliseconds since 1970 when a journal entry was saved, by the database's clock.
const NOW_MS: &str =
    "CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)";

/// Schema 10: each journal entry keeps the time it was saved (`created_ms`), set in the same
/// commit, so no writer has to name it: by the column's default in a journal made with
/// times, by a trigger in one that gained the column later. Entries saved before the change
/// have none. Two partial indexes find turn starts and ends across sessions; they hold only
/// those entries, so other writes do not pay for them.
fn journal_times(db: &Connection) -> Result<()> {
    let has_time: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('events') WHERE name='created_ms')",
        [],
        |r| r.get(0),
    )?;
    db.execute_batch(&format!(
        "BEGIN IMMEDIATE;
        {}
        CREATE TRIGGER IF NOT EXISTS event_times AFTER INSERT ON events WHEN NEW.created_ms IS NULL
            BEGIN UPDATE events SET created_ms={NOW_MS} WHERE id=NEW.id; END;
        CREATE INDEX IF NOT EXISTS turn_starts ON events(id) WHERE kind='turn_accepted';
        CREATE INDEX IF NOT EXISTS turn_ends ON events(session_id,turn_id) WHERE kind='turn_completed';
        CREATE TABLE IF NOT EXISTS session_labels(session_id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS send_labels(session_id TEXT, submission_id TEXT, data TEXT NOT NULL, PRIMARY KEY(session_id,submission_id));
        CREATE TABLE IF NOT EXISTS turn_stops(session_id TEXT, turn_id TEXT, by TEXT NOT NULL, PRIMARY KEY(session_id,turn_id));
        PRAGMA user_version=11;
        COMMIT;",
        if has_time { "" } else { "ALTER TABLE events ADD COLUMN created_ms INTEGER;" }
    ))?;
    Ok(())
}

/// Another program holds a state folder's lock: one harness at a time can use a folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StateInUse {
    /// The state folder, as the app gave it.
    pub dir: String,
    /// The process that holds it, as that process wrote in `runtime.owner`, when it did.
    pub pid: Option<u32>,
}
impl std::fmt::Display for StateInUse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let by = self
            .pid
            .map(|pid| format!(" (process {pid})"))
            .unwrap_or_default();
        write!(
            f,
            "The state folder {} is in use by another program{by}: one harness at a time can use a state folder. Close that program, or start this one with another state folder.",
            self.dir
        )
    }
}
impl std::error::Error for StateInUse {}

/// Takes the lock of a state folder through its open `runtime.lock`, and notes this
/// process in `runtime.owner` so a program refused later can say who holds it.
pub fn lock_state(root: &Path, lock: &std::fs::File) -> Result<()> {
    let owner = root.join("runtime.owner");
    if let Err(error) = lock.try_lock_exclusive() {
        // Only "another program holds it" is in use; a folder whose lock cannot be taken at
        // all (a network drive without locks, say) says so in its own words.
        let contended = fs2::lock_contended_error();
        let same = match (error.raw_os_error(), contended.raw_os_error()) {
            (Some(a), Some(b)) => a == b,
            _ => error.kind() == contended.kind(),
        };
        if !same {
            return Err(anyhow::Error::new(error).context(format!(
                "The state folder {} could not be locked",
                root.display()
            )));
        }
        let pid = crate::bundle::read_limited(&owner, 64)
            .ok()
            .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
            .and_then(|v| v["pid"].as_u64())
            .and_then(|pid| u32::try_from(pid).ok());
        return Err(StateInUse {
            dir: root.display().to_string(),
            pid,
        }
        .into());
    }
    // Only a note: a folder whose owner cannot be written is still locked. A link in its
    // place is not followed: the note is written in the folder, or not at all.
    let linked = std::fs::symlink_metadata(&owner).is_ok_and(|m| crate::platform::linked(&m));
    if !linked {
        let _ = std::fs::write(&owner, json!({"pid": std::process::id()}).to_string());
    }
    Ok(())
}

impl Store {
    pub fn open(root: &Path) -> Result<Self> {
        let path = root.join("runtime.sqlite3");
        // Reject incompatible development stores before any chmod/WAL/schema write.
        if path.exists() {
            let check = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let version: i64 = check.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            let tables: i64 = check.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
                [],
                |r| r.get(0),
            )?;
            if !(matches!(version, 7..=11) || version == 0 && tables == 0) {
                bail!("Incompatible runtime state schema {version}; use a fresh state directory. M1 migration is intentionally unsupported; existing data was not reset.");
            }
        }
        crate::platform::private_directory(root)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("runtime.lock"))?;
        lock_state(root, &lock)?;
        let db = Connection::open(path)?;
        Self::initialize(db, Some(lock))
    }
    /// The identical transactional adapter, with no session data written to disk.
    pub fn memory() -> Result<Self> {
        Self::initialize(Connection::open_in_memory()?, None)
    }
    pub fn configure_observer_capture(
        &self,
        policies: crate::integrations::Policies,
    ) -> Result<()> {
        sqlite_observers::install_hook_selector(&self.db, policies)
    }
    fn initialize(db: Connection, lock: Option<std::fs::File>) -> Result<Self> {
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS history(session_id TEXT NOT NULL,seq INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(session_id,seq));
            CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,status TEXT NOT NULL,text TEXT NOT NULL,truncated INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS submissions(session_id TEXT, submission_id TEXT, text TEXT, turn_id TEXT, PRIMARY KEY(session_id,submission_id));
            COMMIT;")?;
        // A new journal is made with entry times; an older one gains them in `journal_times`.
        db.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL, turn_id TEXT,kind TEXT NOT NULL,data TEXT NOT NULL,created_ms INTEGER DEFAULT ({NOW_MS}));
            CREATE INDEX IF NOT EXISTS session_events ON events(session_id,id);"
        ))?;
        journal_times(&db)?;
        if cfg!(feature = "attachments") {
            db.execute_batch("CREATE TABLE IF NOT EXISTS input_attachments(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,id TEXT NOT NULL,metadata TEXT NOT NULL,data BLOB NOT NULL,sealed INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,referenced INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session_id,id))")?;
        }
        sqlite_teams::migrate(&db)?;
        sqlite_assistant::migrate(&db)?;
        sqlite_agent_team::migrate(&db)?;
        sqlite_compliance::initialize(&db)?;
        db.execute_batch(crate::conversation::SCHEMA)?;
        sqlite_observers::initialize(&db)?;
        Ok(Self { db, _lock: lock })
    }
    pub fn get(&self, id: &str) -> Result<Session> {
        let mut s = self.metadata(id)?;
        let mut q = self
            .db
            .prepare("SELECT data FROM history WHERE session_id=? ORDER BY seq")?;
        s.history = q
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect::<Result<Vec<_>>>()?;
        Ok(s)
    }
    pub fn metadata(&self, id: &str) -> Result<Session> {
        let raw: String = self
            .db
            .query_row("SELECT data FROM sessions WHERE id=?", [id], |r| r.get(0))
            .context("Session not found")?;
        Ok(serde_json::from_str(&raw)?)
    }
    pub fn list(&self) -> Result<Vec<Session>> {
        self.list_metadata()?
            .into_iter()
            .map(|s| self.get(&s.id))
            .collect()
    }
    pub fn list_metadata(&self) -> Result<Vec<Session>> {
        let mut q = self
            .db
            .prepare("SELECT data FROM sessions ORDER BY rowid DESC")?;
        let rows = q.query_map([], |r| r.get::<_, String>(0))?;
        rows.map(|r| Ok(serde_json::from_str(&r?)?)).collect()
    }
    pub fn recent_messages(&self, sid: &str) -> Result<(Vec<Value>, bool)> {
        let predicate = "session_id=? AND json_extract(data,'$._runtime_notice') IS NOT 'retained_context' AND (json_extract(data,'$.role')='user' OR json_extract(data,'$.type')='message')";
        let count: usize = self.db.query_row(
            &format!("SELECT COUNT(*) FROM history WHERE {predicate}"),
            [sid],
            |r| r.get(0),
        )?;
        let mut q = self.db.prepare(&format!(
            "SELECT data FROM history WHERE {predicate} ORDER BY seq DESC LIMIT 100"
        ))?;
        let mut messages = vec![];
        let mut bytes = 0;
        for row in q.query_map([sid], |r| r.get::<_, String>(0))? {
            let raw = row?;
            bytes += raw.len();
            if bytes > 262144 {
                break;
            }
            messages.push(serde_json::from_str(&raw)?);
        }
        messages.reverse();
        let truncated = messages.len() < count;
        Ok((messages, truncated))
    }
    fn append_history(tx: &Transaction<'_>, s: &Session) -> Result<()> {
        let mut q = tx.prepare("SELECT seq,data FROM history WHERE session_id=? ORDER BY seq")?;
        let mut count = 0usize;
        let mut bytes = 0usize;
        for row in q.query_map([&s.id], |r| {
            Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))
        })? {
            let (seq, raw) = row?;
            if seq != count || s.history.get(seq) != Some(&serde_json::from_str::<Value>(&raw)?) {
                bail!("Canonical history is append-only; stale or modified prefix refused");
            }
            bytes += raw.len();
            count += 1;
        }
        drop(q);
        if s.history.len() > 200_000 {
            bail!("Session history item quota reached");
        }
        for (seq, item) in s.history.iter().enumerate().skip(count) {
            let raw = serde_json::to_string(item)?;
            bytes += raw.len();
            if raw.len() > 512_000 || bytes > 64 * 1024 * 1024 {
                bail!("Session history storage quota reached; existing history retained");
            }
            tx.execute("INSERT INTO history VALUES(?,?,?)", params![s.id, seq, raw])?;
        }
        Ok(())
    }
    pub fn save(&mut self, s: &Session, kind: &str, data: Value) -> Result<Event> {
        let tx = self.db.transaction()?;
        sqlite_teams::check(&tx, s, kind)?;
        Self::append_history(&tx, s)?;
        tx.execute(
            "INSERT INTO sessions VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            params![s.id, serde_json::to_string(s)?],
        )?;
        sqlite_teams::finished(&tx, s)?;
        sqlite_agent_team::terminal_saved(&tx, s)?;
        let tid = s.turn.as_ref().map(|t| t.id.clone());
        tx.execute(
            "INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,?,?)",
            params![s.id, tid, kind, data.to_string()],
        )?;
        let event = Event {
            event_id: tx.last_insert_rowid(),
            session_id: s.id.clone(),
            turn_id: tid,
            kind: kind.into(),
            data,
        };
        for reference in crate::conversation::pending(s, &event)? {
            tx.execute(
                crate::conversation::INSERT,
                params![
                    s.id,
                    reference.dest,
                    event.event_id,
                    serde_json::to_string(&reference)?,
                    reference.turn.is_some()
                ],
            )?;
        }
        tx.commit()?;
        Ok(event)
    }
    /// Streaming progress must not load or rewrite canonical history/session JSON.
    pub fn append_event(&mut self, sid: &str, kind: &str, data: Value) -> Result<Event> {
        let s = self.metadata(sid)?;
        sqlite_teams::check(&self.db, &s, kind)?;
        let tid = s
            .turn
            .filter(|t| {
                !(kind == "safety_evaluation"
                    && data["phase"] == "userInput"
                    && terminal(&t.status))
            })
            .map(|t| t.id);
        self.db.execute(
            "INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,?,?)",
            params![sid, tid, kind, data.to_string()],
        )?;
        Ok(Event {
            event_id: self.db.last_insert_rowid(),
            session_id: sid.into(),
            turn_id: tid,
            kind: kind.into(),
            data,
        })
    }
    pub fn start_attempt(&mut self, sid: &str, id: &str, number: u32) -> Result<Event> {
        let s = self.metadata(sid)?;
        let t = s.turn.context("No current turn")?;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO attempts(id,session_id,turn_id,status,text) VALUES(?,?,?,'running','')",
            params![id, sid, t.id],
        )?;
        let data = json!({"attempt_id":id,"attempt":number});
        tx.execute("INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,'model_attempt_started',?)",params![sid,t.id,data.to_string()])?;
        let event = Event {
            event_id: tx.last_insert_rowid(),
            session_id: sid.into(),
            turn_id: Some(t.id),
            kind: "model_attempt_started".into(),
            data,
        };
        tx.commit()?;
        Ok(event)
    }
    pub fn attempt_delta(&mut self, sid: &str, id: &str, text: &str) -> Result<Event> {
        let tx = self.db.transaction()?;
        let tid: String = tx.query_row(
            "SELECT turn_id FROM attempts WHERE id=? AND session_id=? AND status='running'",
            params![id, sid],
            |r| r.get(0),
        )?;
        tx.execute("UPDATE attempts SET truncated=truncated OR length(text || ?)>16000,text=substr(text || ?,1,16000) WHERE id=?",params![text,text,id])?;
        let data = json!({"text":text,"attempt_id":id});
        tx.execute(
            "INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,'assistant_delta',?)",
            params![sid, tid, data.to_string()],
        )?;
        let e = Event {
            event_id: tx.last_insert_rowid(),
            session_id: sid.into(),
            turn_id: Some(tid),
            kind: "assistant_delta".into(),
            data,
        };
        tx.commit()?;
        Ok(e)
    }
    pub fn finish_attempt(
        &mut self,
        sid: &str,
        id: &str,
        status: &str,
        kind: Option<crate::provider::Failure>,
    ) -> Result<Event> {
        let tx = self.db.transaction()?;
        let tid: String = tx.query_row(
            "SELECT turn_id FROM attempts WHERE id=? AND session_id=?",
            params![id, sid],
            |r| r.get(0),
        )?;
        tx.execute(
            "UPDATE attempts SET status=? WHERE id=? AND session_id=?",
            params![status, id, sid],
        )?;
        let data = json!({"attempt_id":id,"status":status,"kind":kind});
        tx.execute("INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,'model_attempt_finished',?)",params![sid,tid,data.to_string()])?;
        let event = Event {
            event_id: tx.last_insert_rowid(),
            session_id: sid.into(),
            turn_id: Some(tid),
            kind: "model_attempt_finished".into(),
            data,
        };
        tx.commit()?;
        Ok(event)
    }
    pub fn interrupt_attempts(&mut self, sid: &str) -> Result<()> {
        self.db.execute(
            "UPDATE attempts SET status='interrupted' WHERE session_id=? AND status='running'",
            [sid],
        )?;
        Ok(())
    }
    pub fn attempts(&self, sid: &str) -> Result<Vec<Value>> {
        let mut q=self.db.prepare("SELECT id,turn_id,status,text,truncated FROM attempts WHERE session_id=? ORDER BY rowid DESC LIMIT 3")?;
        let rows=q.query_map([sid],|r|Ok(json!({"id":r.get::<_,String>(0)?,"turn_id":r.get::<_,String>(1)?,"status":r.get::<_,String>(2)?,"text":r.get::<_,String>(3)?,"truncated":r.get::<_,bool>(4)?})))?;
        rows.map(|r| Ok(r?)).collect()
    }
    /// Cursor counts canonical items, including hidden provider-private rows.
    /// Private reasoning is never exposed through the display history API.
    pub fn history_page(&self, sid: &str, after: usize) -> Result<Value> {
        self.metadata(sid)?;
        let total: usize = self.db.query_row(
            "SELECT COUNT(*) FROM history WHERE session_id=?",
            [sid],
            |r| r.get(0),
        )?;
        if after > total {
            return Err(HistoryCursorError::Index.into());
        }
        let mut q = self.db.prepare(
            "SELECT seq,data FROM history WHERE session_id=? AND seq>=? ORDER BY seq LIMIT 100",
        )?;
        let mut items = vec![];
        let mut bytes = 0;
        let mut cursor = after;
        for row in q.query_map(params![sid, after], |r| {
            Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))
        })? {
            let (seq, raw) = row?;
            let v: Value = serde_json::from_str(&raw)?;
            if v["type"] != "reasoning" {
                let display = match v["type"].as_str() {
                    Some("function_call") => {
                        json!({"type":"function_call","call_id":v["call_id"],"name":v["name"],"arguments":v["arguments"]})
                    }
                    Some("function_call_output") => {
                        json!({"type":"function_call_output","call_id":v["call_id"],"output":v["output"]})
                    }
                    _ if v["role"] == "user" || v["type"] == "message" => {
                        json!({"role":v["role"],"type":v["type"],"content":v["content"],"runtime_notice":v["_runtime_notice"]})
                    }
                    _ => {
                        cursor = seq + 1;
                        continue;
                    }
                };
                let size = serde_json::to_vec(&display)?.len();
                if !items.is_empty() && bytes + size > 512_000 {
                    break;
                }
                items.push(json!({"index":seq,"item":display}));
                bytes += size;
            }
            cursor = seq + 1;
        }
        Ok(json!({"items":items,"cursor":cursor,"has_more":cursor<total,"total_items":total}))
    }
    pub fn transcript_excerpt(&self, sid: &str, after: usize, offset: usize) -> Result<Value> {
        let page = self.history_page(sid, after)?;
        let Some(first) = page["items"].as_array().and_then(|a| a.first()) else {
            return Ok(
                json!({"next_index":page["cursor"],"next_offset":0,"has_more":page["has_more"],"text":""}),
            );
        };
        let raw = serde_json::to_string(&first["item"])?;
        let count = raw.chars().count();
        if offset > count {
            return Err(HistoryCursorError::Offset.into());
        }
        let text = raw.chars().skip(offset).take(8000).collect::<String>();
        let next = offset + text.chars().count();
        let index = first["index"].as_u64().unwrap();
        Ok(
            json!({"index":index,"offset":offset,"text":text,"item_complete":next==count,
            "next_index":if next==count{index+1}else{index},"next_offset":if next==count{0}else{next},
            "has_more":next<count||index+1<page["total_items"].as_u64().unwrap()}),
        )
    }
    pub fn accept(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
    ) -> Result<(Session, bool, Option<Event>)> {
        self.accept_with_limits(sid, key, text, None)
    }
    pub fn accept_with_limits(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
    ) -> Result<(Session, bool, Option<Event>)> {
        self.accept_with_safety(sid, key, text, limits, None)
    }
    pub fn accept_with_safety(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
    ) -> Result<(Session, bool, Option<Event>)> {
        self.accept_with_context(sid, key, text, limits, safety, Default::default())
    }
    pub fn accept_with_context(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
        context: crate::turn_options::Context,
    ) -> Result<(Session, bool, Option<Event>)> {
        context.validate()?;
        if let Some(parts) = &context.content {
            crate::attachments::validate_references(parts, |id| {
                let blob = self.input_blob(sid, id, crate::attachments::Upload::Stat)?;
                anyhow::ensure!(blob.sealed, "Attachment upload is incomplete");
                Ok(blob.metadata)
            })?;
        }
        let context_digest = context.digest()?;
        if let Some(config) = &safety {
            config.validate()?;
        }

        if let Some(l) = &limits {
            l.validate()?;
        }
        let mut s = self.get(sid)?;
        let existing = self.db.query_row(
            "SELECT text,turn_id FROM submissions WHERE session_id=? AND submission_id=?",
            params![sid, key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        );
        if let Ok((old, tid)) = existing {
            let requested:Option<crate::budget::Limits>=self.db.query_row("SELECT data FROM events WHERE turn_id=? AND kind='turn_accepted' ORDER BY id LIMIT 1",[&tid],|r|r.get::<_,String>(0)).optional()?.map(|raw|->Result<_>{Ok(serde_json::from_str::<Value>(&raw)?["limits"].clone())}).transpose()?.map(serde_json::from_value).transpose()?.flatten();
            let requested_safety:Option<crate::safety::Config>=self.db.query_row("SELECT data FROM events WHERE turn_id=? AND kind='turn_accepted' ORDER BY id LIMIT 1",[&tid],|r|r.get::<_,String>(0)).optional()?.map(|raw|->Result<_>{Ok(serde_json::from_str::<Value>(&raw)?["safety"].clone())}).transpose()?.filter(|v|!v.is_null()).map(serde_json::from_value).transpose()?;
            let old_context_digest = self.db.query_row("SELECT data FROM events WHERE turn_id=? AND kind='turn_accepted' ORDER BY id LIMIT 1", [&tid], |r| r.get::<_, String>(0)).optional()?
                .map(|raw| -> Result<_> { Ok(serde_json::from_str::<Value>(&raw)?["context_digest"].as_str().map(str::to_owned)) }).transpose()?.flatten()
                .unwrap_or(crate::turn_options::Context::default().digest()?);
            if old != text
                || requested != limits
                || requested_safety != safety
                || old_context_digest != context_digest
            {
                bail!("Submission ID reused with different text");
            }
            if s.turn.as_ref().is_some_and(|t| t.id == tid) {
                return Ok((s, false, None));
            }
            let raw:String=self.db.query_row("SELECT data FROM events WHERE turn_id=? AND kind IN ('turn_completed','turn_recovered') ORDER BY id DESC LIMIT 1",[&tid],|r|r.get(0))?;
            let event: Value = serde_json::from_str(&raw)?;
            // Return the original durable identity without altering current session state.
            s.turn = Some(Turn {
                steering: vec![],
                provider_error: None,
                instruction_addendum: context.instruction_addendum.clone(),
                auto_approver_context: context.auto_approver_context.clone(),
                compaction: context.compaction.clone(),
                output: context.output.clone(),
                pending_safety_result: None,
                safety: s.safety.merge(&safety.clone().unwrap_or_default())?,
                safety_retries: 0,
                budget: crate::budget::State::new(s.package.limits.as_ref(), limits.clone())?,
                observation: None,
                id: tid,
                submission_id: key.into(),
                text: old,
                status: event["status"].as_str().unwrap_or("interrupted").into(),
                iterations: 0,
                queue: vec![],
                provider_attempts: 0,
                compactions: 0,
                continuations: 0,
                reviewer_denials: 0,
            });
            return Ok((s, false, None));
        }
        if s.closed {
            bail!("Session is closed");
        }
        if s.provider_blocked {
            bail!("Provider safety block requires operator review; this session cannot dispatch more actions");
        }
        if s.turn.as_ref().is_some_and(|t| !terminal(&t.status)) {
            bail!("Session busy; respond or cancel first");
        }
        if let Some((next, _)) = self.team_next(sid)? {
            anyhow::ensure!(next == key, "Queued team work must be consumed first");
        }
        crate::safety::reconcile_pending_result(&mut s);
        // Reconcile unresolved provider calls from an interrupted/failed run, without executing them.
        if let Some(t) = &s.turn {
            for c in &t.queue {
                s.history.push(json!({"type":"function_call_output","call_id":c["call_id"],"output":"Previous turn interrupted; action outcome unknown, do not assume success."}));
            }
        }
        let mut input = json!({"role":"user","content":context.content.as_ref().map(|p|crate::attachments::history(p)).unwrap_or_else(||json!(text))});
        if crate::assistant_tools::admit(&mut s, key, text, crate::assistant_tools::now())? {
            input["_runtime_notice"] = json!("scheduled_task");
        }
        if let Some(delivery) = sqlite_teams::notice(&self.db, sid, key)? {
            let expected: String = self.db.query_row(
                "SELECT text FROM team_queue WHERE session_id=? AND id=?",
                params![sid, key],
                |r| r.get(0),
            )?;
            anyhow::ensure!(text == expected, "Team delivery text changed");
            input["_runtime_notice"] = json!("team_delivery");
            input["_team_delivery"] = delivery;
        }
        let changes = context
            .retained_context
            .as_ref()
            .map(|entries| crate::turn_options::reconcile(&mut s, entries))
            .unwrap_or_default();
        let tx = self.db.transaction()?;
        if s.package.memory && s.integrations.memory_provider.is_none() {
            let bank = sqlite_assistant::load_bank(&tx, &crate::assistant_tools::scope(&s))?;
            crate::turn_options::reconcile_memory(&mut s, &bank);
        }
        if !s.integrations.conversation_sinks.is_empty() {
            s.integrations.capture_start = Some(s.history.len());
        }
        s.history.push(input);
        // A bookkeeping decision belongs to the old turn, not the next task.
        s.compaction_action = None;
        if let Some(member) = &mut s.agent_team {
            member.waiting = None;
        }
        s.turn = Some(Turn {
            steering: vec![],
            provider_error: None,
            instruction_addendum: context.instruction_addendum.clone(),
            auto_approver_context: context.auto_approver_context.clone(),
            compaction: context.compaction.clone(),
            output: context.output.clone(),
            pending_safety_result: None,
            safety: s.safety.merge(&safety.clone().unwrap_or_default())?,
            safety_retries: 0,
            budget: crate::budget::State::new(s.package.limits.as_ref(), limits.clone())?,
            observation: None,
            id: crate::id("t"),
            submission_id: key.into(),
            text: text.into(),
            status: "accepted".into(),
            iterations: 0,
            queue: vec![],
            provider_attempts: 0,
            compactions: 0,
            continuations: 0,
            reviewer_denials: 0,
        });
        sqlite_agent_team::ensure_admission(&tx, &s)?;
        if let Some(parts) = &context.content {
            for part in parts {
                if let crate::attachments::Part::Image { attachment_id }
                | crate::attachments::Part::Document { attachment_id } = part
                {
                    tx.execute(
                        "UPDATE input_attachments SET referenced=1 WHERE session_id=? AND id=?",
                        params![sid, attachment_id],
                    )?;
                }
            }
        }
        Self::append_history(&tx, &s)?;
        tx.execute("UPDATE team_queue SET status='accepted' WHERE session_id=? AND id=? AND status='queued'", params![sid,key])?;
        tx.execute(
            "INSERT INTO submissions VALUES(?,?,?,?)",
            params![sid, key, text, s.turn.as_ref().unwrap().id],
        )?;
        tx.execute(
            "UPDATE sessions SET data=? WHERE id=?",
            params![serde_json::to_string(&s)?, sid],
        )?;
        let tid = s.turn.as_ref().unwrap().id.clone();
        let mut accepted = json!({"limits":limits,"safety":safety,"context_digest":context_digest});
        if !changes.is_empty() {
            accepted["context_changes"] = json!(changes);
            accepted["retained_keys"] = json!(s.retained_context.keys().collect::<Vec<_>>());
        }
        tx.execute(
            "INSERT INTO events(session_id,turn_id,kind,data) VALUES(?,?,?,?)",
            params![sid, tid, "turn_accepted", accepted.to_string()],
        )?;
        let e = Event {
            event_id: tx.last_insert_rowid(),
            session_id: sid.into(),
            turn_id: Some(tid),
            kind: "turn_accepted".into(),
            data: accepted,
        };
        tx.commit()?;
        Ok((s, true, Some(e)))
    }
    pub fn cursor(&self, sid: &str) -> Result<i64> {
        Ok(self.db.query_row(
            "SELECT COALESCE(MAX(id),0) FROM events WHERE session_id=?",
            [sid],
            |r| r.get(0),
        )?)
    }
    pub fn has_submission(&self, sid: &str, key: &str) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM submissions WHERE session_id=? AND submission_id=?)",
            params![sid, key],
            |r| r.get(0),
        )?)
    }
    pub fn events(&self, sid: &str, after: i64) -> Result<Vec<Event>> {
        self.metadata(sid)?;
        if after < 0 || after > self.cursor(sid)? {
            bail!("Invalid cursor");
        }
        let mut q=self.db.prepare("SELECT id,turn_id,kind,data FROM events WHERE session_id=? AND id>? ORDER BY id LIMIT 500")?;
        let rows = q.query_map(params![sid, after], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, String>(3)?))
        })?;
        let mut result = Vec::new();
        let mut bytes = 0usize;
        for r in rows {
            let (id, tid, kind, data) = r?;
            if !result.is_empty() && bytes + data.len() > 512000 {
                break;
            }
            bytes += data.len();
            result.push(Event {
                event_id: id,
                session_id: sid.into(),
                turn_id: tid,
                kind,
                data: serde_json::from_str(&data)?,
            });
        }
        Ok(result)
    }
    pub fn recover(&mut self) -> Result<()> {
        for mut s in self.list()? {
            self.interrupt_attempts(&s.id)?;
            if let Some(t) = &mut s.turn {
                if !terminal(&t.status)
                    && !matches!(t.status.as_str(), "waiting_agents" | "resuming_agents")
                {
                    let pending = s
                        .interactions
                        .iter()
                        .any(|i| i.turn_id == t.id && i.response.is_none());
                    t.status = if matches!(t.status.as_str(), "waiting" | "recoverable") && pending
                    {
                        "recoverable"
                    } else {
                        "interrupted"
                    }
                    .into();
                    if let Some(receipt) = t.pending_safety_result.take() {
                        s.history.push(json!({"type":"function_call_output","call_id":receipt["call_id"],"output":json!({"executed":true,"outputBlocked":true,"code":"INSPECTION_INTERRUPTED","message":"The internal operation completed, but its result was not released before restart. Do not repeat the action."}).to_string()}));
                    }
                    // Match the PostgreSQL recovery contract. Delivery loss is
                    // not proof of failure: a started call without a durable
                    // result becomes model-visible unknown, never replayable.
                    let mut remaining = vec![];
                    let mut unknown = 0;
                    for call in &t.queue {
                        if s.history.iter().any(|v| {
                            v["type"] == "function_call_output" && v["call_id"] == call["call_id"]
                        }) {
                            continue;
                        }
                        let started: bool = self.db.query_row(
                            "SELECT EXISTS(SELECT 1 FROM events WHERE session_id=?1 AND turn_id=?2 AND kind='tool_started' AND json_extract(data,'$.call_id')=?3)",
                            params![s.id, t.id, call["call_id"].as_str().context("Invalid saved call ID")?], |r| r.get(0))?;
                        if started {
                            let output = json!({"type":"tool_outcome_unknown","tool_call_id":call["call_id"],"tool":call["name"],"source":"harness_recovery","may_still_be_running":true,"message":"No durable result was recorded. The operation may have completed, failed, or still be running. Inspect the original environment before deciding how to continue. This is not permission to retry."});
                            s.history.push(json!({"type":"function_call_output","call_id":call["call_id"],"output":output.to_string()}));
                            unknown += 1;
                        } else {
                            remaining.push(call.clone());
                        }
                    }
                    t.queue = remaining;
                    let status = t.status.clone();
                    self.save(&s,"turn_recovered",json!({"status":status,"outcome_unknown_count":unknown,"automatic_replay":false,"shell_state":"not guaranteed across runtime restart"}))?;
                }
            }
        }
        Ok(())
    }
}

impl StateStore for Store {
    fn claim_conversation(&mut self, now: i64) -> Result<Option<crate::conversation::Job>> {
        use crate::conversation::*;
        let next = self
            .db
            .query_row(READY, [now], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i32>(4)?,
                ))
            })
            .optional()?;
        let Some((sid, dest, seq, raw, attempt)) = next else {
            return Ok(None);
        };
        let Ok(reference) = serde_json::from_str::<Reference>(&raw) else {
            self.db.execute(GAP, params![sid, dest, seq])?;
            return Ok(None);
        };
        let mut s = self.metadata(&sid)?;
        s.history = self
            .db
            .prepare(HISTORY)?
            .query_map(
                params![sid, reference.first as i64, reference.end as i64],
                |r| r.get::<_, String>(0),
            )?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect::<Result<Vec<_>>>()?;
        let Ok(job) = reference.job(&s, seq, attempt) else {
            self.db.execute(GAP, params![sid, dest, seq])?;
            return Ok(None);
        };
        self.db.execute(
            &CLAIM.replace('$', "?"),
            params![sid, dest, seq, now + 30000, job.lease],
        )?;
        Ok(Some(job))
    }
    fn settle_conversation(&mut self, r: crate::conversation::Settlement) -> Result<()> {
        use crate::conversation::*;
        let tx = self.db.transaction()?;
        let changed = tx.execute(
            &SETTLE.replace('$', "?"),
            params![r.sid, r.dest, r.seq, r.state, r.due, r.lease],
        )?;
        if changed == 1 && r.state == "sent" {
            tx.execute(PRUNE, params![r.sid, r.dest, r.seq])?;
        }
        tx.commit()?;
        Ok(())
    }
    fn conversation_health(&self, sid: &str) -> Result<Value> {
        let mut q = self.db.prepare(crate::conversation::HEALTH)?;
        let mut counts = json!({"pending":0,"blocked":0,"sent":0});
        for row in q.query_map([sid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
            let (state, n) = row?;
            counts[state] = json!(n);
        }
        Ok(counts)
    }
    fn supports_memory_management(&self) -> bool {
        true
    }
    fn manage_memory(
        &mut self,
        sid: &str,
        command: crate::assistant_tools::MemoryCommand,
    ) -> Result<crate::assistant_tools::MemoryBank> {
        self.manage_session_memory(sid, command)
    }
    fn supports_input_attachments(&self) -> bool {
        cfg!(feature = "attachments")
    }

    fn delete_session(&mut self, sid: &str) -> Result<DeletedSession> {
        let s = self.metadata(sid)?;
        // A conversation with helpers (sub-agents) is deleted with them: the helpers worked
        // on what the user asked and were told about it, so nothing of it is left behind.
        // The team record and its messages go too. A helper alone is not deleted: the team
        // would point at a conversation that is gone.
        let mut family = vec![(sid.to_owned(), None::<String>)];
        let mut team = None;
        if let Some(member) = &s.agent_team {
            let raw: Option<String> = self
                .db
                .query_row(
                    "SELECT data FROM agent_teams WHERE id=?",
                    [&member.team_id],
                    |r| r.get(0),
                )
                .optional()?;
            let doc: crate::agent_team::Document =
                serde_json::from_str(&raw.context("The session's agent team record is missing")?)?;
            if member.agent_id != doc.lead {
                let lead = doc.roster.instance(&doc.lead).map(|i| i.session_id.clone());
                let mut kept = DeletedSession::refused(match &lead {
                    Some(lead) => format!(
                        "the session is a helper (sub-agent `{}`) of conversation `{lead}`; delete that conversation, and its helpers go with it",
                        member.agent_id
                    ),
                    None => format!(
                        "the session is a helper (sub-agent `{}`) of another conversation",
                        member.agent_id
                    ),
                });
                kept.part_of = lead;
                return Ok(kept);
            }
            for helper in doc.roster.instances() {
                if helper.agent_id == doc.lead {
                    continue;
                }
                if helper.phase == crate::team_coordination::Phase::Reserved {
                    return Ok(DeletedSession::refused(format!(
                        "its helper `{}` is still starting",
                        helper.agent_id
                    )));
                }
                family.push((helper.session_id.clone(), Some(helper.agent_id.clone())));
            }
            team = Some(doc.id);
        }
        let table = |name: &str| -> Result<bool> {
            Ok(self.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
                [name],
                |r| r.get(0),
            )?)
        };
        let teams = table("team_members")?;
        let mut present = vec![];
        for (id, helper) in &family {
            let whose = |why: &str| match helper {
                Some(agent) => format!("its helper `{agent}` {why}"),
                None => format!("the session {why}"),
            };
            // A helper whose session was never made has nothing to delete.
            let Ok(member) = self.metadata(id) else {
                continue;
            };
            if member.turn.as_ref().is_some_and(|t| !terminal(&t.status)) {
                return Ok(DeletedSession::refused(whose(
                    "has a turn that has not ended",
                )));
            }
            let raw: String =
                self.db
                    .query_row("SELECT data FROM sessions WHERE id=?", [id], |r| r.get(0))?;
            let raw: Value = serde_json::from_str(&raw)?;
            if raw.get("compliance").is_some_and(Value::is_object) {
                return Ok(DeletedSession::refused(whose(
                    "is under compliance capture, whose records have their own retention",
                )));
            }
            if teams
                && self.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM team_members WHERE session_id=?)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Ok(DeletedSession::refused(whose("belongs to a team")));
            }
            present.push(id.clone());
        }
        let mut tables = vec!["events", "history", "attempts", "submissions"];
        for optional in [
            "safety_observers",
            "team_cancels",
            "input_attachments",
            "session_labels",
            "send_labels",
            "turn_stops",
        ] {
            if table(optional)? {
                tables.push(optional);
            }
        }
        let messages = table("agent_team_messages")?;
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut entries = 0;
        for id in &present {
            for name in &tables {
                let n = tx.execute(&format!("DELETE FROM {name} WHERE session_id=?"), [id])?;
                if *name == "events" {
                    entries += n;
                }
            }
            tx.execute("DELETE FROM sessions WHERE id=?", [id])?;
        }
        if let Some(team) = &team {
            tx.execute("DELETE FROM agent_teams WHERE id=?", [team])?;
            if messages {
                tx.execute("DELETE FROM agent_team_messages WHERE team=?", [team])?;
            }
        }
        tx.commit()?;
        Ok(DeletedSession {
            deleted: true,
            entries,
            refused: None,
            sessions: present,
            part_of: None,
        })
    }

    fn set_session_labels(&mut self, sid: &str, labels: &str) -> Result<()> {
        self.db.execute(
            "INSERT INTO session_labels(session_id,data) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET data=excluded.data",
            params![sid, labels],
        )?;
        Ok(())
    }
    fn session_labels(&self, sid: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT data FROM session_labels WHERE session_id=?",
                params![sid],
                |r| r.get(0),
            )
            .optional()?)
    }
    fn put_send_labels(&mut self, sid: &str, submission_id: &str, labels: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR IGNORE INTO send_labels(session_id,submission_id,data) VALUES(?,?,?)",
            params![sid, submission_id, labels],
        )?;
        Ok(())
    }
    fn turn_labels(&self, sid: &str, tid: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT l.data FROM submissions s JOIN send_labels l ON l.session_id=s.session_id AND l.submission_id=s.submission_id
                 WHERE s.session_id=? AND s.turn_id=? ORDER BY s.rowid LIMIT 1",
                params![sid, tid],
                |r| r.get(0),
            )
            .optional()?)
    }
    fn set_turn_stop(&mut self, sid: &str, tid: &str, by: &str) -> Result<()> {
        self.db.execute(
            "INSERT OR IGNORE INTO turn_stops(session_id,turn_id,by) VALUES(?,?,?)",
            params![sid, tid, by],
        )?;
        Ok(())
    }
    fn turn_stop(&self, sid: &str, tid: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT by FROM turn_stops WHERE session_id=? AND turn_id=?",
                params![sid, tid],
                |r| r.get(0),
            )
            .optional()?)
    }
    fn set_turn_labels(&mut self, sid: &str, tid: &str, labels: &str) -> Result<bool> {
        let submission: Option<String> = self
            .db
            .query_row(
                "SELECT submission_id FROM submissions WHERE session_id=? AND turn_id=? ORDER BY rowid LIMIT 1",
                params![sid, tid],
                |r| r.get(0),
            )
            .optional()?;
        let Some(submission) = submission else {
            return Ok(false);
        };
        self.db.execute(
            "INSERT INTO send_labels(session_id,submission_id,data) VALUES(?,?,?) ON CONFLICT(session_id,submission_id) DO UPDATE SET data=excluded.data",
            params![sid, submission, labels],
        )?;
        Ok(true)
    }

    fn turn_request(&self, sid: &str, tid: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT text FROM submissions WHERE session_id=? AND turn_id=? ORDER BY rowid LIMIT 1",
                params![sid, tid],
                |r| r.get(0),
            )
            .optional()?)
    }

    fn sessions_idle_before(&self, cutoff_ms: i64, limit: usize) -> Result<Vec<String>> {
        let mut statement = self.db.prepare(
            "SELECT id FROM (SELECT s.id, (SELECT e.created_ms FROM events e WHERE e.session_id=s.id ORDER BY e.id DESC LIMIT 1) AS last FROM sessions s)
             WHERE last IS NOT NULL AND last<?1 ORDER BY last LIMIT ?2",
        )?;
        let ids = statement.query_map(params![cutoff_ms, limit as i64], |r| r.get(0))?;
        Ok(ids.collect::<rusqlite::Result<Vec<String>>>()?)
    }

    fn list_runs(&self, q: &RunQuery) -> Result<Vec<RunRow>> {
        let limit = q.limit.clamp(1, MAX_RUN_PAGE) as i64;
        let mut statement = self.db.prepare(
            "SELECT a.id,a.session_id,a.turn_id,a.created_ms,json_extract(s.data,'$.coworker'),e.created_ms,json_extract(e.data,'$.status'),
                    json_extract(s.data,'$.model'),json_extract(s.data,'$.workspace'),COALESCE(json_type(s.data,'$.agent_team'),'null')<>'null',e.id
             FROM events a JOIN sessions s ON s.id=a.session_id
             LEFT JOIN events e ON e.id=(SELECT MAX(x.id) FROM events x WHERE x.kind='turn_completed' AND x.session_id=a.session_id AND x.turn_id=a.turn_id)
             WHERE a.kind='turn_accepted'
               AND (?1 IS NULL OR a.id<?1)
               AND (?2 IS NULL OR a.created_ms>=?2)
               AND (?3 IS NULL OR a.created_ms<?3)
               AND (?4 IS NULL OR json_extract(s.data,'$.coworker')=?4)
               AND (?5 IS NULL OR a.session_id=?5)
               AND (?6 IS NULL OR (?6='running' AND e.id IS NULL) OR json_extract(e.data,'$.status')=?6)
             ORDER BY a.id DESC LIMIT ?7",
        )?;
        let rows = statement.query_map(
            params![
                q.before,
                q.since_ms,
                q.until_ms,
                q.agent,
                q.session_id,
                q.status,
                limit
            ],
            |r| {
                Ok(RunRow {
                    cursor: r.get(0)?,
                    session_id: r.get(1)?,
                    turn_id: r.get(2)?,
                    started_ms: r.get(3)?,
                    agent: r.get(4)?,
                    ended_ms: r.get(5)?,
                    status: r.get(6)?,
                    model: r.get(7)?,
                    workspace: r.get(8)?,
                    team_member: r.get(9)?,
                    end_cursor: r.get(10)?,
                })
            },
        )?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    fn turn_entries(
        &self,
        sid: &str,
        tid: &str,
        (first, last): (i64, Option<i64>),
        kinds: &[&str],
    ) -> Result<Vec<TimedEntry>> {
        // The session's index reads only the turn's own stretch of the journal.
        let mut statement = self.db.prepare(
            "SELECT id,kind,data,created_ms FROM events WHERE session_id=?1 AND id>=?3 AND (?4 IS NULL OR id<=?4) AND turn_id=?2 ORDER BY id",
        )?;
        let mut out = vec![];
        let mut rows = statement.query(params![sid, tid, first, last])?;
        while let Some(row) = rows.next()? {
            let kind: String = row.get(1)?;
            if !kinds.contains(&kind.as_str()) {
                continue;
            }
            let data: String = row.get(2)?;
            out.push(TimedEntry {
                id: row.get(0)?,
                kind,
                data: serde_json::from_str(&data)?,
                created_ms: row.get(3)?,
            });
            if out.len() >= MAX_TURN_ENTRIES {
                break;
            }
        }
        Ok(out)
    }

    fn input_attachment(
        &mut self,
        sid: &str,
        id: &str,
        request: crate::attachments::Upload,
    ) -> Result<crate::attachments::Blob> {
        self.input_blob(sid, id, request)
    }

    fn has_turn(&self, sid: &str, tid: &str) -> Result<bool> {
        self.metadata(sid)?;
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM submissions WHERE session_id=? AND turn_id=?)",
            params![sid, tid],
            |r| r.get(0),
        )?)
    }

    fn observation_children(
        &self,
        sid: &str,
        tid: &str,
    ) -> Result<Vec<crate::observation_links::ChildLink>> {
        let session = self.metadata(sid)?;
        let Some(member) = session.agent_team else {
            return Ok(vec![]);
        };
        let raw: String = self.db.query_row(
            "SELECT data FROM agent_teams WHERE id=?",
            [member.team_id],
            |r| r.get(0),
        )?;
        let mut children =
            crate::observation_links::children(&serde_json::from_str(&raw)?, sid, tid);
        for child in &mut children {
            child.child_turn_id = self.db.query_row(
                "SELECT turn_id FROM events WHERE session_id=? AND kind='turn_accepted' ORDER BY id LIMIT 1",
                [&child.child_session_id], |r| r.get(0),
            ).optional()?.flatten();
        }
        Ok(children)
    }

    fn observer_sessions(&self) -> Result<Vec<Session>> {
        Store::observer_sessions(self)
    }
    fn pending_observers(&self, sid: &str) -> Result<Vec<Value>> {
        Store::pending_observers(self, sid)
    }
    fn settle_observer(&mut self, sid: &str, receipt: &Value, success: bool) -> Result<()> {
        Store::settle_observer(self, sid, receipt, success)
    }
    fn compliance_sessions(&self, after: &str) -> Result<Vec<Session>> {
        Store::compliance_sessions(self, after)
    }
    fn claim_compliance_export(
        &mut self,
        sid: &str,
        sink: &str,
        binding: &str,
        token: &str,
    ) -> Result<Option<crate::compliance::delivery::Batch>> {
        Store::claim_compliance_export(self, sid, sink, binding, token)
    }
    fn settle_compliance_export(
        &mut self,
        sid: &str,
        sink: &str,
        token: &str,
        success: bool,
    ) -> Result<()> {
        Store::settle_compliance_export(self, sid, sink, token, success)
    }
    fn compliance_delivery_health(&self, sid: &str) -> Result<Value> {
        Store::compliance_delivery_health(self, sid)
    }
    fn compliance_page(&self, sid: &str, query: crate::compliance::Query) -> Result<Value> {
        Store::compliance_page(self, sid, query)
    }
    fn supports_agent_teams(&self) -> bool {
        true
    }
    fn agent_team(
        &mut self,
        sid: &str,
        operation: &str,
        args: &Value,
        call: Option<(&str, &Value)>,
    ) -> Result<Value> {
        Store::agent_team(self, sid, operation, args, call)
    }

    fn assistant_call(
        &mut self,
        sid: &str,
        tid: &str,
        call: &Value,
        args: &Value,
    ) -> Result<Event> {
        Store::assistant_call(self, sid, tid, call, args)
    }
    fn agent_run(&self, sid: &str, submission: Option<&str>) -> Result<Option<Value>> {
        self.metadata(sid)?;
        let raw: Option<String> = self.db.query_row(
            "SELECT data FROM events WHERE session_id=? AND kind='agent_run_state' AND (? IS NULL OR json_extract(data,'$.submission_id')=?) ORDER BY id DESC LIMIT 1",
            params![sid, submission, submission], |r| r.get(0)
        ).optional()?;
        raw.map(|s| serde_json::from_str(&s).map_err(Into::into))
            .transpose()
    }
    fn supports_teams(&self) -> bool {
        true
    }
    fn team_create(&mut self, r: crate::team_service::Create) -> Result<Value> {
        Store::team_create(self, r)
    }
    fn team_snapshot(&self, id: &str) -> Result<Value> {
        Store::team_snapshot(self, id)
    }
    fn team_command(&mut self, id: &str, c: crate::team_service::Command) -> Result<Value> {
        Store::team_command(self, id, c)
    }
    fn team_events(&self, id: &str, after: i64) -> Result<Value> {
        Store::team_events(self, id, after)
    }
    fn team_context(&self, sid: &str) -> Result<Option<crate::teams::Context>> {
        Store::team_context(self, sid)
    }
    fn team_call(&mut self, sid: &str, tid: &str, call: &Value, args: &Value) -> Result<Event> {
        Store::team_call(self, sid, tid, call, args)
    }
    fn team_tick(&mut self) -> Result<()> {
        Store::team_tick(self)
    }
    fn team_next(&self, sid: &str) -> Result<Option<(String, String)>> {
        Store::team_next(self, sid)
    }
    fn team_cancellations(&self) -> Result<Vec<(String, String)>> {
        Store::team_cancellations(self)
    }
    fn team_cancel_settled(&mut self, sid: &str, tid: &str) -> Result<()> {
        Store::team_cancel_settled(self, sid, tid)
    }
    fn get(&self, id: &str) -> Result<Session> {
        Store::get(self, id)
    }
    fn metadata(&self, id: &str) -> Result<Session> {
        Store::metadata(self, id)
    }
    fn list(&self) -> Result<Vec<Session>> {
        Store::list(self)
    }
    fn list_metadata(&self) -> Result<Vec<Session>> {
        Store::list_metadata(self)
    }
    fn recent_messages(&self, sid: &str) -> Result<(Vec<Value>, bool)> {
        Store::recent_messages(self, sid)
    }
    fn save(&mut self, s: &Session, kind: &str, data: Value) -> Result<Event> {
        Store::save(self, s, kind, data)
    }
    fn append_event(&mut self, sid: &str, kind: &str, data: Value) -> Result<Event> {
        Store::append_event(self, sid, kind, data)
    }
    fn start_attempt(&mut self, sid: &str, id: &str, number: u32) -> Result<Event> {
        Store::start_attempt(self, sid, id, number)
    }
    fn attempt_delta(&mut self, sid: &str, id: &str, text: &str) -> Result<Event> {
        Store::attempt_delta(self, sid, id, text)
    }
    fn finish_attempt(
        &mut self,
        sid: &str,
        id: &str,
        status: &str,
        kind: Option<crate::provider::Failure>,
    ) -> Result<Event> {
        Store::finish_attempt(self, sid, id, status, kind)
    }
    fn interrupt_attempts(&mut self, sid: &str) -> Result<()> {
        Store::interrupt_attempts(self, sid)
    }
    fn attempts(&self, sid: &str) -> Result<Vec<Value>> {
        Store::attempts(self, sid)
    }
    fn history_page(&self, sid: &str, after: usize) -> Result<Value> {
        Store::history_page(self, sid, after)
    }
    fn transcript_excerpt(&self, sid: &str, after: usize, offset: usize) -> Result<Value> {
        Store::transcript_excerpt(self, sid, after, offset)
    }
    fn accept(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
    ) -> Result<(Session, bool, Option<Event>)> {
        Store::accept(self, sid, key, text)
    }
    fn accept_with_limits(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
    ) -> Result<(Session, bool, Option<Event>)> {
        Store::accept_with_limits(self, sid, key, text, limits)
    }
    fn accept_with_safety(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
    ) -> Result<(Session, bool, Option<Event>)> {
        Store::accept_with_safety(self, sid, key, text, limits, safety)
    }
    fn accept_with_context(
        &mut self,
        sid: &str,
        key: &str,
        text: &str,
        limits: Option<crate::budget::Limits>,
        safety: Option<crate::safety::Config>,
        context: crate::turn_options::Context,
    ) -> Result<(Session, bool, Option<Event>)> {
        Store::accept_with_context(self, sid, key, text, limits, safety, context)
    }
    fn cursor(&self, sid: &str) -> Result<i64> {
        Store::cursor(self, sid)
    }
    fn has_submission(&self, sid: &str, key: &str) -> Result<bool> {
        Store::has_submission(self, sid, key)
    }
    fn events(&self, sid: &str, after: i64) -> Result<Vec<Event>> {
        Store::events(self, sid, after)
    }
    fn recover(&mut self) -> Result<()> {
        Store::recover(self)
    }
}

impl Store {
    fn input_blob(
        &mut self,
        sid: &str,
        id: &str,
        request: crate::attachments::Upload,
    ) -> Result<crate::attachments::Blob> {
        use crate::attachments::*;
        anyhow::ensure!(cfg!(feature = "attachments"), "Attachments disabled");
        let session = self.metadata(sid)?;
        let stat = matches!(&request, Upload::Stat);
        let writable = !stat && !session.closed;
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if writable {
            tx.execute(
                "DELETE FROM input_attachments WHERE session_id=? AND referenced=0 AND created<?",
                params![sid, now_ms().saturating_sub(86400000)],
            )?;
        }
        let old = tx
            .query_row(
                "SELECT metadata,data,sealed FROM input_attachments WHERE session_id=? AND id=?",
                params![sid, id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Vec<u8>>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                },
            )
            .optional()?
            .map(|(m, bytes, sealed)| -> Result<_> {
                Ok(Blob {
                    metadata: serde_json::from_str(&m)?,
                    bytes,
                    sealed,
                })
            })
            .transpose()?;
        if session.closed && !stat {
            anyhow::ensure!(
                matches!(&request, Upload::Begin { .. }) && old.as_ref().is_some_and(|b| b.sealed),
                "Session closed"
            );
        }
        if old.is_none() {
            if let Upload::Begin { metadata } = &request {
                let count: usize = tx.query_row(
                    "SELECT count(*) FROM input_attachments WHERE session_id=?",
                    [sid],
                    |r| r.get(0),
                )?;
                anyhow::ensure!(
                    count < MAX_SESSION_FILES,
                    "Session attachment count limit exceeded"
                );
                let total:usize=tx.query_row("SELECT COALESCE(SUM(json_extract(metadata,'$.size')),0) FROM input_attachments WHERE session_id=?",[sid],|r|r.get(0))?;
                anyhow::ensure!(
                    total.saturating_add(metadata.size) <= MAX_SESSION,
                    "Session attachment quota exceeded"
                );
            }
        }
        let blob = apply(id, old, request)?;
        if writable {
            tx.execute("INSERT INTO input_attachments(session_id,id,metadata,data,sealed,created) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,id) DO UPDATE SET data=excluded.data,sealed=excluded.sealed",params![sid,id,serde_json::to_string(&blob.metadata)?,blob.bytes,blob.sealed,now_ms()])?;
        }
        tx.commit()?;
        Ok(blob)
    }
}

#[cfg(test)]
mod conversation_queue_tests {
    use super::*;
    use crate::conversation::INSERT;

    #[test]
    fn an_unreadable_stream_or_full_backlog_does_not_starve_other_destinations() -> Result<()> {
        let mut store = Store::memory()?;
        for seq in 1..=1028 {
            store
                .db
                .execute(INSERT, params!["s", "unavailable", seq, "invalid", true])?;
        }
        store
            .db
            .execute(INSERT, params!["s", "other", 2000, "invalid", true])?;
        // An explicit close with no sampled turns has nothing to deliver.
        store
            .db
            .execute(INSERT, params!["s", "empty", 2001, "invalid", false])?;
        let health = store.conversation_health("s")?;
        assert_eq!(health["pending"], 1025);
        assert_eq!(health["gap"], 1);
        for _ in 0..2 {
            assert!(store.claim_conversation(1)?.is_none());
        }
        // Both invalid heads were isolated, without advancing the first stream.
        assert_eq!(store.conversation_health("s")?["gap"], 3);
        Ok(())
    }
}
