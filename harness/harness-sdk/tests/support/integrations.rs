//! Development-only integrations for managed SDK conformance tests.
use anyhow::{ensure, Result};
use openworker_sdk::{
    guardrails::{CheckFuture, Config, Context, Decision, Handler, HandlerRef, Hook, HookPhase},
    integrations::{Capability, Delivery, Event, Instance, Observer, Registration, Registry},
};
use serde_json::{json, Value};
use std::{io::Write, path::PathBuf, sync::Arc};
use tokio_util::sync::CancellationToken;

struct RecordingObserver(PathBuf);

impl Observer for RecordingObserver {
    fn notify<'a>(&'a self, event: Event<'a>) -> Delivery<'a> {
        Box::pin(async move {
            let mut log = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.0)?;
            writeln!(
                log,
                "{}",
                json!({"session":event.session_id,"state":event.state,"seq":event.sequence,"interaction":event.interaction_id,
                    "agent_context":event.agent_context.map(|c| json!({"agent_id":c.agent_id,"parent_agent_id":c.parent_agent_id,"root_agent_id":c.root_agent_id}))})
            )?;
            // Fail every delivery, including session creation and tool completion.
            anyhow::bail!("fixture observer unavailable")
        })
    }
}

struct DenyTool;
impl Handler for DenyTool {
    fn call(&self, _: Context, _: CancellationToken) -> CheckFuture<'_> {
        Box::pin(async { Ok(Decision::block("FIXTURE_TOOL_BLOCKED")) })
    }
}

pub fn registry() -> Result<Registry> {
    let mut registry = Registry::default();
    registry.register_memory_provider("test-notes", "v1", |options, _| {
        ensure!(options["project"] == "a", "Invalid project");
        Ok(Instance::MemoryProvider(
            openworker_sdk::integrations::MemoryBackend {
                namespace: "test-notes".to_owned(),
                provider: Arc::new(TestMemory::default()),
            },
        ))
    })?;
    registry.register(
        "mock-observer",
        Registration {
            version: "1",
            capability: Capability::Lifecycle,
            configure: |settings, _| {
                let log: PathBuf = serde_json::from_value(settings["log"].clone())?;
                ensure!(
                    log.is_absolute(),
                    "fixture observer requires an absolute log path"
                );
                Ok(Instance::Observer(Arc::new(RecordingObserver(log))))
            },
        },
    )?;
    registry.register(
        "mock-scanner",
        Registration {
            version: "1",
            capability: Capability::BlockingChecks,
            configure: |settings, handlers| {
                ensure!(
                    settings == &Value::Object(Default::default()),
                    "unexpected scanner settings"
                );
                let handler = HandlerRef {
                    name: "mock-deny".into(),
                    version: "1".into(),
                };
                handlers.register(handler.clone(), Arc::new(DenyTool))?;
                Ok(Instance::Checks(Config {
                    hooks: vec![Hook {
                        name: "deny-before-tool".into(),
                        version: "1".into(),
                        when: HookPhase::BeforeTool,
                        handler,
                        tools: vec![],
                        timeout_ms: 1000,
                    }],
                    ..Default::default()
                }))
            },
        },
    )?;
    Ok(registry)
}

use openworker_sdk::memory;

#[derive(Default)]
struct TestMemory(std::sync::Mutex<std::collections::BTreeMap<String, memory::MemoryBank>>);
impl memory::MemoryProvider for TestMemory {
    fn manage(&self, scope: String, command: memory::MemoryCommand) -> memory::Management<'_> {
        Box::pin(async move {
            let mut banks = self.0.lock().unwrap();
            let bank = banks.entry(scope).or_default();
            bank.manage(command)
                .map_err(|_| memory::Error::StaleRevision)?;
            Ok(bank.clone())
        })
    }
    fn call(&self, request: memory::Request) -> memory::Call<'_> {
        Box::pin(async move {
            if matches!(&request.operation, memory::Operation::Search { query, .. } if query.contains("recall-timeout"))
            {
                return std::future::pending().await;
            }
            let mut banks = self.0.lock().unwrap();
            let bank = banks.entry(request.scope).or_default();
            match request.operation {
                memory::Operation::Search { query, limit } => {
                    if query.contains("recall-error") {
                        return Err(memory::Error::Unavailable);
                    }
                    let matches = bank
                        .entries
                        .values()
                        .filter(|m| query.contains(&m.summary))
                        .take(limit)
                        .cloned()
                        .collect();
                    Ok(memory::Response::Matches(matches))
                }
                memory::Operation::Read { id } => bank
                    .entries
                    .get(&id)
                    .cloned()
                    .map(memory::Response::Entry)
                    .ok_or(memory::Error::NotFound),
                memory::Operation::Remember {
                    id,
                    summary,
                    content,
                } => {
                    bank.revision += 1;
                    let entry = memory::Memory {
                        id: id.clone(),
                        key: None,
                        always_include: false,
                        revision: bank.revision,
                        summary,
                        content,
                        updated_at: 1,
                    };
                    bank.entries.insert(id, entry.clone());
                    Ok(memory::Response::Entry(entry))
                }
                _ => Err(memory::Error::Unavailable),
            }
        })
    }
}
