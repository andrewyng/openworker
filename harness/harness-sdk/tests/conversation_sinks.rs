#![cfg(feature = "test-support")]
use openworker_sdk::{agents::*, conversation::*, integrations::Registry, SessionOptions, Storage};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

struct Recorder(PathBuf);
impl ConversationSink for Recorder {
    fn deliver(&self, batch: TurnBatch) -> DeliveryFuture<'_> {
        Box::pin(async move {
            let first = self.0.with_extension("attempt");
            if !first.exists() {
                tokio::fs::write(first, &batch.delivery_id).await.unwrap();
                return Delivery::Retry;
            }
            if !self.0.with_extension("ready").exists() {
                return Delivery::Retry;
            }
            let mut rows = tokio::fs::read_to_string(&self.0).await.unwrap_or_default();
            rows.push_str(&serde_json::to_string(&batch).unwrap());
            rows.push('\n');
            tokio::fs::write(&self.0, rows).await.unwrap();
            Delivery::Ack(batch.delivery_id)
        })
    }
}
async fn open(root: &Path, storage: Storage) -> Harness {
    let mut registry = Registry::default();
    registry
        .register_conversation_sink("record", "v1", |config| {
            Ok(Arc::new(Recorder(PathBuf::from(
                config.provider_options["path"].as_str().unwrap(),
            ))))
        })
        .unwrap();
    let recorder = |id: &str| {
        ConversationSinkConfig::new("record")
            .with_id(id)
            .provider_options(json!({"path":root.join(id)}))
    };
    Harness::builder()
        .state_dir(root.join("state"))
        .storage(storage)
        .sandbox(openworker_sdk::Sandbox::Off)
        .scripted(true)
        .integration_registry(registry)
        .conversation_sinks(vec![
            recorder("slow").include(["userText", "assistantText"]),
            recorder("audit"),
            recorder("never").sampling_rate(0.),
        ])
        .start()
        .await
        .unwrap()
}
async fn until(mut check: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(15), async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(50)).await
        }
    })
    .await
    .expect("timed out waiting for delivery");
}
async fn exercise(storage: Storage) {
    storage.migrate().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    std::fs::write(root.join("audit.ready"), "").unwrap();
    let h = open(&root, storage.clone()).await;
    let agent = h
        .create_agent(Agent::new("helper").instructions("Short reply."))
        .await
        .unwrap();
    let off = agent
        .new_session_with(SessionOptions::default().conversation_sinks(vec![]))
        .await
        .unwrap();
    assert_eq!(
        off.run("TEST_RESOURCE_GRANTS [   ]").await.unwrap().status,
        RunStatus::Completed
    );
    let s = agent.new_session().await.unwrap();
    let reference = s.reference().clone();
    assert_eq!(
        s.run("TEST_RESOURCE_GRANTS []").await.unwrap().status,
        RunStatus::Completed
    );
    until(|| root.join("audit").exists()).await;
    assert!(!root.join("slow").exists());
    assert!(!root.join("never.attempt").exists());
    let audit = std::fs::read_to_string(root.join("audit")).unwrap();
    assert!(!audit.contains("TEST_RESOURCE_GRANTS []"));
    assert_eq!(audit.lines().count(), 1);
    h.shutdown().await.unwrap();
    drop(h);
    std::fs::write(root.join("slow.ready"), "").unwrap();
    let h = open(&root, storage).await;
    let resumed = h.resume(reference).await.unwrap();
    assert_eq!(
        resumed
            .run("TEST_RESOURCE_GRANTS [ ]")
            .await
            .unwrap()
            .status,
        RunStatus::Completed
    );
    resumed.close().await.unwrap();
    until(|| {
        std::fs::read_to_string(root.join("slow"))
            .unwrap_or_default()
            .lines()
            .count()
            >= 3
    })
    .await;
    let raw = std::fs::read_to_string(root.join("slow")).unwrap();
    let rows: Vec<TurnBatch> = raw
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(rows.len(), 3);
    assert_eq!(
        rows[0].delivery_id,
        std::fs::read_to_string(root.join("slow.attempt")).unwrap()
    );
    assert_eq!(rows[0].items[0]["text"], "TEST_RESOURCE_GRANTS []");
    assert_eq!(rows[1].items[0]["text"], "TEST_RESOURCE_GRANTS [ ]");
    assert!(!serde_json::to_string(&rows[1])
        .unwrap()
        .contains("TEST_RESOURCE_GRANTS []"));
    assert!(rows.windows(2).all(|w| w[0].sequence < w[1].sequence));
    assert_eq!(rows[2].kind, "session_closed");
    assert!(rows[2].items.is_empty());
    assert!(!raw.contains("TEST_RESOURCE_GRANTS [   ]"));
    h.shutdown().await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_ordered_retry_and_restart() {
    exercise(Storage::Sqlite).await
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires isolated OW_PG_TEST_URL"]
async fn postgres_ordered_retry_and_restart() {
    exercise(Storage::Postgres {
        connection_env: "OW_PG_TEST_URL".into(),
        schema: openworker_runtime::id("ow_sink"),
        ca_file: None,
        loopback_plaintext: true,
    })
    .await
}
