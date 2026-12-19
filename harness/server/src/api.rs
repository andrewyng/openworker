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
pub fn routes(s: Shared) -> Router {
    let router = Router::new()
        .route(
            "/v1/capabilities",
            get(|State(s): State<Shared>| async move {
                #[cfg(not(feature="combined-preview"))]
                return Ok::<_, StatusCode>(Json(json!({"apiVersion":"1","serviceId":s.service,"namespace":"default","features":{"sessions":true,"events":"sse","controls":true,"standalone":true,"agentVariations":true,"sessionTags":true,"applicationCallbacks":true},"limits":{"textBytes":32000,"idempotencyKeyBytes":100}})));
                #[cfg(feature="combined-preview")]
                {
                let agent = s.db(|c| catalog::resolve(c, "support-assistant")).await.map_err(status)?;
                Ok::<_, StatusCode>(Json(
                    json!({"apiVersion":"1","serviceId":s.service,"namespace":"default","agent":agent,"features":{"sessions":true,"events":"sse","controls":true,"standalone":true,"agentVariations":true,"sessionTags":true,"attachments":false,"workspaceProviders":false},"limits":{"textBytes":32000,"idempotencyKeyBytes":100}}),
                ))
                }
            }),
        )
        .route("/v1/auth/me", get(|| async { Json(json!({"principal":"local-app"})) }))
        .route("/v1/agents/:agent", get(agent))
        .route("/v1/agents/:agent/variations", get(variations))
        .route("/v1/sessions", post(create))
        .route("/v1/sessions/:sid", get(snapshot))
        .route("/v1/sessions/:sid/close", post(close))
        .route("/v1/sessions/:sid/turns", post(send))
        .route("/v1/sessions/:sid/turns/:submission", get(result))
        .route("/v1/sessions/:sid/events", get(events))
        .route("/v1/sessions/:sid/controls", post(control))
        .route("/v1/sessions/:sid/controls/:key", get(receipt))
        ;
    #[cfg(feature = "combined-preview")]
    let router = router.route("/v1/catalog", post(save_configuration));
    #[cfg(not(feature = "combined-preview"))]
    let router = router.merge(callbacks::routes());
    router
        .layer(DefaultBodyLimit::max(160000))
        .layer(middleware::from_fn_with_state(s.clone(), auth))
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

// Commit the response and the mutation together, even if the caller disconnects.
async fn mutate(
    s: Shared,
    h: HeaderMap,
    scope: String,
    body: Value,
    apply: impl FnOnce(&Transaction, &Server, Value, &str) -> Result<Value> + Send + 'static,
) -> Reply {
    let key = header(&h, "idempotency-key").to_string();
    if key.is_empty()
        || key.len() > 100
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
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
        fields(&b, &["agent", "environmentId", "origin", "tag"])?;
        let origin = b["origin"].as_str().unwrap_or("application");
        valid(matches!(origin, "sdk" | "application" | "playground"))?;
        valid(b["environmentId"].is_null() || b["environmentId"] == "local")?;
        let name = b["agent"].as_str().unwrap_or_default();
        let agent = catalog::resolve(tx, name)?;
        let spec: Definition = serde_json::from_str(&store::definition(tx, &agent)?)?;
        conflict(spec.endpoint == s.active.endpoint && capabilities::validate(&spec).is_ok())?;
        #[cfg(not(feature="combined-preview"))]
        conflict(s.connections.online(&agent))?;
        let sid = id();
        tx.execute("INSERT INTO sessions(sid,agent) VALUES(?,?)", params![sid, agent])?;
        if let Some(value) = b.get("tag") {
            let tag=value.as_str().unwrap_or_default();
            valid(!tag.is_empty()&&tag.len()<=128&&tag.trim()==tag&&!tag.chars().any(char::is_control))?;
            tx.execute("INSERT INTO session_tags VALUES(?,?)",params![sid,tag])?;
        }
        tx.execute("INSERT INTO origins VALUES(?,?)", params![sid, origin])?;
        store::event(tx, &sid, None, "session_created", json!({"agent":agent}))?;
        Ok(json!({"serviceId":s.service,"namespace":"default","sessionId":sid,"agent":agent,"releaseId":agent,"environmentId":"local"}))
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
async fn snapshot(State(s): State<Shared>, Path(sid): Path<String>) -> Reply {
    s.db(move |c| {
        let (agent, closed) = lookup(c, &sid)?;
        Ok(json!({"session":{"id":sid,"closed":closed,"environment":{"environment_id":"local"}},"service":{"releaseId":agent},"cursor":store::cursor(c,&sid)?}))
    })
    .await
    .map(Json)
    .map_err(status)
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
        fields(&b, &["text"])?;
        let text = b["text"].as_str().unwrap_or_default();
        valid(!text.trim().is_empty() && text.len() <= 32000)?;
        let (agent, closed) = lookup(tx, &sid)?;
        conflict(!closed && !store::active(tx, &sid)?)?;
        let spec: Definition = serde_json::from_str(&store::definition(tx, &agent)?)?;
        #[cfg(not(feature="combined-preview"))]
        conflict(s.connections.online(&agent))?;
        let (safe, hits) = capabilities::redact(&spec, text);
        let text = safe.as_str();
        let (rid, submission) = (id(), id());
        capabilities::record(tx, &rid, &hits)?;
        let approval = (s.active.require_approval||spec.require_approval).then(|| store::approval(&sid, &rid, &agent, text));
        tx.execute("INSERT INTO runs(rid,sid,submission,request,status,approval,started,capture) VALUES(?,?,?,?,?,?,?,?)", params![rid, sid, submission, text, if approval.is_some() { "waiting" } else { "queued" }, approval.as_ref().map(Value::to_string), now(), s.observe.captures_content()])?;
        #[cfg(not(feature="combined-preview"))]
        {
            let key=s.connections.identity(&agent).map_err(|_|Reject(StatusCode::CONFLICT))?;
            let dest=s.observe.destination.as_ref().map(|(url,_)|digest(url.as_str()));
            tx.execute("INSERT INTO dispatch VALUES(?,?,?)",params![rid,key,dest])?;
            if dest.is_none(){tx.execute("UPDATE runs SET exported=1 WHERE rid=?",[&rid])?;}
        }
        store::event(tx, &sid, Some(&rid), "turn_started", json!({"submissionId":submission}))?;
        if let Some(a) = approval {
            store::event(tx, &sid, Some(&rid), "approval_requested", a)?;
        }
        Ok(json!({"sessionId":sid,"runId":rid,"submissionId":submission}))
    })
    .await
}
async fn result(State(s): State<Shared>, Path((sid, sub)): Path<(String, String)>) -> Reply {
    s.db(move |c| {
        // Read state and cursor from one snapshot so clients never skip a terminal event.
        let tx = c.unchecked_transaction()?;
        let (rid, phase, answer, failure, approval): (String, String, Option<String>, Option<String>, Option<String>) = tx.query_row("SELECT rid,status,answer,failure,approval FROM runs WHERE sid=? AND submission=?", params![sid, sub], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
        let mut interruptions: Vec<Value> = vec![];
        let state = match phase.as_str() {
            "waiting" => {
                interruptions.push(serde_json::from_str(&approval.context("Approval missing")?)?);
                "interrupted"
            }
            "queued" | "cancelling" => "running",
            v => v,
        };
        Ok(json!({"sessionId":sid,"runId":rid,"submissionId":sub,"status":state,"finalOutput":answer,"failure":failure,"interruptions":interruptions,"cursor":store::cursor(&tx,&sid)?,"effects":capabilities::effects(&tx,&rid)?}))
    })
    .await
    .map(Json)
    .map_err(status)
}
async fn control(
    State(s): State<Shared>,
    Path(sid): Path<String>,
    h: HeaderMap,
    Json(body): Json<Value>,
) -> Reply {
    mutate(s, h, format!("control:{sid}"), body, move |tx, _, b, key| {
        fields(&b, &["runId", "action"])?;
        let rid = b["runId"].as_str().unwrap_or_default();
        let action = &b["action"];
        let (phase, pending): (String, Option<String>) = tx.query_row("SELECT status,approval FROM runs WHERE sid=? AND rid=?", params![sid, rid], |r| Ok((r.get(0)?, r.get(1)?)))?;
        match action["kind"].as_str() {
            Some("cancel") => {
                fields(action, &["kind"])?;
                conflict(matches!(phase.as_str(), "waiting" | "queued" | "running"))?;
                if phase == "running" {
                    tx.execute("UPDATE runs SET status='cancelling' WHERE rid=?", [rid])?;
                } else {
                    store::finish(tx, rid, "cancelled", None, None, None)?;
                }
            }
            Some("response") => {
                fields(action, &["kind", "interaction_id", "response", "binding"])?;
                conflict(phase == "waiting")?;
                let a: Value = serde_json::from_str(&pending.context("Approval missing")?)?;
                conflict(a["id"] == action["interaction_id"])?;
                let pins = ["bundle_digest", "schema_digest", "policy_digest", "resource_policy_digest"];
                fields(&action["binding"], &pins)?;
                conflict(pins.iter().all(|k| action["binding"][k] == a[k]))?;
                let decision = &action["response"];
                valid(decision == "once" || decision == "deny")?;
                store::event(tx, &sid, Some(rid), "interaction_resolved", json!({"id":a["id"],"response":decision}))?;
                if decision == "once" {
                    tx.execute("UPDATE runs SET status='queued' WHERE rid=?", [rid])?;
                } else {
                    store::finish(tx, rid, "cancelled", None, Some("Request denied"), None)?;
                }
            }
            _ => bail!(Reject(StatusCode::BAD_REQUEST)),
        }
        Ok(json!({"status":"applied","command":{"session_id":sid,"turn_id":rid,"request_id":key,"actor":"local-app","action":action},"reason":null}))
    })
    .await
}
async fn receipt(State(s): State<Shared>, Path((sid, key)): Path<(String, String)>) -> Reply {
    s.db(move |c| {
        let reply: String = c.query_row(
            "SELECT reply FROM receipts WHERE scope=? AND key=?",
            params![format!("control:{sid}"), key],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&reply)?)
    })
    .await
    .map(Json)
    .map_err(status)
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
