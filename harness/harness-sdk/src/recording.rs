//! Optional local recording configuration. Does not initialize storage on import.
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordingConfig {
    #[serde(default = "evaluation_capacity")]
    pub max_pending_evaluations: u32,
    #[serde(default = "retention")]
    pub evaluation_retention_days: u16,
    #[serde(default)]
    pub evaluation_sinks: Vec<EvaluationSink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidencePolicy>,
    #[serde(default)]
    pub evaluations: bool,
    pub database: RecordingDatabase,
    #[serde(default = "deployment")]
    pub deployment: String,
    #[serde(default = "retention")]
    pub retention_days: u16,
    #[serde(default = "capacity")]
    pub queue_capacity: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum RecordingDatabase {
    Sqlite {
        path: PathBuf,
    },
    Postgres {
        connection_env: String,
        schema: String,
        ca_file: Option<PathBuf>,
        #[serde(default)]
        loopback_plaintext: bool,
    },
}
fn deployment() -> String {
    "sdk".into()
}
fn evaluation_capacity() -> u32 {
    10_000
}
fn retention() -> u16 {
    30
}
fn capacity() -> usize {
    1024
}
impl RecordingConfig {
    pub fn sqlite(path: impl Into<PathBuf>) -> Self {
        Self {
            database: RecordingDatabase::Sqlite { path: path.into() },
            evaluations: false,
            max_pending_evaluations: evaluation_capacity(),
            evaluation_retention_days: retention(),
            evaluation_sinks: vec![],
            evidence: None,
            deployment: deployment(),
            retention_days: retention(),
            queue_capacity: capacity(),
        }
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=1_000_000).contains(&self.max_pending_evaluations),
            "Invalid evaluation backlog limit"
        );
        ensure!(
            !self.deployment.is_empty()
                && self.deployment.len() <= 64
                && self
                    .deployment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
            "Invalid recording deployment"
        );
        ensure!(
            (1..=365).contains(&self.retention_days) && (1..=2048).contains(&self.queue_capacity),
            "Invalid recording retention or queue capacity"
        );
        ensure!(
            (1..=3650).contains(&self.evaluation_retention_days),
            "Invalid evaluation retention"
        );
        ensure!(
            self.evaluation_sinks.len() <= 8,
            "At most eight evaluation destinations"
        );
        let mut names = std::collections::BTreeSet::new();
        for sink in &self.evaluation_sinks {
            sink.validate()?;
            ensure!(
                names.insert(&sink.name),
                "Duplicate evaluation destination name"
            );
        }
        if let Some(p) = &self.evidence {
            anyhow::ensure!(
                (256..=65536).contains(&p.max_bytes),
                "Evidence byte limit must be 256..65536"
            );
        }
        match &self.database {
            RecordingDatabase::Sqlite { path } => ensure!(
                path.is_absolute() && path.file_name().is_some(),
                "Recording path must be an absolute file path"
            ),
            RecordingDatabase::Postgres {
                connection_env,
                schema,
                ca_file,
                ..
            } => {
                ensure!(
                    !connection_env.is_empty()
                        && connection_env.len() <= 100
                        && connection_env
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                    "Invalid recording credential reference"
                );
                ensure!(
                    schema.starts_with("ow_")
                        && schema.len() <= 48
                        && schema
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
                    "Invalid recording schema"
                );
                ensure!(
                    ca_file.as_ref().is_none_or(|p| p.is_absolute()),
                    "Recording CA path must be absolute"
                );
            }
        }
        Ok(())
    }
}

/// A trusted SDK query. Service deployments apply their own session authorization.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TraceQuery {
    pub session_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub after: u64,
    pub through: Option<u64>,
    #[serde(default = "page_size")]
    pub limit: u16,
}
fn page_size() -> u16 {
    100
}
impl TraceQuery {
    pub fn turn(session_id: impl Into<String>, turn_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            turn_id: turn_id.into(),
            after: 0,
            through: None,
            limit: page_size(),
        }
    }
    pub fn validate(&self) -> Result<()> {
        for id in [&self.session_id, &self.turn_id] {
            ensure!(
                !id.is_empty()
                    && id.len() <= 80
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
                "Invalid trace scope"
            );
        }
        ensure!(
            (1..=200).contains(&self.limit)
                && self.after <= i64::MAX as u64
                && self
                    .through
                    .is_none_or(|n| n >= self.after && n <= i64::MAX as u64),
            "Invalid trace page"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn configuration_is_explicit_bounded_and_secret_free() {
        let path = std::env::temp_dir().join("ow-observability-contract.sqlite");
        let mut c = RecordingConfig::sqlite(path);
        assert!(c.validate().is_ok());
        c.queue_capacity = 0;
        assert!(c.validate().is_err());
        assert!(serde_json::from_value::<RecordingConfig>(serde_json::json!({"database":{"kind":"postgres","connection":"secret","connection_env":"PG","schema":"ow_obs"}})).is_err());
    }
    #[test]
    fn trace_query_rejects_raw_hash_scope_and_unbounded_pages() {
        let mut q = TraceQuery::turn("session-1", "turn-2");
        assert!(q.validate().is_ok());
        q.limit = 201;
        assert!(q.validate().is_err());
        assert!(serde_json::from_value::<TraceQuery>(
            serde_json::json!({"session_hash":"other","session_id":"s","turn_id":"t"})
        )
        .is_err());
    }
}

/// Query adapter shared by embedded and managed-process SDK clients.
#[derive(Clone)]
pub struct Observability {
    pub(crate) client: crate::HarnessClient,
}
impl Observability {
    pub(crate) fn new(client: crate::HarnessClient) -> Self {
        Self { client }
    }
    #[cfg(feature = "evaluations")]
    pub async fn record_evaluation(
        &self,
        query: TraceQuery,
        result: openworker_observability::evaluations::Input,
        span_id: Option<String>,
    ) -> crate::Result<serde_json::Value> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        self.client.request("observability/evaluation-record",serde_json::json!({"session_id":query.session_id,"turn_id":query.turn_id,"span_id":span_id,"result":result})).await
    }
    #[cfg(feature = "evaluations")]
    pub async fn evaluations(
        &self,
        query: TraceQuery,
    ) -> crate::Result<openworker_observability::evaluations::Page> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let value = self
            .client
            .request(
                "observability/evaluation-list",
                serde_json::to_value(query)
                    .map_err(|e| crate::Error::InvalidInput(e.to_string()))?,
            )
            .await?;
        serde_json::from_value(value).map_err(|e| crate::Error::Remote(e.to_string()))
    }
    /// The record of one turn, for evals: replies, tool calls with outcomes, approval
    /// decisions, usage, and a label saying how much of each part was really recorded.
    ///
    /// The engine builds it from what it stored, so it is the same for every SDK. It is read
    /// from the working journal and works with recording off; time and the reviewer's tokens
    /// come from recorded steps and are labelled when missing. Content follows the evidence
    /// policy (in [`EvalsConfig`] or [`RecordingConfig`]); without one the record has names,
    /// order, outcomes and cost only. With recording on, recorded steps are written in the
    /// background: call [`flush`](Self::flush) first when the turn has just ended.
    ///
    /// Content in a record is untrusted text written by users, models and tools.
    #[cfg(feature = "evaluations")]
    pub async fn run_record(
        &self,
        query: TraceQuery,
    ) -> crate::Result<openworker_observability::run_record::RunRecord> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        // A record larger than one message arrives in pieces. A turn that is still running
        // can change between two pieces; the engine says so, and the read starts again.
        for _ in 0..3 {
            if let Some(record) = self.read_run_record(&query, None).await? {
                return Ok(record);
            }
        }
        Err(crate::Error::Remote(
            "Run record kept changing while it was being read; is the turn still running?".into(),
        ))
    }
    /// The turns of a session from `from_turn_id` to `to_turn_id`, read as one conversation:
    /// every turn's steps and replies in order (IDs prefixed `t1:`, `t2:`…), the first
    /// turn's request, the last turn's reply and status, tokens and time added up. Its
    /// `from_turn_id` names the first turn. Checks scored on it with
    /// [`run_scorers`](Self::run_scorers) see the whole conversation.
    #[cfg(feature = "evaluations")]
    pub async fn conversation_record(
        &self,
        session_id: &str,
        from_turn_id: &str,
        to_turn_id: &str,
    ) -> crate::Result<openworker_observability::run_record::RunRecord> {
        let query = TraceQuery::turn(session_id, to_turn_id);
        for id in [from_turn_id, to_turn_id] {
            TraceQuery::turn(session_id, id)
                .validate()
                .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        }
        for _ in 0..3 {
            if let Some(record) = self.read_run_record(&query, Some(from_turn_id)).await? {
                return Ok(record);
            }
        }
        Err(crate::Error::Remote(
            "Run record kept changing while it was being read; is the turn still running?".into(),
        ))
    }
    #[cfg(feature = "evaluations")]
    async fn read_run_record(
        &self,
        query: &TraceQuery,
        from_turn_id: Option<&str>,
    ) -> crate::Result<Option<openworker_observability::run_record::RunRecord>> {
        use openworker_observability::run_record;
        let mut text = String::new();
        let mut digest: Option<String> = None;
        loop {
            let mut ask = serde_json::json!({"session_id":query.session_id,"turn_id":query.turn_id,"offset":text.len(),"digest":digest});
            if let Some(from) = from_turn_id {
                ask["from_turn_id"] = serde_json::json!(from);
            }
            let part = self.client.request("observability/run-record", ask).await?;
            if let Some(message) = part["invalid"].as_str() {
                return Err(crate::Error::InvalidInput(message.to_owned()));
            }
            if part["changed"] == true {
                return Ok(None);
            }
            let malformed = || crate::Error::Remote("Malformed run record answer".into());
            text.push_str(part["chunk"].as_str().ok_or_else(malformed)?);
            digest = Some(part["digest"].as_str().ok_or_else(malformed)?.to_owned());
            match part["next_offset"].as_u64() {
                Some(next) if next as usize == text.len() => {}
                Some(_) => return Err(malformed()),
                None => break,
            }
        }
        let record: run_record::RunRecord =
            serde_json::from_str(&text).map_err(|e| crate::Error::Remote(e.to_string()))?;
        if digest.as_deref() != Some(record.digest.as_str())
            || run_record::digest(&record) != record.digest
        {
            return Err(crate::Error::Remote(
                "Run record does not match its digest".into(),
            ));
        }
        Ok(Some(record))
    }
    pub async fn flush(&self, timeout_ms: u64) -> crate::Result<serde_json::Value> {
        self.client
            .request(
                "observability/flush",
                serde_json::json!({"timeout_ms":timeout_ms}),
            )
            .await
    }
    /// Whether live checks have work left right now. See [`crate::easy_evals::Evals::idle`].
    #[cfg(feature = "evaluations")]
    pub async fn evals_status(&self) -> crate::Result<LiveChecks> {
        let value = self
            .client
            .request("observability/evals-status", serde_json::json!({}))
            .await?;
        serde_json::from_value(value).map_err(|e| crate::Error::InvalidInput(e.to_string()))
    }
    pub async fn health(&self) -> crate::Result<serde_json::Value> {
        self.client
            .request("observability/health", serde_json::json!({}))
            .await
    }
    /// Past turns across sessions, newest first, from the journal. Works with recording
    /// off. A page can hold fewer than `limit` turns when trials or sub-runs were left out.
    #[cfg(feature = "evaluations")]
    pub async fn runs(
        &self,
        filter: &RunFilter,
        before: Option<i64>,
        limit: u16,
    ) -> crate::Result<RunPage> {
        let mut wire =
            serde_json::to_value(filter).map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        wire["limit"] = limit.into();
        if let Some(before) = before {
            wire["before"] = before.into();
        }
        let page = refused_in_words(self.client.request("observability/runs", wire).await?)?;
        serde_json::from_value(page).map_err(|e| crate::Error::Remote(e.to_string()))
    }
    /// Past turns added up: runs, durations, tokens and failures, by agent, model and tool.
    #[cfg(feature = "evaluations")]
    pub async fn run_summary(&self, filter: &RunFilter) -> crate::Result<RunSummary> {
        if filter.preview {
            return Err(crate::Error::InvalidInput(
                "a summary adds turns up and shows none; `preview` is for runs".into(),
            ));
        }
        let wire =
            serde_json::to_value(filter).map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let summary = refused_in_words(
            self.client
                .request("observability/run-summary", wire)
                .await?,
        )?;
        serde_json::from_value(summary).map_err(|e| crate::Error::Remote(e.to_string()))
    }
    pub async fn turns(
        &self,
        session_id: &str,
        after: i64,
        limit: u16,
    ) -> crate::Result<serde_json::Value> {
        self.client
            .request(
                "observability/turns",
                serde_json::json!({"session_id":session_id,"after":after,"limit":limit}),
            )
            .await
    }
    pub async fn subtree_summary(&self, query: TraceQuery) -> crate::Result<serde_json::Value> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        self.client
            .request(
                "observability/subtree-summary",
                serde_json::to_value(query)
                    .map_err(|e| crate::Error::InvalidInput(e.to_string()))?,
            )
            .await
    }
    pub async fn children(&self, query: TraceQuery) -> crate::Result<serde_json::Value> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        self.client
            .request(
                "observability/children",
                serde_json::to_value(query)
                    .map_err(|e| crate::Error::InvalidInput(e.to_string()))?,
            )
            .await
    }
    #[cfg(feature = "recording")]
    pub async fn timeline(&self, query: TraceQuery) -> crate::Result<Timeline> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let v = self
            .client
            .request(
                "observability/timeline",
                serde_json::to_value(query)
                    .map_err(|e| crate::Error::InvalidInput(e.to_string()))?,
            )
            .await?;
        serde_json::from_value(v).map_err(|e| crate::Error::Remote(e.to_string()))
    }
    #[cfg(feature = "recording")]
    pub async fn summary(&self, query: TraceQuery) -> crate::Result<TurnSummary> {
        query
            .validate()
            .map_err(|e| crate::Error::InvalidInput(e.to_string()))?;
        let v = self
            .client
            .request(
                "observability/summary",
                serde_json::to_value(query)
                    .map_err(|e| crate::Error::InvalidInput(e.to_string()))?,
            )
            .await?;
        serde_json::from_value(v).map_err(|e| crate::Error::Remote(e.to_string()))
    }
}

/// Settings for evals that do not depend on recording. Checks and run records are built from
/// the working journal, so they work with recording off.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EvalsConfig {
    /// What content run records may include: the request, the replies, tool arguments and
    /// tool results. Without it a record has names, order, outcomes and cost only, and checks
    /// on text answer `insufficient_evidence`. Give it here or in `recording`, not both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidencePolicy>,
    /// The model that answers `judge` checks, and what judging may spend.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge: Option<JudgeConfig>,
}

/// Settings for `judge` checks: a model reads a run and says whether it meets a rule.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JudgeConfig {
    /// The judge model, for every judge check that does not name its own: a connection set
    /// up with the harness's model providers, and a model of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<JudgeModel>,
    /// Judge calls allowed per day (UTC). A judge check past the limit is answered `error`,
    /// without calling the model. Counted in the harness's state folder, so a restart does
    /// not reset it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calls_per_day: Option<u64>,
    /// Judge tokens (input and output) allowed per day (UTC). Checked before each call, so
    /// the last call of a day can go over by its own size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_per_day: Option<u64>,
    /// The most a judge call may read, as JSON text: 1,024 to 1,048,576 bytes; 65,536 by
    /// default. A longer run is answered `insufficient_evidence`, without a call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_input_bytes: Option<usize>,
    /// The most a judge may answer, in tokens: 64 to 4,096; 512 by default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<usize>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JudgeModel {
    pub connection: String,
    pub model: String,
}
impl JudgeConfig {
    pub fn validate(&self) -> Result<()> {
        if let Some(model) = &self.model {
            openworker_runtime::connections::Choice::new(&model.connection, &model.model)
                .validate()?;
        }
        ensure!(
            self.calls_per_day.is_none_or(|n| n >= 1),
            "judge callsPerDay must be at least 1"
        );
        ensure!(
            self.tokens_per_day.is_none_or(|n| n >= 1),
            "judge tokensPerDay must be at least 1"
        );
        ensure!(
            self.max_input_bytes
                .is_none_or(|n| (1024..=1024 * 1024).contains(&n)),
            "judge maxInputBytes must be 1024..1048576"
        );
        ensure!(
            self.max_output_tokens
                .is_none_or(|n| (64..=4096).contains(&n)),
            "judge maxOutputTokens must be 64..4096"
        );
        Ok(())
    }
}
impl EvalsConfig {
    pub fn validate(&self, recording: Option<&RecordingConfig>) -> Result<()> {
        if let Some(judge) = &self.judge {
            judge.validate()?;
        }
        if let Some(p) = &self.evidence {
            ensure!(
                (256..=65536).contains(&p.max_bytes),
                "Evidence byte limit must be 256..65536"
            );
            ensure!(
                recording.is_none_or(|r| r.evidence.is_none()),
                "Give the evidence policy once: in evals or in recording, not both"
            );
        }
        Ok(())
    }
}

/// Local evidence access is a separate opt-in from remote telemetry capture.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EvidencePolicy {
    #[serde(default)]
    pub user_input: bool,
    #[serde(default)]
    pub assistant_output: bool,
    #[serde(default)]
    pub tool_arguments: bool,
    #[serde(default)]
    pub tool_results: bool,
    pub max_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EvaluationSink {
    pub name: String,
    pub url: String,
    pub authorization_env: String,
    #[serde(default)]
    pub include_explanation: bool,
}
impl EvaluationSink {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.name.is_empty()
                && self.name.len() <= 64
                && self
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
            "Invalid evaluation destination name"
        );
        ensure!(
            !self.authorization_env.is_empty()
                && self.authorization_env.len() <= 100
                && self
                    .authorization_env
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
            "Invalid evaluation credential reference"
        );
        let u = reqwest::Url::parse(&self.url)?;
        ensure!(
            u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
                && u.path() == "/"
                && (u.scheme() == "https"
                    || (u.scheme() == "http"
                        && u.host_str().is_some_and(|h| h == "localhost"
                            || h.trim_matches(['[', ']'])
                                .parse::<std::net::IpAddr>()
                                .is_ok_and(|ip| ip.is_loopback())))),
            "Evaluation destination must be HTTPS or explicit loopback origin"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunIdentity {
    pub session_id: String,
    pub turn_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecordedTurn {
    pub session_id: String,
    pub turn_id: String,
    pub status: Option<String>,
    pub agent: String,
    pub name: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TurnPage {
    pub turns: Vec<RecordedTurn>,
    pub next_cursor: Option<i64>,
    pub through: i64,
}
/// See [`RunFilter::sample`].
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunSample {
    pub rule: String,
    /// More than 0, at most 1.
    pub share: f64,
}

/// Where the live checks stand. See [`crate::easy_evals::Evals::idle`].
#[cfg(feature = "evaluations")]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveChecks {
    /// True when no turn waits to be scored, none is being scored, and the app has
    /// reported on every turn it was handed.
    pub idle: bool,
    /// Turns and conversations waiting in the queue.
    pub waiting: u64,
    /// Being scored now.
    pub running: u64,
    /// Handed to the app to score with its checks written as code, and not reported on
    /// yet. One the app never reports on is forgotten after five minutes.
    pub with_app: u64,
}

/// Which past turns to list or add up. Every field narrows; the default is every turn of
/// real use. Times are milliseconds since 1970: `since_ms` counts, `until_ms` does not.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// `completed`, `failed`, `cancelled`, `interrupted`, `truncated`, `blocked`, or
    /// `running` for turns that have not ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Also the eval runner's trials. Left out by default.
    #[serde(default)]
    pub include_trials: bool,
    /// Also turns of agent-team members that another agent started. Left out by default.
    #[serde(default)]
    pub include_sub_runs: bool,
    /// Only turns carrying every one of these labels.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub labels: std::collections::BTreeMap<String, String>,
    /// Only turns that called this tool, by its name with a dot (`shop.refund`) or as the
    /// model saw it (`shop__refund`). How the call must have gone is `tool_outcome`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_called: Option<String>,
    /// With `tool_called`: `succeeded` (the default: the call ran and did not fail), `ran`
    /// (it ran, failed or not), or `attempted` (the model asked for it, even if it was
    /// refused, denied or never ran).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_outcome: Option<String>,
    /// Only turns with a saved score of this check name that failed (outcome `fail`; not
    /// `skipped` or `error`). Needs saved scores (`evaluations` on in recording).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_check: Option<String>,
    /// Only turns whose user message or replies contain this text, compared without
    /// regard to case. It searches only what checks may read (the evidence switches
    /// `user_input` and `assistant_output`). A page with `tool_called`, `failed_check` or
    /// `contains` looks at most at 5000 turns; `next_before` goes on from there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contains: Option<String>,
    /// Only the sessions a live rule with this name and sample share covers: the same
    /// sessions live checks score.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<RunSample>,
    /// For [`Observability::runs`]: give each turn the first 80 characters of its request
    /// and of its last reply, as far as checks may read them, so a person can tell turns
    /// apart. A summary does not take it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub preview: bool,
}
impl RunFilter {
    /// The turns started in the last `hours` hours.
    pub fn last_hours(hours: u32) -> Self {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        Self {
            since_ms: Some(now - i64::from(hours) * 3_600_000),
            ..Self::default()
        }
    }
}
/// An answer that says the request was wrong becomes an error with the engine's words.
#[cfg(feature = "evaluations")]
fn refused_in_words(answer: serde_json::Value) -> crate::Result<serde_json::Value> {
    match answer["invalid"].as_str() {
        Some(message) => Err(crate::Error::InvalidInput(message.to_owned())),
        None => Ok(answer),
    }
}
/// One past turn.
#[cfg(feature = "evaluations")]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PastRun {
    pub session_id: String,
    pub turn_id: String,
    pub agent: Option<String>,
    pub model: Option<String>,
    /// `running` until the turn ends.
    pub status: String,
    /// `None` for turns saved before the journal kept times.
    pub started_ms: Option<i64>,
    pub ended_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub kind: openworker_observability::run_summary::Kind,
    /// The labels the turn carries.
    #[serde(default)]
    pub labels: std::collections::BTreeMap<String, String>,
    /// With [`RunFilter::preview`]: the start of the request and of the last reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<Preview>,
}
/// The start of a turn's request and of its last reply, with keys and tokens masked. A part
/// checks may not read is `None`.
#[cfg(feature = "evaluations")]
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Preview {
    pub input: Option<String>,
    pub reply: Option<String>,
}
#[cfg(feature = "evaluations")]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunPage {
    pub runs: Vec<PastRun>,
    /// Pass as `before` for the next page; `None` on the last.
    pub next_before: Option<i64>,
    /// How many turns the engine looked at for this page.
    #[serde(default)]
    pub turns_read: usize,
    /// Of those, how many were left out by `sample`.
    #[serde(default)]
    pub not_sampled: usize,
}
/// Past turns added up.
#[cfg(feature = "evaluations")]
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RunSummary {
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub turns_read: usize,
    /// `false` when the window held more turns than `limit`: the newest were counted.
    pub complete: bool,
    pub limit: usize,
    pub summary: openworker_observability::run_summary::Summary,
}
#[cfg(feature = "recording")]
#[derive(Debug, Serialize, Deserialize)]
pub struct Timeline {
    pub run: RunIdentity,
    pub page: openworker_observability::query::Page,
    pub coverage: serde_json::Value,
}
#[cfg(feature = "recording")]
#[derive(Debug, Serialize, Deserialize)]
pub struct TurnSummary {
    pub run: RunIdentity,
    pub summary: openworker_observability::summary::Summary,
}
