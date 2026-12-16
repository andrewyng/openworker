//! Private application invocation bridge. Descriptors persist; executors do not.
use anyhow::{ensure, Context, Result};
use openworker_tools::{Tool, ToolContext, ToolDescriptor, ToolError, ToolFuture, ToolOutput};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::{broadcast, oneshot};

struct Pending {
    owner: String,
    context: ToolContext,
    result: oneshot::Sender<std::result::Result<ToolOutput, ToolError>>,
}
pub(crate) struct Bridge {
    pub events: broadcast::Sender<Value>,
    pending: Mutex<BTreeMap<String, Pending>>,
    owners: Mutex<BTreeMap<String, String>>,
    available: tokio::sync::Notify,
}
impl Bridge {
    pub fn new() -> Arc<Self> {
        let (events, _) = broadcast::channel(128);
        Arc::new(Self {
            events,
            pending: Default::default(),
            owners: Default::default(),
            available: Default::default(),
        })
    }
    pub fn bind(&self, name: &str, owner: &str) {
        self.owners
            .lock()
            .unwrap()
            .insert(name.into(), owner.into());
        self.available.notify_waiters();
    }
    pub fn check_owner(&self, name: &str, owner: &str) -> Result<()> {
        ensure!(
            self.owners
                .lock()
                .unwrap()
                .get(name)
                .is_none_or(|old| old == owner),
            "Application tool is bound to another executor"
        );
        Ok(())
    }
    pub fn proxy(self: &Arc<Self>, descriptor: ToolDescriptor) -> impl Tool + use<> {
        Proxy {
            bridge: self.clone(),
            descriptor,
        }
    }
    pub async fn respond(&self, value: Value, progress: bool) -> Result<Value> {
        let id = value["invocation_id"]
            .as_str()
            .context("Missing invocation identity")?;
        let owner = value["owner"].as_str().context("Missing callback owner")?;
        if progress {
            let context = {
                let pending = self.pending.lock().unwrap();
                let item = pending.get(id).context("Invocation expired")?;
                ensure!(item.owner == owner, "Callback owner mismatch");
                item.context.clone()
            };
            context
                .progress(
                    value["message"].as_str().context("Missing progress text")?,
                    value["data"].clone(),
                )
                .await
                .map_err(|_| anyhow::anyhow!("Callback progress rejected"))?;
        } else {
            ensure!(
                value.get("output").is_some() != value.get("error").is_some(),
                "Supply output or error"
            );
            let result = if value.get("output").is_some() {
                Ok(callback_output(&value)?)
            } else {
                // Error contents are app-provided. Do not forward arbitrary stack traces/secrets.
                // The one exception is a failure the tool declared on purpose.
                Err(declared_failure(&value["error"]).unwrap_or_else(|| {
                    ToolError::new(
                        "outcome_unknown",
                        "Application tool did not confirm its outcome; inspect the app before retrying",
                    )
                }))
            };
            let mut pending = self.pending.lock().unwrap();
            let item = pending
                .get(id)
                .context("Invocation expired or already completed")?;
            ensure!(item.owner == owner, "Callback owner mismatch");
            let item = pending.remove(id).unwrap();
            let _ = item.result.send(result);
        }
        Ok(json!({"accepted":true}))
    }
}
/// The longest message of a declared failure that reaches the model and the journal.
const FAILURE_MESSAGE_CHARS: usize = 500;

/// A failure the tool declared on purpose: `error: {"kind":"failed","message":"..."}`. The
/// tool says it ran, did not do what was asked, and that the message may be shown. The
/// message is cut and common credential shapes are masked. Every other error stays hidden.
fn declared_failure(error: &Value) -> Option<ToolError> {
    if error["kind"] != "failed" {
        return None;
    }
    let text: String = error["message"]
        .as_str()
        .unwrap_or("")
        .chars()
        .take(8 * FAILURE_MESSAGE_CHARS)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    // Mask before cutting, so a credential cut in half cannot slip through.
    let text = openworker_telemetry::redact(text.trim());
    let mut message: String = text.chars().take(FAILURE_MESSAGE_CHARS).collect();
    if text.chars().count() > FAILURE_MESSAGE_CHARS {
        message.push('…');
    }
    if message.is_empty() {
        message = "The tool reported a failure.".into();
    }
    Some(ToolError::new("tool_failed", message))
}
fn callback_output(value: &Value) -> Result<ToolOutput> {
    let output = value.get("output").context("Missing callback output")?;
    ensure!(
        output.to_string().len() <= 128000,
        "Callback result exceeds limit"
    );
    let images: Vec<openworker_tools::ToolImage> = match value.get("images") {
        Some(images) => {
            serde_json::from_value(images.clone()).context("Invalid callback images")?
        }
        None => vec![],
    };
    ensure!(
        images.len() <= 1
            && images.iter().all(|image| image.base64.len() <= 768_000
                && matches!(image.mime_type.as_str(), "image/png" | "image/jpeg")),
        "Callback image exceeds limits"
    );
    // Runtime validates bytes and retains only the latest ephemeral image.
    Ok(ToolOutput {
        data: output.clone(),
        images,
    })
}

struct Proxy {
    descriptor: ToolDescriptor,
    bridge: Arc<Bridge>,
}
struct InFlight {
    id: String,
    owner: String,
    bridge: Arc<Bridge>,
}
impl Drop for InFlight {
    fn drop(&mut self) {
        if self
            .bridge
            .pending
            .lock()
            .unwrap()
            .remove(&self.id)
            .is_some()
        {
            let _ = self
                .bridge
                .events
                .send(json!({"kind":"cancel","invocation_id":self.id,"owner":self.owner}));
        }
    }
}
impl Tool for Proxy {
    fn descriptor(&self) -> ToolDescriptor {
        self.descriptor.clone()
    }
    fn call(&self, context: ToolContext, arguments: Value) -> ToolFuture<'_> {
        Box::pin(async move {
            let owner = loop {
                let notified = self.bridge.available.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if let Some(owner) = self
                    .bridge
                    .owners
                    .lock()
                    .unwrap()
                    .get(&self.descriptor.qualified_name)
                    .cloned()
                {
                    break owner;
                }
                tokio::select! {_=context.cancellation.cancelled()=>return Err(ToolError::cancelled()),_=notified=>{}}
            };
            let id = openworker_runtime::id("callback");
            let (tx, rx) = oneshot::channel();
            {
                let mut pending = self.bridge.pending.lock().unwrap();
                if pending.len() >= 64 {
                    return Err(ToolError::new(
                        "capacity",
                        "Application callback capacity exceeded",
                    ));
                }
                pending.insert(
                    id.clone(),
                    Pending {
                        owner: owner.clone(),
                        context: context.clone(),
                        result: tx,
                    },
                );
            }
            let _guard = InFlight {
                id: id.clone(),
                owner: owner.clone(),
                bridge: self.bridge.clone(),
            };
            self.bridge.events.send(json!({"kind":"call","owner":owner,"invocation_id":id,"tool":self.descriptor.qualified_name,"arguments":arguments,
                "context":{"session_id":context.session_id,"turn_id":context.turn_id,"call_id":context.call_id,"workspace":context.workspace,"qualified_name":self.descriptor.qualified_name,"model_alias":openworker_tools::model_alias(&self.descriptor.qualified_name).ok()}}))
                .map_err(|_|ToolError::new("outcome_unknown","Application callback delivery was lost; do not replay"))?;
            tokio::select! {
                _=context.cancellation.cancelled()=>Err(ToolError::new("outcome_unknown","Application callback cancelled; effects may already have occurred")),
                response=rx=>response.unwrap_or_else(|_|Err(ToolError::new("outcome_unknown","Application callback result lost; do not replay"))),
            }
        })
    }
}

#[cfg(test)]
mod failure_tests {
    use super::*;
    #[test]
    fn only_a_declared_failure_reaches_the_model_cut_and_masked() {
        let told = declared_failure(&json!({"kind":"failed","message":"Folder not found: photos"}))
            .unwrap();
        assert_eq!(told.code, "tool_failed");
        assert_eq!(told.message, "Folder not found: photos");
        // An error that does not declare itself stays hidden: a thrown exception, a crash.
        assert!(declared_failure(&json!({"code":"application_error"})).is_none());
        assert!(declared_failure(&json!({"message":"stack trace"})).is_none());
        assert!(declared_failure(&json!({"kind":"other","message":"x"})).is_none());
        assert!(declared_failure(&json!("failed")).is_none());
        // A long message is cut; line breaks and other control characters become spaces.
        let long = declared_failure(&json!({"kind":"failed","message":"a\nb".repeat(400)}))
            .unwrap()
            .message;
        assert_eq!(long.chars().count(), FAILURE_MESSAGE_CHARS + 1);
        assert!(long.ends_with('…') && !long.contains('\n'));
        // A credential in the message is masked.
        let key = format!("sk-{}", "a1B2c3D4".repeat(5));
        let masked = declared_failure(
            &json!({"kind":"failed","message":format!("Upload refused for key {key}")}),
        )
        .unwrap()
        .message;
        assert!(masked.starts_with("Upload refused for key") && !masked.contains(&key));
        // No message, or one that is not text, gives a fixed sentence.
        for empty in [
            json!({"kind":"failed"}),
            json!({"kind":"failed","message":7}),
            json!({"kind":"failed","message":"  "}),
        ] {
            assert_eq!(
                declared_failure(&empty).unwrap().message,
                "The tool reported a failure."
            );
        }
    }
}

#[cfg(test)]
mod image_tests {
    use super::*;
    #[test]
    fn image_envelope_is_explicit_bounded_and_keeps_legacy_json_unchanged() {
        let legacy = json!({"output":{"images":["ordinary data"]}});
        let out = callback_output(&legacy).unwrap();
        assert_eq!(out.data, legacy["output"]);
        assert!(out.images.is_empty());
        let image = json!({"mime_type":"image/png","base64":"iVBORw0KGgo="});
        let out = callback_output(&json!({"output":{"ok":true},"images":[image.clone()]})).unwrap();
        assert_eq!(out.images.len(), 1);
        assert_eq!(out.data, json!({"ok":true}));
        assert!(callback_output(&json!({"output":{},"images":[image.clone(),image]})).is_err());
        assert!(callback_output(
            &json!({"output":{},"images":[{"mime_type":"image/svg+xml","base64":"bad"}]})
        )
        .is_err());
        assert!(callback_output(
            &json!({"output":{},"images":[{"mime_type":"image/png","base64":"a".repeat(768001)}]})
        )
        .is_err());
        assert!(callback_output(&json!({"output":"a".repeat(128001)})).is_err());
    }
}
