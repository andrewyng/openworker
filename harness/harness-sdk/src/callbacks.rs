//! Private application invocation bridge. Descriptors persist; executors do not.
use anyhow::{ensure, Context, Result};
use openworker_tools::{Tool, ToolContext, ToolDescriptor, ToolError, ToolFuture, ToolOutput};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, oneshot};

struct Pending {
    owner: String,
    context: ToolContext,
    result: oneshot::Sender<std::result::Result<ToolOutput, ToolError>>,
}
/// What the application last said about access that is granted somewhere the
/// engine cannot see, such as a screen on the user's machine. The engine only
/// ever becomes stricter by itself: it starts from "off", ends at the deadline
/// by its own clock, and ignores a message older than the one it holds.
struct Lease {
    number: u64,
    live: bool,
    expires: Instant,
    status: Value,
    consent: bool,
    /// The stored image was taken before the access changed. It must not be sent.
    stale_image: bool,
}
/// How long the application has to say an image may still be sent.
const CHECK_WAIT: Duration = Duration::from_secs(2);
pub(crate) struct Bridge {
    pub events: broadcast::Sender<Value>,
    pending: Mutex<BTreeMap<String, Pending>>,
    owners: Mutex<BTreeMap<String, String>>,
    available: tokio::sync::Notify,
    /// Tools whose application declared that their access is granted elsewhere.
    leased: Mutex<BTreeSet<String>>,
    leases: Mutex<BTreeMap<(String, String), Lease>>,
    checks: Mutex<BTreeMap<String, (String, oneshot::Sender<bool>)>>,
    records: Mutex<Vec<(String, String, Value)>>,
}
impl Bridge {
    pub fn new() -> Arc<Self> {
        let (events, _) = broadcast::channel(128);
        Arc::new(Self {
            events,
            pending: Default::default(),
            owners: Default::default(),
            available: Default::default(),
            leased: Default::default(),
            leases: Default::default(),
            checks: Default::default(),
            records: Default::default(),
        })
    }
    pub fn set_leased(&self, name: &str) {
        self.leased.lock().unwrap().insert(name.into());
    }
    fn is_leased(&self, name: &str) -> bool {
        self.leased.lock().unwrap().contains(name)
    }
    fn owned(&self, name: &str, owner: &str) -> bool {
        self.owners
            .lock()
            .unwrap()
            .get(name)
            .is_some_and(|o| o == owner)
    }
    /// The application reports access for one session of one of its leased tools.
    pub fn lease(&self, value: &Value) -> Result<Value> {
        let text = |field: &str| {
            value[field]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 200)
                .with_context(|| format!("Missing {field}"))
        };
        let (owner, tool, session) = (text("owner")?, text("tool")?, text("session_id")?);
        ensure!(self.is_leased(tool), "Not a leased application tool");
        ensure!(self.owned(tool, owner), "Callback owner mismatch");
        let number = value["number"].as_u64().context("Missing number")?;
        let live = value["enabled"].as_bool().context("Missing enabled")?;
        let seconds = match value["remaining_seconds"].as_u64() {
            Some(seconds) => seconds.min(86_400),
            None if !live => 0,
            None => anyhow::bail!("Missing remaining_seconds"),
        };
        let status = value
            .get("status")
            .cloned()
            .unwrap_or(json!({"enabled":live}));
        ensure!(
            status.is_object() && status.to_string().len() <= 2000,
            "Invalid status"
        );
        // For the session journal: fixed, short facts only, as for an engine tool.
        let record = value["record"].as_object();
        ensure!(
            record.is_none_or(|record| {
                record.len() <= 8
                    && record.iter().all(|(key, v)| {
                        key.len() <= 40
                            && (v.is_boolean()
                                || v.is_u64()
                                || v.as_str().is_some_and(|s| {
                                    s.len() <= 60
                                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                                }))
                    })
            }) && (record.is_some() || value.get("record").is_none_or(Value::is_null)),
            "Invalid record"
        );
        let mut leases = self.leases.lock().unwrap();
        let now = Instant::now();
        leases.retain(|_, lease| {
            lease.live && lease.expires > now || lease.expires + Duration::from_secs(3600) > now
        });
        let key = (tool.to_owned(), session.to_owned());
        let old = leases.get(&key);
        if old.is_some_and(|old| old.number >= number) {
            return Ok(json!({"accepted":false}));
        }
        ensure!(old.is_some() || leases.len() < 4096, "Too many leases");
        let stale_image = value["keeps_images"] != true || old.is_none_or(|old| old.stale_image);
        leases.insert(
            key,
            Lease {
                number,
                live,
                expires: now + Duration::from_secs(seconds),
                status,
                consent: live && value["consent_covers_calls"] == true,
                stale_image,
            },
        );
        drop(leases);
        if record.is_some() {
            let mut records = self.records.lock().unwrap();
            if records.len() >= 256 {
                records.remove(0);
            }
            records.push((tool.into(), session.into(), value["record"].clone()));
        }
        Ok(json!({"accepted":true}))
    }
    /// The application answers whether a stored image may still be sent.
    pub fn checked(&self, value: &Value) -> Result<Value> {
        let id = value["invocation_id"]
            .as_str()
            .context("Missing invocation identity")?;
        let owner = value["owner"].as_str().context("Missing callback owner")?;
        let allowed = value["allowed"].as_bool().context("Missing allowed")?;
        let mut checks = self.checks.lock().unwrap();
        ensure!(
            checks.get(id).context("Check expired")?.0 == owner,
            "Callback owner mismatch"
        );
        let _ = checks.remove(id).unwrap().1.send(allowed);
        Ok(json!({"accepted":true}))
    }
    fn with_lease<T>(
        &self,
        tool: &str,
        session: &str,
        f: impl FnOnce(Option<&mut Lease>) -> T,
    ) -> T {
        let mut leases = self.leases.lock().unwrap();
        let lease = leases
            .get_mut(&(tool.to_owned(), session.to_owned()))
            .filter(|lease| lease.live && lease.expires > Instant::now());
        f(lease)
    }
    fn notice(&self, tool: &str, session: &str, notice: &str, completed: Option<bool>) {
        if let Some(owner) = self.owners.lock().unwrap().get(tool) {
            let _ = self.events.send(json!({"kind":"lease_notice","owner":owner,"tool":tool,"session_id":session,"notice":notice,"completed":completed}));
        }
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
impl Proxy {
    fn name(&self) -> &str {
        &self.descriptor.qualified_name
    }
    fn leased(&self) -> bool {
        self.bridge.is_leased(self.name())
    }
}
impl Tool for Proxy {
    fn descriptor(&self) -> ToolDescriptor {
        self.descriptor.clone()
    }
    fn images_allowed(&self, sid: &str) -> bool {
        !self.leased()
            || self.bridge.with_lease(self.name(), sid, |lease| {
                lease.is_some_and(|l| !l.stale_image)
            })
    }
    fn images_allowed_now<'a>(
        &'a self,
        sid: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            if !self.leased() {
                return true;
            }
            if !self.images_allowed(sid) {
                return false;
            }
            let owner = self.bridge.owners.lock().unwrap().get(self.name()).cloned();
            let Some(owner) = owner else { return false };
            let id = openworker_runtime::id("check");
            let (tx, rx) = oneshot::channel();
            {
                let mut checks = self.bridge.checks.lock().unwrap();
                if checks.len() >= 256 {
                    return false;
                }
                checks.insert(id.clone(), (owner.clone(), tx));
            }
            let sent = self.bridge.events.send(json!({"kind":"lease_check","owner":owner,"invocation_id":id,"tool":self.name(),"session_id":sid}));
            let allowed =
                sent.is_ok() && matches!(tokio::time::timeout(CHECK_WAIT, rx).await, Ok(Ok(true)));
            self.bridge.checks.lock().unwrap().remove(&id);
            if !allowed {
                // No answer is a "no", and it stays one for this image.
                self.bridge.with_lease(self.name(), sid, |lease| {
                    if let Some(lease) = lease {
                        lease.stale_image = true;
                    }
                });
            }
            allowed
        })
    }
    fn model_context(&self, sid: &str) -> Option<Value> {
        self.leased().then(|| {
            self.bridge.with_lease(self.name(), sid, |lease| {
                lease.map_or(json!({"enabled":false}), |l| l.status.clone())
            })
        })
    }
    fn consent_covers_calls(&self, sid: &str) -> bool {
        self.leased()
            && self
                .bridge
                .with_lease(self.name(), sid, |lease| lease.is_some_and(|l| l.consent))
    }
    fn revoke(&self, sid: &str) {
        if self.leased() {
            // Off here at once, whatever the application does with the notice.
            self.bridge.with_lease(self.name(), sid, |lease| {
                if let Some(lease) = lease {
                    lease.live = false;
                }
            });
            self.bridge.notice(self.name(), sid, "revoke", None);
        }
    }
    fn turn_finished(&self, sid: &str, completed: bool) {
        // Whether access for one turn ends now is decided where it was granted.
        if self.leased() {
            self.bridge
                .notice(self.name(), sid, "turn_finished", Some(completed));
        }
    }
    fn ended_records(&self) -> Vec<(String, Value)> {
        let mut records = self.bridge.records.lock().unwrap();
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut *records)
            .into_iter()
            .partition(|(tool, _, _)| tool == self.name());
        *records = rest;
        mine.into_iter()
            .map(|(_, session, record)| (session, record))
            .collect()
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
            let session = context.session_id.clone();
            let result = tokio::select! {
                _=context.cancellation.cancelled()=>Err(ToolError::new("outcome_unknown","Application callback cancelled; effects may already have occurred")),
                response=rx=>response.unwrap_or_else(|_|Err(ToolError::new("outcome_unknown","Application callback result lost; do not replay"))),
            };
            if !self.leased() {
                return result;
            }
            // An image is taken only while access is on, and a fresh one replaces
            // whatever was held from before a change.
            result.map(|mut output| {
                let live = self
                    .bridge
                    .with_lease(self.name(), &session, |lease| match lease {
                        Some(lease) => {
                            if !output.images.is_empty() {
                                lease.stale_image = false;
                            }
                            true
                        }
                        None => false,
                    });
                if !live {
                    output.images.clear();
                }
                output
            })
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
mod lease_tests {
    use super::*;
    fn tool(bridge: &Arc<Bridge>, leased: bool) -> impl Tool {
        bridge.bind("app.screen", "app-one");
        if leased {
            bridge.set_leased("app.screen");
        }
        bridge.proxy(ToolDescriptor {
            qualified_name: "app.screen".into(),
            description: "test".into(),
            input_schema: json!({"type":"object"}),
            version: "1".into(),
        })
    }
    fn report(number: u64, enabled: bool, seconds: u64) -> Value {
        json!({"owner":"app-one","tool":"app.screen","session_id":"s1","number":number,
            "enabled":enabled,"remaining_seconds":seconds,"consent_covers_calls":true,
            "status":{"enabled":enabled,"remaining_seconds":seconds}})
    }
    /// Answers the engine's question the way an application would.
    fn answer(bridge: &Arc<Bridge>, allowed: Option<bool>) -> tokio::task::JoinHandle<Value> {
        let (bridge, mut events) = (bridge.clone(), bridge.events.subscribe());
        tokio::spawn(async move {
            let event = events.recv().await.unwrap();
            if let Some(allowed) = allowed {
                bridge
                    .checked(&json!({"owner":"app-one","invocation_id":event["invocation_id"],"allowed":allowed}))
                    .unwrap();
            }
            event
        })
    }

    #[tokio::test]
    async fn an_ordinary_app_tool_is_not_asked_and_not_held_back() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, false);
        assert!(tool.images_allowed("s1") && tool.images_allowed_now("s1").await);
        assert!(tool.model_context("s1").is_none() && !tool.consent_covers_calls("s1"));
        assert!(bridge.lease(&report(1, true, 60)).is_err());
    }

    #[tokio::test]
    async fn a_leased_tool_starts_from_off_and_follows_only_newer_reports_from_its_own_app() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, true);
        // Nothing reported yet, as after an engine restart: off.
        assert!(!tool.images_allowed("s1") && !tool.images_allowed_now("s1").await);
        assert_eq!(tool.model_context("s1"), Some(json!({"enabled":false})));
        assert!(!tool.consent_covers_calls("s1"));
        // Another application cannot speak for this tool.
        let mut foreign = report(1, true, 60);
        foreign["owner"] = json!("app-two");
        assert!(bridge.lease(&foreign).is_err());
        assert!(bridge.lease(&json!({"owner":"app-one","tool":"app.screen","session_id":"s1","number":1,"enabled":true})).is_err());
        assert_eq!(
            bridge.lease(&report(5, true, 60)).unwrap()["accepted"],
            true
        );
        assert!(tool.consent_covers_calls("s1"));
        assert_eq!(tool.model_context("s1").unwrap()["enabled"], true);
        // Granted, but no image was taken under this grant yet.
        assert!(!tool.images_allowed("s1"));
        // Access is per session.
        assert!(!tool.consent_covers_calls("s2"));
        // "Ended", then a late copy of an older "granted": the older one loses.
        assert_eq!(
            bridge.lease(&report(6, false, 0)).unwrap()["accepted"],
            true
        );
        assert_eq!(
            bridge.lease(&report(5, true, 60)).unwrap()["accepted"],
            false
        );
        assert_eq!(
            bridge.lease(&report(6, true, 60)).unwrap()["accepted"],
            false
        );
        assert!(!tool.consent_covers_calls("s1"));
        assert_eq!(tool.model_context("s1"), Some(json!({"enabled":false})));
    }

    #[tokio::test]
    async fn the_engine_ends_access_by_its_own_clock() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, true);
        bridge.lease(&report(1, true, 0)).unwrap();
        assert!(!tool.consent_covers_calls("s1"));
        // A report cannot ask for more than a day.
        bridge.lease(&report(2, true, u64::MAX)).unwrap();
        let left = bridge.with_lease("app.screen", "s1", |l| l.unwrap().expires - Instant::now());
        assert!(left <= Duration::from_secs(86_400));
    }

    #[tokio::test]
    async fn a_stored_image_is_sent_only_when_the_app_says_yes_in_time() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, true);
        bridge.lease(&report(1, true, 60)).unwrap();
        let fresh = |bridge: &Arc<Bridge>| {
            bridge.with_lease("app.screen", "s1", |l| l.unwrap().stale_image = false)
        };
        fresh(&bridge);
        let asked = answer(&bridge, Some(true));
        assert!(tool.images_allowed_now("s1").await);
        let event = asked.await.unwrap();
        assert_eq!(event["kind"], "lease_check");
        assert_eq!(event["owner"], "app-one");
        assert_eq!(event["session_id"], "s1");
        // "No" drops this image for good, even if a later answer would be "yes".
        let asked = answer(&bridge, Some(false));
        assert!(!tool.images_allowed_now("s1").await);
        asked.await.unwrap();
        assert!(!tool.images_allowed("s1"));
        // No answer in time is a "no".
        fresh(&bridge);
        let asked = answer(&bridge, None);
        let started = Instant::now();
        assert!(!tool.images_allowed_now("s1").await);
        assert!(started.elapsed() >= CHECK_WAIT && started.elapsed() < CHECK_WAIT * 3);
        asked.await.unwrap();
        assert!(bridge.checks.lock().unwrap().is_empty());
        // An answer from another application is not one.
        fresh(&bridge);
        let (other, mut events) = (bridge.clone(), bridge.events.subscribe());
        let forged = tokio::spawn(async move {
            let event = events.recv().await.unwrap();
            other.checked(
                &json!({"owner":"app-two","invocation_id":event["invocation_id"],"allowed":true}),
            )
        });
        assert!(!tool.images_allowed_now("s1").await);
        assert!(forged.await.unwrap().is_err());
        // A change to the access drops the image; a pause keeps it.
        fresh(&bridge);
        let mut pause = report(2, true, 60);
        pause["keeps_images"] = json!(true);
        bridge.lease(&pause).unwrap();
        assert!(tool.images_allowed("s1"));
        bridge.lease(&report(3, true, 60)).unwrap();
        assert!(!tool.images_allowed("s1"));
    }

    #[tokio::test]
    async fn a_stop_ends_access_here_at_once_and_tells_the_app() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, true);
        let mut events = bridge.events.subscribe();
        bridge.lease(&report(1, true, 60)).unwrap();
        tool.turn_finished("s1", true);
        // Whether access for one turn ended is decided where it was granted.
        assert!(tool.consent_covers_calls("s1"));
        assert_eq!(
            events.recv().await.unwrap(),
            json!({"kind":"lease_notice","owner":"app-one","tool":"app.screen","session_id":"s1","notice":"turn_finished","completed":true})
        );
        tool.revoke("s1");
        assert!(!tool.consent_covers_calls("s1") && !tool.images_allowed("s1"));
        assert_eq!(events.recv().await.unwrap()["notice"], "revoke");
    }

    #[tokio::test]
    async fn only_short_fixed_facts_reach_the_journal_each_once() {
        let bridge = Bridge::new();
        let tool = tool(&bridge, true);
        let mut granted = report(1, true, 60);
        granted["record"] =
            json!({"action":"enable","input":false,"duration_seconds":60,"scope":"turn"});
        bridge.lease(&granted).unwrap();
        let mut ended = report(2, false, 0);
        ended["record"] = json!({"action":"ended","reason":"emergency_stop"});
        bridge.lease(&ended).unwrap();
        assert_eq!(
            tool.ended_records(),
            vec![
                ("s1".to_string(), granted["record"].clone()),
                ("s1".to_string(), ended["record"].clone())
            ]
        );
        assert!(tool.ended_records().is_empty());
        for private in [
            json!({"window":"Inbox - Priya's mail"}),
            json!({"action":{"nested":true}}),
            json!({"reason":"x".repeat(61)}),
        ] {
            let mut bad = report(3, true, 60);
            bad["record"] = private;
            assert!(bridge.lease(&bad).is_err());
        }
        assert!(tool.ended_records().is_empty());
        let mut long = report(4, true, 60);
        long["status"] = json!({"text":"x".repeat(2001)});
        assert!(bridge.lease(&long).is_err());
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
