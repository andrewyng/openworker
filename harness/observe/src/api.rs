use super::*;
use axum::extract::Query;
use db::{array, required, text};
#[derive(Deserialize, Default)]
pub struct Filter {
    #[serde(default)]
    app: String,
    #[serde(default)]
    sid: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    offset: usize,
    days: Option<i64>,
    #[serde(default)]
    dataset: String,
    #[serde(default)]
    rev: i64,
    #[serde(default)]
    review: String,
    #[serde(default)]
    queue: String,
    #[serde(default)]
    compact: bool,
    #[serde(default)]
    run_offset: usize,
}
fn check(app: &App, f: &Filter) -> Result<()> {
    ensure!(
        app.deployment.as_ref().is_none_or(|v| v == &f.app),
        "Deployment unavailable"
    );
    Ok(())
}
pub fn sdk_channel(app: App) {
    std::thread::spawn(move || {
        use std::io::{BufRead, Read};
        let mut input = std::io::stdin().lock();
        loop {
            let mut line = String::new();
            match input.by_ref().take(262145).read_line(&mut line) {
                Ok(0) | Err(_) => std::process::exit(0),
                Ok(_) if line.len() > 262144 => std::process::exit(1),
                _ => {}
            }
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let mut items = app.evidence.lock().unwrap();
                if items.len() >= 100 {
                    items.pop_front();
                }
                items.push_back(v);
            }
        }
    });
}
pub async fn sessions(State(app): State<App>, Query(f): Query<Filter>) -> Reply {
    Ok(Json(app.query(move |c, a| sessions_data(c, a, f)).await?))
}
fn sessions_data(c: &mut Connection, a: &App, f: Filter) -> Result<Value> {
    if !f.app.is_empty() {
        check(a, &f)?;
    }
    let services = if let Some(name) = &a.deployment {
        vec![json!(name)]
    } else {
        array(
            c,
            if a.builtin {
                "SELECT DISTINCT json_quote(deployment) FROM ow_observation_steps ORDER BY deployment"
            } else {
                "SELECT json_quote(app) FROM (SELECT app FROM spans UNION SELECT app FROM docs) ORDER BY app"
            },
            [],
        )?
    };
    let name = if f.app.is_empty() {
        services.first().map(text).unwrap_or_default()
    } else {
        f.app.clone()
    };
    let source = if a.builtin {
        "SELECT COALESCE(session_hash,json_extract(data,'$.trace_id')) sid,ended_ms end,data FROM ow_observation_steps WHERE deployment=?1 AND session_hash IS NOT NULL"
    } else {
        "SELECT sid,end,data FROM spans WHERE app=?1"
    };
    let inline = if a.builtin {
        if c.prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ow_observation_evaluations'",
        )?
        .exists([])?
        {
            "(SELECT count(*) FROM ow_observation_evaluations e WHERE e.deployment=?1 AND e.session_hash=records.sid)"
        } else {
            "0"
        }
    } else {
        "count(json_extract(data,'$.attributes.\"observe.eval.passed\"'))"
    };
    let sql=format!("WITH records AS ({source})
 SELECT json_object('id',sid,'start',min(json_extract(data,'$.started_ms')),'end',max(end),'spans',count(*),
 'model',max(json_extract(data,'$.model')),'release',max(json_extract(data,'$.release')),'tag',max(json_extract(data,'$.tag')),
 'turns',count(distinct coalesce(json_extract(data,'$.turn_hash'),json_extract(data,'$.trace_id'))),
 'tokens',sum(CAST(json_extract(data,'$.usage.input') AS REAL))+sum(CAST(json_extract(data,'$.usage.output') AS REAL)),
 'scores',{inline},'guards',sum(json_extract(data,'$.outcome') IN ('blocked','denied','rejected') OR json_extract(data,'$.operation') LIKE '%guardrail%' OR json_extract(data,'$.operation') LIKE '%approval%' OR json_extract(data,'$.enforcement') IS NOT NULL),
 'errors',sum(json_extract(data,'$.outcome') IN ('error','failed','blocked','denied')),
 'agent',max(json_extract(data,'$.attributes.\"gen_ai.agent.name\"')))
 FROM records GROUP BY sid HAVING instr(lower(sid),lower(?2)) OR max(instr(lower(json_extract(data,'$.model')),lower(?2))) OR max(instr(lower(json_extract(data,'$.tag')),lower(?2))) OR max(instr(lower(json_extract(data,'$.release')),lower(?2))) ORDER BY max(end) DESC,sid LIMIT 101 OFFSET ?3");
    let rows = array(c, &sql, params![name, f.q, f.offset])?;
    Ok(
        json!({"services":services,"service":name,"builtin":a.builtin,"capture":a.capture,"sessions":rows,
 "judge":a.judge.as_ref().map(|_|&a.model),"versions":if !a.builtin&&setting("OW_OBSERVE_EXECUTOR_URL").is_some(){a.executors.clone()}else{vec![]}}),
    )
}
pub async fn session(State(app): State<App>, Query(f): Query<Filter>) -> Reply {
    Ok(Json(app.query(move |c, a| session_data(c, a, f)).await?))
}
fn session_data(c: &mut Connection, a: &App, f: Filter) -> Result<Value> {
    check(a, &f)?;
    let steps = db::steps(c, a, &f.app, &f.sid)?;
    let scores = if a.builtin
        && c.prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ow_observation_evaluations'",
        )?
        .exists([])?
    {
        let saved=array(c,"SELECT data FROM ow_observation_evaluations WHERE deployment=? AND session_hash=? ORDER BY cursor DESC LIMIT 500",params![f.app,f.sid])?;
        saved.into_iter().map(|s|->Result<Value>{
 let e:openworker_observability::evaluations::Evaluation=serde_json::from_value(s)?;
 Ok(json!({"name":e.result.name,"status":openworker_observability::evaluations::outcome(&e.result),"reason":e.result.explanation,"score":e.result.score,"turn":e.target.turn_hash,"span":e.target.span_id}))
 }).collect::<Result<Vec<_>>>()?
    } else {
        steps.iter().filter_map(|s|{
 let m=&s["attributes"];let ok=m["observe.eval.passed"].as_bool()?;
 Some(json!({"name":m["observe.eval.name"],"status":if ok{"pass"}else{"fail"},"turn":s["turn_hash"],"span":s["span_id"]}))
 }).collect()
    };
    let records: Vec<_> = a
        .evidence
        .lock()
        .unwrap()
        .iter()
        .filter(|v| v["session"] == f.sid)
        .cloned()
        .collect();
    let online = if a.builtin {
        vec![]
    } else {
        array(c,"SELECT report FROM online WHERE app=? AND sid=? AND json_type(report,'$.grade')='object' ORDER BY created DESC LIMIT 100",params![f.app,f.sid])?
    };
    let case = if a.builtin {
        Value::Null
    } else {
        eval::capture(&steps, &f.sid)
    };
    Ok(json!({"case":case,"steps":steps,"scores":scores,"evidence":records,"online":online}))
}
pub async fn library(State(app): State<App>, Query(f): Query<Filter>) -> Reply {
    Ok(Json(app.query(move |c, a| library_data(c, a, f)).await?))
}
fn library_data(c: &mut Connection, _a: &App, f: Filter) -> Result<Value> {
    let docs=array(c,"SELECT json_object('kind',kind,'id',id,'rev',rev,'name',name,'created',created,'data',json(CASE WHEN kind!='dataset' OR NOT ?2 OR (id=?3 AND rev=?4) THEN body ELSE '{}' END),
 'count',CASE WHEN kind='dataset' THEN json_array_length(body,'$.cases') END)
 FROM docs WHERE app=?1 ORDER BY created DESC", params![f.app,f.compact,f.dataset,f.rev])?;
    let runs=array(c,"SELECT json_object('id',id,'name',name,'state',state,'created',created,'summary',json_extract(result,'$.summary'),'config',json(request)) FROM runs WHERE app=? ORDER BY created DESC LIMIT 101 OFFSET ?",params![f.app,f.run_offset])?;
    let reviews=array(c,"SELECT json_object('id',r.id,'sid',o.sid,'state',r.state,'assignee',r.assignee,'note',r.note,'rev',r.rev,'added',r.added,'created',o.created,'report',json(CASE WHEN NOT ?2 OR r.id=?3 THEN o.report ELSE json_object('name',json_extract(o.report,'$.name'),'case',json_object('input',substr(json_extract(o.report,'$.case.input'),1,100),'name',json_extract(o.report,'$.case.name'))) END))
 FROM reviews r JOIN online o ON r.id=o.id WHERE o.app=?1 AND (?4='' OR r.state=?4) ORDER BY r.state='Open' DESC,o.created DESC,r.id LIMIT 100 OFFSET ?5",params![f.app,f.compact,f.review,f.queue,f.offset])?;
    let counts=array(c,"SELECT json_object('status',state,'count',count(*)) FROM reviews JOIN online USING(id) WHERE app=? GROUP BY state",[&f.app])?;
    let online=array(c,"SELECT json_object('id',policy,'rev',rev,'total',count(*),'passed',sum(status='pass'),'failed',sum(status='fail'),'unknown',sum(status NOT IN ('pass','fail')),'units',sum(units)) FROM online WHERE app=? AND created>=? GROUP BY policy,rev",params![f.app,now()-86400000])?;
    Ok(json!({"docs":docs,"runs":runs,"reviews":reviews,"counts":counts,"online":online}))
}
pub async fn save(State(app): State<App>, Json(data): Json<Value>) -> Reply {
    Ok(Json(app.query(move |c, a| save_data(c, a, data)).await?))
}
fn save_data(c: &mut Connection, a: &App, mut data: Value) -> Result<Value> {
    let service = required(&data, "app")?.to_owned();
    let kind = required(&data, "kind")?.to_owned();
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rev = data["rev"].as_i64().unwrap_or(0);
    ensure!((0..i64::MAX).contains(&rev), "Invalid revision");
    ensure!(service.len() <= 256, "Application name is too long");
    let key = if rev == 0 {
        id()
    } else {
        required(&data, "id")?.to_owned()
    };
    if kind == "review" {
        let status = required(&data, "state")?;
        ensure!(
            text(&data["assignee"]).len() <= 256 && text(&data["note"]).len() <= 24000,
            "Review text too long"
        );
        ensure!(
            ["Open", "Confirmed", "Dismissed"].contains(&status),
            "Unknown review state"
        );
        ensure!(tx.execute("UPDATE reviews SET rev=rev+1,state=?,assignee=?,note=? WHERE id=? AND rev=? AND id IN (SELECT id FROM online WHERE app=?)",params![status,text(&data["assignee"]),text(&data["note"]),key,rev,service])?==1,"Review changed. Refresh and retry.");
    } else {
        let latest: i64 = tx.query_row(
            "SELECT COALESCE(MAX(rev),0) FROM docs WHERE app=? AND kind=? AND id=?",
            params![service, kind, key],
            |r| r.get(0),
        )?;
        ensure!(latest == rev, "Revision changed. Refresh and retry.");
        let name = required(&data, "name")?.to_owned();
        let review = text(&data["review"]);
        let body = &mut data["data"];
        match kind.as_str() {
            "dataset" => {
                let cases = body["cases"].as_array_mut().context("Cases required")?;
                ensure!(cases.len() <= 500, "Maximum 500 cases per dataset");
                for case in cases.iter() {
                    ensure!(
                        case["name"].is_null() || case["name"].is_string(),
                        "Use a text case name"
                    );
                    ensure!(
                        case["source"].is_null() || case["source"].is_string(),
                        "Invalid case source"
                    );
                    ensure!(
                        case["messages"].is_null() || case["messages"].is_array(),
                        "Invalid messages"
                    );
                    ensure!(
                        case["tokens"].is_null() || case["tokens"].is_u64(),
                        "Invalid token count"
                    );
                    ensure!(
                        case["ms"].is_null() || case["ms"].is_u64(),
                        "Invalid duration"
                    );
                    ensure!(
                        case["input"].as_str().is_some_and(|v| !v.trim().is_empty())
                            && case["expected"]
                                .as_str()
                                .is_some_and(|v| !v.trim().is_empty()),
                        "Each case needs an input and expected behavior"
                    );
                }
                if !review.is_empty() {
                    let source = cases.first().context("Review needs a case")?;
                    let report: String = tx.query_row(
                        "SELECT report FROM online WHERE id=? AND app=?",
                        params![review, service],
                        |r| r.get(0),
                    )?;
                    let mut original = serde_json::from_str::<Value>(&report)?["case"].clone();
                    original["expected"] = source["expected"].clone();
                    original["name"] = source["name"].clone();
                    ensure!(&original == source, "Recorded evidence was changed");
                    ensure!(tx.execute("UPDATE reviews SET added=?,rev=rev+1 WHERE id=? AND state='Confirmed' AND added IS NULL AND id IN (SELECT id FROM online WHERE app=? AND sid=?)",params![key,review,service,text(&source["source"])])?==1,"Only a confirmed, unsaved review can be promoted with its original evidence.");
                }
            }
            "rubric" => eval::validate(body)?,
            "policy" => jobs::validate_policy(&tx, a, &service, body)?,
            _ => bail!("Unknown document"),
        }
        tx.execute(
            "INSERT INTO docs VALUES(?,?,?,?,?,?,?)",
            params![service, kind, key, rev + 1, name, body.to_string(), now()],
        )?;
    }
    tx.commit()?;
    Ok(json!({"id":key,"rev":rev+1}))
}
pub async fn metrics(State(app): State<App>, Query(f): Query<Filter>) -> Reply {
    Ok(Json(app.query(move |c, a| metrics_data(c, a, f)).await?))
}
fn metrics_data(c: &mut Connection, a: &App, f: Filter) -> Result<Value> {
    check(a, &f)?;
    let days = f.days.unwrap_or(7).clamp(1, 90);
    let since = now() - days * 86400000;
    let mut groups = std::collections::BTreeMap::<i64, Vec<Value>>::new();
    let rows=array(c,"SELECT json_object('day',max(end)/86400000,'elapsed',max(end)-min(start),'release',max(json_extract(data,'$.release')),'cost',sum(json_extract(data,'$.cost')),'tokens',sum(json_extract(data,'$.usage.input'))+sum(json_extract(data,'$.usage.output'))) FROM spans WHERE app=? AND end>=? GROUP BY sid",params![f.app,since])?;
    for row in rows {
        groups
            .entry(row["day"].as_i64().unwrap_or(0))
            .or_default()
            .push(row);
    }
    let mut series = vec![];
    for day in since / 86400000..=now() / 86400000 {
        let rows = groups.remove(&day).unwrap_or_default();
        let mut times: Vec<_> = rows.iter().filter_map(|v| v["elapsed"].as_i64()).collect();
        times.sort_unstable();
        let costs: Vec<_> = rows.iter().filter_map(|v| v["cost"].as_f64()).collect();
        let releases: std::collections::BTreeSet<_> =
            rows.iter().filter_map(|v| v["release"].as_str()).collect();
        let (passed,graded,missing):(u64,u64,u64)=c.query_row("SELECT count(*) FILTER(WHERE status='pass'), count(*) FILTER(WHERE status IN ('pass','fail')), count(*) FILTER(WHERE status NOT IN ('pass','fail')) FROM online WHERE app=? AND created>=? AND created<?",params![f.app,(day*86400000).max(since),(day+1)*86400000],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        series.push(json!({"day":day,"sessions":rows.len(),"p95":times.get((times.len()*95).div_ceil(100).saturating_sub(1)),"cost":costs.iter().sum::<f64>(),"coverage":costs.len(),"releases":releases,"passed":passed,"graded":graded,"unknown":missing}));
    }
    Ok(json!(series))
}
