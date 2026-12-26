#![cfg(all(feature = "test-support", unix))]
use openworker_sdk::{agents::*, *};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
fn plan(name: &str, args: Value) -> String {
    format!(
        "TEST_RESOURCE_GRANTS {}",
        json!([{"name":name,"arguments":args}])
    )
}
async fn history(h: &Harness, s: &Session) -> Value {
    h.client()
        .request("history/read", json!({"session_id":s.id(),"after":0}))
        .await
        .unwrap()
}
async fn recent_events(h: &Harness, s: &Session, cursor: i64) -> openworker_sdk::Result<Value> {
    h.client()
        .request(
            "event/read",
            json!({"session_id":s.id(),"after":cursor.saturating_sub(30).max(0)}),
        )
        .await
}
async fn invoke(h: &Harness, s: &Session, name: &str, args: Value) -> Value {
    let r = s.run(&plan(name, args)).await.unwrap();
    let diagnostic = if r.status != RunStatus::Completed {
        Some(recent_events(h, s, r.cursor).await)
    } else {
        None
    };
    assert_eq!(
        r.status,
        RunStatus::Completed,
        "{name}: {r:?}; recent events: {diagnostic:?}"
    );
    let value = last_tool_result(h, s).await;
    assert_ne!(value["isError"], true, "{value}");
    value
}
async fn last_tool_result(h: &Harness, s: &Session) -> Value {
    let hist = history(h, s).await;
    let item = hist["items"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .map(|v| &v["item"])
        .find(|v| v["type"] == "function_call_output")
        .unwrap();
    serde_json::from_str(item["output"].as_str().unwrap()).unwrap()
}
async fn host(root: &Path, storage: Storage, managed: bool) -> Harness {
    let exe = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let b = Harness::builder()
        .state_dir(root.join("state"))
        .executable(&exe)
        .storage(storage)
        .sandbox(Sandbox::Off)
        .scripted(true);
    if managed {
        b.managed(exe, RestartPolicy::default()).await.unwrap()
    } else {
        b.start().await.unwrap()
    }
}
async fn exercise(managed: bool, pg: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir(&work).unwrap();
    let storage = if pg {
        Storage::Postgres {
            connection_env: "OW_PG_TEST_URL".into(),
            schema: openworker_runtime::id("ow_assistant"),
            ca_file: None,
            loopback_plaintext: true,
        }
    } else {
        Storage::Sqlite
    };
    storage.migrate().unwrap();
    let h = host(&root, storage.clone(), managed).await;
    let definition = Agent::new("coder")
        .instructions("Help the learner.")
        .memory_scope("course/learner-a")
        .scheduling(true)
        .approvals(Approvals::Never)
        .tool("coding.write_file");
    let coder = h.create_agent(definition.clone()).await.unwrap();
    let s = coder.new_session_in(&work).await.unwrap();
    let m = invoke(
        &h,
        &s,
        "memory_remember",
        json!({"summary":"Theme","content":"Ocean blue"}),
    )
    .await["memory"]
        .clone();
    let evaluator = h
        .create_agent(
            Agent::new("evaluator")
                .instructions("Evaluate.")
                .memory_scope("course/learner-a")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let e = evaluator.new_session_in(&work).await.unwrap();
    assert_eq!(
        invoke(&h, &e, "memory_read", json!({"id":m["id"]})).await["memory"]["content"],
        "Ocean blue"
    );
    let other = h
        .create_agent(
            Agent::new("other")
                .instructions("Another learner.")
                .memory_scope("course/learner-b")
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let o = other.new_session_in(&work).await.unwrap();
    assert_eq!(
        invoke(&h, &o, "memory_search", json!({"query":""})).await["memories"],
        json!([])
    );
    let deadline = openworker_runtime::assistant_tools::now() + 20;
    let task=invoke(&h,&s,"schedule_create",json!({"run_at":deadline,"prompt":plan("coding__write_file",json!({"path":"scheduled.txt","content":"once","create_only":true}))})).await;
    assert!(task["schedule"]["id"].is_string());
    assert_eq!(s.state().await.unwrap()["capabilities"]["timers"], true);
    assert_eq!(
        s.state().await.unwrap()["timers"].as_array().unwrap().len(),
        1
    );
    let reference = s.reference().clone();
    h.shutdown().await.unwrap();
    let h = host(&root, storage, managed).await;
    let coder = h.create_agent(definition).await.unwrap();
    let s = coder.resume_session(reference).await.unwrap();
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let snap = s.snapshot().await.unwrap();
            if work.join("scheduled.txt").exists() && snap["turn"]["status"] == "completed" {
                break;
            }
            if snap["turn"]["status"] == "failed" {
                let events = recent_events(&h, &s, snap["cursor"].as_i64().unwrap()).await;
                panic!("Scheduled turn failed: {snap}; recent events: {events:?}");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(work.join("scheduled.txt")).unwrap(),
        "once"
    );
    assert_eq!(s.state().await.unwrap()["timers"], json!([]));
    assert_eq!(
        invoke(&h, &s, "memory_read", json!({"id":m["id"]})).await["memory"]["content"],
        "Ocean blue"
    );
    let hst = history(&h, &s).await;
    assert_eq!(
        hst["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v["item"]["runtime_notice"] == "scheduled_task")
            .count(),
        1
    );
    assert_eq!(
        hst["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v["item"]["name"] == "coding__write_file")
            .count(),
        1
    );
    h.shutdown().await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_embedded_memory_and_schedules() {
    exercise(false, false).await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_managed_memory_and_schedules() {
    exercise(true, false).await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires isolated OW_PG_TEST_URL"]
async fn postgres_embedded_memory_and_schedules() {
    exercise(false, true).await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires isolated OW_PG_TEST_URL"]
async fn postgres_managed_memory_and_schedules() {
    exercise(true, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_external_memory_uses_approved_tools_and_resumes_the_same_scope() {
    exercise_external_memory(Storage::Sqlite).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires isolated OW_PG_TEST_URL"]
async fn postgres_external_memory_uses_approved_tools_and_resumes_the_same_scope() {
    exercise_external_memory(Storage::Postgres {
        connection_env: "OW_PG_TEST_URL".into(),
        schema: openworker_runtime::id("ow_ext_mem"),
        ca_file: None,
        loopback_plaintext: true,
    })
    .await;
}

async fn exercise_external_memory(storage: Storage) {
    use memory::{
        Call, Error, Memory, MemoryProvider, Operation, Request, Response as MemoryResponse,
    };
    use std::collections::BTreeMap;

    // Isolated deterministic fixture. The file belongs to the provider, separate
    // from the harness database and reopened on each call.
    struct FileFixture(PathBuf);
    impl MemoryProvider for FileFixture {
        fn manage(&self, scope: String, command: memory::MemoryCommand) -> memory::Management<'_> {
            Box::pin(async move {
                let path = self.0.join(scope);
                let bytes = tokio::fs::read(&path)
                    .await
                    .map_err(|_| Error::Unavailable)?;
                let mut bank = memory::MemoryBank {
                    entries: serde_json::from_slice(&bytes).unwrap(),
                    ..Default::default()
                };
                bank.revision = bank
                    .entries
                    .values()
                    .map(|m| m.revision)
                    .max()
                    .unwrap_or_default();
                if bank.manage(command).map_err(|_| Error::StaleRevision)? {
                    tokio::fs::write(path, serde_json::to_vec(&bank.entries).unwrap())
                        .await
                        .map_err(|_| Error::OutcomeUnknown)?;
                }
                Ok(bank)
            })
        }
        fn call(&self, request: Request) -> Call<'_> {
            Box::pin(async move {
                let path = self.0.join(request.scope);
                let notes: BTreeMap<String, Memory> = match tokio::fs::read(&path).await {
                    Ok(bytes) => serde_json::from_slice(&bytes).unwrap(),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
                    Err(_) => return Err(Error::Unavailable),
                };
                async fn persist(
                    path: &Path,
                    notes: &BTreeMap<String, Memory>,
                ) -> std::result::Result<(), Error> {
                    tokio::fs::write(path, serde_json::to_vec(notes).unwrap())
                        .await
                        .map_err(|_| Error::OutcomeUnknown)
                }
                match request.operation {
                    Operation::Remember {
                        id,
                        summary,
                        content,
                    } => {
                        assert!(request.operation_id.starts_with("memory_call_"));
                        let report_unknown = summary == "Lost acknowledgment";
                        let mut notes = notes;
                        let entry = Memory {
                            key: None,
                            always_include: false,
                            id: id.clone(),
                            revision: 1,
                            summary,
                            content,
                            updated_at: 10,
                        };
                        notes.insert(id, entry.clone());
                        persist(&path, &notes).await?;
                        if report_unknown {
                            return Err(Error::OutcomeUnknown);
                        }
                        Ok(MemoryResponse::Entry(entry))
                    }
                    Operation::Read { id } => notes
                        .get(&id)
                        .cloned()
                        .map(MemoryResponse::Entry)
                        .ok_or(Error::NotFound),
                    Operation::Search { query, limit } => Ok(MemoryResponse::Matches(
                        notes
                            .into_values()
                            .filter(|entry| entry.summary.to_lowercase().contains(&query))
                            .take(limit)
                            .collect(),
                    )),
                    Operation::Update {
                        id,
                        expected_revision,
                        summary,
                        content,
                    } => {
                        let mut notes = notes;
                        let entry = notes.get_mut(&id).ok_or(Error::NotFound)?;
                        if entry.revision != expected_revision {
                            return Err(Error::StaleRevision);
                        }
                        entry.revision += 1;
                        entry.summary = summary;
                        entry.content = content;
                        let entry = entry.clone();
                        persist(&path, &notes).await?;
                        Ok(MemoryResponse::Entry(entry))
                    }
                    Operation::Forget {
                        id,
                        expected_revision,
                    } => {
                        let mut notes = notes;
                        let entry = notes.get(&id).ok_or(Error::NotFound)?;
                        if entry.revision != expected_revision {
                            return Err(Error::StaleRevision);
                        }
                        notes.remove(&id);
                        persist(&path, &notes).await?;
                        Ok(MemoryResponse::Forgotten)
                    }
                }
            })
        }
    }

    async fn start(root: &Path, storage: Storage) -> Harness {
        let mut registry = integrations::Registry::default();
        registry
            .register(
                "fixture-memory",
                integrations::Registration {
                    version: "1",
                    capability: integrations::Capability::MemoryProvider,
                    configure: |options, _| {
                        let directory = PathBuf::from(options["directory"].as_str().unwrap());
                        Ok(integrations::Instance::MemoryProvider(
                            integrations::MemoryBackend {
                                namespace: "assistant-fixture".into(),
                                provider: std::sync::Arc::new(FileFixture(directory)),
                            },
                        ))
                    },
                },
            )
            .unwrap();
        Harness::builder()
            .state_dir(root.join("state"))
            .storage(storage)
            .sandbox(Sandbox::Off)
            .scripted(true)
            .integration_registry(registry)
            .integration(
                "fixture-memory",
                json!({"directory": root.join("provider"), "enabled": false}),
            )
            .start()
            .await
            .unwrap()
    }

    async fn approved(harness: &Harness, session: &Session, tool: &str, args: Value) -> Value {
        let pending = session.run(&plan(tool, args)).await.unwrap();
        assert_eq!(pending.status, RunStatus::Interrupted);
        session
            .respond(
                &pending.interruptions[0],
                Response::Approve(ApprovalDecision::Once),
            )
            .await
            .unwrap();
        assert_eq!(session.resume().await.unwrap().status, RunStatus::Completed);
        last_tool_result(harness, session).await
    }

    storage.migrate().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("provider")).unwrap();
    let work = root.join("workspace");
    std::fs::create_dir(&work).unwrap();
    let definition = Agent::new("memory-fixture")
        .instructions("Save preferences when requested.")
        .memory_scope("project/a")
        .memory_provider(openworker_sdk::MemoryConfig::new("fixture-memory"))
        .approvals(Approvals::Always);
    let harness = start(&root, storage.clone()).await;
    let agent = harness.create_agent(definition.clone()).await.unwrap();
    let session = agent.new_session_in(&work).await.unwrap();
    let pending = session
        .run(&plan(
            "memory_remember",
            json!({"summary": "Accent", "content": "Ocean blue"}),
        ))
        .await
        .unwrap();
    assert_eq!(pending.status, RunStatus::Interrupted);
    assert_eq!(std::fs::read_dir(root.join("provider")).unwrap().count(), 0);
    session
        .respond(&pending.interruptions[0], Response::Deny)
        .await
        .unwrap();
    assert_eq!(session.resume().await.unwrap().status, RunStatus::Completed);
    assert_eq!(std::fs::read_dir(root.join("provider")).unwrap().count(), 0);

    let pending = session
        .run(&plan(
            "memory_remember",
            json!({"summary": "Accent", "content": "Ocean blue"}),
        ))
        .await
        .unwrap();
    assert_eq!(pending.status, RunStatus::Interrupted);
    session
        .respond(
            &pending.interruptions[0],
            Response::Approve(ApprovalDecision::Once),
        )
        .await
        .unwrap();
    assert_eq!(session.resume().await.unwrap().status, RunStatus::Completed);
    assert_eq!(std::fs::read_dir(root.join("provider")).unwrap().count(), 1);
    let found = approved(
        &harness,
        &session,
        "memory_search",
        json!({"query": "accent"}),
    )
    .await;
    assert_eq!(found["memories"][0]["excerpt"], "Ocean blue");
    let snapshot = harness
        .client()
        .request(
            "session/memory",
            json!({"session_id":session.id(),"command":{"action":"list"}}),
        )
        .await
        .unwrap();
    assert_eq!(snapshot["entries"][0]["content"], "Ocean blue");
    assert!(harness.client().request("session/memory",json!({"session_id":session.id(),"command":{"action":"update","id":snapshot["entries"][0]["id"],"expectedRevision":1,"alwaysInclude":true}})).await.is_err());
    let reference = session.reference().clone();
    harness.shutdown().await.unwrap();

    let harness = start(&root, storage).await;
    let agent = harness.create_agent(definition).await.unwrap();
    let session = agent.resume_session(reference).await.unwrap();
    let entry = approved(
        &harness,
        &session,
        "memory_read",
        json!({"id": found["memories"][0]["id"]}),
    )
    .await;
    assert_eq!(entry["memory"]["content"], "Ocean blue");
    let shared = agent.new_session_in(&work).await.unwrap();
    assert_eq!(
        approved(&harness, &shared, "memory_search", json!({"query": ""})).await["memories"],
        found["memories"]
    );

    let isolated = harness
        .create_agent(
            Agent::new("isolated-memory")
                .instructions("Read memories in your own project.")
                .memory_scope("project/b")
                .memory_provider(openworker_sdk::MemoryConfig::new("fixture-memory")),
        )
        .await
        .unwrap()
        .new_session_in(&work)
        .await
        .unwrap();
    assert_eq!(
        approved(&harness, &isolated, "memory_search", json!({"query": ""})).await["memories"],
        json!([])
    );

    let builtin = harness
        .create_agent(
            Agent::new("builtin-memory")
                .instructions("Read project memories.")
                .memory_scope("project/a"),
        )
        .await
        .unwrap()
        .new_session_in(&work)
        .await
        .unwrap();
    assert_eq!(
        approved(&harness, &builtin, "memory_search", json!({"query": ""})).await["memories"],
        json!([])
    );
    let id = &entry["memory"]["id"];
    let updated = approved(
        &harness,
        &shared,
        "memory_update",
        json!({"id": id, "expected_revision": 1, "summary": "Accent", "content": "Forest green"}),
    )
    .await;
    assert_eq!(updated["memory"]["revision"], 2);
    assert_eq!(updated["memory"]["content"], "Forest green");
    let stale = approved(
        &harness,
        &session,
        "memory_forget",
        json!({"id": id, "expected_revision": 1}),
    )
    .await;
    assert_eq!(stale["isError"], true);
    let removed = approved(
        &harness,
        &session,
        "memory_forget",
        json!({"id": id, "expected_revision": 2}),
    )
    .await;
    assert_eq!(removed["deleted"], *id);
    assert_eq!(
        approved(&harness, &shared, "memory_search", json!({"query": ""})).await["memories"],
        json!([])
    );
    let pending = shared
        .run(&plan(
            "memory_remember",
            json!({
                "summary": "Lost acknowledgment", "content": "Saved before disconnect"
            }),
        ))
        .await
        .unwrap();
    assert_eq!(pending.status, RunStatus::Interrupted);
    shared
        .respond(
            &pending.interruptions[0],
            Response::Approve(ApprovalDecision::Once),
        )
        .await
        .unwrap();
    let interrupted = shared.resume().await.unwrap();
    assert_eq!(interrupted.status, RunStatus::Failed("interrupted".into()));
    assert!(interrupted.interruptions.is_empty());
    assert_eq!(
        last_tool_result(&harness, &shared).await["type"],
        "tool_outcome_unknown"
    );

    let found = approved(
        &harness,
        &shared,
        "memory_search",
        json!({"query": "acknowledgment"}),
    )
    .await;
    assert_eq!(found["memories"].as_array().unwrap().len(), 1);
    assert_eq!(found["memories"][0]["excerpt"], "Saved before disconnect");
    harness.shutdown().await.unwrap();
}
