//! Small role/session-authorized HTTP adapter. Not physical tenant isolation or
//! a replacement for the Desktop/SDK stdio protocol. Never launches a local tool.
use anyhow::{bail, Context, Result};
use openworker_runtime::{execution::Backend, model::Model, runtime::Runtime};
use openworker_store_postgres::{Config as DbConfig, PostgresStore, Tls};
use serde::Deserialize;
use std::{path::PathBuf, sync::Arc};
mod agent_teams;
mod app_agents;
mod artifacts;
mod authorization;
pub mod compliance_catalog;
pub mod conversation;
mod eval_judge;
pub mod eval_replay;
pub mod evals;
pub mod git_access;
pub mod http;
pub mod kubernetes;
mod managed_agents;
pub mod management;
mod model_registry;
pub mod operations;
pub mod readiness;
pub mod recording;
mod recording_query;
pub mod repository_access;
pub mod service;
mod service_team_imports;
mod service_team_integrations;
mod service_team_placements;
#[cfg(feature = "trusted-git")]
mod service_team_publications;
mod service_team_sources;
mod service_team_submissions;
mod service_team_types;
mod service_team_workspaces;
mod workspace_api;
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub conversation_sinks: conversation::Destinations,
    #[serde(skip)]
    pub workspace_registry: openworker_runtime::workspaces::Registry,
    #[serde(default, alias = "workspace_services")]
    pub kubernetes_workspaces: std::collections::BTreeMap<
        String,
        openworker_runtime::workspaces::http::WorkspaceServiceConfig,
    >,
    /// Principals permitted to use each deployment-owned workspace service.
    #[serde(default)]
    pub workspace_grants: std::collections::BTreeMap<String, Vec<String>>,
    #[cfg(feature = "workspace-reference")]
    #[serde(default)]
    pub reference_workspaces: std::collections::BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub integrations: openworker_runtime::integrations::Settings,
    #[serde(skip)]
    pub integration_registry: openworker_runtime::integrations::Registry,
    #[serde(default)]
    pub security_scanners: Vec<serde_json::Value>,
    #[serde(skip)]
    scanner_bindings: std::sync::Arc<std::sync::Mutex<std::collections::BTreeMap<String, String>>>,
    #[serde(default)]
    pub safety: openworker_runtime::safety::Config,
    #[serde(skip)]
    pub safety_handlers: std::sync::Arc<openworker_runtime::safety::Registry>,
    #[serde(default)]
    pub compliance: Option<openworker_runtime::compliance::Config>,
    #[serde(default)]
    pub compliance_sinks: Vec<openworker_runtime::compliance_export::Sink>,
    /// Build-time partner tools. Descriptors are pinned; functions are never
    /// loaded from configuration files or supplied by an agent.
    #[serde(skip)]
    pub registry: openworker_tools::ToolRegistry,
    /// Optional trusted-side repository broker descriptors. Secrets stay in the
    /// named environment on controller processes, never this configuration.
    #[serde(default)]
    pub repository_grants:
        std::collections::BTreeMap<String, openworker_runtime::coding_handoff::publication::Grant>,
    #[cfg(feature = "trusted-git-test")]
    #[serde(default)]
    pub repository_test_remotes: std::collections::BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub observability: Option<recording::Options>,
    /// Process-local health only, never accepted from a configuration file.
    #[serde(skip)]
    pub recording_stats: Option<openworker_observability::Statistics>,
    #[serde(default)]
    pub kubernetes: Option<kubernetes::Config>,
    #[serde(default)]
    pub service: Option<service::ServiceConfig>,
    /// Restore inspection only: no HTTP mutations, workers or provider access.
    #[serde(default)]
    pub recovery_read_only: bool,
    pub operational_metrics: Option<operations::Options>,
    pub artifacts: Option<ArtifactConfig>,
    pub telemetry: Option<openworker_telemetry::otlp::Config>,
    pub database_env: String,
    pub schema: String,
    #[serde(default)]
    pub database_loopback_plaintext: bool,
    pub database_ca: Option<PathBuf>,
    pub state_root: PathBuf,
    pub bundle: PathBuf,
    pub runner: PathBuf,
    pub model: String,
    #[serde(default)]
    pub model_provider: openworker_runtime::provider::Kind,
    #[serde(default)]
    pub model_connections: Vec<ModelConnection>,
    #[serde(default)]
    pub scripted: bool,
    /// Local bootstrap/admin CLI credential; API requests authenticate against PG.
    pub api_token_file: PathBuf,
    pub actor: String,
    pub openshell: OpenShellConfig,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelConnection {
    #[serde(default)]
    pub endpoint: Option<openworker_runtime::connections::HostEndpoint>,
    pub id: String,
    pub provider: openworker_runtime::provider::Kind,
    /// Stable deployment-owned non-secret identity, identical on API and workers.
    pub identity: String,
    pub key_env: String,
}
#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArtifactConfig {
    Filesystem {
        root: PathBuf,
        deployment: String,
        #[serde(default)]
        shared_durable: bool,
    },
    S3 {
        deployment: String,
        bucket: String,
        region: String,
        endpoint: Option<String>,
        #[serde(default)]
        ca_file: Option<PathBuf>,
    },
    Azure {
        deployment: String,
        account: String,
        container: String,
        tenant_id: String,
        client_id: String,
        federated_token_file: PathBuf,
    },
}
impl ArtifactConfig {
    pub fn build(&self) -> Result<openworker_artifacts::Store> {
        match self {
            Self::Filesystem {
                root,
                deployment,
                shared_durable,
            } => openworker_artifacts::filesystem::Filesystem::open(
                root,
                deployment,
                *shared_durable,
                true,
            ),
            Self::S3 {
                deployment,
                bucket,
                region,
                endpoint,
                ca_file,
            } => openworker_artifacts::s3::Config {
                deployment: deployment.clone(),
                bucket: bucket.clone(),
                region: region.clone(),
                endpoint: endpoint.clone(),
                ca_file: ca_file.clone(),
            }
            .build(None),
            Self::Azure {
                deployment,
                account,
                container,
                tenant_id,
                client_id,
                federated_token_file,
            } => openworker_artifacts::azure::Config {
                deployment: deployment.clone(),
                account: account.clone(),
                container: container.clone(),
                tenant_id: tenant_id.clone(),
                client_id: client_id.clone(),
                federated_token_file: federated_token_file.clone(),
            }
            .build(),
        }
    }
}
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoopInference {
    pub api: openworker_runtime::model_api::Api,
    pub base_url: String,
    /// Immutable operator binding for the sandbox-side native model endpoint.
    pub provider: Option<openworker_runtime::coding::openshell_git::ProviderPin>,
    pub connection: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenShellConfig {
    #[serde(default)]
    pub loop_inference: Option<LoopInference>,
    #[serde(skip)]
    pub selected_loop: bool,
    /// Operator-owned pins/scopes. Definitions can select names only.
    #[serde(default)]
    pub git_grants: std::collections::BTreeMap<String, git_access::Grant>,
    #[serde(skip)]
    pub selected_git_grant: Option<String>,
    pub cpu: Option<u16>,
    pub memory_mb: Option<u32>,
    pub identity: String,
    pub endpoint: String,
    pub certificates: PathBuf,
    pub tls_server_name: Option<String>,
    pub workspace: String,
    pub image: String,
}
impl Config {
    pub fn database(&self) -> Result<DbConfig> {
        let mut db = DbConfig::new(
            std::env::var(&self.database_env)
                .context("Database environment variable unavailable")?,
            self.schema.clone(),
        );
        db.tls = if self.database_loopback_plaintext {
            Tls::LoopbackPlaintext
        } else {
            Tls::Verified {
                ca_file: self.database_ca.clone(),
            }
        };
        Ok(db)
    }
    #[cfg(not(windows))]
    pub fn provider(&self) -> Result<Arc<openworker_runtime::environment_openshell::OpenShell>> {
        self.openshell_provider(false)
    }
    #[cfg(not(windows))]
    pub fn openshell_provider(
        &self,
        for_loop: bool,
    ) -> Result<Arc<openworker_runtime::environment_openshell::OpenShell>> {
        self.require_execution()?;
        let c = &self.openshell;
        let mut provider = openworker_runtime::environment_openshell::OpenShell::new(
            if for_loop {
                "openshell-loop"
            } else {
                "openshell-k8s"
            }
            .into(),
            c.identity.clone(),
            openworker_runtime::sandbox::ExecConnectionConfig {
                endpoint: c.endpoint.clone(),
                certificates: c.certificates.clone(),
                tls_server_name: c.tls_server_name.clone(),
                workspace: c.workspace.clone(),
            },
            c.image.clone(),
        )?
        .with_resources(c.cpu.unwrap_or(1), c.memory_mb.unwrap_or(512))?;
        if for_loop {
            let route = c
                .loop_inference
                .as_ref()
                .context("Sandbox loop execution is not installed")?;
            openworker_runtime::loop_channel::inference_base(&route.base_url)?;
            anyhow::ensure!(
                openworker_runtime::bundle::safe_name(&route.connection),
                "Invalid sandbox inference connection"
            );
            if let Some(pin) = &route.provider {
                provider = provider.with_credential_provider(pin.clone())?;
            } else {
                anyhow::ensure!(
                    self.scripted,
                    "A pinned sandbox inference provider is required"
                );
            }
        } else if let Some(grant) = self.git_grant()? {
            provider = provider
                .with_credential_provider(grant.provider.clone())?
                .with_git_scope(grant.scope.clone())?;
        }
        Ok(Arc::new(provider))
    }
    #[cfg(not(windows))]
    pub fn runtime(&self, node: &str, store: PostgresStore) -> Result<Arc<Runtime>> {
        self.runtime_with_credentials(node, store, true)
    }
    #[cfg(not(windows))]
    pub fn api_runtime(&self, node: &str, store: PostgresStore) -> Result<Arc<Runtime>> {
        self.runtime_with_credentials(node, store, false)
    }
    #[cfg(not(windows))]
    fn runtime_with_credentials(
        &self,
        node: &str,
        store: PostgresStore,
        load_credentials: bool,
    ) -> Result<Arc<Runtime>> {
        if !openworker_runtime::bundle::safe_name(node) {
            bail!("Invalid node identity");
        }
        let telemetry = store.telemetry();
        let mut rt = Runtime::open_instrumented(
            &self.state_root.join(node),
            &self.bundle,
            &self.runner,
            Model::new(self.model.clone(), self.scripted).with_provider(self.model_provider),
            Backend::Openshell,
            None,
            None,
            self.tool_registry(Some(&store))?,
            Some(Box::new(store.clone())),
            telemetry,
        )?;
        self.install_security_scanners()?;
        let service_mode = self.service.is_some();
        let policy_store = store.clone();
        let policy = Arc::new(move || {
            if !service_mode {
                return Ok(Default::default());
            }
            let current = policy_store.service_configuration()?;
            Ok(openworker_runtime::integrations::PolicyRevision {
                revision: current.revision,
                policies: current.configuration.integration_policies,
                app_check_modes: current.configuration.app_check_modes,
            })
        });
        let integration_registry = &self.integration_registry;
        #[cfg(feature = "security-adapters")]
        let integration_registry =
            openworker_security_adapters::with_prisma_airs(integration_registry.clone())?;
        let mut configured = integration_registry.configure(&self.integrations, policy)?;
        configured.cluster_policy = service_mode;
        let runtime = Arc::get_mut(&mut rt).context("Runtime shared during startup")?;
        if self.openshell.selected_loop {
            let route = self
                .openshell
                .loop_inference
                .as_ref()
                .context("Sandbox inference route missing")?;
            runtime.sandbox_loop = Some(openworker_runtime::loop_channel::Driver::new(
                self.openshell_provider(true)?,
                route.api,
                route.base_url.clone(),
                route.connection.clone(),
            ));
        }
        runtime.workspaces = self.workspace_registry.clone();
        for (name, config) in &self.kubernetes_workspaces {
            runtime.workspaces.register(
                name,
                Arc::new(
                    openworker_runtime::workspaces::http::WorkspaceServiceProvider::new(config)?,
                ),
            )?;
        }
        #[cfg(feature = "workspace-reference")]
        for (name, db) in &self.reference_workspaces {
            runtime.workspaces.register(
                name,
                Arc::new(openworker_runtime::workspaces::reference::ReferenceProvider::open(db)?),
            )?;
        }
        runtime.integrations = Arc::new(configured);
        Arc::get_mut(&mut runtime.connections)
            .context("Connections shared during setup")?
            .set_integrations(runtime.integrations.clone())?;
        Runtime::configure_safety(&mut rt, self.safety.clone(), self.safety_handlers.clone())?;
        Runtime::configure_compliance(&mut rt, self.compliance.clone())?;
        if !self.recovery_read_only {
            anyhow::ensure!(
                self.model_connections.len() <= 16,
                "Too many model connections"
            );
            let mut seen = std::collections::BTreeSet::new();
            for connection in &self.model_connections {
                anyhow::ensure!(
                    seen.insert(&connection.id)
                        && !connection.key_env.is_empty()
                        && connection.key_env.len() <= 100
                        && connection
                            .key_env
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                    "Invalid or duplicate model connection"
                );
                let guard_connection=self.safety.guardrails.user_input.iter().any(|r|matches!(&r.detector,openworker_runtime::safety::Detector::Model{model,..} if model.connection==connection.id));
                let key = if load_credentials || guard_connection {
                    Some(
                        std::env::var(&connection.key_env)
                            .context("Configured model credential environment variable missing")?
                            .into(),
                    )
                } else {
                    None
                };
                rt.connections.register_host_endpoint(
                    &connection.id,
                    connection.provider,
                    &connection.identity,
                    key,
                    connection.endpoint.clone(),
                )?;
            }
            for route in store.model_routes()? {
                model_registry::check_static(self, &route.name)?;
                model_registry::install(
                    &rt.connections,
                    &route,
                    load_credentials.then(|| store.clone()),
                )?;
            }
            let mut registry = openworker_runtime::environment::Registry::default();
            let provider = self.provider()?;
            let spec = provider.spec(
                openworker_runtime::environment::Sharing::Exclusive,
                openworker_runtime::environment::Management::Harness,
            );
            registry.register(provider)?;
            Runtime::configure_environments(&mut rt, Arc::new(registry))?;
            if let Some(grant) = self.git_grant()? {
                Runtime::configure_coding_git(&mut rt, &spec, grant.scope.clone())?;
            }
        }
        Ok(rt)
    }
    pub fn require_execution(&self) -> Result<()> {
        anyhow::ensure!(!self.recovery_read_only, "recovery_read_only");
        Ok(())
    }
    #[cfg(windows)]
    pub fn runtime(&self, _node: &str, _store: PostgresStore) -> Result<Arc<Runtime>> {
        bail!("This Kubernetes server reference is qualified on Linux/macOS controllers only")
    }
    #[cfg(windows)]
    pub fn api_runtime(&self, node: &str, store: PostgresStore) -> Result<Arc<Runtime>> {
        self.runtime(node, store)
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    #[test]
    fn recovery_is_explicit_and_denies_provider_access() {
        let mut c: Config = serde_json::from_str(include_str!("../config.example.json")).unwrap();
        assert!(!c.recovery_read_only);
        assert!(c.require_execution().is_ok());
        c.recovery_read_only = true;
        assert_eq!(
            c.require_execution().unwrap_err().to_string(),
            "recovery_read_only"
        );
        #[cfg(not(windows))]
        assert!(c.provider().is_err());
    }
}

mod service_safety;

impl Config {
    fn install_security_scanners(&self) -> Result<()> {
        anyhow::ensure!(
            self.security_scanners.len() <= 16,
            "Too many security scanners"
        );
        #[cfg(not(feature = "security-adapters"))]
        {
            let _ = &self.scanner_bindings;
            anyhow::ensure!(
                self.security_scanners.is_empty(),
                "Security adapters not included in this build"
            );
        }
        #[cfg(feature = "security-adapters")]
        {
            let mut bound = self.scanner_bindings.lock().unwrap();
            for registration in &self.security_scanners {
                #[derive(serde::Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Registration {
                    handler: openworker_runtime::safety::HandlerRef,
                    config: openworker_security_adapters::Config,
                }
                let registration: Registration = serde_json::from_value(registration.clone())?;
                registration.handler.validate()?;
                let key = serde_json::to_string(&registration.handler)?;
                let binding =
                    openworker_runtime::bundle::digest(&serde_json::to_vec(&registration.config)?);
                if let Some(existing) = bound.get(&key) {
                    anyhow::ensure!(existing == &binding, "Security adapter binding changed");
                    continue;
                }
                let scanner =
                    openworker_security_adapters::Scanner::from_environment(registration.config)?;
                self.safety_handlers
                    .register(registration.handler, std::sync::Arc::new(scanner))?;
                bound.insert(key, binding);
            }
        }
        Ok(())
    }
}

mod input_attachments;
