//! The computer-use tool in a local engine: present only when registered,
//! advertised with its platform, and inert until the application grants a lease.
#![cfg(all(
    feature = "test-support",
    feature = "computer-use",
    any(windows, target_os = "linux")
))]
use openworker_sdk::*;
use serde_json::{json, Value};
use std::path::PathBuf;

struct Fixture {
    root: tempfile::TempDir,
    config: RuntimeConfig,
}
impl Fixture {
    /// One agent `with` the tool in its list and one `plain` agent without it.
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("work")).unwrap();
        let bundle = root.path().join("bundle");
        std::fs::create_dir_all(bundle.join("coworker")).unwrap();
        std::fs::write(
            bundle.join("coworker/manifest.md"),
            "---\nid: sdk\nname: Computer test\n---\nUse the screen when allowed.",
        )
        .unwrap();
        std::fs::write(
            bundle.join("tools.json"),
            r#"{"version":3,"tools":["computer.use"]}"#,
        )
        .unwrap();
        let mut config = RuntimeConfig::new(
            root.path().join("state"),
            bundle,
            PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host")),
        );
        config.sandbox = Sandbox::Off;
        config.scripted = true;
        Self { root, config }
    }
    async fn local(&self) -> HarnessClient {
        let mut registry = ToolRegistry::default();
        computer_use::register(&mut registry).unwrap();
        HarnessClient::embedded(self.config.clone(), registry, ClientOptions::default())
            .await
            .unwrap()
    }
    async fn session(&self, c: &HarnessClient) -> String {
        c.create_session(RuntimeSessionOptions {
            name: "Computer".into(),
            coworker: "sdk".into(),
            workspace: self.root.path().join("work"),
            model: None,
            permissions: None,
        })
        .await
        .unwrap()
    }
}
async fn control(
    c: &HarnessClient,
    sid: &str,
    request: Value,
) -> std::result::Result<Value, String> {
    c.request(
        "tool/control",
        json!({"session_id":sid,"tool":computer_use::TOOL,"request":request}),
    )
    .await
    .map_err(|e| format!("{e:?} {e}"))
}

#[test]
fn only_an_explicit_registration_adds_the_tool() {
    assert!(ToolRegistry::default().native(computer_use::TOOL).is_none());
    let mut registry = ToolRegistry::default();
    computer_use::register(&mut registry).unwrap();
    let tool = registry.native(computer_use::TOOL).unwrap();
    assert_eq!(tool.descriptor.qualified_name, "computer.use");
    // The model is never offered a way to grant itself access.
    let schema = tool.descriptor.input_schema.to_string();
    for word in ["enable", "allow_input", "share_with_model", "duration"] {
        assert!(!schema.contains(word), "{word}");
    }
    // Nothing is allowed before the application grants a lease.
    assert!(!tool.implementation.images_allowed("any"));
    assert_eq!(
        tool.implementation.model_context("any").unwrap(),
        json!({"enabled":false,"reason":"not_enabled"})
    );
    assert_eq!(
        computer_use::PLATFORM,
        if cfg!(windows) { Some("windows") } else { None }
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn capability_is_advertised_only_by_an_engine_that_holds_the_tool() {
    let f = Fixture::new();
    let c = f.local().await;
    assert_eq!(
        c.info()["capabilities"]["computer_use"],
        json!({"tool":"computer.use","platform":computer_use::PLATFORM})
    );
    c.shutdown().await.unwrap();

    // An engine built without the registration reports nothing and cannot
    // load an agent that lists the tool.
    let bare = Fixture::new();
    let without = HarnessClient::embedded(
        bare.config.clone(),
        ToolRegistry::default(),
        ClientOptions::default(),
    )
    .await;
    match without {
        Ok(c) => {
            assert!(c.info()["capabilities"].get("computer_use").is_none());
            c.shutdown().await.unwrap();
        }
        Err(error) => assert!(format!("{error:?} {error}").contains("computer")),
    }
}

/// The real `openworker-harness` binary, started the way the TypeScript SDK
/// and the Agent Teams CLI start it: a child process and JSON agent definitions.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_standard_local_engine_binary_holds_the_tool_switched_off() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir(&work).unwrap();
    let program = PathBuf::from(env!("CARGO_BIN_EXE_openworker-harness"));
    let host: HostConfig = serde_json::from_value(json!({
        "state_dir": root.join("state"),
        "runner": program,
        "coworkers": [],
        "sandbox": "off",
        "scripted": true,
        "agents": [
            {"id":"with","instructions":"Use the screen when allowed.","tools":["computer.use"]},
            {"id":"plain","instructions":"Answer in text."}
        ]
    }))
    .unwrap();
    let c = HarnessClient::managed_host(
        HostProcessConfig {
            program,
            host,
            restart: RestartPolicy::default(),
        },
        ClientOptions::default(),
    )
    .await
    .unwrap();
    assert_eq!(
        c.info()["capabilities"]["computer_use"],
        json!({"tool":"computer.use","platform":computer_use::PLATFORM})
    );
    let mut sessions = vec![];
    for agent in ["with", "plain"] {
        let s = c
            .request("agent/session", json!({"agent":agent,"workspace":work}))
            .await
            .unwrap();
        sessions.push(s["session"]["session_id"].as_str().unwrap().to_owned());
    }
    // Listed for the agent, but nothing is granted.
    assert_eq!(
        control(&c, &sessions[0], json!({"action":"status"}))
            .await
            .unwrap(),
        json!({"enabled":false,"reason":"not_enabled"})
    );
    // An agent that does not list the tool cannot be granted it at all.
    for request in [
        json!({"action":"status"}),
        json!({"action":"enable","share_with_model":true,"allow_input":false}),
    ] {
        let error = control(&c, &sessions[1], request).await.unwrap_err();
        assert!(error.contains("not available"), "{error}");
    }
    c.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn access_is_off_until_granted_and_invalid_grants_change_nothing() {
    let f = Fixture::new();
    let c = f.local().await;
    let sid = f.session(&c).await;
    assert_eq!(
        control(&c, &sid, json!({"action":"status"})).await.unwrap(),
        json!({"enabled":false,"reason":"not_enabled"})
    );
    for request in [
        json!({"action":"enable"}),
        json!({"action":"enable","share_with_model":true}),
        json!({"action":"enable","share_with_model":false,"allow_input":false}),
        json!({"action":"enable","share_with_model":true,"allow_input":"yes"}),
        json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":59}),
        json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":86401}),
        json!({"action":"enable","share_with_model":true,"allow_input":true,"extra":1}),
        json!({"action":"status","extra":1}),
        json!({"action":"observe"}),
        json!("enable"),
    ] {
        assert!(
            control(&c, &sid, request.clone()).await.is_err(),
            "{request}"
        );
        assert_eq!(
            control(&c, &sid, json!({"action":"status"})).await.unwrap()["enabled"],
            false,
            "{request}"
        );
    }
    // Disabling access that was never granted is harmless.
    assert_eq!(
        control(&c, &sid, json!({"action":"disable"}))
            .await
            .unwrap(),
        json!({"enabled":false})
    );
    c.shutdown().await.unwrap();
}

#[cfg(not(windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_valid_grant_is_refused_where_the_tool_cannot_act() {
    let f = Fixture::new();
    let c = f.local().await;
    let sid = f.session(&c).await;
    let error = control(
        &c,
        &sid,
        json!({"action":"enable","share_with_model":true,"allow_input":false}),
    )
    .await
    .unwrap_err();
    assert!(
        error.contains("unsupported_platform") || error.contains("requires Windows"),
        "{error}"
    );
    assert_eq!(
        control(&c, &sid, json!({"action":"status"})).await.unwrap()["enabled"],
        false
    );
    c.shutdown().await.unwrap();
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_conversation_holds_a_view_or_control_lease_until_it_is_stopped() {
    let f = Fixture::new();
    let c = f.local().await;
    let first = f.session(&c).await;
    let second = f.session(&c).await;
    let view = json!({"action":"enable","share_with_model":true,"allow_input":false});
    let granted = control(&c, &first, view.clone()).await.unwrap();
    assert_eq!(granted["enabled"], true);
    assert_eq!(granted["control"], false);
    assert_eq!(granted["scope"], "primary_display");
    assert!((290..=300).contains(&granted["remaining_seconds"].as_u64().unwrap()));

    // A second conversation cannot take or see the lease.
    let busy = control(&c, &second, view.clone()).await.unwrap_err();
    assert!(
        busy.contains("computer_busy") || busy.contains("other conversation"),
        "{busy}"
    );
    assert_eq!(
        control(&c, &second, json!({"action":"status"}))
            .await
            .unwrap()["enabled"],
        false
    );
    assert_eq!(
        control(&c, &second, json!({"action":"disable"}))
            .await
            .unwrap()["enabled"],
        false
    );
    assert_eq!(
        control(&c, &first, json!({"action":"status"}))
            .await
            .unwrap()["enabled"],
        true
    );

    // The holder may change to input control with its own duration.
    let controlled = control(
        &c,
        &first,
        json!({"action":"enable","share_with_model":true,"allow_input":true,"duration_seconds":60}),
    )
    .await
    .unwrap();
    assert_eq!(controlled["control"], true);
    assert!(controlled["remaining_seconds"].as_u64().unwrap() <= 60);
    // A rejected change keeps the lease that is already active.
    assert!(control(
        &c,
        &first,
        json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":1})
    )
    .await
    .is_err());
    assert_eq!(
        control(&c, &first, json!({"action":"status"}))
            .await
            .unwrap()["control"],
        true
    );

    assert_eq!(
        control(&c, &first, json!({"action":"disable"}))
            .await
            .unwrap(),
        json!({"enabled":false})
    );
    assert_eq!(
        control(&c, &first, json!({"action":"status"}))
            .await
            .unwrap(),
        json!({"enabled":false,"reason":"stopped"})
    );
    // Once released, another conversation can be granted access.
    assert_eq!(control(&c, &second, view).await.unwrap()["enabled"], true);
    c.shutdown().await.unwrap();
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_shutdown_ends_the_lease() {
    let f = Fixture::new();
    let mut registry = ToolRegistry::default();
    computer_use::register(&mut registry).unwrap();
    let tool = registry.native(computer_use::TOOL).unwrap().clone();
    let c = HarnessClient::embedded(f.config.clone(), registry, ClientOptions::default())
        .await
        .unwrap();
    let sid = f.session(&c).await;
    control(
        &c,
        &sid,
        json!({"action":"enable","share_with_model":true,"allow_input":true}),
    )
    .await
    .unwrap();
    assert!(tool.implementation.images_allowed(&sid));
    c.shutdown().await.unwrap();
    assert!(!tool.implementation.images_allowed(&sid));
    assert_eq!(
        tool.implementation
            .control(&sid, json!({"action":"status"}))
            .unwrap()["enabled"],
        false
    );
}
