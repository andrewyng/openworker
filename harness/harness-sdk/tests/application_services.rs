#![cfg(all(feature = "test-support", unix))]
use openworker_sdk::RestartPolicy;
use openworker_sdk::{agents::*, services::*};
use std::{net::SocketAddr, path::PathBuf};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn fixture() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let mut read = 0;
                loop {
                    let n = socket.read(&mut buf[read..]).await.unwrap();
                    if n == 0 {
                        return;
                    }
                    read += n;
                    if let Some(index) = buf[..read].windows(4).position(|v| v == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&buf[..index]).to_ascii_lowercase();
                        let size = headers
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if read >= index + 4 + size {
                            break;
                        }
                    }
                }
                let request = String::from_utf8_lossy(&buf[..read]);
                let (headers, payload) = request.split_once("\r\n\r\n").unwrap();
                let body = if headers.starts_with("POST /search ") {
                    match payload {
                        "q=empty&format=json" => r#"{"results":[]}"#,
                        "q=bad&format=json" => "{}",
                        "q=PRIVATE&format=json" => {
                            socket
                                .write_all(
                                    b"HTTP/1.1 503 Unavailable\r\nContent-Length: 7\r\n\r\nPRIVATE",
                                )
                                .await
                                .unwrap();
                            return;
                        }
                        "q=slow&format=json" => {
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            return;
                        }
                        "q=example&format=json" => {
                            r#"{"results":[{"title":"Source","url":"https://example.org/story","content":"A useful page","engine":"fixture","publishedDate":"2026-01-02"},{"title":"Bad","url":"file:///secret"},{"title":"Credentials","url":"https://api:key@example.org/"}]}"#
                        }
                        _ => "{}",
                    }
                } else if headers.starts_with("GET /health/ready ") {
                    r#"{"status":"ready"}"#
                } else if headers.starts_with("GET /health/live ") {
                    r#"{"status":"live"}"#
                } else {
                    let request: serde_json::Value = serde_json::from_str(payload).unwrap();
                    let matching = request["context"]
                        == serde_json::json!({"sandbox_id":"s","session_id":"t"});
                    match headers.split_whitespace().nth(1).unwrap() {
                        "/v1/analyze" if request["language"] == "en" => {
                            r#"{"spans":[{"entity_type":"PERSON","start":0,"end":3,"score":0.95}]}"#
                        }
                        "/v1/anonymize" if matching && request["text"] == "Ada" => {
                            r#"{"text":"[PERSON]","changed":true,"entity_counts":{"PERSON":1},"replacement_count":1}"#
                        }
                        "/v1/deanonymize" if matching && request["text"] == "[PERSON]" => {
                            r#"{"text":"Ada","changed":true,"entity_counts":{"PERSON":1},"replacement_count":1}"#
                        }
                        "/v1/deanonymize" => {
                            r#"{"text":"[PERSON]","changed":false,"entity_counts":{},"replacement_count":0}"#
                        }
                        _ => "{}",
                    }
                };
                let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
                socket.write_all(response.as_bytes()).await.unwrap();
            });
        }
    });
    address
}

#[tokio::test]
async fn owned_configuration_and_connected_clients_share_typed_services() {
    let tmp = tempfile::tempdir().unwrap();
    let address = fixture().await;
    let owned = Harness::builder()
        .state_dir(tmp.path().join("state"))
        .executable(PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host")))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .create()
        .await
        .unwrap();
    owned
        .services()
        .configure(
            "privacy",
            Config::new(Kind::Pii, format!("http://{address}")),
        )
        .await
        .unwrap();
    owned
        .services()
        .configure(
            "search",
            Config::new(Kind::WebSearch, format!("http://{address}")),
        )
        .await
        .unwrap();
    let connected = Harness::connect(owned.client().clone()).await.unwrap();
    let pii = connected.services().get::<Pii>("privacy").await.unwrap();
    assert_eq!(
        pii.detect("Ada", "en").await.unwrap().spans[0].entity_type,
        "PERSON"
    );
    let context = PiiContext {
        sandbox_id: "s".into(),
        session_id: "t".into(),
    };
    pii.ready().await.unwrap();
    pii.live().await.unwrap();
    assert!(pii.detect("é", "en").await.is_err());
    let masked = pii.mask("Ada", "en", context.clone()).await.unwrap();
    assert_eq!(masked.text, "[PERSON]");
    let other = PiiContext {
        session_id: "other".into(),
        ..context.clone()
    };
    assert!(!pii.unmask(&masked.text, other).await.unwrap().changed);
    assert_eq!(pii.unmask(&masked.text, context).await.unwrap().text, "Ada");
    let raw =
        serde_json::json!({"name":"privacy","config":pii::configure("https://other.example")});
    assert!(connected
        .client()
        .request("service/configure", raw)
        .await
        .is_err());
    assert!(owned
        .services()
        .configure("privacy", web_search::configure("https://other.example"))
        .await
        .is_err());
    let search = connected
        .services()
        .get::<WebSearch>("search")
        .await
        .unwrap()
        .search("example")
        .await
        .unwrap();
    assert_eq!(search.results.len(), 1);
    assert_eq!(search.results[0].rank, Some(1));
    assert_eq!(
        search.results[0].published_at.as_deref(),
        Some("2026-01-02")
    );
    let client = owned
        .services()
        .get::<web_search::Client>("search")
        .await
        .unwrap();
    assert!(client.search("empty").await.unwrap().results.is_empty());
    assert!(client.search("bad").await.is_err());
    assert!(!client
        .search("PRIVATE")
        .await
        .unwrap_err()
        .to_string()
        .contains("PRIVATE"));
    owned
        .services()
        .configure(
            "search",
            web_search::configure(format!("http://{address}"))
                .timeout(std::time::Duration::from_millis(150)),
        )
        .await
        .unwrap();
    assert!(client.search("slow").await.is_err());
    assert_eq!(search.results[0].url, "https://example.org/story");
    assert!(connected.services().get::<Pii>("search").await.is_err());
    assert!(connected.services().get::<Pii>("missing").await.is_err());
    owned.shutdown().await.unwrap();
    let reopened = Harness::builder()
        .state_dir(tmp.path().join("state"))
        .executable(PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host")))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .create()
        .await
        .unwrap();
    let restored = reopened.services().get::<Pii>("privacy").await.unwrap();
    assert_eq!(restored.detect("Ada", "en").await.unwrap().spans.len(), 1);
    reopened.shutdown().await.unwrap();
}

#[tokio::test]
async fn managed_host_reloads_service_configuration() {
    let tmp = tempfile::tempdir().unwrap();
    let address = fixture().await;
    let program = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let make = || {
        Harness::builder()
            .state_dir(tmp.path().join("managed-state"))
            .executable(program.clone())
            .sandbox(Sandbox::Off)
            .scripted(true)
            .create_managed(program.clone(), RestartPolicy::default())
    };
    let owned = make().await.unwrap();
    owned
        .services()
        .configure(
            "search",
            Config::new(Kind::WebSearch, format!("http://{address}")),
        )
        .await
        .unwrap();
    owned.shutdown().await.unwrap();
    let reopened = make().await.unwrap();
    let connected = Harness::connect(reopened.client().clone()).await.unwrap();
    let results = connected
        .services()
        .get::<WebSearch>("search")
        .await
        .unwrap()
        .search("example")
        .await
        .unwrap();
    assert_eq!(results.results[0].title, "Source");
    reopened.shutdown().await.unwrap();
}

#[tokio::test]
async fn application_hook_can_scan_before_a_tool_executes() {
    use openworker_sdk::{guardrails as guard, SessionOptions};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let tmp = tempfile::tempdir().unwrap();
    let address = fixture().await;
    let owned = Harness::create(
        Harness::builder()
            .state_dir(tmp.path().join("state"))
            .executable(PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host")))
            .sandbox(Sandbox::Off)
            .scripted(true),
    )
    .await
    .unwrap();
    owned
        .services()
        .configure("privacy", pii::configure(format!("http://{address}")))
        .await
        .unwrap();
    let privacy = owned
        .services()
        .get::<pii::Client>("privacy")
        .await
        .unwrap();
    let reference = guard::HandlerRef {
        name: "scan".into(),
        version: "1".into(),
    };
    let inspected = Arc::new(AtomicBool::new(false));
    let called = inspected.clone();
    owned
        .register_safety_handler(
            reference.clone(),
            guard::handler(move |ctx, _| {
                let called = called.clone();
                let privacy = privacy.clone();
                async move {
                    let args = ctx.arguments.unwrap();
                    let result = privacy
                        .detect(args["content"].as_str().unwrap(), "en")
                        .await?;
                    called.store(result.spans[0].entity_type == "PERSON", Ordering::SeqCst);
                    Ok(guard::Decision::Allow)
                }
            }),
        )
        .await
        .unwrap();
    let mut hook = guard::Hook::new("scan-note", guard::HookPhase::BeforeTool, reference);
    hook.tools = vec!["memory_remember".into()];
    let safety = guard::Config {
        hooks: vec![hook],
        ..Default::default()
    };
    let agent = owned
        .create_agent(
            Agent::new("notes")
                .instructions("Save notes.")
                .memory(true)
                .approvals(Approvals::Never),
        )
        .await
        .unwrap();
    let session = agent
        .new_session_with(SessionOptions::default().safety(safety))
        .await
        .unwrap();
    let run=tokio::time::timeout(std::time::Duration::from_secs(45),session.run(r#"TEST_RESOURCE_GRANTS [{"name":"memory_remember","arguments":{"summary":"Person","content":"Ada"}}]"#)).await.unwrap().unwrap();
    assert_eq!(run.status, RunStatus::Completed);
    assert!(inspected.load(Ordering::SeqCst));
    // A scan by itself is insufficient if a callback timed out before the tool ran.
    let history = owned
        .client()
        .request(
            "history/read",
            serde_json::json!({"session_id":session.id(),"after":0}),
        )
        .await
        .unwrap();
    let output = history["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| &row["item"])
        .find(|item| item["type"] == "function_call_output")
        .unwrap();
    let saved: serde_json::Value =
        serde_json::from_str(output["output"].as_str().unwrap()).unwrap();
    assert_eq!(saved["memory"]["content"], "Ada");
    owned.shutdown().await.unwrap();
}
