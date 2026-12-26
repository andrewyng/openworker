//! One builder for both backends. Agent definitions travel to the host as
//! data (`HostConfig.agents`); the host compiles and runs them.
use super::session::{Session, SessionRef};
use super::Agent;
use crate::{
    ClientOptions, Error, HarnessClient, HostConfig, HostProcessConfig, RestartPolicy, Result,
    Sandbox, Storage, TelemetryConfig, ToolRegistry,
};
use serde_json::json;
use std::path::{Path, PathBuf};

pub struct HarnessBuilder {
    providers: Vec<crate::ModelProvider>,
    state_dir: Option<PathBuf>,
    runner: Option<PathBuf>,
    desktop: crate::DesktopOptions,
    agents: Vec<Agent>,
    registry: ToolRegistry,
    storage: Storage,
    sandbox: Sandbox,
    scripted: bool,
    telemetry: Option<TelemetryConfig>,
    recording: Option<crate::RecordingConfig>,
    evals: Option<crate::EvalsConfig>,
    session_retention_days: Option<u32>,
    options: ClientOptions,
}

impl HarnessBuilder {
    /// Start an owned embedded harness with service configuration rights.
    pub async fn create(self) -> Result<crate::services::OwnedHarness> {
        Ok(crate::services::OwnedHarness::new(self.embedded().await?))
    }
    /// Start an owned managed host with service configuration rights.
    pub async fn create_managed(
        self,
        program: PathBuf,
        restart: RestartPolicy,
    ) -> Result<crate::services::OwnedHarness> {
        Ok(crate::services::OwnedHarness::new(
            self.managed(program, restart).await?,
        ))
    }
    pub fn conversation_sinks(mut self, sinks: Vec<crate::ConversationSinkConfig>) -> Self {
        self.desktop.data_options.conversation_sinks = Some(sinks);
        self
    }
    /// Enable automatic recall from the built-in memory bank.
    pub fn builtin_auto_recall(mut self, auto_recall: crate::AutoRecall) -> Self {
        self.desktop.data_options.memory =
            Some(crate::conversation::Choice::Builtin { auto_recall });
        self
    }
    pub fn memory_provider(mut self, provider: crate::MemoryConfig) -> Self {
        self.desktop.data_options.memory = Some(crate::conversation::Choice::Provider(provider));
        self
    }

    pub fn memory(mut self, enabled: bool) -> Self {
        self.desktop.data_options.memory = Some(crate::conversation::Choice::Enabled(enabled));
        self
    }
    pub fn memory_scope(mut self, scope: impl Into<String>) -> Self {
        self.desktop.data_options.memory_scope = Some(scope.into());
        self
    }

    pub fn inherit_env(mut self, name: impl Into<String>) -> Self {
        self.desktop.inherit_env.push(name.into());
        self
    }

    pub fn compliance_sink(mut self, sink: openworker_runtime::compliance_export::Sink) -> Self {
        self.desktop.compliance.get_or_insert_with(Default::default);
        self.desktop.compliance_sinks.push(sink);
        self
    }
    pub fn compliance(mut self, config: openworker_runtime::compliance::Config) -> Self {
        self.desktop.compliance = Some(config);
        self
    }
    pub fn safety(mut self, config: crate::guardrails::Config) -> Self {
        self.desktop.safety = config;
        self
    }
    pub fn integration(mut self, id: impl Into<String>, settings: serde_json::Value) -> Self {
        self.desktop.integrations.insert(id.into(), settings);
        self
    }
    pub fn integration_policy(
        mut self,
        id: impl Into<String>,
        mode: crate::integrations::Mode,
    ) -> Self {
        self.desktop.integration_policies.insert(id.into(), mode);
        self
    }
    /// Custom crates execute in the embedded host. Managed hosts register their own compiled crates.
    pub fn integration_registry(mut self, registry: crate::integrations::Registry) -> Self {
        self.desktop.integration_registry = registry;
        self
    }
    pub fn model_provider(mut self, provider: crate::ModelProvider) -> Self {
        self.providers.push(provider);
        self
    }
    pub fn mcp_server(mut self, server: crate::McpServer) -> Self {
        self.desktop.mcp_servers.push(server);
        self
    }
    pub fn state_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.state_dir = Some(path.into());
        self
    }
    pub fn executable(mut self, path: impl Into<PathBuf>) -> Self {
        self.runner = Some(path.into());
        self
    }
    pub fn persist_sessions(mut self, value: bool) -> Self {
        self.desktop.persist_sessions = value;
        self
    }
    pub fn session_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.desktop.session_dir = Some(path.into());
        self
    }
    pub fn scratch_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.desktop.scratch_dir = Some(path.into());
        self
    }
    pub fn compact_at_context_fraction(mut self, value: f64) -> Self {
        self.desktop.compaction.threshold_pct = value;
        self
    }
    /// Cap the fraction-derived automatic compaction trigger (512–1,000,000).
    pub fn compaction_max_trigger_tokens(mut self, tokens: usize) -> Self {
        self.desktop.compaction.cap_tokens = tokens;
        self
    }
    /// Target for the recent history retained as-is (0–1,000,000).
    pub fn compaction_keep_recent_tokens(mut self, tokens: usize) -> Self {
        self.desktop.compaction.keep_recent_tokens = Some(tokens);
        self
    }
    pub async fn start(self) -> Result<Harness> {
        self.embedded().await
    }
    /// Register an agent (and its subagents).
    pub fn agent(mut self, agent: Agent) -> Self {
        self.agents.push(agent);
        self
    }
    /// Native tools, MCP and HTTP providers that agents' tool names resolve to.
    /// Embedded mode only: a managed child resolves tools linked into its own
    /// executable.
    pub fn tools(mut self, registry: ToolRegistry) -> Self {
        self.registry = registry;
        self
    }
    /// SQLite (default) or Postgres.
    pub fn storage(mut self, storage: Storage) -> Self {
        self.storage = storage;
        self
    }
    /// Execution sandbox. Defaults to the engine default (OpenShell).
    pub fn sandbox(mut self, sandbox: Sandbox) -> Self {
        self.sandbox = sandbox;
        self
    }
    /// Scripted test models instead of live providers.
    pub fn scripted(mut self, scripted: bool) -> Self {
        self.scripted = scripted;
        self
    }
    /// Export content-free traces, metrics and logs over OTLP/HTTP to
    /// `endpoint`, an OpenTelemetry Collector origin such as
    /// `http://127.0.0.1:4318` (HTTPS required unless loopback). No auth
    /// headers are sent: let the collector add credentials and forward to
    /// Datadog, Grafana, Langfuse or any OTLP backend.
    pub fn otlp(self, endpoint: impl Into<String>) -> Self {
        self.telemetry(TelemetryConfig {
            endpoint: endpoint.into(),
            ..TelemetryConfig::default()
        })
    }
    /// Full telemetry settings: deployment label, authentication headers
    /// (secrets read from environment variables), signal selection and opt-in
    /// content capture. Example, direct to Langfuse:
    ///
    /// ```rust,no_run
    /// # use openworker_sdk::agents::*;
    /// # fn example(builder: HarnessBuilder) {
    /// let builder = builder.telemetry(TelemetryConfig {
    ///     endpoint: "https://cloud.langfuse.com/api/public/otel".into(),
    ///     headers: vec![
    ///         TelemetryHeader::secret("Authorization", "LANGFUSE_OTLP_AUTH"), // "Basic <b64 pk:sk>"
    ///         TelemetryHeader::literal("x-langfuse-ingestion-version", "4"),
    ///     ],
    ///     signals: vec![TelemetrySignal::Traces],
    ///     acknowledgement: TelemetryAcknowledgement::LangfuseV4,
    ///     content: ContentPolicy { capture: Capture::Metadata, ..ContentPolicy::default() },
    ///     ..TelemetryConfig::default()
    /// });
    /// # }
    /// ```
    pub fn telemetry(mut self, config: TelemetryConfig) -> Self {
        self.telemetry = Some(config);
        self
    }
    /// Record diagnostics independently of execution storage and external export.
    pub fn recording(mut self, config: crate::RecordingConfig) -> Self {
        self.recording = Some(config);
        self
    }
    /// Eval settings that work with recording off, such as what content run records and
    /// checks may read. Checks and run records come from the working journal, so they need
    /// no recording; durations and saved scores do.
    pub fn evals(mut self, config: crate::EvalsConfig) -> Self {
        self.evals = Some(config);
        self
    }
    /// Delete sessions whose last journal entry is older than `days`, once an hour: their
    /// messages, replies and tool results, with the helpers (sub-agents) each started.
    /// Sessions that are running (or whose helper is), in a team, or under compliance
    /// capture are kept. Local journal only.
    pub fn session_retention_days(mut self, days: u32) -> Self {
        self.session_retention_days = Some(days);
        self
    }
    pub fn options(mut self, options: ClientOptions) -> Self {
        self.options = options;
        self
    }

    fn prepare(&self, managed: bool) -> Result<HostConfig> {
        let state_dir = self
            .state_dir
            .clone()
            .map(Ok)
            .unwrap_or_else(crate::desktop::default_state_dir)?;
        let tool_free = super::compile::flatten(&self.agents)?
            .iter()
            .all(|(_, (agent, _))| agent.tools.is_empty());
        let runner = match &self.runner {
            Some(path) => Some(path.clone()),
            None if !managed && self.sandbox == Sandbox::Off && tool_free => {
                crate::desktop::optional_default_executable()?
            }
            None => Some(crate::desktop::default_executable()?),
        };
        if !state_dir.is_absolute() || runner.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err(Error::InvalidInput(
                "State directory and runner paths must be absolute".into(),
            ));
        }
        // Same validation the host runs, so mistakes fail here with a typed
        // error instead of as a startup failure.
        if super::compile::flatten(&self.agents)?.len() > 16 {
            return Err(Error::InvalidInput(
                "At most 16 agents, including subagents, per harness".into(),
            ));
        }
        Ok(HostConfig {
            desktop: self.desktop.clone(),
            state_dir,
            runner,
            storage: self.storage.clone(),
            coworkers: vec![],
            sandbox: self.sandbox,
            scripted: self.scripted,
            telemetry: self.telemetry.clone(),
            recording: self.recording.clone(),
            evals: self.evals.clone(),
            session_retention_days: self.session_retention_days,
            agents: self.agents.clone(),
        })
    }

    /// Run the engine inside this process (your Tokio runtime, your tools).
    pub async fn embedded(self) -> Result<Harness> {
        let host = self.prepare(false)?;
        let client = HarnessClient::embedded_host(host, self.registry, self.options).await?;
        let harness = Harness::connect(client).await?;
        if self
            .agents
            .iter()
            .any(|a| a.standalone_subagents.as_ref().is_some_and(|c| c.enabled))
            && harness.client.info()["capabilities"]["standalone_subagents"] != true
        {
            let _ = harness.shutdown().await;
            return Err(Error::Setup(
                "Update the host to enable standalone sub-agents".into(),
            ));
        }
        for provider in self.providers {
            if let Err(error) = harness.set_model_provider(provider).await {
                let _ = harness.shutdown().await;
                return Err(error);
            }
        }
        Ok(harness)
    }

    /// Run the engine in an SDK-owned child process with bounded restarts.
    pub async fn managed(self, program: PathBuf, restart: RestartPolicy) -> Result<Harness> {
        if !self.desktop.integration_registry.catalog().is_empty() {
            return Err(Error::Setup(
                "Register custom integration crates in the managed host executable".into(),
            ));
        }
        let host = self.prepare(true)?;
        let client = HarnessClient::managed_host(
            HostProcessConfig {
                program,
                host,
                restart,
            },
            self.options,
        )
        .await?;
        let harness = Harness::connect(client).await?;
        if self
            .agents
            .iter()
            .any(|a| a.standalone_subagents.as_ref().is_some_and(|c| c.enabled))
            && harness.client.info()["capabilities"]["standalone_subagents"] != true
        {
            let _ = harness.shutdown().await;
            return Err(Error::Setup(
                "Update the host to enable standalone sub-agents".into(),
            ));
        }
        for provider in self.providers {
            if let Err(error) = harness.set_model_provider(provider).await {
                let _ = harness.shutdown().await;
                return Err(error);
            }
        }
        Ok(harness)
    }
}

/// Loaded agents plus a connection to the engine. Clone freely.
#[derive(Clone)]
pub struct Harness {
    client: HarnessClient,
    agents: Vec<String>,
    application_tools: std::sync::Arc<crate::application_tools::ApplicationTools>,
    provider_auth: std::sync::Arc<crate::provider_callbacks::ClientAuth>,
    safety_callbacks: std::sync::Arc<crate::safety_callbacks::ClientSafety>,
    #[cfg(feature = "evaluations")]
    watch: std::sync::Arc<crate::evaluate::ClientWatch>,
}

impl Harness {
    /// Create an embedded host with the ability to configure named services.
    pub async fn create(options: HarnessBuilder) -> Result<crate::services::OwnedHarness> {
        options.create().await
    }

    /// Application services installed in this host.
    pub fn services(&self) -> crate::services::Services {
        crate::services::Services::new(self.client.clone())
    }
    pub async fn connect<T: crate::service::ConnectTarget>(
        target: T,
    ) -> std::result::Result<T::Connected, T::Error> {
        target.connect().await
    }
    /// Register an agent after startup. Exact repeats are safe; changes need a new ID.
    pub async fn create_agent(&self, definition: Agent) -> Result<AgentHandle> {
        for a in std::iter::once(&definition).chain(definition.subagents.iter()) {
            if a.standalone_subagents.as_ref().is_some_and(|c| c.enabled)
                && self.client.info()["capabilities"]["standalone_subagents"] != true
            {
                return Err(Error::Setup(
                    "Update the host to enable standalone sub-agents".into(),
                ));
            }
            if a.builtin_tools.is_some()
                && self.client.info()["capabilities"]["builtin_tools"] != true
            {
                return Err(Error::Setup(
                    "Update the host to configure built-in tools".into(),
                ));
            }
            if a.limits
                .as_ref()
                .is_some_and(|l| l.max_output_tokens_per_call != 8192)
                && self.client.info()["capabilities"]["per_call_output_limit"] != true
            {
                return Err(Error::Setup(
                    "Update the host to configure per-call output limits".into(),
                ));
            }
        }
        if self.client.info()["capabilities"]["dynamic_agents"] != true {
            return Err(Error::Setup("Host does not support dynamic agents".into()));
        }
        let id = definition.id().to_owned();
        self.client
            .request("agent/register", json!({"agent":definition}))
            .await?;
        Ok(AgentHandle {
            client: self.client.clone(),
            id,
        })
    }
    /// `state_dir` holds durable state and generated agent bundles. `runner`
    /// is the OpenWorker executable used for out-of-process tool helpers.
    pub async fn start() -> Result<Self> {
        Self::builder().start().await
    }
    pub fn builder() -> HarnessBuilder {
        HarnessBuilder {
            providers: vec![],
            state_dir: None,
            runner: None,
            desktop: Default::default(),
            agents: vec![],
            registry: ToolRegistry::default(),
            storage: Storage::Sqlite,
            sandbox: Sandbox::default(),
            scripted: false,
            telemetry: None,
            recording: None,
            evals: None,
            session_retention_days: None,
            options: ClientOptions::default(),
        }
    }
    /// Wrap any connected client whose host supports agent runs, e.g. one
    /// built from a hand-written `HostConfig` with `agents`.
    pub(crate) async fn connect_client(client: HarnessClient) -> Result<Self> {
        if client.info()["capabilities"]["agent_runs"] != true {
            return Err(Error::Setup("Host does not support agent runs".into()));
        }
        let listed = client.request("agent/list", json!({})).await?;
        let agents = listed["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["id"].as_str().map(str::to_owned))
            .collect();
        let application_tools = crate::application_tools::ApplicationTools::new(&client);
        let provider_auth = crate::provider_callbacks::ClientAuth::new(&client);
        let safety_callbacks = crate::safety_callbacks::ClientSafety::new(&client);
        #[cfg(feature = "evaluations")]
        let watch = crate::evaluate::ClientWatch::new(&client);
        Ok(Self {
            client,
            agents,
            application_tools,
            provider_auth,
            safety_callbacks,
            #[cfg(feature = "evaluations")]
            watch,
        })
    }
    /// The underlying protocol client, for anything this layer does not wrap.
    /// Checks on every future turn of `agent`, written once. When a turn of the agent ends
    /// (completed, failed or cancelled), the engine scores it in the background with each
    /// rule that covers it: ready-made checks and judges in the engine, checks written as
    /// code here. It never slows or changes the turn.
    ///
    /// Turns of the eval runner's trials and of sub-agents are not scored: the runner scores
    /// its own, and a sub-agent's run is part of its parent's turn. What each rule did is
    /// counted in `observability().health()` under `evals`.
    ///
    /// The rules replace the agent's earlier rules; an empty list stops them. Fails with
    /// `InvalidInput` for a rule that cannot work: a file check, `save` without evaluation
    /// storage, a judge without a model or without message text to read.
    #[cfg(feature = "evaluations")]
    pub async fn evaluate(
        &self,
        agent: &str,
        rules: impl IntoIterator<Item = crate::evaluate::EvalRule>,
    ) -> crate::Result<()> {
        self.watch
            .register(&self.client, agent, rules.into_iter().collect())
            .await
    }
    /// Declares the label names an agent's turns may carry (1 to 40 lowercase letters,
    /// digits or `_`), and the labels every one of its turns carries. A label or a rule's
    /// `when` with a name not declared is refused, so a typo cannot match nothing in
    /// silence. Replaces the agent's earlier declaration; sent again after a restart.
    pub async fn declare_labels(
        &self,
        agent: &str,
        keys: impl IntoIterator<Item = impl Into<String>>,
        labels: impl IntoIterator<Item = (impl Into<String>, impl Into<String>)>,
    ) -> crate::Result<()> {
        let keys: Vec<String> = keys.into_iter().map(Into::into).collect();
        let labels: std::collections::BTreeMap<String, String> = labels
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let request = json!({"agent": agent, "keys": keys, "labels": labels});
        let answer = self
            .client
            .request("observability/labels-agent", request.clone())
            .await?;
        if let Some(message) = answer["invalid"].as_str() {
            return Err(Error::InvalidInput(message.to_owned()));
        }
        // Sent again when a managed engine is restarted, in its first place, so it stays
        // ahead of the rules that pick turns by these labels.
        let mut binding = request;
        binding["_method"] = json!("observability/labels-agent");
        let mut bindings = self.client.inner.registrations.lock().unwrap();
        match bindings
            .iter_mut()
            .find(|v| v["_method"] == "observability/labels-agent" && v["agent"] == agent)
        {
            Some(kept) => *kept = binding,
            None => bindings.push(binding),
        }
        Ok(())
    }
    pub fn observability(&self) -> crate::recording::Observability {
        crate::recording::Observability::new(self.client.clone())
    }
    pub fn client(&self) -> &HarnessClient {
        &self.client
    }
    #[cfg(feature = "security-adapters")]
    pub async fn register_security_adapter(
        &self,
        reference: crate::guardrails::HandlerRef,
        config: crate::security_adapters::Config,
    ) -> Result<()> {
        let mut wire = json!({"handler":reference,"config":config});
        self.client
            .request("safety/register-adapter", wire.clone())
            .await?;
        wire["_method"] = json!("safety/register-adapter");
        self.client.inner.registrations.lock().unwrap().push(wire);
        Ok(())
    }
    pub async fn register_safety_handler(
        &self,
        reference: crate::guardrails::HandlerRef,
        handler: std::sync::Arc<dyn crate::guardrails::Handler>,
    ) -> Result<()> {
        self.safety_callbacks
            .register(&self.client, reference, handler)
            .await
    }
    pub async fn register_tools(
        &self,
        namespace: &str,
        tools: impl IntoIterator<Item = crate::Tool>,
    ) -> Result<()> {
        self.application_tools
            .register(&self.client, namespace, tools)
            .await
    }
    /// Reports what access one session of a leased tool has now: a tool
    /// registered with `Tool::lease`, named with its namespace, such as
    /// `app.computer_use`. Report every change, with a higher `number` each time.
    pub async fn report_tool_access(
        &self,
        tool: &str,
        session_id: &str,
        access: crate::ToolAccess,
    ) -> Result<()> {
        self.application_tools
            .report_access(&self.client, tool, session_id, access)
            .await
    }
    /// Configure or rotate a named provider before or after registering agents.
    /// Environment credentials resolve in this application, not in tool processes.
    pub async fn set_model_provider(&self, mut provider: crate::ModelProvider) -> Result<()> {
        let name = provider.name().to_owned();
        let access_auth = provider.access_auth;
        let refresh = provider.refresh.take();
        if access_auth && self.client.info()["capabilities"]["provider_access_tokens"] != true {
            return Err(Error::Setup(
                "Update the harness for access-token authentication".into(),
            ));
        }
        self.client
            .request("provider/set", provider.wire()?)
            .await?;
        if access_auth {
            self.provider_auth
                .register(&self.client, name, refresh)
                .await?;
        }
        Ok(())
    }
    /// Atomically replace the in-memory bearer access token, not the refresh credential.
    pub async fn update_provider_credentials(
        &self,
        name: &str,
        token: crate::AccessToken,
    ) -> Result<()> {
        self.client.request("provider/auth/update", json!({"name":name,"access_token":token.token.as_str(),"expires_at":token.expires_at})).await?;
        Ok(())
    }
    pub async fn connect_mcp_server(&self, server: crate::McpServer) -> Result<()> {
        if !matches!(server, crate::McpServer::StreamableHttp { .. }) {
            return Err(Error::InvalidInput(
                "Use start_mcp_server for stdio executables".into(),
            ));
        }
        self.client.request("mcp/register", json!(server)).await?;
        Ok(())
    }
    /// Send a short explicit model request without creating a session or tools.
    pub async fn test_model_provider(&self, model: crate::Model) -> Result<()> {
        if self.client.info()["capabilities"]["provider_probe"] != true {
            return Err(Error::Setup(
                "Update the harness for provider connection tests".into(),
            ));
        }
        self.client.request("provider/test", json!(model)).await?;
        Ok(())
    }
    pub async fn start_mcp_server(&self, server: crate::McpServer) -> Result<()> {
        if !matches!(server, crate::McpServer::Stdio { .. }) {
            return Err(Error::InvalidInput(
                "Use connect_mcp_server for external services".into(),
            ));
        }
        self.client.request("mcp/register", json!(server)).await?;
        Ok(())
    }
    /// IDs loaded when this handle connected. Use list_agents() for the live catalog.
    pub fn agents(&self) -> impl Iterator<Item = &str> {
        self.agents.iter().map(String::as_str)
    }
    /// Refresh the catalog, including agents registered after this handle connected.
    pub async fn list_agents(&self) -> Result<Vec<String>> {
        let listed = self.client.request("agent/list", json!({})).await?;
        Ok(listed["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| a["id"].as_str().map(str::to_owned))
            .collect())
    }
    /// Start a session of `agent` in `workspace`. An agent with subagents also
    /// gets one worker session per subagent and a team joining them.
    pub async fn session(&self, agent: &str, workspace: impl AsRef<Path>) -> Result<Session> {
        Session::create(self.client.clone(), agent, workspace.as_ref()).await
    }
    /// Reattach to a session from a [`SessionRef`] you persisted. Only the
    /// session ID is needed; the host knows its team.
    pub async fn resume(&self, reference: SessionRef) -> Result<Session> {
        Session::open(self.client.clone(), reference).await
    }
    /// Deterministic cleanup. Await before dropping your Tokio runtime.
    pub async fn shutdown(&self) -> Result<()> {
        self.provider_auth.stop();
        self.safety_callbacks.stop();
        self.application_tools.stop();
        self.client.shutdown().await
    }
}

/// A reusable agent bound to a harness; each new session is independent.
#[derive(Clone)]
pub struct AgentHandle {
    client: HarnessClient,
    id: String,
}
impl AgentHandle {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub async fn new_session(&self) -> Result<Session> {
        Session::create_options(self.client.clone(), json!({"agent":self.id})).await
    }
    pub async fn new_session_in(&self, workspace: impl AsRef<Path>) -> Result<Session> {
        Session::create(self.client.clone(), &self.id, workspace.as_ref()).await
    }
    pub async fn new_session_with(&self, options: crate::SessionOptions) -> Result<Session> {
        let mut value = serde_json::to_value(options)
            .map_err(|_| Error::InvalidInput("Invalid session options".into()))?;
        value["agent"] = json!(self.id);
        Session::create_options(self.client.clone(), value).await
    }
    pub async fn new_session_with_model(
        &self,
        workspace: impl AsRef<Path>,
        model: crate::ModelChoice,
    ) -> Result<Session> {
        Session::create_with_model(
            self.client.clone(),
            &self.id,
            workspace.as_ref(),
            Some(model),
        )
        .await
    }
    pub async fn resume_session(&self, reference: SessionRef) -> Result<Session> {
        if reference.agent != self.id {
            return Err(Error::InvalidInput(
                "Session belongs to a different agent".into(),
            ));
        }
        let snapshot = self.client.snapshot(&reference.session_id).await?;
        if snapshot["session"]["coworker"] != self.id {
            return Err(Error::InvalidInput(
                "Session identity does not match this agent".into(),
            ));
        }
        Session::open(self.client.clone(), reference).await
    }
}
