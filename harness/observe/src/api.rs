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
    test_set: String,
    #[serde(default)]
    rev: i64,
    #[serde(default)]
    review: String,
    #[serde(default)]
    single: bool,
    #[serde(default)]
    queue: String,
    #[serde(default)]
    compact: bool,
    #[serde(default)]
    run_offset: usize,
    #[serde(default)]
    run_kind: String,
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
                "SELECT json_quote(app) FROM (SELECT app FROM spans UNION SELECT app FROM docs UNION SELECT app FROM test_catalog) ORDER BY app"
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
    let sdk = a.builtin
        || c.prepare(r#"SELECT 1 FROM spans WHERE app=? AND (
            json_extract(data,'$.sdk')=1 OR
            (json_type(data,'$.sdk') IS NULL AND (
              json_type(data,'$.attributes."openworker.session.hash"')='text'
              OR (json_extract(data,'$.operation')='agent.turn' AND json_type(data,'$.attributes."observe.tools.complete"') IS NOT NULL)
            ))
        )"#)?
            .exists([&name])?;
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
    } else if !sdk {
        "0"
    } else {
        "count(CASE WHEN coalesce(json_extract(data,'$.sdk'),1)=1 THEN json_extract(data,'$.attributes.\"observe.eval.passed\"') END)"
    };
    let sql=format!("WITH records AS ({source})
 SELECT json_object('id',sid,'start',min(json_extract(data,'$.started_ms')),'end',max(end),'spans',count(*),
 'model',max(json_extract(data,'$.model')),'release',max(json_extract(data,'$.release')),'tag',max(json_extract(data,'$.tag')),
 'turns',count(distinct CASE WHEN json_extract(data,'$.operation')='runtime.command' THEN json_extract(data,'$.turn_hash') ELSE coalesce(json_extract(data,'$.turn_hash'),json_extract(data,'$.trace_id')) END),
 'tokens',sum(CAST(json_extract(data,'$.usage.input') AS REAL))+sum(CAST(json_extract(data,'$.usage.output') AS REAL)),
 'scores',{inline},'guards',sum(json_extract(data,'$.outcome') IN ('blocked','denied','rejected') OR json_extract(data,'$.operation') LIKE '%guardrail%' OR json_extract(data,'$.operation') LIKE '%approval%' OR json_extract(data,'$.enforcement') IS NOT NULL),
 'errors',sum(json_extract(data,'$.outcome') IN ('error','failed','blocked','denied')),
 'agent',max(json_extract(data,'$.attributes.\"gen_ai.agent.name\"')))
 FROM records GROUP BY sid HAVING instr(lower(sid),lower(?2)) OR max(instr(lower(json_extract(data,'$.model')),lower(?2))) OR max(instr(lower(json_extract(data,'$.tag')),lower(?2))) OR max(instr(lower(json_extract(data,'$.release')),lower(?2))) ORDER BY max(end) DESC,sid LIMIT 101 OFFSET ?3");
    let rows = array(c, &sql, params![name, f.q, f.offset])?;
    Ok(
        json!({"telemetry":format!("http://{}/v1/traces",a.telemetry_address),"services":services,"service":name,"builtin":a.builtin,"capture":a.capture,"sessions":rows,
 "judge":a.judge.as_ref().map(|_|&a.model),"sdk":sdk,"versions":a.choices(&name)?.into_iter().map(|x|x.0).collect::<Vec<_>>()}),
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
 if !a.builtin && s["sdk"]!=true && !(s["sdk"].is_null() && (s["attributes"]["openworker.session.hash"].is_string() || (s["operation"]=="agent.turn" && !s["attributes"]["observe.tools.complete"].is_null()))) {return None}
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
    let mut online = if a.builtin {
        vec![]
    } else {
        array(c,"SELECT report FROM online WHERE app=? AND sid=? AND json_type(report,'$.grade')='object' ORDER BY created DESC LIMIT 100",params![f.app,f.sid])?
    };
    if !a.builtin && a.perspectives && !a.production {
        online.extend(array(c, r#"SELECT json_object('name',json_extract(j.selector,'$.name'),'grade',json_extract(j.result,'$.rows['||x.key||'].grades[0]'))
          FROM current_simulations s JOIN recorded_jobs j ON j.id=s.job, json_each(j.selector,'$.simulation.sessions') x
          WHERE s.app=? AND json_extract(x.value,'$.id')=? AND j.state='completed' ORDER BY j.created DESC LIMIT 100"#,
          params![f.app,f.sid])?);
    }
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
fn library_data(c: &mut Connection, a: &App, f: Filter) -> Result<Value> {
    let mut docs=array(c,"SELECT json_object('kind',kind,'id',id,'rev',rev,'name',name,'created',created,'data',json(CASE WHEN kind!='test_set' OR NOT ?2 OR (id=?3 AND rev=?4) THEN body ELSE '{}' END),
 'count',CASE WHEN kind='test_set' THEN json_array_length(body,'$.cases') END)
 FROM docs WHERE app=?1 ORDER BY created DESC", params![f.app,f.compact,f.test_set,f.rev])?;
    if a.perspectives {
        for d in docs.iter_mut().filter(|d| d["kind"] == "policy") {
            if text(&d["id"]).starts_with("repo-online-") {
                d["paused"] = json!(c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM policy_pauses WHERE app=? AND id=?)",
                    params![f.app, d["id"].as_str()],
                    |r| r.get::<_, bool>(0)
                )?);
                d["detached"] = json!(a.project.as_deref() != d["data"]["project"].as_str());
            } else if a.production {
                d["detached"] = json!(true);
            }
            let p = &d["data"];
            if p["judgeConfig"] != schedules::judge_id(a) && p["budget"].as_u64().unwrap_or(0) > 0 {
                let r = &p["rubric"];
                let rule = db::get(
                    c,
                    &f.app,
                    "rubric",
                    required(r, "id")?,
                    r["rev"].as_i64().context("Missing revision")?,
                )?;
                d["judgeChanged"] = json!(eval::model_count(&rule) > 0);
            }
        }
    }
    let runs=array(c,"SELECT json_object('id',id,'name',name,'state',state,'created',created,'summary',json_extract(result,'$.summary'),'config',json(request)) FROM runs WHERE app=?1 AND (?2='' OR (?2='comparison' AND json_array_length(request,'$.versions')=2) OR (?2='evaluation' AND json_array_length(request,'$.versions')<2)) ORDER BY created DESC LIMIT 101 OFFSET ?3",params![f.app,f.run_kind,f.run_offset])?;
    let reviews=array(c,"SELECT json_object('id',r.id,'sid',o.sid,'state',r.state,'assignee',r.assignee,'note',r.note,'rev',r.rev,'added',r.added,'created',o.created,'report',json(CASE WHEN NOT ?2 OR r.id=?3 THEN o.report ELSE json_object('name',json_extract(o.report,'$.name'),'case',json_object('input',substr(json_extract(o.report,'$.case.input'),1,100),'name',json_extract(o.report,'$.case.name'))) END))
 FROM reviews r JOIN online o ON r.id=o.id WHERE o.app=?1 AND (?4='' OR r.state=?4) AND (NOT ?6 OR r.id=?3) ORDER BY r.state='Open' DESC,o.created DESC,r.id LIMIT 100 OFFSET ?5",params![f.app,f.compact,f.review,f.queue,f.offset,f.single])?;
    let counts=array(c,"SELECT json_object('status',state,'count',count(*)) FROM reviews JOIN online USING(id) WHERE app=? GROUP BY state",[&f.app])?;
    let online=array(c,"SELECT json_object('id',policy,'rev',rev,'total',count(*),'passed',sum(status='pass'),'failed',sum(status='fail'),'unknown',sum(status NOT IN ('pass','fail')),'units',sum(units)) FROM online WHERE app=? AND created>=? GROUP BY policy,rev",params![f.app,now()-86400000])?;
    let evaluations = if f.run_kind == "evaluation" {
        array(c,"SELECT json_set(body,'$.rev',rev,'$.created',created) FROM evaluations e WHERE app=? AND rev=(SELECT max(rev) FROM evaluations WHERE app=e.app AND id=e.id) ORDER BY created DESC,rowid",[&f.app])?
    } else {
        vec![]
    };
    let history = if f.run_kind == "evaluation" {
        array(c,"SELECT json_object('id',id,'evaluation',json_extract(request,'$.evaluation'),'summary',json_extract(result,'$.summary'),'at',created,'state',state,'scheduled',json_extract(request,'$.scheduleId')) FROM runs WHERE app=? AND json_type(request,'$.evaluation.id')='text' ORDER BY created DESC LIMIT 2000",[&f.app])?
    } else {
        vec![]
    };
    let recorded = if f.run_kind == "comparison" {
        array(
            c,
            "WITH graded AS (
        SELECT policy,rev,status,json_extract(report,'$.case.release') AS release
        FROM online WHERE app=? AND created>=? AND status IN ('pass','fail','unknown'))
        SELECT json_object('id',policy,'rev',rev,'release',release,'total',count(*),
        'passed',sum(status='pass'),'failed',sum(status='fail'),'unknown',sum(status='unknown'))
        FROM graded WHERE typeof(release)='text' AND trim(release)<>''
        GROUP BY policy,rev,release ORDER BY policy,rev DESC,release",
            params![f.app, now() - 30 * 86400000],
        )?
    } else {
        vec![]
    };
    let reports = if matches!(f.run_kind.as_str(), "evaluation" | "comparison") {
        array(c,"SELECT json_object('name',json_extract(selector,'$.name'),'id',id,'state',state,'created',created)
                 FROM recorded_jobs WHERE app=? AND (coalesce(json_array_length(selector,'$.selector.sides'),0)>=2)=? ORDER BY created DESC LIMIT 100",params![f.app,f.run_kind=="comparison"])?
    } else {
        vec![]
    };
    Ok(
        json!({"quarantine":recovery::pending(c,&f.app)?,"reports":reports,"evaluations":evaluations,"history":history,"schedules":schedules::list(c,&f.app)?,"recorded":recorded,"docs":docs,"runs":runs,"reviews":reviews,"counts":counts,"online":online}),
    )
}
pub async fn save(State(app): State<App>, Json(data): Json<Value>) -> Reply {
    Ok(Json(
        app.query(move |c, a| save_data(c, a, data, false)).await?,
    ))
}
pub(super) fn save_data(
    c: &mut Connection,
    a: &App,
    mut data: Value,
    stable: bool,
) -> Result<Value> {
    let service = required(&data, "app")?.to_owned();
    let kind = required(&data, "kind")?.to_owned();
    ensure!(
        !a.perspectives || kind != "policy",
        "Manage monitoring policies in project files"
    );
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rev = data["rev"].as_i64().unwrap_or(0);
    ensure!((0..i64::MAX).contains(&rev), "Invalid revision");
    ensure!(service.len() <= 256, "Application name is too long");
    let key = if rev == 0 && !stable {
        id()
    } else {
        required(&data, "id")?.to_owned()
    };
    ensure!(
        !key.starts_with("repo-"),
        "Repository resource. Edit the source file and apply a reviewed plan."
    );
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
        if stable && latest > 0 && (latest == rev || latest == rev + 1) {
            let same: bool = tx.query_row(
                "SELECT name=? AND body=? FROM docs WHERE app=? AND kind=? AND id=? AND rev=?",
                params![
                    data["name"].as_str(),
                    data["data"].to_string(),
                    service,
                    kind,
                    key,
                    latest
                ],
                |r| r.get(0),
            )?;
            if same {
                return Ok(json!({"id":key,"rev":latest}));
            }
        }
        ensure!(latest == rev, "Revision changed. Refresh and retry.");
        let name = required(&data, "name")?.to_owned();
        let review = text(&data["review"]);
        let body = &mut data["data"];
        match kind.as_str() {
            "test_set" => {
                let cases = body["cases"].as_array_mut().context("Cases required")?;
                ensure!(cases.len() <= 500, "Maximum 500 cases per test set");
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
                // Give captured and manually entered cases stable IDs for input-only exports.
                // Validate the review evidence before adding a server-generated identifier.
                if a.perspectives {
                    let mut seen = std::collections::BTreeSet::new();
                    for case in cases {
                        if case["id"].is_null() {
                            case["id"] = json!(id())
                        }
                        ensure!(
                            seen.insert(required(case, "id")?.to_owned()),
                            "Duplicate case ID"
                        );
                    }
                }
            }
            "rubric" => eval::validate(body)?,
            "policy" => {
                if body["scope"] == "session" && body.get("inactivityMinutes").is_none() {
                    body["inactivityMinutes"] = json!(10);
                }
                jobs::validate_policy(&tx, a, &service, body)?;
                if a.perspectives {
                    body["judgeConfig"] = json!(schedules::judge_id(a));
                }
            }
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
