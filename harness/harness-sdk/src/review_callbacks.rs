//! Short-lived review requests on the private host control lane.
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{broadcast, oneshot};

struct Pending {
    owner: String,
    reply: oneshot::Sender<Value>,
}
pub(crate) struct Bridge {
    events: broadcast::Sender<Value>,
    pending: Mutex<HashMap<String, Pending>>,
}
struct Invocation {
    bridge: Arc<Bridge>,
    id: String,
}
impl Drop for Invocation {
    fn drop(&mut self) {
        if let Some(p) = self.bridge.pending.lock().unwrap().remove(&self.id) {
            let _ = self
                .bridge
                .events
                .send(json!({"kind":"review_cancel","owner":p.owner,"invocation_id":self.id}));
        }
    }
}
impl Bridge {
    pub fn new(events: broadcast::Sender<Value>) -> Arc<Self> {
        Arc::new(Self {
            events,
            pending: Mutex::default(),
        })
    }
    pub fn provider(
        self: &Arc<Self>,
        owner: &str,
    ) -> openworker_runtime::runtime::ReviewContextProvider {
        let bridge = self.clone();
        let owner = owner.to_owned();
        Arc::new(move |request| {
            let invocation = Invocation {
                bridge: bridge.clone(),
                id: openworker_runtime::id("review"),
            };
            let owner = owner.clone();
            Box::pin(async move {
                let (tx, rx) = oneshot::channel();
                {
                    let mut pending = invocation.bridge.pending.lock().unwrap();
                    ensure!(pending.len() < 64, "Review callback capacity exceeded");
                    pending.insert(
                        invocation.id.clone(),
                        Pending {
                            owner: owner.clone(),
                            reply: tx,
                        },
                    );
                }
                invocation.bridge.events.send(json!({"kind":"review_context","owner":owner,"invocation_id":invocation.id,"request":request})).map_err(|_|anyhow::anyhow!("Review provider unavailable"))?;
                Ok(rx.await?)
            })
        })
    }
    pub fn respond(&self, p: Value) -> Result<Value> {
        let id = p["invocation_id"].as_str().context("Missing callback ID")?;
        let mut pending = self.pending.lock().unwrap();
        let entry = pending.get(id).context("Expired review callback")?;
        ensure!(
            p["owner"].as_str() == Some(entry.owner.as_str()),
            "Wrong owner"
        );
        let entry = pending.remove(id).unwrap();
        if p.get("error").is_none() {
            let _ = entry.reply.send(p["entries"].clone());
        }
        Ok(json!({"accepted":true}))
    }
}
