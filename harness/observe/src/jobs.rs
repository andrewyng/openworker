use super::*;
use axum::extract::Path;
use db::{array, get, required, text};
use eval::{execute, grade, model_count};

fn pinned(c: &Connection, app: &str, v: &Value, kind: &str) -> Result<Value> {
    let r = &v[kind];
    get(
        c,
        app,
        kind,
        required(r, "id")?,
        r["rev"].as_i64().context("Pin a revision")?,
    )
}
pub fn validate_policy(c: &Connection, a: &App, app: &str, v: &Value) -> Result<()> {
    let rule = pinned(c, app, v, "rubric")?;
    ensure!(
        v["active"].is_boolean() && v["review"].is_boolean(),
        "Select active and review options"
    );
    ensure!(
        v["tag"].is_null() || v["tag"].as_str().is_some_and(|s| s.len() <= 256),
        "Invalid tag"
    );
    ensure!(
        v["budget"].is_null() || v["budget"].is_u64(),
        "Use a numeric budget"
    );
    ensure!(
        (1..=100).contains(&number(v, "sample")),
        "Sampling must be 1–100%"
    );
    ensure!(
        (1..=10080).contains(&number(v, "interval")),
        "Set a schedule between 1 minute and 7 days"
    );
    ensure!(
        (1..=720).contains(&number(v, "hours")),
        "Choose a window of 1–720 hours"
    );
    ensure!(
        ["session", "turn"].contains(&text(&v["scope"]).as_str()),
        "Select session or turn"
    );
    if model_count(&rule) > 0 {
        ensure!(
            a.judge.is_some() && !a.model.is_empty(),
            "Set up a model judge before enabling this policy"
        );
        ensure!(
            (1..=100000).contains(&number(v, "budget")),
            "Set a daily judge call cap"
        );
    }
    Ok(())
}
fn number(v: &Value, k: &str) -> i64 {
    v[k].as_i64().unwrap_or_default()
}

pub async fn experiment(State(app): State<App>, Json(v): Json<Value>) -> Reply {
    let key = app
        .query(move |c, a| {
            let service = required(&v, "app")?;
            let name = required(&v, "name")?;
            let ds = pinned(c, service, &v, "dataset")?;
            let rule = pinned(c, service, &v, "rubric")?;
            let cases = ds["cases"].as_array().context("No cases")?;
            ensure!(!cases.is_empty(), "Dataset is empty");
            if model_count(&rule) > 0 {
                ensure!(
                    a.judge.is_some() && !a.model.is_empty(),
                    "Judge unavailable"
                )
            }
            let versions = v["versions"].as_array().context("Choose a grading mode")?;
            ensure!(versions.len() <= 2, "Use at most two versions");
            if !versions.is_empty() {
                ensure!(
                    v["execute"] == true && setting("OW_OBSERVE_EXECUTOR_URL").is_some(),
                    "Explicit replay authorization required"
                );
                for version in versions {
                    ensure!(a.executors.contains(&text(version)), "Version unavailable")
                }
                ensure!(
                    versions.len() != 2 || versions[0] != versions[1],
                    "Select different versions"
                );
            }
            let key = id();
            c.execute(
                "INSERT INTO runs VALUES(?,?,?,?,'queued',?,NULL)",
                params![key, service, name, now(), v.to_string()],
            )?;
            Ok(key)
        })
        .await?;
    Ok(Json(json!({"id":key})))
}
pub async fn result(State(app): State<App>, Path(key): Path<String>) -> Reply {
    Ok(Json(app.query(move|c,_|{
 let (state,request,result):(String,String,Option<String>)=c.query_row("SELECT state,request,result FROM runs WHERE id=?",[key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.context("Run missing")?;
 Ok(json!({"state":state,"request":serde_json::from_str::<Value>(&request)?,"result":serde_json::from_str::<Value>(result.as_deref().unwrap_or("null"))?}))
 }).await?))
}
async fn run_next(a: &App) -> Result<bool> {
    let item=a.query(|c,_|{
 let Some((key,body))=c.query_row("UPDATE runs SET state='running' WHERE id=(SELECT id FROM runs WHERE state='queued' ORDER BY created LIMIT 1) RETURNING id,request",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? else{return Ok(None)};
 let v:Value=serde_json::from_str(&body)?;
 let service=required(&v,"app")?;
 Ok(Some((key,v.clone(),pinned(c,service,&v,"dataset")?,pinned(c,service,&v,"rubric")?)))
 }).await?;
    let Some((key, config, ds, rule)) = item else {
        return Ok(false);
    };
    let versions = config["versions"].as_array().context("No versions")?;
    let mut rows = vec![];
    let (mut improved, mut regressed, mut passed, mut before, mut unknown) = (0, 0, 0, 0, 0);
    let mut bytes = 0;
    for (i, case) in ds["cases"]
        .as_array()
        .context("No cases")?
        .iter()
        .enumerate()
    {
        let mut grades = vec![];
        if versions.is_empty() {
            grades.push(grade(a, &rule, case).await);
        }
        for ver in versions {
            let value = match execute(a, case, &text(ver), &format!("{key}-{i}-{}", grades.len()))
                .await
            {
                Ok(observed) => grade(a, &rule, &observed).await,
                Err(e) => {
                    json!({"status":"unknown","checks":[{"name":"Replay","status":"unknown","reason":e.to_string()}]})
                }
            };
            grades.push(value);
        }
        let right = grades.pop().unwrap();
        let left = grades.pop().unwrap_or(Value::Null);
        if left["status"] == "pass" {
            before += 1
        }
        if right["status"] == "pass" {
            passed += 1
        }
        let diff = if right["status"] == "unknown" || left["status"] == "unknown" {
            unknown += 1;
            "Unknown"
        } else if left["status"] == "pass" && right["status"] == "fail" {
            regressed += 1;
            "Regressed"
        } else if left["status"] == "fail" && right["status"] == "pass" {
            improved += 1;
            "Improved"
        } else if right["status"] == "pass" {
            "Passed"
        } else {
            "Failed"
        };
        let row = json!({"left":left,"right":right,"diff":diff,"input":case["input"],"expected":case["expected"],"name":case["name"],"source":case["source"]});
        bytes += row.to_string().len();
        if bytes > 24_000_000 {
            a.query(move |c, _| {
                c.execute("UPDATE runs SET state='result too large' WHERE id=?", [key])?;
                Ok(())
            })
            .await?;
            return Ok(true);
        }
        rows.push(row);
    }
    let result = json!({"summary":{"total":rows.len(),"passed":passed,"before":before,"improved":improved,"regressed":regressed,"unknown":unknown},"rows":rows,"judge":a.model,"rule":rule});
    a.query(move |c, _| {
        c.execute(
            "UPDATE runs SET state='completed',result=? WHERE id=?",
            params![result.to_string(), key],
        )?;
        Ok(())
    })
    .await?;
    Ok(true)
}

pub async fn scan(State(app): State<App>, Json(v): Json<Value>) -> Reply {
    let service = required(&v, "app")?.to_owned();
    let key = required(&v, "id")?.to_owned();
    app.query(move |c, _| {
        c.execute(
            "DELETE FROM ticks WHERE app=? AND policy=?",
            params![service, key],
        )?;
        Ok(())
    })
    .await?;
    Ok(Json(json!({"scheduled":true})))
}
fn sample(app: &str, key: &str, sid: &str, percent: i64) -> bool {
    let hash = db::digest(&json!([app, key, sid]).to_string());
    i64::from_str_radix(&hash[..8], 16).unwrap() % 100 < percent
}
// Completed units only. A whole session is never inferred from a single exported span.
fn schedule(c: &mut Connection, a: &App) -> Result<()> {
    let time = now();
    let configs=array(c,"SELECT json_object('app',app,'key',id,'rev',rev,'name',name,'policy',json(body)) FROM docs d WHERE kind='policy' AND rev=(SELECT max(rev) FROM docs WHERE app=d.app AND kind=d.kind AND id=d.id) AND json_extract(body,'$.active')=1",[])?;
    for d in configs {
        let service = text(&d["app"]);
        let key = text(&d["key"]);
        let rev = number(&d, "rev");
        let p = &d["policy"];
        let last = c
            .query_row(
                "SELECT last FROM ticks WHERE app=? AND policy=? AND rev=?",
                params![service, key, rev],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0);
        if time - last < number(p, "interval") * 60000 {
            continue;
        }
        let rule = pinned(c, &service, p, "rubric")?;
        let units = model_count(&rule) as i64;
        let day = time / 86400000;
        let mut remaining = number(p, "budget")
            - c.query_row(
                "SELECT coalesce(sum(units),0) FROM online WHERE app=? AND policy=? AND day=?",
                params![service, key, day],
                |r| r.get::<_, i64>(0),
            )?;
        let individual = p["scope"] == "turn";
        let mut stmt=c.prepare("SELECT sid, CASE WHEN ?1 THEN coalesce(json_extract(data,'$.turn_hash'),trace) ELSE '' END unit, max(end) FROM spans WHERE app=?2 AND end>=?3 AND end<=?4 AND (json_extract(data,'$.closed')=1 OR (?1 AND json_extract(data,'$.turn_closed')=1)) AND (?5='' OR EXISTS(SELECT 1 FROM spans tags WHERE tags.app=spans.app AND tags.sid=spans.sid AND json_extract(tags.data,'$.tag')=?5 AND (NOT ?1 OR coalesce(json_extract(tags.data,'$.turn_hash'),tags.trace)=coalesce(json_extract(spans.data,'$.turn_hash'),spans.trace)))) GROUP BY sid,unit ORDER BY max(end) DESC")?;
        let mut candidates = stmt.query(params![
            individual,
            service,
            time - number(p, "hours") * 3600000,
            time,
            text(&p["tag"])
        ])?;
        let mut batch = vec![];
        while let Some(r) = candidates.next()? {
            let sid: String = r.get(0)?;
            let turn: String = r.get(1)?;
            if !sample(&service, &key, &sid, number(p, "sample")) {
                continue;
            }
            if !c
                .prepare_cached(
                    "SELECT 1 FROM online WHERE app=? AND policy=? AND rev=? AND sid=? AND turn=?",
                )?
                .exists(params![service, key, rev, sid, turn])?
            {
                batch.push((sid, turn, r.get::<_, i64>(2)?));
                if batch.len() >= 100 {
                    break;
                }
            }
        }
        drop(candidates);
        drop(stmt);
        let mut queued = 0;
        for (sid, turn, boundary) in batch {
            if units > remaining && units > 0 {
                break;
            }
            let result = db::steps(c, a, &service, &sid);
            let too_large = result.is_err();
            let mut steps = result.unwrap_or_default();
            steps.retain(|s| s["ended_ms"].as_i64().is_some_and(|t| t <= boundary));
            if individual {
                steps.retain(|s| {
                    s["turn_hash"]
                        .as_str()
                        .unwrap_or_else(|| s["trace_id"].as_str().unwrap_or(""))
                        == turn
                })
            }

            let mut case = eval::capture(&steps, &sid);
            case["expected"] = p["expected"].clone();
            case["name"] = json!(format!(
                "{} · {}",
                d["name"].as_str().unwrap_or_default(),
                sid.chars().take(12).collect::<String>()
            ));
            let snapshot = json!({"case":case,"name":d["name"],"review":p["review"]});
            if too_large || snapshot.to_string().len() > 2_000_000 {
                c.execute("INSERT OR IGNORE INTO online VALUES(?,?,?,?,?,?,?,?,0,'unknown',?)",params![id(),service,key,rev,sid,turn,time,day,json!({"grade":{"status":"unknown","checks":[{"name":"Capture","status":"unknown","reason":"Unable to read evidence within the inspection limits."}]}}).to_string()])?;
                queued += 1;
                continue;
            }
            c.execute(
                "INSERT OR IGNORE INTO online VALUES(?,?,?,?,?,?,?,?,?,'queued',?)",
                params![
                    id(),
                    service,
                    key,
                    rev,
                    sid,
                    turn,
                    time,
                    day,
                    units,
                    snapshot.to_string()
                ],
            )?;
            remaining -= units;
            queued += 1;
            if queued == 100 {
                break;
            }
        }
        if queued < 100 {
            c.execute(
                "INSERT OR REPLACE INTO ticks VALUES(?,?,?,?)",
                params![service, key, rev, time],
            )?;
        }
    }
    Ok(())
}
async fn grade_next(a: &App) -> Result<bool> {
    let work=a.query(|c,_|{
 let row=c.query_row("UPDATE online SET status='running' WHERE id=(SELECT id FROM online WHERE status='queued' ORDER BY created LIMIT 1) RETURNING id,app,policy,rev,report",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,String>(4)?))).optional()?;
 let Some((key,service,policy,rev,raw))=row else{return Ok(None)};
 let cfg=get(c,&service,"policy",&policy,rev)?;
 Ok(Some((key,pinned(c,&service,&cfg,"rubric")?,serde_json::from_str::<Value>(&raw)?)))
 }).await?;
    let Some((key, rule, mut report)) = work else {
        return Ok(false);
    };
    let result = grade(a, &rule, &report["case"]).await;
    report["grade"] = result;
    report["judge"] = json!(a.model);
    a.query(move |c, _| {
        let tx = c.transaction()?;
        let status = text(&report["grade"]["status"]);
        tx.execute(
            "UPDATE online SET status=?,report=? WHERE id=?",
            params![status, report.to_string(), key],
        )?;
        if status == "fail" && report["review"] == true {
            tx.execute("INSERT INTO reviews VALUES(?,'Open','','',1,NULL)", [key])?;
        }
        tx.commit()?;
        Ok(())
    })
    .await?;
    Ok(true)
}
async fn tick(a: &App, experiments: bool) -> Result<bool> {
    let _slot = a.work.acquire().await?;
    if experiments {
        return run_next(a).await;
    }
    grade_next(a).await
}
async fn process(app: App, experiments: bool) {
    loop {
        match tick(&app, experiments).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(e) => eprintln!("Observe worker: {e}"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
pub async fn worker(app: App) {
    tokio::spawn(process(app.clone(), true));
    tokio::spawn(process(app.clone(), false));
    loop {
        if let Err(err) = app.query(schedule).await {
            eprintln!("Observe scheduler: {err}")
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn samples_are_stable_across_retries_and_scoped_to_policy() {
        let selection = |name: &str, p| {
            (0..1000)
                .filter(|i| sample("service", name, &i.to_string(), p))
                .collect::<Vec<_>>()
        };
        let first = selection("quality", 10);
        assert_eq!(first, selection("quality", 10));
        assert_ne!(first, selection("cost", 10));
        assert_eq!(selection("all", 100).len(), 1000);
        assert!(first.len() > 60 && first.len() < 140);
    }
}
