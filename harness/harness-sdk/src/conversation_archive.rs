//! Local review queues. Capture never invokes an evaluator or replays a tool.
use crate::conversation::{
    ConversationSink, ConversationSinkConfig, Delivery, DeliveryFuture, TurnBatch,
};
use anyhow::{ensure, Context, Result};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

struct Archive {
    directory: PathBuf,
    name: String,
    evals: bool,
}
impl Archive {
    fn open(root: &Path, c: &ConversationSinkConfig) -> Result<Arc<dyn ConversationSink>> {
        let evals = c.provider == "evals";
        let key = if evals { "dataset" } else { "bucket" };
        let name = c.provider_options[key]
            .as_str()
            .context("Expected a local dataset or bucket name")?;
        ensure!(
            c.provider_options.as_object().is_some_and(|o| o.len() == 1)
                && !name.is_empty()
                && name.len() <= 100
                && !name.chars().any(char::is_control),
            "Invalid local conversation destination"
        );
        if evals {
            ensure!(
                c.include.contains("userText") && c.include.contains("assistantText"),
                "Evals needs both user and assistant text"
            );
        }
        Ok(Arc::new(Self {
            directory: root.join("conversation-capture"),
            name: name.to_owned(),
            evals,
        }))
    }
    fn save(directory: &Path, evals: bool, name: &str, batch: &TurnBatch) -> Result<()> {
        openworker_runtime::platform::private_directory(directory)?;
        let path = directory.join(if evals {
            "eval-candidates.sqlite"
        } else {
            "audit.sqlite"
        });
        if let Ok(m) = path.symlink_metadata() {
            ensure!(
                !openworker_runtime::platform::linked(&m),
                "Invalid archive path"
            );
        }
        let db = rusqlite::Connection::open(path)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS captures(delivery_id TEXT PRIMARY KEY,destination TEXT NOT NULL,session_id TEXT NOT NULL,turn_id TEXT,status TEXT NOT NULL,payload TEXT NOT NULL)")?;
        let complete = ["userText", "assistantText"]
            .iter()
            .all(|field| batch.items.iter().any(|v| v["type"] == *field));
        let status = if !evals {
            "archived"
        } else if complete {
            "candidate"
        } else {
            "incomplete"
        };
        let payload = serde_json::to_string(batch)?;
        db.execute(
            "INSERT INTO captures VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(delivery_id) DO NOTHING",
            rusqlite::params![
                batch.delivery_id,
                name,
                batch.session_id,
                batch.turn_id,
                status,
                payload
            ],
        )?;
        Ok(())
    }
}
impl ConversationSink for Archive {
    fn deliver(&self, batch: TurnBatch) -> DeliveryFuture<'_> {
        Box::pin(async move {
            let id = batch.delivery_id.clone();
            if self.evals && batch.turn_id.is_none() {
                return Delivery::Ack(id);
            }
            let dir = self.directory.clone();
            let name = self.name.clone();
            let evals = self.evals;
            match tokio::task::spawn_blocking(move || Archive::save(&dir, evals, &name, &batch))
                .await
            {
                Ok(Ok(())) => Delivery::Ack(id),
                _ => Delivery::Retry,
            }
        })
    }
}
pub(super) fn register(registry: &mut crate::integrations::Registry, root: &Path) -> Result<()> {
    for id in ["evals", "audit-archive"] {
        let dir = root.to_owned();
        registry.register_conversation_sink(id, "1", move |config| Archive::open(&dir, config))?;
    }
    Ok(())
}
