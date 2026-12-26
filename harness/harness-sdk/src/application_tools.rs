use crate::{Error, HarnessClient, Notification, Result};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, Weak},
};
use tokio_util::sync::CancellationToken;
type Handler = Arc<
    dyn Fn(
            Value,
            ToolContext,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<ToolImageResult>> + Send>>
        + Send
        + Sync,
>;

/// Application callback builder; compiled into the app, not necessarily the child harness.
pub struct Tool {
    name: String,
    description: String,
    schema: Value,
    version: String,
    handler: Option<Handler>,
    lease: Option<LeaseHandler>,
}
type LeaseHandler =
    Arc<dyn Fn(LeaseEvent) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// What the engine tells the application about a tool whose access is granted
/// somewhere the engine cannot see, such as a screen on the user's machine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LeaseEvent {
    /// The engine is about to send the stored image to the model. Answer whether
    /// sharing is still on. No answer within two seconds counts as "no".
    ImageCheck { session_id: String },
    /// A turn ended. Access given for one turn ends where it was granted.
    TurnFinished { session_id: String, completed: bool },
    /// A turn was cancelled or the session closed. End the access.
    Revoked { session_id: String },
}
/// Access as the application last saw it, reported with `Harness::report_tool_access`.
#[derive(Clone, Debug, Default)]
pub struct ToolAccess {
    /// Counts up with every report for this session. The engine ignores a report
    /// that is not newer than the one it holds.
    pub number: u64,
    pub enabled: bool,
    /// The engine ends the access by its own clock after this long.
    pub remaining_seconds: u64,
    /// Short facts for the model: is access on, how long is left. No screen content.
    pub status: Option<Value>,
    /// The person agreed once to every call, so the engine asks for no approval per call.
    pub consent_covers_calls: bool,
    /// The access is as it was (a pause, for example): an image the model has not
    /// seen yet may still be sent. Otherwise the engine drops the image it holds.
    pub keeps_images: bool,
    /// What was granted or how it ended, for the session journal: a few short
    /// words and numbers, never screen content.
    pub record: Option<Value>,
}
impl Tool {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            description: String::new(),
            schema: json!({"type":"object","properties":{},"additionalProperties":false}),
            version: "1".into(),
            handler: None,
            lease: None,
        }
    }
    pub fn description(mut self, text: impl Into<String>) -> Self {
        self.description = text.into();
        self
    }
    pub fn input_schema(mut self, schema: Value) -> Self {
        self.schema = schema;
        self
    }
    pub fn version(mut self, version: impl Into<String>) -> Self {
        self.version = version.into();
        self
    }
    pub fn handler<F, Fut>(mut self, handler: F) -> Self
    where
        F: Fn(Value, ToolContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = anyhow::Result<Value>> + Send + 'static,
    {
        self.handler = Some(Arc::new(move |args, context| {
            let work = handler(args, context);
            Box::pin(async move { work.await.map(ToolImageResult::without_image) })
        }));
        self
    }
    /// Marks the tool as one whose access is granted outside the engine, and
    /// answers the engine's questions about it. The engine then sends this tool's
    /// images to the model only while the application reports access as on, and
    /// asks once more just before each send. The returned value is used for
    /// `LeaseEvent::ImageCheck` only.
    pub fn lease<F, Fut>(mut self, handler: F) -> Self
    where
        F: Fn(LeaseEvent) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        self.lease = Some(Arc::new(move |event| Box::pin(handler(event))));
        self
    }
    /// A handler whose result can carry one image for the model to look at, for
    /// example a screenshot. Use `handler` for a tool that never returns one.
    pub fn image_handler<F, Fut>(mut self, handler: F) -> Self
    where
        F: Fn(Value, ToolContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = anyhow::Result<ToolImageResult>> + Send + 'static,
    {
        self.handler = Some(Arc::new(move |args, context| {
            Box::pin(handler(args, context))
        }));
        self
    }
}
/// A tool result with one image. The engine shows the image to the model with the
/// next request and keeps only the latest one, for a short time, in memory. The
/// image is never written to the session journal, a trace or an event. `data` is
/// kept like any other tool result, so do not put the image in it.
#[derive(Clone, Debug)]
pub struct ToolImageResult {
    data: Value,
    image: Option<(String, String)>,
}
impl ToolImageResult {
    /// `mime_type` is `image/png` or `image/jpeg`. `base64` is the encoded image,
    /// at most 768,000 characters.
    pub fn new(data: Value, mime_type: impl Into<String>, base64: impl Into<String>) -> Self {
        Self {
            data,
            image: Some((mime_type.into(), base64.into())),
        }
    }
    /// For a call that produced no image this time.
    pub fn without_image(data: Value) -> Self {
        Self { data, image: None }
    }
}
/// Return this from a tool handler when the tool ran and could not do what was asked, and
/// the model should be told why: `return Err(ToolFailure::new("Folder not found").into())`.
///
/// The model receives the message as the error result of the call and the run goes on. The
/// engine cuts the message to 500 characters and masks common credential shapes. Any other
/// error from a handler, a panic and a timeout stay hidden from the model and end the run,
/// because nobody can say whether the action happened.
#[derive(Clone, Debug)]
pub struct ToolFailure(String);
impl ToolFailure {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
    pub fn message(&self) -> &str {
        &self.0
    }
}
impl std::fmt::Display for ToolFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ToolFailure {}
#[derive(Clone)]
pub struct ToolContext {
    pub session_id: String,
    pub turn_id: String,
    /// Matches tool-start/finish RunEvent IDs. Callback delivery can precede
    /// the application's consumption of the already-recorded journal event.
    pub call_id: String,
    /// The registered application tool, independently of the model's alias spelling.
    pub qualified_name: String,
    pub model_alias: Option<String>,
    pub workspace: std::path::PathBuf,
    cancel: CancellationToken,
    client: HarnessClient,
    owner: String,
    invocation: String,
}
impl ToolContext {
    pub fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }
    pub async fn progress(&self, message: impl Into<String>, data: Value) -> Result<()> {
        self.client.callback_message("application/progress",json!({"owner":self.owner,"invocation_id":self.invocation,"message":message.into(),"data":data})).await?;
        Ok(())
    }
}
pub(crate) struct ApplicationTools {
    owner: String,
    handlers: Mutex<BTreeMap<String, (openworker_tools::ToolDescriptor, Handler)>>,
    leases: Mutex<BTreeMap<String, LeaseHandler>>,
    running: Mutex<BTreeMap<String, CancellationToken>>,
    stop: CancellationToken,
    registration: tokio::sync::Mutex<()>,
}
impl Drop for ApplicationTools {
    fn drop(&mut self) {
        self.stop.cancel();
        for token in self.running.lock().unwrap().values() {
            token.cancel();
        }
    }
}
impl ApplicationTools {
    pub fn new(client: &HarnessClient) -> Arc<Self> {
        let state = Arc::new(Self {
            owner: openworker_runtime::id("app"),
            handlers: Default::default(),
            leases: Default::default(),
            running: Default::default(),
            stop: CancellationToken::new(),
            registration: Default::default(),
        });
        let weak = Arc::downgrade(&state);
        let client = Arc::downgrade(&client.inner);
        let mut events = client.upgrade().unwrap().events.subscribe();
        let mut connection = client.upgrade().unwrap().state.clone();
        let stop = state.stop.clone();
        tokio::spawn(async move {
            loop {
                let event = tokio::select! {_=stop.cancelled()=>break,event=events.recv()=>event,
                    changed=connection.changed()=>{
                        if changed.is_err(){break;}
                        if !matches!(*connection.borrow(),crate::ConnectionState::Ready{..}) {
                            if let Some(state)=weak.upgrade(){for token in state.running.lock().unwrap().values(){token.cancel();}}
                        }
                        continue;
                    }
                };
                let Some(state) = weak.upgrade() else {
                    break;
                };
                match event {
                    Ok(Notification::Application(value)) => state.accept(client.clone(), value),
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        for token in state.running.lock().unwrap().values() {
                            token.cancel();
                        }
                    }
                    _ => {}
                }
            }
        });
        state
    }
    pub async fn register(
        &self,
        client: &HarnessClient,
        namespace: &str,
        tools: impl IntoIterator<Item = Tool>,
    ) -> Result<()> {
        if client.info()["capabilities"]["application_callbacks"] != true {
            return Err(Error::Setup(
                "Runtime does not support application callbacks; update the bundled harness".into(),
            ));
        }
        let _registration = self.registration.lock().await;
        let mut values = vec![];
        let mut leases = vec![];
        for tool in tools {
            if let Some(lease) = tool.lease {
                if client.info()["capabilities"]["application_tool_leases"] != true {
                    return Err(Error::Setup(
                        "Runtime does not support leased application tools; update the bundled harness".into(),
                    ));
                }
                leases.push((format!("{namespace}.{}", tool.name), lease));
            }
            let descriptor = openworker_tools::ToolDescriptor {
                qualified_name: format!("{namespace}.{}", tool.name),
                description: tool.description,
                input_schema: tool.schema,
                version: tool.version,
            };
            let handler = tool.handler.ok_or_else(|| {
                Error::InvalidInput("Application tool handler is required".into())
            })?;
            values.push((descriptor, handler));
        }
        // Never overwrite an already registered callback silently.
        {
            let handlers = self.handlers.lock().unwrap();
            for (descriptor, _) in &values {
                if handlers.contains_key(&descriptor.qualified_name) {
                    return Err(Error::InvalidInput(
                        "Application tool already registered on this handle".into(),
                    ));
                }
            }
        }
        let mut request =
            json!({"owner":self.owner,"tools":values.iter().map(|(d,_)|d).collect::<Vec<_>>()});
        if !leases.is_empty() {
            request["leased"] = json!(leases.iter().map(|(name, _)| name).collect::<Vec<_>>());
            self.leases.lock().unwrap().extend(leases);
        }
        {
            let mut handlers = self.handlers.lock().unwrap();
            for (descriptor, handler) in values {
                handlers.insert(descriptor.qualified_name.clone(), (descriptor, handler));
            }
        }
        if let Err(error) = client
            .request("application/register", request.clone())
            .await
        {
            if matches!(error, Error::Remote(_) | Error::InvalidInput(_)) {
                let mut handlers = self.handlers.lock().unwrap();
                for descriptor in request["tools"].as_array().unwrap() {
                    let name = descriptor["qualified_name"].as_str().unwrap();
                    handlers.remove(name);
                    self.leases.lock().unwrap().remove(name);
                }
            }
            return Err(error);
        }
        client.inner.registrations.lock().unwrap().push(request);
        Ok(())
    }
    /// Tells the engine what access one session of a leased tool has now.
    pub async fn report_access(
        &self,
        client: &HarnessClient,
        tool: &str,
        session_id: &str,
        access: ToolAccess,
    ) -> Result<()> {
        if !self.leases.lock().unwrap().contains_key(tool) {
            return Err(Error::InvalidInput(
                "Not a leased application tool on this handle".into(),
            ));
        }
        let mut report = json!({"owner":self.owner,"tool":tool,"session_id":session_id,
            "number":access.number,"enabled":access.enabled,"remaining_seconds":access.remaining_seconds,
            "consent_covers_calls":access.consent_covers_calls,"keeps_images":access.keeps_images});
        if let Some(status) = access.status {
            report["status"] = status;
        }
        if let Some(record) = access.record {
            report["record"] = record;
        }
        client.callback_message("application/lease", report).await
    }
    fn lease_event(self: &Arc<Self>, client: Weak<crate::Handle>, value: Value) {
        let handler = value["tool"]
            .as_str()
            .and_then(|name| self.leases.lock().unwrap().get(name).cloned());
        let (Some(handler), Some(session_id)) = (handler, value["session_id"].as_str()) else {
            return;
        };
        let session_id = session_id.to_owned();
        let event = match (value["kind"].as_str(), value["notice"].as_str()) {
            (Some("lease_check"), _) => LeaseEvent::ImageCheck { session_id },
            (_, Some("turn_finished")) => LeaseEvent::TurnFinished {
                session_id,
                completed: value["completed"] == true,
            },
            (_, Some("revoke")) => LeaseEvent::Revoked { session_id },
            _ => return,
        };
        let owner = self.owner.clone();
        let check = matches!(event, LeaseEvent::ImageCheck { .. });
        // The handler is called here, in the order the engine spoke; only its
        // answer is awaited elsewhere. So a handler can tell what came first.
        let Ok(answer) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(event)))
        else {
            return;
        };
        tokio::spawn(async move {
            use futures_util::FutureExt;
            // A handler that breaks or takes too long is a "no".
            let allowed = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                std::panic::AssertUnwindSafe(answer).catch_unwind(),
            )
            .await
            .is_ok_and(|answer| answer.unwrap_or(false));
            if let (true, Some(inner)) = (check, client.upgrade()) {
                let _ = HarnessClient { inner }
                    .callback_message(
                        "application/lease_check",
                        json!({"owner":owner,"invocation_id":value["invocation_id"],"allowed":allowed}),
                    )
                    .await;
            }
        });
    }
    pub fn stop(&self) {
        self.stop.cancel();
        for token in self.running.lock().unwrap().values() {
            token.cancel();
        }
    }
    fn accept(self: &Arc<Self>, client: Weak<crate::Handle>, value: Value) {
        if value["owner"] != self.owner {
            return;
        }
        if matches!(value["kind"].as_str(), Some("lease_check" | "lease_notice")) {
            return self.lease_event(client, value);
        }
        let Some(id) = value["invocation_id"].as_str().map(str::to_owned) else {
            return;
        };
        if value["kind"] == "cancel" {
            if let Some(token) = self.running.lock().unwrap().get(&id) {
                token.cancel();
            }
            return;
        }
        if value["kind"] != "call" {
            return;
        }
        let handler = value["tool"].as_str().and_then(|name| {
            self.handlers
                .lock()
                .unwrap()
                .get(name)
                .map(|(_, h)| h.clone())
        });
        let Some(client) = client.upgrade().map(|inner| HarnessClient { inner }) else {
            return;
        };
        let cancel = self.stop.child_token();
        {
            let mut running = self.running.lock().unwrap();
            if running.contains_key(&id) || running.len() >= 64 {
                return;
            }
            running.insert(id.clone(), cancel.clone());
        }
        let state = self.clone();
        tokio::spawn(async move {
            use futures_util::FutureExt;
            let context = ToolContext {
                session_id: value["context"]["session_id"].as_str().unwrap_or("").into(),
                turn_id: value["context"]["turn_id"].as_str().unwrap_or("").into(),
                call_id: value["context"]["call_id"].as_str().unwrap_or("").into(),
                qualified_name: value["tool"].as_str().unwrap_or("").into(),
                model_alias: value["context"]["model_alias"].as_str().map(str::to_owned),
                workspace: value["context"]["workspace"].as_str().unwrap_or("").into(),
                cancel: cancel.clone(),
                client: client.clone(),
                owner: state.owner.clone(),
                invocation: id.clone(),
            };
            let work = async {
                match handler {
                    Some(h) => std::panic::AssertUnwindSafe(async {
                        h(value["arguments"].clone(), context).await
                    })
                    .catch_unwind()
                    .await
                    .ok(),
                    None => None,
                }
            };
            let result = tokio::select! {_=cancel.cancelled()=>None,result=tokio::time::timeout(std::time::Duration::from_secs(70),work)=>result.ok().flatten()};
            if !cancel.is_cancelled() {
                let mut response = json!({"owner":state.owner,"invocation_id":id});
                // Only a failure the handler declared carries its message to the engine.
                let declared = match &result {
                    Some(Err(error)) => error.downcast_ref::<ToolFailure>().cloned(),
                    _ => None,
                };
                match (result, declared) {
                    (Some(Ok(output)), _) => {
                        response["output"] = output.data;
                        if let Some((mime_type, base64)) = output.image {
                            response["images"] = json!([{"mime_type":mime_type,"base64":base64}]);
                        }
                    }
                    (_, Some(failure)) => {
                        response["error"] = json!({"kind":"failed","message":failure.message()})
                    }
                    _ => response["error"] = json!({"code":"application_error"}),
                }
                let _ = client
                    .callback_message("application/result", response)
                    .await;
            }
            cancel.cancel();
            state.running.lock().unwrap().remove(&id);
        });
    }
}
