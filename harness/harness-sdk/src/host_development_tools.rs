use super::{catalog::ToolRevision, Host, Runtime};
use crate::{agents::Agent, AgentDefinitionConflict, ToolRegistry};
use anyhow::{ensure, Context, Result};
use openworker_runtime::store::terminal;
use openworker_tools::ToolDescriptor;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub(super) type PreparedProfiles = (
    BTreeMap<String, Arc<Runtime>>,
    BTreeMap<String, crate::agents::compile::AgentProfile>,
);

pub(super) fn namespaces(descriptors: &[ToolDescriptor]) -> Result<BTreeSet<String>> {
    descriptors
        .iter()
        .map(|tool| {
            Ok(openworker_tools::qualified_parts(&tool.qualified_name)?
                .0
                .to_owned())
        })
        .collect()
}

/// The refusal of a tool that is not the tool this state folder registered under its name.
/// Sessions in the folder were made with the tool as it was, so it cannot change under them.
pub(super) fn tool_changed(
    previous: &ToolDescriptor,
    tool: &ToolDescriptor,
) -> openworker_runtime::protocol::Refused {
    let mut changed = vec![];
    if previous.description != tool.description {
        changed.push("description");
    }
    if previous.input_schema != tool.input_schema {
        changed.push("input schema");
    }
    if previous.version != tool.version {
        changed.push("version");
    }
    // A registered name is checked already; this keeps the words safe to show anyway.
    let name: String = tool
        .qualified_name
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect();
    openworker_runtime::protocol::Refused(format!(
        "The tool `{name}` is not the one this state folder registered under that name: its {} changed. Sessions here were made with the tool as it was, so a changed tool is refused, and a new `version` is a change too. To go on: give the changed tool a new name (such as `{name}_v2`), or start with a new state folder, or, on your own machine while you develop, start with toolFingerprinting: false.",
        changed.join(" and ")
    ))
}

impl Host {
    pub(super) async fn register_application_tools(
        &self,
        owner: &str,
        descriptors: &[ToolDescriptor],
    ) -> Result<()> {
        let mut saved: BTreeMap<_, _> = self
            .catalog
            .tools()?
            .into_iter()
            .map(|tool| (tool.qualified_name.clone(), tool))
            .collect();
        let mut tools = self.tools.read().unwrap().clone();
        let allow_edits = !self.config.desktop.tool_fingerprinting;
        let mut edited = BTreeSet::new();
        let mut batch = BTreeSet::new();
        for tool in descriptors {
            let name = &tool.qualified_name;
            ensure!(batch.insert(name), "Duplicate application tool: {name}");
            self.callbacks.check_owner(name, owner)?;
            ensure!(
                serde_json::to_vec(tool)?.len() <= 64000,
                "Tool definition exceeds bounds"
            );
            match saved.get(name) {
                Some(previous) if previous != tool => {
                    if !allow_edits {
                        return Err(tool_changed(previous, tool).into());
                    }
                    tools.replace(self.callbacks.proxy(tool.clone()))?;
                    edited.insert(name.clone());
                }
                None => tools.register(self.callbacks.proxy(tool.clone()))?,
                Some(_) => {}
            }
            saved.insert(name.clone(), tool.clone());
        }
        let descriptors_in_catalog: Vec<_> = saved.into_values().collect();
        let _admission = self.admission.lock().await;
        let affected = {
            let registry = self.registry.read().unwrap();
            registry
                .profiles
                .iter()
                .filter(|(_, runtime)| {
                    runtime
                        .bundle
                        .tools
                        .bindings
                        .values()
                        .any(|binding| edited.contains(&binding.tool))
                })
                .map(|(id, _)| {
                    let definition = registry
                        .definitions
                        .get(id)
                        .filter(|agent| {
                            agent.subagents.is_empty()
                                && !registry.private_profiles.contains(id)
                        })
                        .with_context(|| format!(
                            "Application tool edits affect {id}, which is not a standalone SDK agent"
                        ))?;
                    Ok(definition.clone())
                })
                .collect::<Result<Vec<_>>>()?
        };
        let (profiles, revisions) = if affected.is_empty() {
            (BTreeMap::new(), vec![])
        } else {
            self.prepare_tool_revisions(affected, tools.clone(), &descriptors_in_catalog)
                .await?
        };
        self.catalog
            .insert_tools(descriptors, &revisions, allow_edits)?;
        for tool in descriptors {
            self.callbacks.bind(&tool.qualified_name, owner);
        }
        *self.tools.write().unwrap() = tools;
        self.install_tool_revisions(profiles);
        Ok(())
    }

    pub(super) async fn revise_agent_tools(&self, existing: &Agent, agent: Agent) -> Result<Value> {
        let mut without_tool_edits = agent.clone();
        without_tool_edits.tools.clone_from(&existing.tools);
        if let Some(conflict) = AgentDefinitionConflict::between(existing, &without_tool_edits)? {
            return Err(conflict.into());
        }
        ensure!(
            agent.subagents.is_empty(),
            "Development tool edits require a standalone SDK agent"
        );
        ensure!(
            !self
                .config
                .agents
                .iter()
                .any(|startup| startup.id == agent.id),
            "Register editable agents with createAgent after starting the harness"
        );
        let descriptors = self.catalog.tools()?;
        let is_app_tool =
            |name: &String| descriptors.iter().any(|tool| &tool.qualified_name == name);
        ensure!(
            existing
                .tools
                .iter()
                .filter(|name| !is_app_tool(name))
                .eq(agent.tools.iter().filter(|name| !is_app_tool(name))),
            "Only application tool bindings can change with tool fingerprinting disabled"
        );
        let tools = self.tools.read().unwrap().clone();
        let _admission = self.admission.lock().await;
        let (profiles, revisions) = self
            .prepare_tool_revisions(vec![agent.clone()], tools, &descriptors)
            .await?;
        self.catalog.replace_agent(&agent, &revisions)?;
        self.install_tool_revisions(profiles);
        let mut registry = self.registry.write().unwrap();
        let response = json!({"agent":registry.agents[&agent.id],"duplicate":false});
        registry.definitions.insert(agent.id.clone(), agent);
        Ok(response)
    }

    // Callers hold registration and admission until catalog and profiles are
    // committed. Materialize separately so a failed edit leaves the old bundles
    // and execution identities available, including after a restart.
    async fn prepare_tool_revisions(
        &self,
        agents: Vec<Agent>,
        tools: ToolRegistry,
        application_tools: &[ToolDescriptor],
    ) -> Result<(BTreeMap<String, Arc<Runtime>>, Vec<ToolRevision>)> {
        let application_namespaces = namespaces(application_tools)?;
        let is_app_tool = |name: &str| {
            application_tools
                .iter()
                .any(|tool| tool.qualified_name == name)
        };
        let other_routes = |runtime: &Runtime| {
            let bundle = &runtime.bundle;
            bundle
                .tools
                .bindings
                .iter()
                .filter(|(_, binding)| !is_app_tool(&binding.tool))
                .map(|(alias, binding)| {
                    json!({
                        "alias": alias,
                        "binding": binding,
                        "server": bundle.tools.servers[&binding.server],
                    })
                })
                .collect::<Vec<_>>()
        };
        let previous = agents
            .iter()
            .map(|agent| Ok((agent.id.clone(), self.runtime(&agent.id)?)))
            .collect::<Result<BTreeMap<_, _>>>()?;
        for session in self.store.lock().unwrap().list_metadata()? {
            if let Some(runtime) = previous.get(&session.coworker) {
                ensure!(
                    !runtime.is_busy(&session.id)
                        && (session.closed
                            || session
                                .turn
                                .as_ref()
                                .is_none_or(|turn| terminal(&turn.status))),
                    "Finish or cancel active turns before editing tools for {}",
                    session.coworker
                );
            }
        }
        for runtime in previous.values() {
            runtime.bundle.verify()?;
            runtime.tool_policy.verify()?;
            runtime.resource_policy.verify()?;
        }

        let dir = openworker_runtime::bundle::digest(&serde_json::to_vec(&agents)?);
        let root = self.config.state_dir.join("development-agents").join(dir);
        let (mut profiles, _) = self
            .prepare_agent_profiles(agents, tools, Some(root))
            .await?;
        let mut revisions = vec![];
        for (id, runtime) in &mut profiles {
            let old = &previous[id];
            let next = runtime.execution_digest().to_owned();
            let mut compatible = self.catalog.tool_revisions(id, &next)?;
            if old.execution_digest() != next {
                old.bundle.verify()?;
                ensure!(
                    old.tool_policy.digest == runtime.tool_policy.digest
                        && old.resource_policy.digest == runtime.resource_policy.digest
                        && other_routes(old) == other_routes(runtime),
                    "Application tools cannot be edited alongside other execution changes"
                );
                revisions.extend(
                    old.sdk_execution_identities()
                        .map(|pin| (id.clone(), pin.to_owned(), next.clone())),
                );
                compatible.extend(old.sdk_execution_identities().map(str::to_owned));
                compatible.extend(self.catalog.tool_revisions(id, old.execution_digest())?);
            }
            Runtime::configure_sdk_tool_revisions(
                runtime,
                compatible,
                application_namespaces.iter().cloned(),
            )?;
        }
        Ok((profiles, revisions))
    }

    fn install_tool_revisions(&self, profiles: BTreeMap<String, Arc<Runtime>>) {
        for runtime in profiles.values() {
            self.forward_events(runtime);
        }
        self.registry.write().unwrap().profiles.extend(profiles);
    }
}
