#![cfg(not(feature = "combined-preview"))]
use axum::{
    extract::Form,
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use openworker_sdk::{
    service::{ConnectOptions, Credential},
    services::{pii, web_search, PiiContext},
    Harness,
};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

const TOKEN: &str = "private-test-application-token-123456";
async fn start(root: &Path, services: &Path, collector: &str) -> (Child, ConnectOptions) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_openworker-server"))
        .args([
            "--only-serve",
            "--headless",
            "--runtime-port",
            "0",
            "--state-dir",
        ])
        .arg(root)
        .env("OW_APP_TOKEN", TOKEN)
        .env("OW_SERVE_SERVICES_FILE", services)
        .env("OW_SERVE_OTLP_URL", format!("{collector}/v1/traces"))
        .env(
            "OW_OBSERVE_INGEST_TOKEN",
            "test-collector-token-separate-from-app",
        )
        .env("TEST_SERVICE_SECRET", "secret-value")
        .env("OW_MODEL_URL", "http://127.0.0.1:1/v1")
        .kill_on_drop(true)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let address = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let line = lines
                .next_line()
                .await
                .unwrap()
                .expect("Serve exited before startup");
            if let Some(url) = line.strip_prefix("Server ") {
                break url.to_owned();
            }
        }
    })
    .await
    .unwrap();
    let mut options = ConnectOptions::new(address, "default", "unused");
    options.credentials = Credential::Callback(Arc::new(|_| {
        Box::pin(async { Ok(String::from(TOKEN).into()) })
    }));
    (child, options)
}

#[tokio::test]
async fn standalone_uses_host_settings_across_connections_and_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("state");
    let services = dir.path().join("services.json");
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let (events, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let fixture=Router::new()
        .route("/v1/traces",post(move|Json(v):Json<Value>|async move{events.send(v).unwrap();Json(json!({}))}))
        .route("/health/ready",get(||async{Json(json!({"status":"ready"}))}))
        .route("/v1/analyze",post(|Json(v):Json<Value>|async move{
            assert_eq!(v,json!({"text":"Ada","language":"en"}));
            Json(json!({"spans":[{"entity_type":"PERSON","start":0,"end":3}]}))
        }))
        .route("/v1/anonymize",post(|Json(v):Json<Value>|async move{
            assert_eq!(v["context"],json!({"sandbox_id":"app","session_id":"one"}));
            Json(json!({"text":"[P]","changed":true,"entity_counts":{"PERSON":1},"replacement_count":1}))
        }))
        .route("/v1/deanonymize",post(|Json(v):Json<Value>|async move{
            assert_eq!(v["text"],"[P]");
            assert_eq!(v["context"]["session_id"],"one");
            Json(json!({"text":"Ada","changed":true,"entity_counts":{"PERSON":1},"replacement_count":1}))
        }))
        .route("/proxy/search",post(|headers:HeaderMap,Form(fields):Form<HashMap<String,String>>|async move{
            assert_eq!(headers["authorization"],"Bearer secret-value");
            assert_eq!(fields["format"],"json");
            assert_eq!(fields["q"],"café & habitat");
            Json(json!({"results":[{"title":"A source","url":"https://example.org/one","content":"A snippet","engine":"fixture"}]}))
        }));
    let handler = tokio::spawn(async move { axum::serve(socket, fixture).await.unwrap() });
    let search =
        web_search::configure(format!("{base}/proxy")).credential_env("TEST_SERVICE_SECRET");
    std::fs::write(
        &services,
        json!({"privacy":pii::configure(&base),"research":search}).to_string(),
    )
    .unwrap();
    let (mut child, options) = start(&root, &services, &base).await;
    let client = Harness::connect(options.clone()).await.unwrap();
    let second = Harness::connect(options.clone()).await.unwrap();
    let info = client
        .json("GET", "/v1/services/research", None, None)
        .await
        .unwrap();
    assert_eq!(info, json!({"kind":"web_search","name":"research"}));
    assert!(client
        .json("POST", "/v1/services/research", Some(json!({})), None)
        .await
        .is_err());
    let privacy = client
        .services()
        .get::<pii::Client>("privacy")
        .await
        .unwrap();
    privacy.ready().await.unwrap();
    assert_eq!(privacy.detect("Ada", "en").await.unwrap().spans.len(), 1);
    let ctx = PiiContext {
        sandbox_id: "app".into(),
        session_id: "one".into(),
    };
    let masked = privacy.mask("Ada", "en", ctx.clone()).await.unwrap();
    client.disconnect();
    assert!(privacy.ready().await.is_err());
    let privacy = second
        .services()
        .get::<pii::Client>("privacy")
        .await
        .unwrap();
    assert_eq!(privacy.unmask(&masked.text, ctx).await.unwrap().text, "Ada");
    let search_result = second
        .services()
        .get::<web_search::Client>("research")
        .await
        .unwrap()
        .search("café & habitat")
        .await
        .unwrap();
    assert_eq!(search_result.results[0].source, "fixture");
    for _ in 0..5 {
        let batch = tokio::time::timeout(Duration::from_secs(4), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let encoded = batch.to_string();
        for private in ["Ada", "[P]", "café", "secret-value", "example.org"] {
            assert!(!encoded.contains(private));
        }
        assert!(encoded.contains("application.service"));
    }
    second.disconnect();
    child.kill().await.unwrap();
    std::fs::write(&services, json!({"research":search}).to_string()).unwrap();
    let (mut restarted, options) = start(&root, &services, &base).await;
    let connected = Harness::connect(options).await.unwrap();
    assert!(connected
        .services()
        .get::<pii::Client>("privacy")
        .await
        .is_err());
    let again = connected
        .services()
        .get::<web_search::Client>("research")
        .await
        .unwrap()
        .search("café & habitat")
        .await
        .unwrap();
    assert_eq!(again, search_result);
    restarted.kill().await.unwrap();
    handler.abort();
}
