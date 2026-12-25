// Per-pin leases. A callback is handed out at most once. Losing a response fails
// the run instead of retrying a possibly irreversible application operation.
use super::*;
use openworker_sdk::{agents::Harness, LeaseEvent, Tool, ToolAccess, ToolImageResult};
use std::{collections::HashMap, sync::Mutex};
use tokio::sync::{mpsc, oneshot};
type Reply = Result<Json<Value>, StatusCode>;
const LEASE: i64 = 15_000;
const STALE: StatusCode = StatusCode::CONFLICT;
/// A tool result without its image: the size every request body had before images.
const RESULT_BYTES: usize = 160_000;
/// Room for one image the engine accepts (768,000 base64 characters) and the result.
const RESULT_WITH_IMAGE_BYTES: usize = 1_000_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Guard {
    name: String,
    method: String,
    description: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Descriptor {
    name: String,
    description: String,
    input_schema: Value,
    version: String,
    guard: Option<Guard>,
    /// Access to this tool is granted where the server cannot see it, such as a
    /// screen on the user's machine. Its image is sent only while the application
    /// reports the access as on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    leased: bool,
}
/// Access to a leased tool as the application last reported it for one session.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Access {
    number: u64,
    enabled: bool,
    #[serde(default)]
    remaining_seconds: u64,
    #[serde(default)]
    status: Option<Value>,
    #[serde(default)]
    consent_covers_calls: bool,
    #[serde(default)]
    keeps_images: bool,
    #[serde(default)]
    record: Option<Value>,
}
impl Access {
    /// What the engine is told. A kept report handed to the engine of a later run
    /// has lost the time that passed, and is never written to the journal twice.
    fn report(&self, elapsed: i64, kept: bool) -> ToolAccess {
        let left = self
            .remaining_seconds
            .saturating_sub((elapsed.max(0) / 1000) as u64);
        let enabled = self.enabled && left > 0;
        ToolAccess {
            number: self.number,
            enabled,
            remaining_seconds: if enabled { left } else { 0 },
            status: (enabled || !kept).then(|| self.status.clone()).flatten(),
            consent_covers_calls: enabled && self.consent_covers_calls,
            keeps_images: !kept && self.keeps_images,
            record: if kept { None } else { self.record.clone() },
        }
    }
}
struct Kept {
    at: i64,
    access: Access,
}
/// The engine of the run a session has now. The server starts one per run.
struct Live {
    pin: String,
    harness: Harness,
    session: String,
}
/// Held while a run can receive access reports. Dropped before its engine stops.
pub struct Attached {
    server: Shared,
    sid: String,
    rid: String,
}
impl Drop for Attached {
    // The run is over. If it was cancelled, the access ends: the server says so
    // itself, because an engine that is being stopped may not get the word out.
    fn drop(&mut self) {
        self.server.connections.live.lock().unwrap().remove(&self.sid);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (s, sid, rid) = (self.server.clone(), self.sid.clone(), self.rid.clone());
        runtime.spawn(async move {
            let cancelled = s
                .db(move |c| {
                    Ok(c.query_row(
                        "SELECT status IN ('cancelling','cancelled') FROM runs WHERE rid=?",
                        [rid],
                        |r| r.get::<_, bool>(0),
                    )?)
                })
                .await;
            if cancelled.unwrap_or(false) {
                stopped(&s, &sid).await;
            }
        });
    }
}
// The person stopped a run of this session: every access the application had
// reported for it ends, and the application is told once per tool. Called when
// the stop is accepted, so it also covers a run that never reached an engine.
pub async fn stopped(s: &Shared, sid: &str) {
    let id = sid.to_owned();
    let pin = s
        .db(move |c| {
            Ok(
                c.query_row("SELECT agent FROM sessions WHERE sid=?", [id], |r| {
                    r.get::<_, String>(0)
                })?,
            )
        })
        .await;
    let Ok(pin) = pin else { return };
    let Ok(owner) = s.connections.owner(&pin) else {
        return;
    };
    let tools = s
        .connections
        .with(&owner, |l| {
            let mut tools = Vec::new();
            for ((tool, session), k) in l.access.iter_mut() {
                if session == sid && k.access.enabled {
                    k.access.enabled = false;
                    tools.push(tool.clone());
                }
            }
            Ok(tools)
        })
        .unwrap_or_default();
    for tool in tools {
        let notice = json!({"kind":"lease_notice","notice":"revoked","tool":tool,"sessionId":sid});
        let _ = s.connections.call_within(&owner, notice, 10_000).await;
    }
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registration {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub workflow: bool,
    pub title: String,
    pub tools: Vec<Descriptor>,
    pub checks: Vec<String>,
    #[serde(
        default,
        rename = "toolApprovals",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub tool_approvals: bool,
    #[serde(
        default,
        rename = "askUser",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub ask_user: bool,
    #[serde(
        default,
        rename = "reviewerModel",
        skip_serializing_if = "Option::is_none"
    )]
    pub reviewer_model: Option<String>,
}
impl Registration {
    // Each registered tool can have one pre-call guard. Free-form names and
    // descriptions stay out of the typed OTLP identifier fields.
    pub fn guard_evidence(&self, effects: &[Value]) -> Value {
        let mut configured = Vec::new();
        let mut decisions = Vec::new();
        for tool in &self.tools {
            let Some(guard) = &tool.guard else { continue };
            let check = format!("tool.{}", tool.name);
            let version = digest(&json!([tool.version, guard]).to_string());
            let version = &version[..12];
            configured.push(json!([check, version]));
            for effect in effects.iter().filter(|e| e["target"] == tool.name) {
                decisions.push(json!({"check":check,"version":version,"phase":"toolCall",
                    "outcome":if effect["action"]=="blocked" {"blocked"}else{"allow"},"tool":tool.name}));
            }
        }
        json!({"configured":configured,"decisions":decisions})
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Register {
    family: String,
    variation: String,
    model: String,
    instructions: String,
    #[serde(default, rename = "requireApproval")]
    require_approval: bool,
    registration: Registration,
}

pub fn validate(d: &Definition) -> Result<()> {
    d.validate()?;
    let r = &d.registration;
    ensure!(
        !r.workflow || r.tool_approvals,
        "Workflow requires tool decisions"
    );
    if let Some(model) = &r.reviewer_model {
        ensure!(
            r.tool_approvals && !model.trim().is_empty() && model.len() <= 128,
            "Invalid reviewer"
        );
    }
    let short = |v: &str| !v.trim().is_empty() && v.len() <= 96 && !v.chars().any(char::is_control);
    ensure!(
        !d.family.is_empty()
            && d.family.len() <= 56
            && d.family
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && short(&d.variation)
            && short(&r.title),
        "Invalid agent"
    );
    ensure!(
        openworker_service_core::valid_agent(
            &d.instructions,
            r.tools.iter().map(|t| t.name.as_str())
        ) && r.checks.len() <= 32
            && r.checks.iter().all(|n| short(n)),
        "Invalid registration"
    );
    for tool in &r.tools {
        ensure!(
            short(&tool.name)
                && tool.name.len() <= 48
                && tool
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && tool.input_schema["type"] == "object"
                && short(&tool.version)
                && !tool.description.trim().is_empty(),
            "Invalid descriptor"
        );
        if let Some(g) = &tool.guard {
            ensure!(
                short(&g.name)
                    && matches!(g.method.as_str(), "Code" | "Regex" | "LLM")
                    && !g.description.trim().is_empty(),
                "Invalid guard"
            )
        }
    }
    Ok(())
}

struct Call {
    body: Value,
    expires: i64,
    answer: oneshot::Sender<Value>,
}
struct Lease {
    key: String,
    seen: i64,
    sender: mpsc::Sender<Call>,
    receiver: Arc<tokio::sync::Mutex<mpsc::Receiver<Call>>>,
    pending: HashMap<String, oneshot::Sender<Value>>,
    leased: Vec<String>,
    // Gone with the connection: after a restart or a reconnect every access is off
    // until the application reports it again.
    access: HashMap<(String, String), Kept>,
}
#[derive(Default)]
pub struct Connections {
    leases: Mutex<HashMap<String, Lease>>,
    live: Mutex<HashMap<String, Live>>,
    registering: tokio::sync::Mutex<()>,
}
impl Connections {
    pub fn online(&self, pin: &str) -> bool {
        self.leases
            .lock()
            .unwrap()
            .get(pin)
            .is_some_and(|l| now() - l.seen < LEASE)
    }
    fn with<T>(
        &self,
        owner: &Owner,
        f: impl FnOnce(&mut Lease) -> Result<T, StatusCode>,
    ) -> Result<T, StatusCode> {
        let mut map = self.leases.lock().unwrap();
        let l = map
            .get_mut(&owner.pin)
            .filter(|l| l.key == owner.key && now() - l.seen < LEASE)
            .ok_or(STALE)?;
        f(l)
    }
    fn owner(&self, pin: &str) -> Result<Owner> {
        let map = self.leases.lock().unwrap();
        let l = map
            .get(pin)
            .filter(|l| now() - l.seen < LEASE)
            .context("Application offline")?;
        Ok(Owner {
            pin: pin.to_string(),
            key: l.key.clone(),
        })
    }
    pub fn identity(&self, pin: &str) -> Result<String> {
        Ok(digest(&self.owner(pin)?.key))
    }
    async fn call(&self, owner: &Owner, body: Value) -> Result<Value> {
        self.call_within(owner, body, 45_000).await
    }
    async fn call_within(&self, owner: &Owner, body: Value, ms: u64) -> Result<Value> {
        let (answer, rx) = oneshot::channel();
        self.with(owner, |l| {
            l.sender
                .try_send(Call {
                    body,
                    expires: now() + ms as i64,
                    answer,
                })
                .map_err(|_| STALE)
        })
        .map_err(|_| anyhow::anyhow!("Application unavailable"))?;
        let result = tokio::time::timeout(Duration::from_millis(ms), rx)
            .await
            .context("Callback timed out")?
            .context("Callback disconnected")?;
        ensure!(result["ok"] == true, "Application callback failed");
        Ok(result)
    }
}

#[derive(Clone, Deserialize)]
pub struct Owner {
    pin: String,
    key: String,
}
#[derive(Deserialize)]
struct ResponseBody {
    owner: Owner,
    call: String,
    result: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccessBody {
    owner: Owner,
    tool: String,
    session_id: String,
    access: Access,
}
pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/registrations", post(register))
        .route("/v1/callbacks/poll", post(poll))
        .route(
            "/v1/callbacks/result",
            post(answer).layer(DefaultBodyLimit::max(RESULT_WITH_IMAGE_BYTES)),
        )
        .route("/v1/callbacks/access", post(access))
        .route("/v1/callbacks/close", post(close))
}
async fn register(State(s): State<Shared>, Json(body): Json<Register>) -> Reply {
    let mut d = s.active.clone();
    d.family = body.family;
    d.variation = body.variation;
    d.model = body.model;
    d.instructions = body.instructions;
    d.registration = body.registration;
    d.require_approval = body.require_approval;
    d.tools = d
        .registration
        .tools
        .iter()
        .map(|t| t.name.clone())
        .collect();
    validate(&d).map_err(|_| StatusCode::BAD_REQUEST)?;
    let leased = d.registration.tools.iter().filter(|t| t.leased);
    let leased = leased.map(|t| t.name.clone()).collect();
    let _lock = s.connections.registering.lock().await;
    let service = s.clone();
    let pin = s
        .write(move |tx| {
            let prior = tx
                .query_row(
                    "SELECT pin FROM variants WHERE family=? AND label=?",
                    params![d.family, d.variation],
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            ensure!(
                !prior.is_some_and(|p| service.connections.online(&p)),
                "Already connected"
            );
            let pin = catalog::register(tx, d)?;
            tx.execute(
                "INSERT OR REPLACE INTO last_seen VALUES(?,?)",
                params![pin, now()],
            )?;
            Ok(pin)
        })
        .await
        .map_err(|_| STALE)?;
    let key = id();
    let (sender, rx) = mpsc::channel(32);
    let mut leases = s.connections.leases.lock().unwrap();
    leases.retain(|_, l| now() - l.seen < LEASE);
    leases.insert(
        pin.clone(),
        Lease {
            key: key.clone(),
            seen: now(),
            sender,
            receiver: Arc::new(tokio::sync::Mutex::new(rx)),
            pending: HashMap::new(),
            leased,
            access: HashMap::new(),
        },
    );
    Ok(Json(json!({"pin":pin,"key":key})))
}
async fn poll(State(s): State<Shared>, Json(owner): Json<Owner>) -> Reply {
    let receiver = s.connections.with(&owner, |l| {
        l.seen = now();
        l.pending.retain(|_, p| !p.is_closed());
        Ok(l.receiver.clone())
    })?;
    let mut rx = receiver.try_lock().map_err(|_| STALE)?;
    let pin = owner.pin.clone();
    s.write(move |tx| {
        tx.execute(
            "UPDATE last_seen SET seen=? WHERE pin=?",
            params![now(), pin],
        )?;
        Ok(())
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let call = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await;
    let Ok(Some(call)) = call else {
        return Ok(Json(json!({})));
    };
    if call.answer.is_closed() {
        return Ok(Json(json!({})));
    }
    let key = id();
    s.connections.with(&owner, |l| {
        l.pending.insert(key.clone(), call.answer);
        Ok(())
    })?;
    Ok(Json(
        json!({"id":key,"request":call.body,"expires":call.expires}),
    ))
}
async fn answer(State(s): State<Shared>, Json(r): Json<ResponseBody>) -> Reply {
    // Only the image may use the larger body. Everything else keeps the old limit,
    // because the rest of a result is stored with the run.
    let image = r.result.get("images").map_or(0, |i| i.to_string().len());
    if r.result.to_string().len().saturating_sub(image) > RESULT_BYTES {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    s.connections.with(&r.owner, |l| {
        l.pending
            .remove(&r.call)
            .ok_or(STALE)?
            .send(r.result)
            .map_err(|_| STALE)
    })?;
    Ok(Json(json!({})))
}
// The application says what access one session of a leased tool has now. The
// person gives and ends that access on their own machine; the server only hears
// about it. Accepted: from the connection that registered the tool, for a session
// of its own agent, and newer than the report already held.
async fn access(State(s): State<Shared>, Json(b): Json<AccessBody>) -> Reply {
    let size = |v: &Option<Value>| v.as_ref().map_or(0, |v| v.to_string().len());
    if size(&b.access.status) > 2000 || size(&b.access.record) > 1000 {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let (sid, pin) = (b.session_id.clone(), b.owner.pin.clone());
    let own = s
        .db(move |c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE sid=? AND agent=?)",
                params![sid, pin],
                |r| r.get::<_, bool>(0),
            )?)
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !own {
        return Err(StatusCode::NOT_FOUND);
    }
    let accepted = s.connections.with(&b.owner, |l| {
        if !l.leased.contains(&b.tool) {
            return Err(StatusCode::BAD_REQUEST);
        }
        let key = (b.tool.clone(), b.session_id.clone());
        if l.access
            .get(&key)
            .is_some_and(|k| k.access.number >= b.access.number)
        {
            return Ok(false);
        }
        if l.access.len() >= 256 && !l.access.contains_key(&key) {
            let time = now();
            l.access.retain(|_, k| {
                k.access.enabled && (time - k.at) / 1000 < k.access.remaining_seconds as i64
            });
            if l.access.len() >= 256 {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
        }
        l.access.insert(
            key,
            Kept {
                at: now(),
                access: b.access.clone(),
            },
        );
        Ok(true)
    })?;
    if accepted {
        let live = s
            .connections
            .live
            .lock()
            .unwrap()
            .get(&b.session_id)
            .filter(|l| l.pin == b.owner.pin)
            .map(|l| (l.harness.clone(), l.session.clone()));
        if let Some((h, session)) = live {
            let _ = h
                .report_tool_access(
                    &format!("app.{}", b.tool),
                    &session,
                    b.access.report(0, false),
                )
                .await;
        }
    }
    Ok(Json(json!({"accepted":accepted})))
}
/// Called once the run's engine session exists and before the turn is sent: the
/// engine starts with every access off, so it is told what is still held.
pub async fn attach(
    h: &Harness,
    s: &Shared,
    d: &Definition,
    sid: &str,
    rid: &str,
    session: &str,
) -> Option<Attached> {
    let leased = d.registration.tools.iter().filter(|t| t.leased);
    let leased = leased.map(|t| t.name.clone()).collect::<Vec<_>>();
    if leased.is_empty() {
        return None;
    }
    let pin = d.name();
    s.connections.live.lock().unwrap().insert(
        sid.to_owned(),
        Live {
            pin: pin.clone(),
            harness: h.clone(),
            session: session.to_owned(),
        },
    );
    let attached = Attached {
        server: s.clone(),
        sid: sid.to_owned(),
        rid: rid.to_owned(),
    };
    let kept = {
        let map = s.connections.leases.lock().unwrap();
        let time = now();
        map.get(&pin)
            .filter(|l| time - l.seen < LEASE)
            .map(|l| {
                leased
                    .iter()
                    .filter_map(|tool| {
                        let k = l.access.get(&(tool.clone(), sid.to_owned()))?;
                        Some((tool.clone(), k.access.report(time - k.at, true)))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    for (tool, access) in kept {
        let _ = h
            .report_tool_access(&format!("app.{tool}"), session, access)
            .await;
    }
    Some(attached)
}
// What the engine tells a leased tool goes on to the application. One thing is
// not passed on: the engine ends every access as it stops, and the server stops
// its engine after each run. A run that was cancelled does end the access, and
// the server says that itself when the run is over (see `Attached`).
// `server`: where a notice is sent from, so it outlives the engine that spoke.
async fn told(
    s: Shared,
    server: tokio::runtime::Handle,
    owner: Owner,
    tool: String,
    sid: String,
    event: LeaseEvent,
) -> bool {
    let notice = match event {
        // The engine waits two seconds, and no answer is a "no".
        LeaseEvent::ImageCheck { .. } => {
            let ask = json!({"kind":"lease_check","tool":tool,"sessionId":sid});
            let answer = s.connections.call_within(&owner, ask, 2000).await;
            return answer.is_ok_and(|r| r["allowed"] == true);
        }
        LeaseEvent::TurnFinished { completed, .. } => {
            json!({"kind":"lease_notice","notice":"turnFinished","completed":completed,"tool":tool,"sessionId":sid})
        }
        LeaseEvent::Revoked { .. } => return true,
    };
    server.spawn(async move {
        let _ = s.connections.call_within(&owner, notice, 10_000).await;
    });
    true
}
async fn close(State(s): State<Shared>, Json(owner): Json<Owner>) -> Reply {
    let mut map = s.connections.leases.lock().unwrap();
    if map.get(&owner.pin).is_some_and(|l| l.key == owner.key) {
        map.remove(&owner.pin);
    }
    Ok(Json(json!({})))
}

// Never transfer an admitted turn to a new handler after a disconnect.
async fn owner_for(s: &Shared, pin: &str, rid: &str) -> Result<Owner> {
    let owner = s.connections.owner(pin)?;
    let rid = rid.to_owned();
    let expected = s
        .db(move |c| {
            Ok(
                c.query_row("SELECT owner FROM dispatch WHERE run=?", [rid], |r| {
                    r.get::<_, String>(0)
                })?,
            )
        })
        .await?;
    ensure!(
        expected == digest(&owner.key),
        "Application reconnected during turn"
    );
    Ok(owner)
}
pub async fn install(h: &Harness, s: &Shared, d: &Definition, sid: &str, rid: &str) -> Result<()> {
    let owner = owner_for(s, &d.name(), rid).await?;
    let mut tools = Vec::new();
    for spec in &d.registration.tools {
        let lease = spec.leased.then(|| {
            let (s, owner, tool, sid) =
                (s.clone(), owner.clone(), spec.name.clone(), sid.to_owned());
            let server = tokio::runtime::Handle::current();
            move |event: LeaseEvent| {
                told(s.clone(), server.clone(), owner.clone(), tool.clone(), sid.clone(), event)
            }
        });
        let (service, sid, rid, owner, name, guard) = (
            s.clone(),
            sid.to_owned(),
            rid.to_owned(),
            owner.clone(),
            spec.name.clone(),
            spec.guard.clone(),
        );
        let tool = Tool::new(&spec.name).description(&spec.description).version(&spec.version).input_schema(spec.input_schema.clone()).image_handler(move|args,ctx|{
            let (s,sid,rid,owner,name,guard)=(service.clone(),sid.clone(),rid.clone(),owner.clone(),name.clone(),guard.clone());
            async move {
                let start=now();
                let cancel=ctx.cancellation();
                let body=json!({"kind":"tool","tool":name,"arguments":args,"sessionId":sid,"turnId":rid,"callId":ctx.call_id});
                let (session,run,label,call)=(sid.clone(),rid.clone(),name.clone(),ctx.call_id.clone());
                s.write(move |tx|store::event(tx,&session,Some(&run),"tool_started",json!({"name":label,"call_id":call}))).await?;
                let result=tokio::select!{
                    biased;
                    _=cancel.cancelled()=>bail!("Cancelled"),
                    r=s.connections.call(&owner,body)=>r,
                };
                let mut effects=vec![];
                let end=now();
                let blocked=result.as_ref().is_ok_and(|r|r["blocked"]==true);
                let mut tool_start=start;
                if let Some(g)=guard {
                    if let Ok(decision)=&result{
                        let elapsed=decision["guardMs"].as_i64().unwrap_or(0).clamp(0,(end-start).max(0));
                        tool_start=start+elapsed;
                        effects.push(json!({"phase":"tool","rule":g.name,"method":g.method,"target":name,"input":args,
                            "action":if blocked{"blocked"}else{"allowed"},"start":start,"end":tool_start,"output":decision["reason"]}));
                    }
                }
                if !blocked{
                    effects.push(json!({"tool":name,"input":args,"output":result.as_ref().ok().map(|r|&r["output"]),"start":tool_start,"end":end,"outcome":if result.is_ok(){"ok"}else{"error"}}));
                }
                let exit=result.as_ref().ok().and_then(|r|r["output"]["exit"].as_i64().or(r["output"]["exit_code"].as_i64()));
                let event=json!({"name":name,"call_id":ctx.call_id,"exit_code":exit,
                    "outcome":if blocked{"blocked"}else if result.is_err(){"callback_failed"}else if exit.is_some_and(|code|code!=0){"nonzero_exit"}else{"ok"}});
                s.write(move|tx|{
                    capabilities::record(tx,&rid,&effects)?;
                    store::event(tx,&sid,Some(&rid),"tool_finished",event)
                }).await?;
                let result=result?;
                if blocked{return Err(openworker_sdk::ToolFailure::new(result["reason"].as_str().unwrap_or("Blocked by application guardrail")).into());}
                // An image goes to the engine beside the output, never inside it:
                // the engine keeps it in memory for the model and stores nothing.
                let output=result["output"].clone();
                Ok(match (result["images"][0]["mime_type"].as_str(),result["images"][0]["base64"].as_str()) {
                    (Some(mime_type),Some(base64)) if result["images"].as_array().is_some_and(|i|i.len()==1) => ToolImageResult::new(output,mime_type,base64),
                    _ if result.get("images").is_some_and(|i|!i.is_null()) => bail!("Invalid tool image"),
                    _ => ToolImageResult::without_image(output),
                })
            }
        });
        tools.push(match lease {
            Some(lease) => tool.lease(lease),
            None => tool,
        });
    }
    if !tools.is_empty() {
        h.register_tools("app", tools).await?;
    }
    Ok(())
}
pub async fn evaluate(s: &Shared, d: &Definition, w: &engine::Work, reply: &str) -> Result<()> {
    if d.registration.checks.is_empty() {
        return Ok(());
    }
    let rid = w.rid.clone();
    let effects = s.db(move |c| capabilities::effects(c, &rid)).await?;
    let result=match owner_for(s,&d.name(),&w.rid).await{
        Ok(owner)=>s.connections.call(&owner,json!({"kind":"evaluate","sessionId":w.sid,"turnId":w.rid,"input":w.input,"reply":reply,"effects":effects})).await.ok(),
        Err(_)=>None,
    };
    let checks=d.registration.checks.iter().enumerate().map(|(i,name)|{
        let v=result.as_ref().map(|r|&r["scores"][i]).unwrap_or(&Value::Null);
        json!({"evaluation":name,"status":match v["pass"].as_bool(){Some(true)=>"pass",Some(false)=>"fail",None=>"unknown"},"reason":v["reason"].as_str().unwrap_or("")})
    }).collect::<Vec<_>>();
    let rid = w.rid.clone();
    s.write(move |tx| capabilities::record(tx, &rid, &checks))
        .await
}
