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
    if v["scope"] == "session" {
        ensure!(
            (1..=43200).contains(&number(v, "inactivityMinutes")),
            "Choose an inactivity timeout between 1 minute and 30 days"
        );
    } else {
        ensure!(
            v.get("inactivityMinutes").is_none(),
            "Turn policies do not use an inactivity timeout"
        );
    }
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

pub async fn experiment(State(app): State<App>, Json(mut v): Json<Value>) -> Reply {
    let key = app
        .query(move |c, a| {
            if a.perspectives {
                ensure!(v["versions"].as_array().is_some_and(Vec::is_empty)
                    && v.get("execute").is_none_or(|v|v==false)
                    && ["evaluation","workspace","expectedPins","pins","executor","callback"].iter().all(|k|v.get(*k).is_none()),
                    "Only saved answers can be evaluated");
            }
            if let Some(reference)=v.get("evaluation").cloned(){
                let raw:String=c.query_row("SELECT body FROM evaluations WHERE app=? AND id=? AND rev=? AND rev=(SELECT max(rev) FROM evaluations WHERE app=?1 AND id=?2)",params![required(&v,"app")?,required(&reference,"id")?,number(&reference,"rev")],|row|row.get(0)).optional()?.context("Evaluation changed. Refresh before running.")?;
                let e:Value=serde_json::from_str(&raw)?;
                v["name"]=e["name"].clone();
                v["test_set"]=e["test_setRef"].clone();
                v["rubric"]=e["rubricRef"].clone();
                v["versions"]=json!([e["variation"]["name"]]);
                v["expectedPins"]=json!([e["pin"]]);
                v["evaluation"]=json!({"id":e["id"],"rev":reference["rev"],"target":e["minimumPassRate"]});
            }
            let service = required(&v, "app")?;
            let name = required(&v, "name")?;
            let ds = pinned(c, service, &v, "test_set")?;
            let rule = pinned(c, service, &v, "rubric")?;
            let cases = ds["cases"].as_array().context("No cases")?;
            ensure!(!cases.is_empty(), "Test set is empty");
            if model_count(&rule) > 0 {
                ensure!(
                    a.judge.is_some() && !a.model.is_empty(),
                    "Judge unavailable"
                )
            }
            let versions = v["versions"].as_array().context("Choose a grading mode")?;
            ensure!(versions.len() <= 2, "Use at most two versions");
            let mut pins = vec![];
            if !versions.is_empty() {
                let choices = a.choices(service)?;
                ensure!(
                    v["execute"] == true && !choices.is_empty(),
                    "Explicit replay authorization required"
                );
                for version in versions {
                    let pin = &choices
                        .iter()
                        .find(|(name, _)| version == name)
                        .context("Variation unavailable")?
                        .1;
                    pins.push(pin.clone());
                }
                ensure!(
                    versions.len() != 2 || versions[0] != versions[1],
                    "Select different versions"
                );
            }
            if a.workspace.get().is_some() {
                if let Some(expected) = v.get("expectedPins") {
                    ensure!(
                        *expected == json!(pins),
                        "Configuration changed. Refresh before running."
                    );
                }
                // Reject excessive work before any agent or judge is invoked.
                let turns: usize = cases
                    .iter()
                    .map(|case| case["messages"].as_array().map_or(1, |m| m.len().max(1)))
                    .sum();
                ensure!(
                    turns.saturating_mul(pins.len()) <= 1000,
                    "Split this test set into runs of at most 1,000 agent turns"
                );
                ensure!(
                    model_count(&rule) * cases.len() * pins.len().max(1) <= 1000,
                    "Split this test set into runs of at most 1,000 judge calls"
                );
            }
            ensure!(v.get("pins").is_none(), "Pins are server-owned");
            let mut request = json!({"app":service,"name":name,"test_set":v["test_set"],"rubric":v["rubric"],"versions":versions,"pins":pins,"execute":!pins.is_empty()});
            if a.perspectives && model_count(&rule)>0 {
                let calls=cases.len()*model_count(&rule);
                ensure!(v["budget"].as_u64().is_some_and(|n| n>=calls as u64&&n<=1000),"Approve a per-run judge limit of at most 1000 calls");
                request["budget"]=v["budget"].clone();
                request["judgeConfig"]=json!(schedules::judge_id(a));
            }
            if let Some(reference)=v.get("evaluation"){request["evaluation"]=reference.clone();}
            if !pins.is_empty() && a.workspace.get().is_some(){request["workspace"]=json!(true);}
            let key = id();
            if let Some(spec) = v.get("schedule") {
                schedules::create(c,a,&key,request,spec,model_count(&rule)>0)?;
                return Ok(key)
            }
            c.execute(
                "INSERT INTO runs VALUES(?,?,?,?,'queued',?,NULL)",
                params![key, service, name, now(), request.to_string()],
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
    let item=a.query(|c,a|{
 let Some((key,body,owner))=c.query_row("UPDATE runs SET state='running' WHERE id=(SELECT id FROM runs WHERE state='queued' ORDER BY created LIMIT 1) RETURNING id,request,app",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).optional()? else{return Ok(None)};
 let v:Value=serde_json::from_str(&body)?;
 if a.perspectives && !recovery::permitted(c,&v,&owner) {
    c.execute("UPDATE runs SET state='quarantined' WHERE id=?",[key])?;
    return Ok(None)
 }
 if (v["workspace"]==true&&a.workspace.get().is_none())||!schedules::judge_matches(a,&v){
   c.execute("UPDATE runs SET state='configuration unavailable' WHERE id=?",[key])?;
   return Ok(None)
 }
 let service=required(&v,"app")?;
 Ok(Some((key,v.clone(),pinned(c,service,&v,"test_set")?,pinned(c,service,&v,"rubric")?)))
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
            let value = match execute(
                a,
                &text(&config["app"]),
                case,
                &text(config["pins"].get(grades.len()).unwrap_or(ver)),
                &format!("{key}-{i}-{}", grades.len()),
            )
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
// Marker-only policies created before inactivity support retain their behavior.
// Only a revision saved with an idle interval opts into time-based scheduling.
fn schedule(c: &mut Connection, a: &App) -> Result<()> {
    let time = now();
    let configs=array(c,"SELECT json_object('app',app,'key',id,'rev',rev,'name',name,'policy',json(body)) FROM docs d WHERE kind='policy' AND rev=(SELECT max(rev) FROM docs WHERE app=d.app AND kind=d.kind AND id=d.id) AND json_extract(body,'$.active')=1",[])?;
    for d in configs {
        let service = text(&d["app"]);
        let key = text(&d["key"]);
        let rev = number(&d, "rev");
        let p = &d["policy"];
        let managed = key.starts_with("repo-online-");
        if !online::enabled(c, a, &service, &key, rev, p)? {
            continue;
        }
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
        if a.perspectives && units > 0 && p["judgeConfig"] != schedules::judge_id(a) {
            continue;
        }
        let day = time / 86400000;
        let mut remaining = number(p, "budget")
            - c.query_row(
                "SELECT coalesce(sum(units),0) FROM online WHERE app=? AND policy=? AND day=?",
                params![service, key, day],
                |r| r.get::<_, i64>(0),
            )?;
        let individual = p["scope"] == "turn";
        let mut stmt = c.prepare_cached(include_str!("eligible.sql"))?;
        let mut candidates = stmt.query(params![
            service,
            time - number(p, "hours") * 3600000,
            time,
            number(p, "inactivityMinutes") * 60000,
            individual,
            text(&p["tag"]),
            key,
            rev,
            managed.then(|| text(&p["project"])),
            managed.then(|| text(&p["agent"])),
            if managed { number(p, "afterSeq") } else { 0 }
        ])?;
        let mut batch = vec![];
        while let Some(row) = candidates.next()? {
            let sid: String = row.get(0)?;
            if sample(&service, &key, &sid, number(p, "sample")) {
                batch.push((
                    sid,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, String>(4)?,
                ));
                if batch.len() == 100 {
                    break;
                }
            }
        }
        drop(candidates);
        drop(stmt);
        let mut queued = 0;
        for (sid, turn, boundary, through_seq, reason) in batch {
            if units > remaining && units > 0 {
                break;
            }
            let result = db::array(
                c,
                "SELECT data FROM spans WHERE app=?1 AND sid=?2
              AND (CASE WHEN ?3 IS NULL THEN end<=?4 ELSE seq<=?3 END)
              AND (?5='' OR coalesce(json_extract(data,'$.turn_hash'),trace)=?5)
              ORDER BY start,seq LIMIT 2001",
                params![service, sid, through_seq, boundary, turn],
            );
            let too_large = !result.as_ref().is_ok_and(|rows| rows.len() <= 2000);
            let steps = result.unwrap_or_default();
            let mut case = eval::capture(&steps, &sid);
            if managed {
                case["strictCoverage"] = json!(true)
            }
            case["expected"] = p["expected"].clone();
            case["name"] = json!(format!(
                "{} · {}",
                d["name"].as_str().unwrap_or_default(),
                sid.chars().take(12).collect::<String>()
            ));
            let variations: std::collections::BTreeSet<&str> = steps
                .iter()
                .flat_map(|s| [&s["attributes"], &s["resource"]])
                .filter_map(|v| v["openworker.variation.id"].as_str())
                .collect();
            let variation = if variations.len() == 1 {
                variations.first().copied()
            } else {
                None
            };
            let snapshot = json!({"variation":variation,"policy":key,"revision":rev,"rubric":p["rubric"],"file":p["file"],"case":case,"name":d["name"],"review":p["review"],"closedBy":reason,"closedAt":boundary,"inactivityMinutes":p["inactivityMinutes"]});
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
    let work=a.query(|c,a|{
 let row=c.query_row("UPDATE online SET status='running' WHERE id=(SELECT id FROM online WHERE status='queued' ORDER BY created LIMIT 1) RETURNING id,app,policy,rev,report",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,String>(4)?))).optional()?;
 let Some((key,service,policy,rev,raw))=row else{return Ok(None)};
 let cfg=get(c,&service,"policy",&policy,rev)?;
 let rule=pinned(c,&service,&cfg,"rubric")?;
 if !online::enabled(c,a,&service,&policy,rev,&cfg)? || a.perspectives && model_count(&rule)>0 && cfg["judgeConfig"]!=schedules::judge_id(a) {
    c.execute("UPDATE online SET status='interrupted' WHERE id=?",[key])?;
    return Ok(None)
 }
 Ok(Some((key,rule,serde_json::from_str::<Value>(&raw)?)))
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
    if app.perspectives && !app.monitoring {
        return;
    }
    tokio::spawn(process(app.clone(), false));
    loop {
        if !app.perspectives || app.production {
            if let Err(err) = app.query(schedules::dispatch).await {
                eprintln!("Test set scheduler: {err}")
            }
        }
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
    fn first_quiet_gap_is_final_and_scoped() -> Result<()> {
        let c = Connection::open_in_memory()?;
        c.execute_batch(
            r#"
          CREATE TABLE spans(seq INTEGER PRIMARY KEY, app, sid, trace, end, received, data);
          CREATE TABLE online(app, policy, rev, sid, turn);
          INSERT INTO spans VALUES
          (1,'app','a','trace1',1,100,'{"tag":"billing"}'),
          (2,'app','a','trace2',2,109,'{"turn_closed":true,"turn_hash":"t"}'),
          (3,'app','a','trace2',3,109,'{}'),
          (4,'other','a','trace1',4,113,'{}'),
          (5,'app','a','trace3',5,119,'{"tag":"later","closed":true}'),
          (6,'app','trace4','trace4',6,100,'{"has_session":false}'),
          (7,'app','b','trace5',7,100,'{"closed":true}');
        "#,
        )?;
        let mut stmt = c.prepare(include_str!("eligible.sql"))?;
        type Boundary = (String, String, i64, Option<i64>);
        let mut scan = |time: i64, timeout: i64, turn: bool, tag: &str| -> Result<Vec<Boundary>> {
            let rows = stmt.query_map(
                params![
                    "app",
                    0,
                    time,
                    timeout,
                    turn,
                    tag,
                    "p",
                    1,
                    Option::<String>::None,
                    Option::<String>::None,
                    0
                ],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };
        assert!(scan(118, 10, false, "billing")?.is_empty());
        assert_eq!(
            scan(119, 10, false, "billing")?,
            vec![("a".into(), "".into(), 119, Some(3))]
        );
        assert!(scan(500, 10, false, "later")?.is_empty());
        assert_eq!(scan(500, 10, false, "")?.len(), 2);
        assert_eq!(scan(500, 0, false, "billing")?[0].2, 5);
        assert_eq!(scan(500, 0, true, "")?.len(), 3);
        assert!(scan(500, 0, true, "billing")?.is_empty());
        c.execute("INSERT INTO online VALUES('app','p',1,'a','')", [])?;
        assert!(scan(500, 10, false, "billing")?.is_empty());
        Ok(())
    }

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
