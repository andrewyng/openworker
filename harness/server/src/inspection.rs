// The viewer can read local evidence. It has no access to the app or callback API.
use super::*;
use api::header;
use axum::{extract::Query, response::Html};
use std::collections::BTreeMap;
type Reply = Result<Json<Value>, StatusCode>;

pub fn routes(s: Shared) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/assets/:path", get(asset))
        .route("/api/serve", get(summary))
        .route("/api/session", get(session))
        .route_layer(middleware::from_fn_with_state(s.clone(), gate))
        .with_state(s)
}

pub fn combined_routes(s: Shared) -> Router {
    Router::new()
        .route("/api/serve", get(summary))
        .route("/api/serve/session", get(session))
        .route(
            "/registration.js",
            get(|| async {
                (
                    [("content-type", "text/javascript")],
                    include_str!("../ui/serve.js"),
                )
            }),
        )
        .route(
            "/runtime.js",
            get(|| async {
                (
                    [("content-type", "text/javascript")],
                    include_str!("../ui/runtime.js"),
                )
            }),
        )
        .route(
            "/runtime.css",
            get(|| async {
                (
                    [("content-type", "text/css")],
                    concat!(
                        ".runtimePane {",
                        include_str!("../ui/serve.css"),
                        "}",
                        include_str!("../ui/runtime.css")
                    ),
                )
            }),
        )
        .route_layer(middleware::from_fn_with_state(s.clone(), gate))
        .with_state(s)
}

async fn gate(State(s): State<Shared>, req: Request<Body>, next: Next) -> Response {
    let h = req.headers();
    if header(h, "host") != s.observe.ui
        || (h.contains_key("origin") && header(h, "origin") != format!("http://{}", s.observe.ui))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.uri().path().starts_with("/api/")
        && header(h, "authorization").strip_prefix("Bearer ") != Some(s.observe.viewer.as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let mut res = next.run(req).await;
    for (key,value) in [
        ("content-security-policy","default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'"),
        ("cache-control","no-store"),("referrer-policy","no-referrer"),("x-content-type-options","nosniff")
    ] {res.headers_mut().insert(key,value.parse().unwrap());}
    res
}

async fn index() -> Html<String> {
    Html(include_str!("../../observe/ui/index.html")
        .replace("OpenWorker Observe</title>","OpenWorker Serve</title>")
        .replace("</head>",r#"<link rel="stylesheet" href="/assets/perspectives.css"><link rel="stylesheet" href="/assets/testing.css"><link rel="stylesheet" href="/assets/serve.css"></head>"#)
        .replace("<body>",r#"<body class="testing">"#)
        .replace(r#"src="/assets/app.js""#,r#"src="/assets/app.js" data-serve"#)
        .replace("/assets/quality.js","/assets/serve.js"))
}
async fn asset(Path(name): Path<String>) -> Response {
    match name.as_str() {
        "serve.js" => (
            [("content-type", "text/javascript")],
            include_str!("../ui/serve.js"),
        )
            .into_response(),
        "serve.css" => (
            [("content-type", "text/css")],
            include_str!("../ui/serve.css"),
        )
            .into_response(),
        "app.js" | "ui.css" | "perspectives.css" | "testing.css" | "Inter-OFL.txt" => {
            openworker_observe::asset(Path(name)).await
        }
        _ if name.ends_with(".woff2") => openworker_observe::asset(Path(name)).await,
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct Window {
    hours: u32,
}
async fn summary(State(s): State<Shared>, Query(w): Query<Window>) -> Reply {
    if !matches!(w.hours, 1 | 24 | 168) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let snapshot = s.clone();
    s.db(move |c| recent(c, &snapshot, w.hours))
        .await
        .map_err(internal)
}
fn recent(c: &Connection, snapshot: &Server, hours: u32) -> Result<Json<Value>> {
    let t = now();
    let since = t - i64::from(hours) * 3600000;
    let mut agents = BTreeMap::new();
    let mut stmt=c.prepare("SELECT definition, seen FROM variants JOIN revisions ON name=pin JOIN last_seen USING(pin) WHERE seen>=? ORDER BY seen DESC")?;
    let mut rows = stmt.query([since])?;
    while let Some(row) = rows.next()? {
        let d: Definition = serde_json::from_str(&row.get::<_, String>(0)?)?;
        let age = (t - row.get::<_, i64>(1)?).max(0) / 60000;
        let a = agents.entry(d.family.clone()).or_insert_with(
            || json!({"name":d.registration.title,"id":d.family,"seen":age,"variants":[]}),
        );
        a["variants"].as_array_mut().unwrap().push(json!({"name":d.variation,"pin":d.name(),"seen":age,
            "model":d.model,"requireApproval":d.require_approval,"prompt":d.instructions,"tools":d.registration.tools,"checks":d.registration.checks,"online":snapshot.connections.online(&d.name())}));
    }
    // Aggregate in SQLite. Never send tool arguments, replies or callback secrets to the listing.
    let mut stmt=c.prepare("WITH recent AS (
          SELECT sid FROM runs WHERE started>=?1 GROUP BY sid ORDER BY max(started) DESC LIMIT 1001
        ) SELECT sid, agent, started, ended, status,
          CASE WHEN ?2 AND capture THEN substr(request,1,220) END,
          (SELECT count(*) FROM effects WHERE run=rid AND json_extract(body,'$.action')='blocked'),
          (SELECT count(*) FROM effects WHERE run=rid AND json_extract(body,'$.status')='fail'),
          EXISTS(SELECT 1 FROM effects WHERE run=rid AND json_extract(body,'$.status') IN ('pass','fail'))
          FROM recent JOIN sessions USING(sid) JOIN runs USING(sid) ORDER BY sid, runs.rowid")?;
    let mut rows = stmt.query(params![since, snapshot.observe.capture])?;
    let mut sessions = Vec::<Value>::new();
    let mut definitions = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let id = row.get::<_, String>(0)?;
        if sessions.last().is_none_or(|v| v["id"] != id) {
            let pin = row.get::<_, String>(1)?;
            if !definitions.contains_key(&pin) {
                definitions.insert(
                    pin.clone(),
                    serde_json::from_str::<Definition>(&store::definition(c, &pin)?)?,
                );
            }
            let d = &definitions[&pin];
            sessions.push(json!({"id":id,"pin":pin,"agent":d.family,"title":d.registration.title,"variation":d.variation,"model":d.model,
                    "text":row.get::<_,Option<String>>(5)?,"turns":[],"hits":0,"failures":0,"evaluated":false}));
        }
        let session = sessions.last_mut().unwrap();
        let start = row.get::<_, i64>(2)?;
        let end = row.get::<_, Option<i64>>(3)?;
        let status = row.get::<_, String>(4)?;
        session["state"] = json!(match status.as_str() {
            "completed" => "Completed",
            "failed" => "Failed",
            "cancelled" => "Cancelled",
            _ => "Active",
        });
        session["last"] = json!(start);
        session["age"] = json!((t - start).max(0) / 60000);
        session["turns"].as_array_mut().unwrap().push(json!(end
            .filter(|_| status == "completed" && start >= since)
            .map(|v| (v - start).max(0))));
        if start >= since {
            for (i, k) in [(6, "hits"), (7, "failures")] {
                session[k] = json!(session[k].as_i64().unwrap_or_default() + row.get::<_, i64>(i)?);
            }
            session["evaluated"] = json!(session["evaluated"] == true || row.get::<_, bool>(8)?);
        }
    }
    sessions.sort_by_key(|v| std::cmp::Reverse(v["last"].as_i64()));
    let truncated = sessions.len() > 1000;
    sessions.truncate(1000);
    Ok(Json(
        json!({"runtimeUrl":format!("http://{}",snapshot.observe.address()),"agents":agents.into_values().collect::<Vec<_>>(),"sessions":sessions,"truncated":truncated,"capture":snapshot.observe.capture,"export":snapshot.observe.destination.is_some()}),
    ))
}
fn internal(e: anyhow::Error) -> StatusCode {
    eprintln!("Cannot read Serve records: {e}");
    StatusCode::INTERNAL_SERVER_ERROR
}
#[derive(Deserialize)]
struct Lookup {
    sid: String,
}
async fn session(State(s): State<Shared>, Query(q): Query<Lookup>) -> Reply {
    let capture = s.observe.capture;
    let data = s
        .db(move |c| read_session(c, &q.sid, capture))
        .await
        .map_err(internal)?;
    data.map(Json).ok_or(StatusCode::NOT_FOUND)
}

fn read_session(c: &Connection, sid: &str, capture: bool) -> Result<Option<Value>> {
    let mut stmt=c.prepare("SELECT rid,started,ended,status,capture,request,answer,steps,usage,definition FROM runs JOIN sessions USING(sid) JOIN revisions ON agent=name LEFT JOIN timelines ON rid=run WHERE sid=? ORDER BY runs.rowid")?;
    let mut rows = stmt.query([sid])?;
    let (mut steps, mut evidence, mut scores) = (vec![], vec![], vec![]);
    let mut meta = Value::Null;
    while let Some(row) = rows.next()? {
        let rid = row.get::<_, String>(0)?;
        let start = row.get::<_, i64>(1)?;
        let end = row.get::<_, Option<i64>>(2)?.unwrap_or_else(now);
        let status = row.get::<_, String>(3)?;
        let d: Definition = serde_json::from_str(&row.get::<_, String>(9)?)?;
        meta = json!({"title":d.registration.title,"agent":d.family,"variation":d.variation,"pin":d.name(),"model":d.model,"last":start,"status":status});
        let show = capture && row.get::<_, bool>(4)?;
        let root = digest(&rid)[..16].to_owned();
        let mut turn = json!({"turn_hash":rid,"trace_id":rid,"span_id":root,"operation":"observe.turn","outcome":status,"started_ms":start,"ended_ms":end});
        if show {
            turn["input"] = json!(row.get::<_, String>(5)?);
            turn["output"] = json!(row.get::<_, Option<String>>(6)?);
            evidence
                .push(json!({"turn":rid,"input":turn["input"],"output":turn["output"],"steps":[]}));
        }
        let mut children = vec![];
        if let Some(raw) = row.get::<_, Option<String>>(7)? {
            for entry in serde_json::from_str::<Vec<Value>>(&raw)? {
                let v = &entry["step"];
                if v["operation"] == "model.attempt" {
                    children.push(json!({"operation":v["operation"],"model":v["model"],"outcome":v["outcome"],"span_id":v["span_id"],
                      "started_ms":v["started_ms"],"ended_ms":v["ended_ms"],"usage":v["usage"],"attempt":v["attempt"]}));
                }
            }
        }
        if children.is_empty() {
            if let Some(raw) = row.get::<_, Option<String>>(8)? {
                turn["usage"] = serde_json::from_str(&raw)?;
            }
        }
        let effects = capabilities::effects(c, &rid)?;
        let mut guards = d.registration.guard_evidence(&effects);
        let mut decisions = guards["decisions"].take();
        guards["decisions"] = json!([]);
        turn["guardrails"] = guards;
        for (i, item) in effects.into_iter().enumerate() {
            if let Some(name) = item.get("evaluation") {
                scores.push(json!({"turn":rid,"span":root,"name":name,"status":item["status"],"reason":if show{&item["reason"]}else{&Value::Null}}));
                continue;
            }
            let mut step = json!({"span_id":&digest(&format!("{rid}:{i}"))[..16],"started_ms":item["start"],"ended_ms":item["end"]});
            if let Some(tool) = item.get("tool") {
                step["operation"] = json!("tool.execute");
                step["tool"] = tool.clone();
                step["outcome"] = item["outcome"].clone();
                if show {
                    step["input"] = item["input"].clone();
                    step["output"] = item["output"].clone();
                }
            } else {
                step["operation"] = json!(format!(
                    "guardrail · {}",
                    item["rule"].as_str().unwrap_or_default()
                ));
                if let Some(list) = decisions.as_array_mut() {
                    if let Some(index) = list.iter().position(|x| x["tool"] == item["target"]) {
                        step["guardrails"] =
                            json!({"configured":[],"decisions":[list.remove(index)]});
                    }
                }
                step["enforcement"] = item["action"].clone();
                step["outcome"] = item["action"].clone();
                step["target"] = item["target"].clone();
                step["method"] = item["method"].clone();
                if show {
                    step["input"] = json!({"tool":item["target"],"arguments":item["input"]});
                    step["output"] = json!({"rule":item["rule"],"method":item["method"],"decision":item["action"],"reason":item["output"]});
                }
            }
            children.push(step);
        }
        steps.push(turn);
        children.sort_by_key(|s| s["started_ms"].as_i64());
        for mut step in children {
            step["turn_hash"] = json!(rid);
            step["trace_id"] = json!(rid);
            step["parent_span_id"] = json!(root);
            steps.push(step);
        }
    }
    Ok((!steps.is_empty()).then(
        || json!({"meta":meta,"steps":steps,"evidence":evidence,"scores":scores,"online":[]}),
    ))
}
