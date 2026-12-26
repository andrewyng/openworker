use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use std::convert::Infallible;

#[derive(Debug)]
struct Reject(StatusCode);
impl std::fmt::Display for Reject {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for Reject {}
fn check(ok: bool, code: StatusCode) -> Result<()> {
    if !ok {
        bail!(Reject(code))
    }
    Ok(())
}
fn valid(ok: bool) -> Result<()> {
    check(ok, StatusCode::BAD_REQUEST)
}
fn conflict(ok: bool) -> Result<()> {
    check(ok, StatusCode::CONFLICT)
}
fn status(e: anyhow::Error) -> StatusCode {
    if let Some(r) = e.downcast_ref::<Reject>() {
        return r.0;
    }
    if matches!(
        e.downcast_ref::<rusqlite::Error>(),
        Some(rusqlite::Error::QueryReturnedNoRows)
    ) {
        return StatusCode::NOT_FOUND;
    }
    eprintln!("Service persistence error: {e}");
    StatusCode::INTERNAL_SERVER_ERROR
}
type Reply = Result<Json<Value>, StatusCode>;
pub(super) fn header<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|v| v.to_str().ok()).unwrap_or_default()
}
async fn auth(State(s): State<Shared>, req: Request<Body>, next: Next) -> Response {
    let h = req.headers();
    #[cfg(not(feature = "combined-preview"))]
    let operator = false;
    #[cfg(feature = "combined-preview")]
    let operator = s.observe.operator(
        header(h, "authorization")
            .strip_prefix("Bearer ")
            .unwrap_or(""),
    );
    if header(h, "host") != s.observe.address()
        || (h.contains_key("origin")
            && (!operator || header(h, "origin") != format!("http://{}", s.observe.address())))
        || (!operator && header(h, "x-openworker-namespace") != "default")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !operator && header(h, "authorization").strip_prefix("Bearer ") != Some(s.token.as_str()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let identity = header(h, "x-openworker-service-id");
    if !(operator
        || identity == s.service
        || (identity.is_empty() && req.uri().path() == "/v1/capabilities"))
    {
        return StatusCode::CONFLICT.into_response();
    }
    let mut res = next.run(req).await;
    res.headers_mut()
        .insert("x-openworker-namespace", "default".parse().unwrap());
    res.headers_mut()
        .insert("x-openworker-service-id", s.service.parse().unwrap());
    res.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    res
}
async fn capabilities_v1(State(s): State<Shared>) -> Reply {
    #[cfg(not(feature = "combined-preview"))]
    let profile = json!({"features":{"standalone":true,"agentVariations":true,"sessionTags":true,"applicationCallbacks":true,"toolImages":true,"toolLeases":true,"toolApprovals":true,"questions":true,"workflow":true,"applicationServices":true}});
    #[cfg(feature = "combined-preview")]
    let profile = {
        let agent = s
            .db(|c| catalog::resolve(c, "support-assistant"))
            .await
            .map_err(status)?;
        json!({"agent":agent,"features":{"standalone":true,"agentVariations":true,"sessionTags":true,"attachments":false,"workspaceProviders":false}})
    };
    Ok(openworker_service_core::capabilities(
        &s.service, "default", profile,
    ))
}

pub fn routes(s: Shared) -> Router {
    let router = openworker_service_core::read_routes::<Shared, SqliteReads>()
        .layer(axum::Extension(SqliteReads(s.clone())))
        .route("/v1/capabilities", get(capabilities_v1))
        .route(
            "/v1/auth/me",
            get(|| async { Json(json!({"principal":"local-app"})) }),
        )
        .route("/v1/agents/:id/variations", get(variations))
        .merge(openworker_service_core::lifecycle(
            get(agent),
            post(create),
            post(send),
            post(close),
            post(control),
            get(events),
        ));
    #[cfg(feature = "combined-preview")]
    let router = router.route("/v1/catalog", post(save_configuration));
    #[cfg(not(feature = "combined-preview"))]
    let router = router
        .route("/v1/services/:name", get(service_info))
        .route("/v1/services/:name/call", post(service_call))
        .merge(callbacks::routes());
    router
        .layer(DefaultBodyLimit::max(160000))
        .route_layer(middleware::from_fn_with_state(s.clone(), auth))
        .with_state(s)
}

async fn agent(State(s): State<Shared>, Path(name): Path<String>) -> Reply {
    // Resume in both SDKs must be able to look up a historical pin.
    s.db(move |c| {
        let pin = catalog::resolve(c, &name)?;
        Ok(json!({"id":pin,"selector":if pin!=name{Some(name)}else{None},"environmentRequired":false}))
    })
    .await
    .map(Json)
    .map_err(status)
}

#[cfg(not(feature = "combined-preview"))]
async fn service_info(State(s): State<Shared>, Path(name): Path<String>) -> Reply {
    s.services
        .info(&name)
        .map(Json)
        .map_err(|_| StatusCode::NOT_FOUND)
}
#[cfg(not(feature = "combined-preview"))]
async fn service_call(
    State(s): State<Shared>,
    Path(name): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let method = body["method"].as_str().ok_or(StatusCode::BAD_REQUEST)?;
    let input = body.get("input").ok_or(StatusCode::BAD_REQUEST)?;
    let start = now();
    let result = s.services.call(&name, method, input).await;
    if s.observe.destination.is_some() {
        if let Ok(permit) = s.service_exports.clone().try_acquire_owned() {
            let method = openworker_sdk::services::HostServices::operation(method);
            let success = result.is_ok();
            let end = now().max(start);
            let project = s.observe.project.as_deref().unwrap_or("openworker-serve");
            let batch = json!({"resourceSpans":[{"resource":{"attributes":[engine::attr("service.name",project)]},
            "scopeSpans":[{"scope":{"name":"openworker.sdk"},"spans":[{
                "traceId":id(),"spanId":&id()[..16],"name":"application.service",
                "attributes":[engine::attr("openworker.project.id",project),
                              engine::attr("openworker.service.method",method),
                              engine::attr("openworker.outcome",if success {"ok"}else{"error"})],
                "startTimeUnixNano":format!("{start}000000"),"endTimeUnixNano":format!("{end}000000"),
                "status":{"code":if success {1}else{2}}
            }]}]}]});
            tokio::spawn(async move {
                let _permit = permit;
                let _ = s.observe.record(batch).await;
            });
        }
    }
    result.map(Json).map_err(|_| StatusCode::BAD_GATEWAY)
}

// Commit the response and the mutation together, even if the caller disconnects.
async fn mutate(
    s: Shared,
    h: HeaderMap,
    scope: String,
    body: Value,
    apply: impl FnOnce(&Transaction, &Server, Value, &str) -> Result<Value> + Send + 'static,
) -> Reply {
    let key = openworker_service_core::request_key(&h, openworker_service_core::KeyFormat::Segment)
        .map_err(|_| StatusCode::BAD_REQUEST)?
        .to_owned();
    let hash = digest(&body.to_string());
    let state = s.clone();
    s.write(move |tx| {
        if let Some((prev, reply)) = tx
            .query_row(
                "SELECT hash,reply FROM receipts WHERE scope=? AND key=?",
                params![scope, key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            conflict(prev == hash)?;
            return Ok(serde_json::from_str(&reply)?);
        }
        let result = apply(tx, &state, body, &key)?;
        tx.execute(
            "INSERT INTO receipts VALUES(?,?,?,?)",
            params![scope, key, hash, result.to_string()],
        )?;
        Ok(result)
    })
    .await
    .map(Json)
    .map_err(status)
}
fn fields(body: &Value, allowed: &[&str]) -> Result<()> {
    valid(
        body.as_object()
            .is_some_and(|m| m.keys().all(|k| allowed.contains(&k.as_str()))),
    )
}
async fn create(State(s): State<Shared>, h: HeaderMap, Json(body): Json<Value>) -> Reply {
    mutate(s, h, "create".into(), body, |tx, s, b, _| {
        #[cfg(feature = "combined-preview")]
        fields(&b, &["agent", "environmentId", "origin", "tag"])?;
        #[cfg(not(feature = "combined-preview"))]
        fields(&b, &["agent", "environmentId", "origin", "tag","memory"])?;
        let origin = b["origin"].as_str().unwrap_or("application");
        valid(matches!(origin, "sdk" | "application" | "playground"))?;
        valid(b["environmentId"].is_null() || b["environmentId"] == "local")?;
        let name = b["agent"].as_str().unwrap_or_default();
        let agent = catalog::resolve(tx, name)?;
        let spec: Definition = serde_json::from_str(&store::definition(tx, &agent)?)?;
        conflict(spec.endpoint == s.active.endpoint && capabilities::validate(&spec).is_ok())?;
        #[cfg(not(feature = "combined-preview"))]
        conflict(s.connections.online(&agent))?;
        let sid = id();
        tx.execute(
            "INSERT INTO sessions(sid,agent) VALUES(?,?)",
            params![sid, agent],
        )?;
        #[cfg(not(feature = "combined-preview"))]
        if let Some(value) = b.get("memory") {
            valid(spec.registration.workflow)?;
            let Ok(openworker_sdk::conversation::Choice::Builtin { auto_recall }) = serde_json::from_value(value.clone()) else {
                bail!(Reject(StatusCode::BAD_REQUEST));
            };
            valid(auto_recall.validate().is_ok())?;
            tx.execute("INSERT INTO session_recall VALUES(?,?)",params![sid,serde_json::to_string(&auto_recall)?])?;
        }
        if let Some(value) = b.get("tag") {
            let tag = value.as_str().unwrap_or_default();
            valid(
                !tag.is_empty()
                    && tag.len() <= 128
                    && tag.trim() == tag
                    && !tag.chars().any(char::is_control),
            )?;
            tx.execute("INSERT INTO session_tags VALUES(?,?)", params![sid, tag])?;
        }
        tx.execute("INSERT INTO origins VALUES(?,?)", params![sid, origin])?;
        store::event(tx, &sid, None, "session_created", json!({"agent":agent}))?;
        let mut reference = openworker_service_core::session_reference(
            &s.service, "default", &sid, &agent, "local",
        );
        reference["releaseId"] = json!(agent);
        Ok(reference)
    })
    .await
}
fn lookup(c: &Connection, sid: &str) -> Result<(String, bool)> {
    Ok(c.query_row(
        "SELECT agent,closed FROM sessions WHERE sid=?",
        [sid],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}
async fn close(
    State(s): State<Shared>,
    Path(sid): Path<String>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    mutate(s, h, format!("close:{sid}"), body, move |tx, _, b, _| {
        fields(&b, &[])?;
        let (_, closed) = lookup(tx, &sid)?;
        conflict(!store::active(tx, &sid)?)?;
        if !closed {
            tx.execute("UPDATE sessions SET closed=1 WHERE sid=?", [&sid])?;
            store::event(tx, &sid, None, "session_closed", json!({}))?;
        }
        Ok(json!({"closed":true,"sessionId":sid}))
    })
    .await
}
async fn send(
    State(s): State<Shared>,
    Path(sid): Path<String>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    mutate(s, h, format!("send:{sid}"), body, move |tx, s, b, _| {
        #[cfg(feature="combined-preview")]
        fields(&b, &["text"])?;
        #[cfg(not(feature="combined-preview"))]
        fields(&b, &["text","runAt","compactBefore"])?;
        let text = b["text"].as_str().unwrap_or_default();
        valid(openworker_service_core::valid_text(text))?;
        let (agent, closed) = lookup(tx, &sid)?;
        conflict(!closed && !store::active(tx, &sid)?)?;
        let spec: Definition = serde_json::from_str(&store::definition(tx, &agent)?)?;
        #[cfg(not(feature="combined-preview"))]
        conflict(s.connections.online(&agent))?;
        let (safe, hits) = capabilities::redact(&spec, text);
        let text = safe.as_str();
        let (rid, submission) = (id(), id());
        #[cfg(not(feature="combined-preview"))]
        if b.get("runAt").is_some() || b.get("compactBefore").is_some() {
            valid(spec.registration.workflow)?;
            valid(b.get("runAt").is_none_or(|v|v.as_i64().is_some_and(|n|n>=0 && n<=now()+86_400_000)))?;
            valid(b.get("compactBefore").is_none_or(Value::is_boolean))?;
        }
        capabilities::record(tx, &rid, &hits)?;
        let approval = (s.active.require_approval||spec.require_approval).then(|| store::approval(&sid, &rid, &agent, text));
        tx.execute("INSERT INTO runs(rid,sid,submission,request,status,approval,started,capture) VALUES(?,?,?,?,?,?,?,?)", params![rid, sid, submission, text, if approval.is_some() { "waiting" } else { "queued" }, approval.as_ref().map(Value::to_string), now(), s.observe.captures_content()])?;
        #[cfg(not(feature="combined-preview"))]
        {
            if spec.registration.workflow {
                let due=b["runAt"].as_i64().unwrap_or_default();
                let compact=b["compactBefore"].as_bool().unwrap_or_default();
                tx.execute("INSERT INTO run_options VALUES(?,?,?)",params![rid,due,compact])?;
                if due>now(){store::event(tx,&sid,Some(&rid),"turn_scheduled",json!({"runAt":due}))?;}
            }
            let key=s.connections.identity(&agent).map_err(|_|Reject(StatusCode::CONFLICT))?;
            let dest=s.observe.destination_key();
            tx.execute("INSERT INTO dispatch VALUES(?,?,?)",params![rid,key,dest])?;
            if dest.is_none(){tx.execute("UPDATE runs SET exported=1 WHERE rid=?",[&rid])?;}
        }
        store::event(tx, &sid, Some(&rid), "turn_started", json!({"submissionId":submission}))?;
        if let Some(a) = approval {
            store::event(tx, &sid, Some(&rid), "approval_requested", a)?;
        }
        Ok(openworker_service_core::submission(&sid,&rid,&submission))
    })
    .await
}
fn response_for<'a>(pending: &Value, action: &'a Value, now_ms: i64) -> Result<&'a Value> {
    conflict(pending["id"] == action["interaction_id"])?;
    let pins = [
        "bundle_digest",
        "schema_digest",
        "policy_digest",
        "resource_policy_digest",
    ];
    fields(&action["binding"], &pins)?;
    conflict(
        pins.iter()
            .all(|k| action["binding"][k].is_string() && action["binding"][k] == pending[k]),
    )?;
    if pending["native"] == true {
        conflict(pending["expiresAt"].as_i64().is_some_and(|t| t > now_ms))?;
    }
    let decision = &action["response"];
    if pending["kind"] == "question" {
        valid(
            decision
                .as_str()
                .is_some_and(openworker_service_core::valid_text),
        )?;
    } else {
        valid(decision == "once" || decision == "deny")?;
    }
    Ok(decision)
}

async fn control(
    State(s): State<Shared>,
    Path(sid): Path<String>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    let stop = (body["action"]["kind"] == "cancel").then(|| (s.clone(), sid.clone()));
    let reply = mutate(s, h, format!("control:{sid}"), body, move |tx, _server, b, key| {
        let command: openworker_service_core::Control<Value> = serde_json::from_value(b)
            .map_err(|_| Reject(StatusCode::BAD_REQUEST))?;
        let rid = command.run_id.as_str();
        let action = &command.action;
        let (phase, pending): (String, Option<String>) = tx.query_row("SELECT status,approval FROM runs WHERE sid=? AND rid=?", params![sid, rid], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let pending: Option<Value> = pending.as_deref().map(serde_json::from_str).transpose()?;
        match action["kind"].as_str() {
            #[cfg(not(feature="combined-preview"))]
            Some("steer")=>{
                fields(action,&["kind","text"])?;
                let text=action["text"].as_str().unwrap_or_default();
                valid(text.len()<=4000 && openworker_service_core::valid_text(text))?;
                conflict(phase=="running" || (phase=="waiting" && pending.as_ref().is_some_and(|a|a["native"]==true)))?;
                let (pin,_) = lookup(tx,&sid)?;
                let spec:Definition=serde_json::from_str(&store::definition(tx,&pin)?)?;
                valid(spec.registration.workflow)?;
                let (safe,hits)=capabilities::redact(&spec,text);
                capabilities::record(tx,rid,&hits)?;
                conflict(tx.query_row("SELECT count(*) FROM notices WHERE run=?",[rid],|r|r.get::<_,i64>(0))?<32)?;
                tx.execute("INSERT INTO notices VALUES(?,?,?)",params![rid,key,safe])?;
                store::event(tx,&sid,Some(rid),"steering_queued",json!({"noticeId":key}))?;
                return Ok(json!({"status":"queued","noticeId":key,"runId":rid}));
            }
            Some("cancel") => {
                fields(action, &["kind"])?;
                conflict(matches!(phase.as_str(), "waiting" | "queued" | "running"))?;
                if phase == "running" || (phase=="waiting" && pending.as_ref().is_some_and(|v|v["native"]==true)) {
                    tx.execute("UPDATE runs SET status='cancelling' WHERE rid=?", [rid])?;
                } else {
                    store::finish(tx, rid, "cancelled", None, None, None)?;
                }
            }
            Some("response") => {
                fields(action, &["kind", "interaction_id", "response", "binding"])?;
                conflict(phase == "waiting")?;
                let a = pending.context("Approval missing")?;
                let decision = response_for(&a,action,now())?;
                store::event(tx, &sid, Some(rid), "interaction_resolved", json!({"id":a["id"],"response":decision}))?;
                if a["native"]==true {
                    #[cfg(not(feature="combined-preview"))]
                    {
                        let (pin,_) = lookup(tx,&sid)?;
                        conflict(_server.connections.identity(&pin).ok().as_deref()==a["policy_digest"].as_str())?;
                    }
                    let mut answered=a;
                    answered["response"]=decision.clone();
                    tx.execute("UPDATE runs SET status='running',approval=? WHERE rid=?",params![answered.to_string(),rid])?;
                } else if decision == "once" {
                    tx.execute("UPDATE runs SET status='queued' WHERE rid=?", [rid])?;
                } else {
                    store::finish(tx, rid, "cancelled", None, Some("Request denied"), None)?;
                }
            }
            _ => bail!(Reject(StatusCode::BAD_REQUEST)),
        }
        Ok(json!({"status":"applied","command":{"session_id":sid,"turn_id":rid,"request_id":key,"actor":"local-app","action":action},"reason":null}))
    })
    .await;
    // A stop the server accepted ends the session's access right away, also for
    // a run that was still queued or waiting and so has no engine to say it.
    #[cfg(not(feature = "combined-preview"))]
    if let (Ok(_), Some((s, sid))) = (&reply, stop) {
        tokio::spawn(async move { crate::callbacks::stopped(&s, &sid).await });
    }
    reply
}
async fn events(
    State(s): State<Shared>,
    Path(sid): Path<String>,
    h: HeaderMap,
) -> Result<Response, StatusCode> {
    let mut after = match h.get("last-event-id") {
        Some(_) => header(&h, "last-event-id")
            .parse::<i64>()
            .map_err(|_| StatusCode::BAD_REQUEST)?,
        None => 0,
    };
    let session = sid.clone();
    s.db(move |c| {
        lookup(c, &session)?;
        valid(after >= 0 && after <= store::cursor(c, &session)?)
    })
    .await
    .map_err(status)?;
    let mut signal = s.updates.subscribe();
    let stream = async_stream::stream! {
        loop {
            let session=sid.clone();
            let data=s.db(move|c|{
                let mut stmt=c.prepare("SELECT cursor,rid,kind,data FROM events WHERE sid=? AND cursor>? ORDER BY cursor LIMIT 32")?;
                let mut rows=stmt.query(params![session,after])?;
                let mut page=vec![];
                while let Some(r)=rows.next()?{
                    let cursor:i64=r.get(0)?;
                    let data:Value=serde_json::from_str(&r.get::<_,String>(3)?)?;
                    let msg=json!({"session_id":session,"turn_id":r.get::<_,Option<String>>(1)?,"type":r.get::<_,String>(2)?,"data":data,"event_id":cursor});
                    page.push((cursor,msg.to_string()));
                }
                Ok(page)
            }).await;
            let Ok(page)=data else{break};
            if page.is_empty(){if tokio::time::timeout(Duration::from_secs(15),signal.changed()).await.is_err(){break;}continue}
            for (cursor,value) in page{
                after=cursor;
                yield Ok::<_,Infallible>(Event::default().event("progress").id(cursor.to_string()).data(value));
            }
        }
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(5)))
        .into_response())
}

async fn variations(State(s): State<Shared>, Path(family): Path<String>) -> Reply {
    s.db(move |c| {
        let active = catalog::resolve(c, &family)?;
        let items = catalog::versions(c, &catalog::service_name(&family))?
            .into_iter()
            .map(|(name, pin)| json!({"name":name,"pin":pin}))
            .collect::<Vec<_>>();
        Ok(json!({"active":active,"variations":items}))
    })
    .await
    .map(Json)
    .map_err(status)
}

#[cfg(feature = "combined-preview")]
async fn save_configuration(
    State(s): State<Shared>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    if !s.observe.operator(
        header(&h, "authorization")
            .strip_prefix("Bearer ")
            .unwrap_or(""),
    ) {
        return Err(StatusCode::FORBIDDEN);
    }
    mutate(s, h, "catalog".into(), body, |tx, s, b, _| {
        let cmd: catalog::Change =
            serde_json::from_value(b).map_err(|_| Reject(StatusCode::BAD_REQUEST))?;
        let catalog::Change::Save {
            ref family,
            ref variation,
            ..
        } = cmd
        else {
            bail!(Reject(StatusCode::BAD_REQUEST))
        };
        let (family, variation) = (family.clone(), variation.clone());
        catalog::apply(tx, s, cmd).map_err(|_| Reject(StatusCode::CONFLICT))?;
        let pin: String = tx.query_row(
            "SELECT pin FROM variants WHERE family=? AND label=?",
            params![family, variation],
            |r| r.get(0),
        )?;
        Ok(json!({"pin":pin,"name":variation}))
    })
    .await
}

#[derive(Clone)]
struct SqliteReads(Shared);
impl openworker_service_core::Repository for SqliteReads {
    type Error = StatusCode;
    async fn read(
        &self,
        sid: String,
        query: openworker_service_core::Read,
    ) -> Result<Value, StatusCode> {
        use openworker_service_core::Read;
        self.0.db(move |c| {
            let tx = c.unchecked_transaction()?;
            match query {
                Read::Session => {
                    let (agent,closed) = lookup(&tx,&sid)?;
                    Ok(json!({"session":{"id":sid,"closed":closed,"environment":{"environment_id":"local"}},
                        "service":{"releaseId":agent},"cursor":store::cursor(&tx,&sid)?}))
                }
                Read::Receipt(key) => {
                    let reply:String = tx.query_row("SELECT reply FROM receipts WHERE scope=? AND key=?",
                        params![format!("control:{sid}"),key], |r|r.get(0))?;
                    Ok(serde_json::from_str(&reply)?)
                }
                Read::Turn(sub) => turn_snapshot(&tx,&sid,&sub),
            }
        }).await.map_err(status)
    }
}

// Read state and cursor from one snapshot so clients never skip a terminal event.
fn turn_snapshot(tx: &Transaction, sid: &str, sub: &str) -> Result<Value> {
    let (rid, phase, answer, failure, approval): (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = tx.query_row(
        "SELECT rid,status,answer,failure,approval FROM runs WHERE sid=? AND submission=?",
        params![sid, sub],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    let mut interruptions: Vec<Value> = vec![];
    let state = match phase.as_str() {
        "waiting" => {
            interruptions.push(serde_json::from_str(
                &approval.context("Approval missing")?,
            )?);
            "interrupted"
        }
        "queued" | "cancelling" => "running",
        v => v,
    };
    Ok(
        json!({"sessionId":sid,"runId":rid,"submissionId":sub,"status":state,
        "finalOutput":answer,"failure":failure,"interruptions":interruptions,
        "cursor":store::cursor(tx,sid)?,"effects":capabilities::effects(tx,&rid)?}),
    )
}

#[test]
fn native_decision_requires_current_binding_and_valid_deadline() {
    let mut pending = store::approval("s", "r", "agent", "prompt");
    let mut action = json!({"interaction_id":pending["id"],"response":"once","binding":{}});
    for key in [
        "bundle_digest",
        "schema_digest",
        "policy_digest",
        "resource_policy_digest",
    ] {
        action["binding"][key] = pending[key].clone();
    }
    pending["native"] = json!(true);
    assert!(response_for(&pending, &action, 1).is_err());
    pending["expiresAt"] = json!(10);
    assert!(response_for(&pending, &action, 9).is_ok());
    assert!(response_for(&pending, &action, 10).is_err());
    action["response"] = json!("session");
    assert!(response_for(&pending, &action, 9).is_err());
    action["response"] = json!("once");
    action["binding"]["resource_policy_digest"] = json!("stale");
    assert!(response_for(&pending, &action, 9).is_err());
}
