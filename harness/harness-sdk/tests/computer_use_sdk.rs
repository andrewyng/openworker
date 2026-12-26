//! The application's three screen-access calls, against a real engine: one
//! linked into the test and the standard local engine binary. Nothing here
//! looks at the screen or sends input.
#![cfg(all(feature = "test-support", feature = "computer-use"))]
use openworker_sdk::{agents::*, computer_use, Approvals, RestartPolicy};
use std::path::PathBuf;

fn agent(id: &str, with_tool: bool) -> Agent {
    let agent = Agent::new(id)
        .instructions("Use the screen when allowed.")
        .memory(false)
        .planning(false)
        .scheduling(false)
        .approvals(Approvals::Never);
    if with_tool {
        agent.tool(computer_use::TOOL)
    } else {
        agent
    }
}

/// `managed`: the `openworker-harness` binary as a child process, the way the
/// TypeScript SDK and the Agent Teams CLI start it. Otherwise an engine linked
/// into this test, with or without the tool registered.
async fn harness(root: &std::path::Path, managed: bool, registered: bool) -> Harness {
    let builder = Harness::builder()
        .state_dir(root.join("state"))
        .session_dir(root.join("sessions"))
        .scratch_dir(root.join("scratch"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(agent("plain", false));
    let builder = if registered {
        builder.agent(agent("with", true))
    } else {
        builder
    };
    if managed {
        let program = PathBuf::from(env!("CARGO_BIN_EXE_openworker-harness"));
        builder
            .executable(&program)
            .managed(program, RestartPolicy::default())
            .await
            .unwrap()
    } else {
        let mut registry = ToolRegistry::default();
        if registered {
            computer_use::register(&mut registry).unwrap();
        }
        builder
            .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
            .tools(registry)
            .start()
            .await
            .unwrap()
    }
}

async fn session(h: &Harness, root: &std::path::Path, agent: &str) -> Session {
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    h.session(agent, work).await.unwrap()
}

#[cfg(windows)]
async fn grant_read_change_and_end(managed: bool) {
    use openworker_sdk::Error;
    use std::time::Duration;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let h = harness(&root, managed, true).await;
    let first = session(&h, &root, "with").await;
    let second = session(&h, &root, "with").await;
    let screen = first.computer_use();

    // Off until granted.
    let off = screen.status().await.unwrap();
    assert_eq!(
        off,
        ComputerStatus {
            enabled: false,
            input: false,
            for_session: false,
            seconds_left: None,
            off_reason: Some("not_enabled".into()),
            ..ComputerStatus::default()
        }
    );

    // View only, five minutes when no duration is given.
    let view = screen.enable(ComputerAccess::view()).await.unwrap();
    assert!(view.enabled && !view.input, "{view:?}");
    assert!(
        (290..=300).contains(&view.seconds_left.unwrap()),
        "{view:?}"
    );
    assert_eq!(view.off_reason, None);
    assert!(!screen.status().await.unwrap().input);

    // Another conversation cannot take the screen, and learns nothing about it.
    let other = second.computer_use();
    assert_eq!(
        other.enable(ComputerAccess::view()).await,
        Err(ComputerUseError::Busy)
    );
    assert_eq!(
        other.enable(ComputerAccess::control()).await,
        Err(ComputerUseError::Busy)
    );
    assert!(!other.status().await.unwrap().enabled);
    other.disable().await.unwrap();
    assert!(
        screen.status().await.unwrap().enabled,
        "the holder keeps it"
    );

    // The holder changes to input control with its own duration.
    let control = screen
        .enable(ComputerAccess::control().duration(Duration::from_secs(60)))
        .await
        .unwrap();
    assert!(control.enabled && control.input, "{control:?}");
    assert!(control.seconds_left.unwrap() <= 60);
    assert!(
        !control.for_session,
        "access is for one turn unless asked otherwise"
    );

    // A grant outside the limits is refused before anything is sent, and the
    // access already granted stays as it was.
    for duration in [Duration::from_secs(59), Duration::from_secs(86401)] {
        let refused = screen
            .enable(ComputerAccess::view().duration(duration))
            .await
            .unwrap_err();
        assert!(
            matches!(refused, ComputerUseError::Other(Error::InvalidInput(_))),
            "{refused:?}"
        );
    }
    assert!(screen.status().await.unwrap().input);

    // Ending it is immediate and can be repeated.
    screen.disable().await.unwrap();
    screen.disable().await.unwrap();
    let ended = screen.status().await.unwrap();
    assert!(!ended.enabled && !ended.input);
    assert_eq!(ended.off_reason.as_deref(), Some("stopped"));
    // Now the other conversation may hold it.
    assert!(other.enable(ComputerAccess::view()).await.unwrap().enabled);

    // Closing a session ends its access. The next grant is kept for the session.
    let closed = second.id().to_owned();
    second.close().await.unwrap();
    // The engine ended that access itself, so it wrote the ending to the journal.
    let journal = h
        .client()
        .request(
            "event/read",
            serde_json::json!({"session_id":closed,"after":0}),
        )
        .await
        .unwrap();
    let changes: Vec<_> = journal["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["type"] == "tool_control_updated")
        .map(|e| e["data"].clone())
        .collect();
    assert_eq!(
        changes,
        [
            serde_json::json!({"tool":"computer.use","source":"trusted_app","change":{"action":"disable"}}),
            serde_json::json!({"tool":"computer.use","source":"trusted_app","change":{"action":"enable","input":false,"duration_seconds":300,"scope":"turn","enabled":true}}),
            serde_json::json!({"tool":"computer.use","source":"tool","change":{"action":"ended","reason":"stopped"}})
        ]
    );
    let kept = screen
        .enable(ComputerAccess::view().for_session())
        .await
        .unwrap();
    assert!(kept.enabled && kept.for_session && !kept.input, "{kept:?}");
    assert!(screen.status().await.unwrap().for_session);

    // Programs the person allowed before come with the grant. A question the
    // app asks pauses input for every conversation until each is answered.
    let with = screen
        .enable_with_apps(
            ComputerAccess::control(),
            &["C:\\Tools\\App.exe".to_string()],
        )
        .await
        .unwrap();
    assert_eq!(with.apps, ["c:\\tools\\app.exe"]);
    assert!(
        with.input && !with.paused && with.app_request.is_none(),
        "{with:?}"
    );
    screen.pause().await.unwrap();
    screen.pause().await.unwrap();
    assert!(screen.status().await.unwrap().paused);
    screen.resume().await.unwrap();
    assert!(
        screen.status().await.unwrap().paused,
        "one question still waits"
    );
    screen.resume().await.unwrap();
    assert!(!screen.status().await.unwrap().paused);
    // Nobody is being asked about a program, so there is nothing to answer.
    assert!(matches!(
        screen.answer_app("c:\\tools\\app.exe", true).await,
        Err(ComputerUseError::Other(Error::InvalidInput(_)))
    ));

    // The session journal keeps what was granted and ended, for audit. Reading
    // the status and refused requests leave no record.
    let journal = h
        .client()
        .request(
            "event/read",
            serde_json::json!({"session_id":first.id(),"after":0}),
        )
        .await
        .unwrap();
    let changes: Vec<_> = journal["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["type"] == "tool_control_updated")
        .map(|e| {
            assert_eq!(e["data"]["tool"], "computer.use");
            assert_eq!(e["data"]["source"], "trusted_app");
            e["data"]["change"].clone()
        })
        .collect();
    let granted = |input: bool, seconds: u64| serde_json::json!({"action":"enable","input":input,"duration_seconds":seconds,"scope":"turn","enabled":true});
    let ended = serde_json::json!({"action":"disable"});
    assert_eq!(
        changes,
        [
            granted(false, 300),
            granted(true, 60),
            ended.clone(),
            ended,
            serde_json::json!({"action":"enable","input":false,"duration_seconds":300,"scope":"session","enabled":true}),
            serde_json::json!({"action":"enable","input":true,"duration_seconds":300,"scope":"turn","enabled":true,"apps":1}),
            serde_json::json!({"action":"hold"}),
            serde_json::json!({"action":"hold"}),
            serde_json::json!({"action":"release"}),
            serde_json::json!({"action":"release"})
        ]
    );
    h.shutdown().await.unwrap();
}
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_engine_grants_reads_changes_and_ends_access() {
    grant_read_change_and_end(false).await;
}
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standard_engine_binary_grants_reads_changes_and_ends_access() {
    grant_read_change_and_end(true).await;
}

async fn an_agent_without_the_tool(managed: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let h = harness(&root, managed, true).await;
    let plain = session(&h, &root, "plain").await;
    let screen = plain.computer_use();
    // Where the engine cannot act at all, that is said first and nothing is sent.
    let expected = if cfg!(windows) {
        ComputerUseError::ToolNotListed
    } else {
        ComputerUseError::UnsupportedPlatform
    };
    assert_eq!(
        screen.enable(ComputerAccess::view()).await,
        Err(expected.clone())
    );
    assert_eq!(screen.status().await, Err(expected.clone()));
    assert_eq!(screen.disable().await, Err(expected));
    h.shutdown().await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn linked_engine_refuses_an_agent_that_does_not_list_the_tool() {
    an_agent_without_the_tool(false).await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standard_engine_binary_refuses_an_agent_that_does_not_list_the_tool() {
    an_agent_without_the_tool(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_engine_without_the_tool_is_never_asked() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let h = harness(&root, false, false).await;
    assert!(h.client().info()["capabilities"]
        .get("computer_use")
        .is_none());
    let plain = session(&h, &root, "plain").await;
    let screen = plain.computer_use();
    assert_eq!(
        screen.enable(ComputerAccess::control()).await,
        Err(ComputerUseError::NotAvailable)
    );
    assert_eq!(screen.status().await, Err(ComputerUseError::NotAvailable));
    assert_eq!(screen.disable().await, Err(ComputerUseError::NotAvailable));
    h.shutdown().await.unwrap();
}

#[cfg(not(windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unsupported_system_is_never_asked() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let h = harness(&root, false, true).await;
    let with = session(&h, &root, "with").await;
    let screen = with.computer_use();
    assert_eq!(
        screen.enable(ComputerAccess::view()).await,
        Err(ComputerUseError::UnsupportedPlatform)
    );
    assert_eq!(
        screen.status().await,
        Err(ComputerUseError::UnsupportedPlatform)
    );
    h.shutdown().await.unwrap();
}
