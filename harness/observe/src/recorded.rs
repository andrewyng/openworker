//! Recorded evaluation only. Never accepts an executor, executable pin or callback.
use super::*;
use db::{array, required};
use std::collections::{BTreeMap, BTreeSet};

mod reports;
pub(super) mod simulations;
const PROJECT: &str = "openworker.project.id";
const AGENT: &str = "openworker.agent.id";
const VAR: &str = "openworker.variation.id";
const RUN: &str = "openworker.run.id";
const TEST_SET: &str = "openworker.test_set.id";
const REV: &str = "openworker.test_set.revision";
const CASE: &str = "openworker.case.id";
pub fn correlation_key(k: &str) -> bool {
    matches!(k, PROJECT | AGENT | VAR | RUN | TEST_SET | REV | CASE)
}

fn keys(v: &Value, allowed: &[&str]) -> Result<()> {
    ensure!(
        v.as_object()
            .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str()))),
        "Unexpected request field"
    );
    Ok(())
}
fn reference(c: &Connection, app: &str, kind: &str, r: &Value) -> Result<Value> {
    keys(r, &["id", "rev"])?;
    db::get(
        c,
        app,
        kind,
        required(r, "id")?,
        r["rev"]
            .as_i64()
            .filter(|v| *v > 0)
            .context("Pin a positive revision")?,
    )
}
fn content<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 32000)
        .context("Missing or oversized test content")
}
fn inputs(case: &Value) -> Result<Vec<&str>> {
    ensure!(
        case["messages"].is_null() || case["messages"].is_array(),
        "Expected messages array"
    );
    if let Some(turns) = case["messages"].as_array().filter(|x| !x.is_empty()) {
        ensure!(turns.len() <= 32, "Too many user turns");
        turns.iter().map(|m| content(m, "input")).collect()
    } else {
        Ok(vec![content(case, "input")?])
    }
}
fn cases(d: &Value) -> Result<BTreeMap<String, &Value>> {
    let mut map = BTreeMap::new();
    for c in d["cases"].as_array().context("Expected cases")? {
        let id = required(c, "id")?.to_owned();
        ensure!(map.insert(id, c).is_none(), "Duplicate test set case ID");
        ensure!(
            inputs(c)?[0] == content(c, "input")? || inputs(c)?.join("\n") == content(c, "input")?,
            "First input must match the first turn"
        );
        content(c, "expected")?;
    }
    ensure!(
        (1..=500).contains(&map.len()),
        "Use 1–500 distinct test cases"
    );
    Ok(map)
}
// Only explicitly allowed inputs leave the quality store for application testing.
fn export(d: &Value) -> Result<Value> {
    let mut rows = vec![];
    for (id, c) in cases(d)? {
        rows.push(json!({"id":id,"inputs":inputs(c)?}));
    }
    Ok(json!(rows))
}
fn asset(c: &mut Connection, a: &App, mut v: Value, apply: bool) -> Result<Value> {
    keys(&v, &["app", "name", "kind", "id", "rev", "data", "plan"])?;
    let kind = required(&v, "kind")?;
    let key = required(&v, "id")?;
    required(&v, "app")?;
    let rev = v["rev"]
        .as_i64()
        .filter(|n| *n >= 0)
        .context("Set rev to 0 for new assets or the last saved revision")?;
    ensure!(
        !key.starts_with("repo-")
            && key.len() <= 128
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Invalid asset ID"
    );
    required(&v, "name")?;
    let count = match kind {
        "test_set" => cases(&v["data"])?.len(),
        "rubric" => {
            eval::validate(&v["data"])?;
            v["data"]["checks"].as_array().unwrap().len()
        }
        _ => bail!("Use test set or rubric"),
    };
    let plan = v.as_object_mut().unwrap().remove("plan");
    let digest = db::digest(&v.to_string());
    if !apply {
        let latest: i64 = c.query_row(
            "SELECT coalesce(max(rev),0) FROM docs WHERE app=? AND kind=? AND id=?",
            params![v["app"].as_str(), v["kind"].as_str(), v["id"].as_str()],
            |r| r.get(0),
        )?;
        ensure!(latest == rev, "Expected latest revision {latest}");
        return Ok(
            json!({"plan":digest,"kind":v["kind"],"id":v["id"],"base":rev,"items":count,"name":v["name"]}),
        );
    }
    ensure!(
        plan == Some(json!(digest)),
        "Review the current plan before apply"
    );
    api::save_data(c, a, v, true)
}

fn tag<'a>(rows: &'a [Value], key: &str) -> Result<Option<&'a str>> {
    let mut value = None;
    for step in rows {
        for object in [&step["attributes"], &step["resource"]] {
            if let Some(raw) = object.get(key) {
                let t = raw
                    .as_str()
                    .filter(|v| !v.trim().is_empty() && v.len() <= 512)
                    .context("Invalid correlation value")?;
                ensure!(
                    value.is_none() || value == Some(t),
                    "Conflicting {key} on one session"
                );
                value = Some(t)
            }
        }
    }
    Ok(value)
}
fn steps(c: &Connection, app: &str, sid: &str, cutoff: i64) -> Result<Vec<Value>> {
    let rows = array(
        c,
        "SELECT data FROM spans WHERE app=? AND sid=? AND seq<=? ORDER BY start,seq LIMIT 2001",
        params![app, sid, cutoff],
    )?;
    ensure!(
        !rows.is_empty() && rows.len() <= 2000,
        "Missing session or over 2,000 spans"
    );
    Ok(rows)
}
fn capture(rows: &[Value], sid: &str) -> Value {
    let mut evidence = eval::capture(rows, sid);
    let cost: Option<f64> = rows
        .iter()
        .filter(|s| s["model"].is_string())
        .map(|s| s["cost"].as_f64())
        .sum();
    if rows.iter().any(|s| s["model"].is_string()) {
        evidence["costUsd"] = json!(cost);
    }
    // An absent call cannot be inferred from partial instrumentation.
    evidence["strictCoverage"] = json!(true);
    evidence
}
fn scoped_capture(c: &Connection, app: &str, sid: &str, cutoff: i64, row: &Value) -> Result<Value> {
    let mut s = steps(c, app, sid, cutoff)?;
    if let Some(turn) = row["unit"].as_str() {
        s.retain(|x| eval::turn_id(x) == Some(turn));
    }
    Ok(capture(&s, sid))
}
fn selection(c: &Connection, v: &Value, cutoff: i64) -> Result<Value> {
    let app = required(v, "app")?;
    let mut bytes = 0;
    let mut read = |sid: &str| -> Result<Vec<Value>> {
        let s = steps(c, app, sid, cutoff)?;
        bytes += s.iter().map(|x| x.to_string().len()).sum::<usize>();
        ensure!(
            bytes <= 32_000_000,
            "Narrow this selection to at most 32 MB"
        );
        Ok(s)
    };
    if let Some(ids) = v.get("sessions") {
        keys(v, &["app", "sessions", "policy"])?;
        let policy = if let Some(key) = v.get("policy") {
            Some(reference(c, app, "policy", key)?)
        } else {
            None
        };
        let list = ids.as_array().context("Expected session IDs")?;
        let mut seen = BTreeSet::new();
        ensure!((1..=500).contains(&list.len()), "Select 1–500 sessions");
        let mut rows = vec![];
        for id in list {
            let sid = id.as_str().context("Expected session ID")?;
            ensure!(seen.insert(sid), "Duplicate session ID");
            let data = read(sid)?;
            if let Some(p) = &policy {
                ensure!(
                    tag(&data, PROJECT)? == p["project"].as_str()
                        && tag(&data, AGENT)? == p["agent"].as_str(),
                    "Selected evidence belongs to another project or agent"
                );
                if p["scope"] == "turn" {
                    let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
                    for step in data {
                        let key = eval::turn_id(&step)
                            .context("Missing turn identity")?
                            .to_owned();
                        groups.entry(key).or_default().push(step);
                    }
                    for (unit, turn) in groups {
                        ensure!(rows.len() < 500, "Select at most 500 turns");
                        rows.push(json!({"case":format!("{sid} · {unit}"),"unit":unit,"evidence":[capture(&turn,sid)]}));
                    }
                    continue;
                }
            }
            rows.push(json!({"case":sid,"evidence":[capture(&data,sid)]}));
        }
        return Ok(json!({"rows":rows,"observed":[rows.len()],"paired":false}));
    }
    keys(v, &["app", "project", "agent", "test_set", "sides"])?;
    let test_set = reference(c, app, "test_set", &v["test_set"])?;
    let expected = cases(&test_set)?;
    let project = required(v, "project")?;
    let agent = required(v, "agent")?;
    let test_set_id = required(&v["test_set"], "id")?;
    let rev = v["test_set"]["rev"].to_string();
    let sides = v["sides"].as_array().context("Select one to eight sides")?;
    ensure!((1..=8).contains(&sides.len()), "Select one to eight sides");
    ensure!(
        sides
            .iter()
            .enumerate()
            .all(|(i, s)| !sides[..i].contains(s)),
        "Select distinct runs or variations"
    );
    let mut matched: BTreeMap<String, Vec<Vec<Value>>> = expected
        .keys()
        .map(|k| (k.clone(), vec![vec![]; sides.len()]))
        .collect();
    let mut counts = vec![];
    let mut excluded = vec![];
    for (i, side) in sides.iter().enumerate() {
        keys(side, &["run", "variation"])?;
        let run = required(side, "run")?;
        let variation = required(side, "variation")?;
        let ids = array(
            c,
            r#"SELECT DISTINCT json_quote(sid) FROM spans WHERE app=?1 AND seq<=?2 AND
            (json_extract(data,'$.attributes."openworker.run.id"')=?3 OR json_extract(data,'$.resource."openworker.run.id"')=?3)
            ORDER BY 1 LIMIT 2001"#,
            params![app, cutoff, run],
        )?;
        ensure!(ids.len() <= 2000, "Narrow the batch to 2,000 sessions");
        let mut revisions = BTreeSet::new();
        let mut n = 0;
        for id in ids {
            let sid = id.as_str().context("Session ID")?;
            let s = read(sid)?;
            if tag(&s, PROJECT)? != Some(project)
                || tag(&s, AGENT)? != Some(agent)
                || tag(&s, VAR)? != Some(variation)
                || tag(&s, RUN)? != Some(run)
            {
                continue;
            }
            if tag(&s, TEST_SET)? != Some(test_set_id) || tag(&s, REV)? != Some(rev.as_str()) {
                excluded.push(json!({"sid":sid,"reason":"Test set or revision mismatch","side":i}));
                continue;
            }
            let Some(key) = tag(&s, CASE)?.filter(|k| expected.contains_key(*k)) else {
                excluded.push(json!({"sid":sid,"reason":"Missing or unexpected case ID","side":i}));
                continue;
            };
            revisions.insert(tag(&s, "openworker.revision")?.map(str::to_owned));
            ensure!(
                revisions.len() <= 1,
                "Mixed variation revisions on a comparison side"
            );
            ensure!(
                !s.iter().any(|r| r["has_session"] == false),
                "Comparison requires explicit session IDs"
            );
            let mut case = capture(&s, sid);
            let actual: Vec<_> = case["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|m| m["input"].as_str())
                .collect();
            if actual != inputs(expected[key])? {
                case["gap"] = json!("Recorded inputs missing or different from the pinned case")
            }
            case["expected"] = expected[key]["expected"].clone();
            case["revision"] = json!(tag(&s, "openworker.revision")?);
            matched.get_mut(key).unwrap()[i].push(case);
            n += 1;
        }
        counts.push(n)
    }
    let mut rows = vec![];
    for (key, samples) in matched {
        let mut row = json!({"case":key});
        if samples.iter().any(|x| x.len() != 1) {
            row["gap"] = json!(if samples.iter().any(|x| x.len() > 1) {
                "duplicate"
            } else {
                "missing"
            });
            row["attempts"] = json!(samples
                .iter()
                .map(|x| x.iter().map(|v| &v["source"]).collect::<Vec<_>>())
                .collect::<Vec<_>>());
        } else {
            row["evidence"] = json!(samples.into_iter().flatten().collect::<Vec<_>>())
        }
        rows.push(row)
    }
    Ok(json!({"rows":rows,"observed":counts,"paired":sides.len()>=2,"excluded":excluded}))
}

fn preview(batch: &Value, rule: &Value) -> Value {
    let mut rows = vec![];
    let mut n = 0;
    for r in batch["rows"].as_array().unwrap() {
        let sessions:Vec<_>=r["evidence"].as_array().into_iter().flatten().map(|e|{
            if e["gap"].is_null(){n+=1;}
            json!({"id":e["source"],"inputGap":e["gap"],"hasReply":!e["reply"].is_null(),"toolCoverage":e["toolCoverage"]})
        }).collect();
        rows.push(
            json!({"case":r["case"],"gap":r["gap"],"attempts":r["attempts"],"sessions":sessions}),
        )
    }
    json!({"cases":rows.len(),"rows":rows,"observed":batch["observed"],"excluded":batch["excluded"],"maxJudgeCalls":n*eval::model_count(rule),"checks":rule["checks"].as_array().unwrap().len()})
}

async fn grade_batch(app: &App, mut batch: Value, rule: Value) -> Result<Value> {
    let _permit = app.work.acquire().await?;
    for row in batch["rows"].as_array_mut().unwrap() {
        if !row["gap"].is_null() {
            continue;
        }
        let mut grades = vec![];
        let evidence = row.as_object_mut().unwrap().remove("evidence").unwrap();
        for e in evidence.as_array().unwrap() {
            let mut g = if e["gap"].is_null() {
                eval::grade(app, &rule, e).await
            } else {
                json!({"status":"unknown","reason":e["gap"]})
            };
            let obj = g.as_object_mut().unwrap();
            obj.remove("reply");
            obj.remove("tools");
            g["session"] = e["source"].clone();
            g["toolSpan"] = e["tools"][0]["span"].clone();
            g["firstTurn"] = e["messages"][0]["turn"].clone();
            g["costUsd"] = e["costUsd"].clone();
            g["revision"] = e["revision"].clone();
            g["spans"] = json!(["messages", "tools"]
                .iter()
                .flat_map(|k| e[k].as_array().into_iter().flatten())
                .flat_map(|m| std::iter::once(&m["span"])
                    .chain(m.get("outputSpan").filter(|out| **out != m["span"])))
                .collect::<Vec<_>>());
            grades.push(g)
        }
        row["grades"] = json!(grades);
    }
    summarize(batch)
}

fn summarize(mut batch: Value) -> Result<Value> {
    let paired = batch["paired"] == true;
    let (
        mut known,
        mut missing,
        mut duplicate,
        mut unknown,
        mut improved,
        mut regressed,
        mut left,
        mut right,
    ) = (0, 0, 0, 0, 0, 0, 0, 0);
    let size = batch["observed"].as_array().map_or(1, Vec::len);
    let mut passes = vec![0i32; size];
    let rows = batch["rows"].as_array_mut().unwrap();
    let total = rows.len();
    for row in rows {
        if row["gap"] == "missing" {
            missing += 1;
            continue;
        }
        if row["gap"] == "duplicate" {
            duplicate += 1;
            continue;
        }
        let grades = row["grades"].as_array().context("Missing grades")?;
        ensure!(grades.len() == size, "Incomplete grade row");
        let outcome = if grades.iter().any(|g| g["status"] == "unknown") {
            unknown += 1;
            json!("unknown")
        } else {
            known += 1;
            let l = paired && grades[0]["status"] == "pass";
            for (index, g) in grades.iter().enumerate() {
                passes[index] += i32::from(g["status"] == "pass");
            }
            let r = grades.last().unwrap()["status"] == "pass";
            left += i32::from(l);
            right += i32::from(r);
            if paired && l != r {
                if l {
                    regressed += 1;
                    json!("regressed")
                } else {
                    improved += 1;
                    json!("improved")
                }
            } else if r {
                json!("passed")
            } else {
                json!("failed")
            }
        };
        if size > 2 && outcome != "unknown" {
            let passed = grades.iter().filter(|g| g["status"] == "pass").count();
            row["outcome"] = json!(if passed == size {
                "passed"
            } else if passed == 0 {
                "failed"
            } else {
                "mixed"
            });
        } else {
            row["outcome"] = outcome;
        }
    }
    let rate = |n: i32| {
        if known == 0 {
            Value::Null
        } else {
            json!(n as f64 / known as f64)
        }
    };
    batch["summary"] = json!({"total":total,"comparable":known,"missing":missing,"duplicate":duplicate,"unknown":unknown,
        "passed":right,"failed":known-right,"passRate":rate(right)});
    if paired {
        let s = &mut batch["summary"];
        s["before"] = json!(left);
        s["beforeRate"] = rate(left);
        s["improved"] = json!(improved);
        s["regressed"] = json!(regressed);
    }
    if size > 2 {
        let sides: Vec<_> = passes
            .into_iter()
            .map(|n| json!({"passed":n,"failed":known-n,"passRate":rate(n)}))
            .collect();
        batch["summary"]["sides"] = json!(sides);
        batch["summary"]["referencePair"] = json!([0, size - 1]);
    }
    ensure!(batch.to_string().len() <= 24_000_000, "Report too large");
    Ok(batch)
}
fn job(c: &Connection, app: &str, id: &str) -> Result<Value> {
    let raw:String=c.query_row("SELECT json_object('id',id,'app',app,'created',created,'state',state,'cutoff',cutoff,'config',json(selector),'result',json(result)) FROM recorded_jobs WHERE app=? AND id=?",params![app,id],|r|r.get(0)).optional()?.context("Recorded job not found in this application")?;
    let mut value: Value = serde_json::from_str(&raw)?;
    links::report(&mut value);
    if value["config"]["simulation"].is_object() {
        let n: i64 = c.query_row(
            "SELECT num FROM simulated_runs WHERE app=?1 AND job=?2 UNION ALL SELECT g.num FROM simulation_regrades g JOIN simulated_runs s ON s.num=g.num WHERE s.app=?1 AND g.job=?2",
            params![app, id],
            |r| r.get(0),
        )?;
        value["num"] = json!(n);
        value["links"]["simulation"] = json!(links::url(
            app,
            &[("test", "run"), ("runs", &n.to_string())]
        ));
    }
    Ok(value)
}

struct Task {
    id: String,
    batch: Value,
    rule: Value,
}
fn enqueue(c: &mut Connection, a: &App, v: &Value, submit: bool) -> Result<(Value, Option<Task>)> {
    keys(
        v,
        &[
            "app",
            "name",
            "selector",
            "fromJob",
            "rubric",
            "key",
            "budget",
            "goal",
            "variationDetails",
            "simulation",
            "monitor",
        ],
    )?;
    let app = required(v, "app")?;
    let tx = c.transaction_with_behavior(if submit {
        rusqlite::TransactionBehavior::Immediate
    } else {
        rusqlite::TransactionBehavior::Deferred
    })?;
    let hash = db::digest(&v.to_string());
    if submit {
        let key = required(v, "key")?;
        ensure!(
            !(key.len() == 72
                && key.starts_with("compare-")
                && key[8..].bytes().all(|b| b.is_ascii_hexdigit())),
            "Reserved comparison key"
        );
        let existing = tx
            .query_row(
                "SELECT id,fingerprint FROM recorded_jobs WHERE app=? AND key=?",
                params![app, key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        if let Some((id, h)) = existing {
            ensure!(
                h == hash,
                "Idempotency key already used with different inputs"
            );
            return Ok((job(&tx, app, &id)?, None));
        }
    }
    let (selector, cutoff) = if v.get("fromJob").is_some() {
        ensure!(
            v.get("selector").is_none(),
            "Use either selector or fromJob"
        );
        let original = job(&tx, app, required(v, "fromJob")?)?;
        (
            original["config"]["selector"].clone(),
            original["cutoff"].as_i64().context("Missing cutoff")?,
        )
    } else {
        let mut s = v["selector"].clone();
        ensure!(
            s.is_object() && s.get("app").is_none(),
            "Select recorded sessions"
        );
        s["app"] = json!(app);
        (
            s,
            tx.query_row(
                "SELECT coalesce(max(seq),0) FROM spans WHERE app=?",
                [app],
                |r| r.get(0),
            )?,
        )
    };
    if let Some(key) = selector.get("policy") {
        ensure!(
            a.perspectives && !a.production,
            "Historical monitoring tests require Development mode"
        );
        let p = reference(&tx, app, "policy", key)?;
        ensure!(
            required(key, "id")?.starts_with("repo-online-")
                && a.project.as_deref() == p["project"].as_str()
                && p["removed"] != true
                && selector["sessions"].is_array(),
            "Choose a project policy and recorded sessions"
        );
        ensure!(
            p["rubric"] == v["rubric"],
            "Use the evaluator revision pinned by the policy"
        );
        let latest: i64 = tx.query_row(
            "SELECT max(rev) FROM docs WHERE app=? AND kind='policy' AND id=?",
            params![app, required(key, "id")?],
            |r| r.get(0),
        )?;
        ensure!(
            key["rev"] == latest,
            "Monitoring plan changed. Reload the policy."
        );
    }
    let rule = reference(&tx, app, "rubric", &v["rubric"])?;
    eval::validate(&rule)?;
    let mut batch = selection(&tx, &selector, cutoff)?;
    let previous = v["fromJob"]
        .as_str()
        .map(|id| job(&tx, app, id))
        .transpose()?;
    let is_regrade = previous.as_ref().is_some_and(|j| j["num"].is_number());
    let snapshot = if is_regrade {
        ensure!(
            v.get("simulation").is_none(),
            "Regrading preserves the original simulation"
        );
        let prior = &previous.as_ref().unwrap()["config"];
        let mut input = json!({"app":app,"goal":prior["goal"],"simulation":prior["simulation"]});
        let sim = &mut input["simulation"];
        for k in ["models", "started", "ended", "checks"] {
            sim.as_object_mut().unwrap().remove(k);
        }
        for item in sim["sessions"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove("match");
            item.as_object_mut().unwrap().remove("hits");
        }
        Some(simulations::prepare(
            a, &tx, &input, cutoff, &selector, &mut batch, &rule,
        )?)
    } else if v.get("simulation").is_some() {
        Some(simulations::prepare(
            a, &tx, v, cutoff, &selector, &mut batch, &rule,
        )?)
    } else {
        None
    };
    let coverage = preview(&batch, &rule);
    if !submit {
        return Ok((coverage, None));
    }
    let calls = coverage["maxJudgeCalls"].as_u64().unwrap();
    if calls > 0 {
        ensure!(
            a.judge.is_some() && !a.model.is_empty(),
            "No judge configured"
        );
        ensure!(
            v["budget"].as_u64().unwrap_or(0) >= calls,
            "Explicit judge budget too low"
        )
    }
    let original = previous;
    ensure!(
        original
            .as_ref()
            .is_none_or(|j| j["config"]["sources"].is_null()),
        "Regrade individual source runs, then compare again"
    );
    let inherited = original
        .as_ref()
        .map(|j| &j["config"])
        .unwrap_or(&Value::Null);
    let goal = v.get("goal").unwrap_or(&inherited["goal"]);
    let details = v
        .get("variationDetails")
        .unwrap_or(&inherited["variationDetails"]);
    reports::validate_details(goal, details, &selector)?;
    let mut config = json!({"goal":goal,"variationDetails":details,"name":required(v,"name")?,"selector":selector,"rubric":v["rubric"],"fromJob":v["fromJob"],"maxJudgeCalls":calls,"judge":(calls>0).then_some(&a.model)});
    if v["monitor"] == true || inherited["monitor"] == true {
        ensure!(
            a.monitoring
                && selector["sessions"].is_array()
                && selector.get("policy").is_none()
                && snapshot.is_none(),
            "Select observed sessions in Monitor"
        );
        config["monitor"] = json!(true);
    }
    if let Some(s) = snapshot {
        config["simulation"] = s;
        if is_regrade {
            config["name"] = inherited["name"].clone();
            config["goal"] = inherited["goal"].clone();
        }
    }
    let id = id();
    let active: i64 = tx.query_row(
        "SELECT count(*) FROM recorded_jobs WHERE state='running'",
        [],
        |r| r.get(0),
    )?;
    ensure!(active < 4, "Recorded queue full. Retry later.");
    tx.execute(
        "INSERT INTO recorded_jobs VALUES(?,?,?,?,?,'running',?,?,NULL)",
        params![
            id,
            app,
            required(v, "key")?,
            hash,
            now(),
            cutoff,
            config.to_string()
        ],
    )?;
    if is_regrade {
        tx.execute(
            "INSERT INTO simulation_regrades(num,job) VALUES(?,?)",
            params![original.unwrap()["num"].as_i64(), id],
        )?;
    } else if config["simulation"].is_object() {
        tx.execute(
            "INSERT INTO simulated_runs(app,job) VALUES(?,?)",
            params![app, id],
        )?;
    }
    tx.commit()?;
    Ok((job(c, app, &id)?, Some(Task { id, batch, rule })))
}
async fn finish(app: App, t: Task) {
    let result = grade_batch(&app, t.batch, t.rule).await;
    let (state, report) = match result {
        Ok(r) => ("completed", r),
        Err(err) => ("failed", json!({"error":err.to_string()})),
    };
    if app
        .query(move |c, _| {
            c.execute(
                "UPDATE recorded_jobs SET state=?, result=? WHERE id=?",
                params![state, report.to_string(), t.id],
            )?;
            Ok(())
        })
        .await
        .is_err()
    {
        eprintln!("Could not persist recorded job result")
    }
}

fn dispatch(c: &mut Connection, a: &App, op: &str, v: Value) -> Result<(Value, Option<Task>)> {
    let result = match op {
        op if op.starts_with("test-") => simulations::dispatch(c, a, op, &v)?,
        "compare" => reports::compare(c, &v)?,
        "reports" | "report" | "report-template" | "report-preview" | "report-save"
        | "report-export" => reports::dispatch(c, op, &v)?,
        "discover" => {
            keys(&v, &["app"])?;
            let apps=array(c,"SELECT json_quote(app) FROM (SELECT app FROM spans UNION SELECT app FROM docs UNION SELECT app FROM test_catalog) ORDER BY app",[])?;
            let app = v["app"].as_str().unwrap_or("");
            let docs=array(c,"SELECT json_object('kind',kind,'id',id,'rev',max(rev),'name',name) FROM docs WHERE app=? AND kind IN ('test_set','rubric') GROUP BY kind,id",[app])?;
            let sessions=array(c,"SELECT json_object('id',sid,'latest',max(end),'spans',count(*)) FROM spans WHERE app=? GROUP BY sid ORDER BY max(end) DESC LIMIT 100",[app])?;
            let jobs=array(c,"SELECT json_object('id',id,'name',json_extract(selector,'$.name'),'state',state,'created',created) FROM recorded_jobs WHERE app=? ORDER BY created DESC LIMIT 100",[app])?;
            let reviews=array(c,"SELECT json_object('id',r.id,'state',r.state,'session',o.sid,'policy',o.policy) FROM reviews r JOIN online o USING(id) WHERE o.app=? ORDER BY o.created DESC LIMIT 100",[app])?;
            let policies=array(c,"SELECT json_object('id',id,'name',name,'rev',rev,'project',json_extract(body,'$.project'),'agent',json_extract(body,'$.agent'),'scope',json_extract(body,'$.scope'),'rubric',json_extract(body,'$.rubric'),'tag',json_extract(body,'$.tag'),'sample',json_extract(body,'$.sample'),'active',json_extract(body,'$.active')) FROM docs d WHERE app=? AND kind='policy' AND rev=(SELECT max(rev) FROM docs WHERE app=d.app AND kind=d.kind AND id=d.id) AND json_extract(body,'$.removed') IS NOT 1",[app])?;
            let mut result = json!({"api":"v1","mode":if a.production{"prod"}else{"dev"},"apps":apps,"assets":docs,"recentSessions":sessions,"jobs":jobs,"reviews":reviews,"policies":policies,"capture":a.capture,"judge":a.judge.as_ref().map(|_|&a.model),"execution":false});
            links::discover(&mut result, app);
            result
        }
        "plan" | "apply" => asset(c, a, v, op == "apply")?,
        "export" => {
            keys(&v, &["app", "test_set"])?;
            let d = reference(c, required(&v, "app")?, "test_set", &v["test_set"])?;
            json!({"test_set":v["test_set"],"cases":export(&d)?})
        }
        "coverage" | "submit" => return enqueue(c, a, &v, op == "submit"),
        "result" => {
            keys(&v, &["app", "id"])?;
            job(c, required(&v, "app")?, required(&v, "id")?)?
        }
        _ => bail!("Unknown quality operation"),
    };
    Ok((result, None))
}
pub async fn handle(
    State(app): State<App>,
    axum::extract::Path(op): axum::extract::Path<String>,
    Json(v): Json<Value>,
) -> Reply {
    let (response, task) = app.query(move |c, a| dispatch(c, a, &op, v)).await?;
    if let Some(t) = task {
        tokio::spawn(finish(app, t));
    }
    Ok(Json(response))
}

// Resolve only the selected row against the original cutoff. The result and CLI
// stay compact, and late turns cannot replace the answer the reviewer sees.
pub(super) async fn evidence(State(app): State<App>, Json(v): Json<Value>) -> Reply {
    Ok(Json(
        app.query(move |c, _| {
            let service = required(&v, "app")?;
            let record = job(c, service, required(&v, "id")?)?;
            let cutoff = record["cutoff"].as_i64().context("Missing cutoff")?;
            let index = v["index"].as_u64().context("Select a case")? as usize;
            let row = &record["result"]["rows"][index];
            ensure!(row.is_object(), "Unknown case");
            let mut answers = vec![];
            for (side, g) in row["grades"].as_array().into_iter().flatten().enumerate() {
                let cutoff = record["config"]["sources"][side]["cutoff"]
                    .as_i64()
                    .unwrap_or(cutoff);
                let sid = required(g, "session")?;
                let e = scoped_capture(c, service, sid, cutoff, row)?;
                answers.push(json!({"input":e["input"],"reply":e["reply"]}));
            }
            let ds = &record["config"]["selector"]["test_set"];
            let mut expected = Value::Null;
            if !ds.is_null() {
                let set = reference(c, service, "test_set", ds)?;
                if let Some(case) = cases(&set)?.get(required(row, "case")?) {
                    expected = case["expected"].clone()
                }
            }
            Ok(json!({"answers":answers,"expected":expected}))
        })
        .await?,
    ))
}
