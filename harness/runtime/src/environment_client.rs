//! One session/server attachment. Reconnects only for a subsequent explicit
//! request after persisting release; never replays the request that lost delivery.
use crate::{
    environment::{Binding, CloseOutcome, Connection, Provider},
    store::SharedStore,
};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) struct Reservation {
    store: SharedStore,
    sid: String,
    id: String,
    settled: bool,
}
impl Reservation {
    pub(crate) fn new(store: SharedStore, sid: &str, id: String) -> Self {
        Self {
            store,
            sid: sid.to_owned(),
            id,
            settled: false,
        }
    }
    pub(crate) fn release(&mut self, unknown: bool) -> Result<()> {
        self.settled = true; // No retry after an uncertain database commit.
        self.store
            .lock()
            .unwrap()
            .settle_attachment(&self.sid, &self.id, true, unknown)
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if !self.settled {
            self.settled = true;
            if let Ok(mut db) = self.store.lock() {
                let _ = db.settle_attachment(&self.sid, &self.id, true, true);
            }
        }
    }
}
struct Live {
    reservation: Reservation,
    connection: Option<Box<dyn Connection>>,
}
/// The state of a `tools/call` answer that `RemoteClient::request` made up because the real
/// one never arrived: `unknown` (the call may have run) or `not_dispatched` (it was never
/// sent). `None` for an answer that came from the tool. The journal keeps this as a field,
/// so a reader does not have to parse the text written for the model.
fn not_dispatched() -> Value {
    json!({"isError":true,"content":[{"type":"text","text":json!({"type":"tool_not_dispatched","attachment_outcome_unknown":true,"message":"Original environment or tool connection unavailable/changed. No tool method was sent; do not switch environments or silently weaken policy."}).to_string()}]})
}
fn outcome_unknown() -> Value {
    json!({"isError":true,"content":[{"type":"text","text":json!({"type":"tool_outcome_unknown","may_still_be_running":true,"message":"No confirmed result after possible delivery. Inspect the original environment before deciding how to continue; this is not permission to retry."}).to_string()}]})
}
pub(crate) fn lost_outcome(result: &Value) -> Option<&'static str> {
    if result["isError"] != true {
        return None;
    }
    let parts = result["content"].as_array().filter(|c| c.len() == 1)?;
    let inner: Value = serde_json::from_str(parts[0]["text"].as_str()?).ok()?;
    match inner["type"].as_str()? {
        "tool_outcome_unknown" => Some("unknown"),
        "tool_not_dispatched" => Some("not_dispatched"),
        _ => None,
    }
}
pub struct RemoteClient {
    store: SharedStore,
    provider: Arc<dyn Provider>,
    binding: Binding,
    sid: String,
    server: String,
    argv: Vec<String>,
    live: Option<Live>,
    catalog: Option<Value>,
    busy: bool,
}
impl RemoteClient {
    pub(crate) fn new(
        store: SharedStore,
        provider: Arc<dyn Provider>,
        binding: Binding,
        sid: String,
        server: String,
        argv: Vec<String>,
    ) -> Self {
        Self {
            store,
            provider,
            binding,
            sid,
            server,
            argv,
            live: None,
            catalog: None,
            busy: false,
        }
    }
    async fn prepare(&mut self, refreshing_catalog: bool) -> Result<()> {
        self.provider.inspect(self.binding.clone()).await?;
        if self.live.is_some() {
            return Ok(());
        }
        let (reservation, fresh) = self
            .store
            .lock()
            .unwrap()
            .reserve_attachment(&self.sid, &self.server)?;
        if !fresh {
            bail!("Existing attachment must be reconciled before another launch");
        }
        self.live = Some(Live {
            reservation: Reservation::new(self.store.clone(), &self.sid, reservation.id.clone()),
            connection: None,
        });
        let connection = self
            .provider
            .attach(
                self.binding.clone(),
                reservation.id.clone(),
                self.argv.clone(),
            )
            .await?;
        self.live.as_mut().unwrap().connection = Some(connection);
        self.store
            .lock()
            .unwrap()
            .settle_attachment(&self.sid, &reservation.id, false, false)?;
        // Discovery hands the new catalog to runtime authorization. Reopening
        // to dispatch an already prepared call still requires the pinned catalog.
        if let Some(expected) = self.catalog.as_ref().filter(|_| !refreshing_catalog) {
            let observed = self
                .live
                .as_mut()
                .unwrap()
                .connection
                .as_mut()
                .unwrap()
                .request("tools/list", json!({}))
                .await?;
            if expected != &observed {
                bail!("Reconnected tool catalog changed before dispatch");
            }
        }
        Ok(())
    }
    async fn release(&mut self, unknown: bool) -> Result<()> {
        if let Some(mut live) = self.live.take() {
            let outcome = match live.connection.take() {
                Some(c) => c.close().await.unwrap_or(CloseOutcome::Unknown),
                None => CloseOutcome::Unknown,
            };
            live.reservation
                .release(unknown || outcome == CloseOutcome::Unknown)?;
        }
        Ok(())
    }
    pub async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        if self.busy {
            bail!("Previous remote request was interrupted; close before reuse");
        }
        self.busy = true;
        if self.prepare(method == "tools/list").await.is_err() {
            self.release(true).await?;
            self.busy = false;
            if method == "tools/call" {
                return Ok(not_dispatched());
            }
            bail!("Original environment or tool connection unavailable/changed");
        }
        let result = self
            .live
            .as_mut()
            .context("No remote attachment")?
            .connection
            .as_mut()
            .context("Remote attachment not initialized")?
            .request(method, params)
            .await;
        match result {
            Ok(value) => {
                if method == "tools/list" {
                    self.catalog = Some(value.clone());
                }
                self.busy = false;
                Ok(value)
            }
            Err(_) => {
                self.release(true).await?;
                self.busy = false;
                if method == "tools/call" {
                    Ok(outcome_unknown())
                } else {
                    bail!("Remote MCP discovery failed")
                }
            }
        }
    }
    pub async fn close(&mut self) -> Result<()> {
        let unknown = self.busy;
        self.busy = true;
        self.release(unknown).await
    }
}

#[cfg(test)]
mod lost_outcome_tests {
    use super::*;
    #[test]
    fn a_made_up_answer_is_told_apart_from_a_tool_that_failed() {
        assert_eq!(lost_outcome(&outcome_unknown()), Some("unknown"));
        assert_eq!(lost_outcome(&not_dispatched()), Some("not_dispatched"));
        // An ordinary error from the tool, and an ordinary result.
        assert_eq!(
            lost_outcome(
                &json!({"isError":true,"content":[{"type":"text","text":"No such folder"}]})
            ),
            None
        );
        assert_eq!(
            lost_outcome(
                &json!({"isError":true,"content":[{"type":"text","text":"{\"type\":\"other\"}"}]})
            ),
            None
        );
        let mut fine = outcome_unknown();
        fine["isError"] = json!(false);
        assert_eq!(lost_outcome(&fine), None);
        assert_eq!(lost_outcome(&json!({"isError":true})), None);
    }
}
