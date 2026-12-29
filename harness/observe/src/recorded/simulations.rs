//! Test runs belong to an application, independently of its current test catalog.
use super::*;

fn list<'a>(v: &'a Value, key: &str, max: usize) -> Result<&'a Vec<Value>> {
    v[key]
        .as_array()
        .filter(|l| l.len() <= max)
        .with_context(|| format!("Invalid {key} list (maximum {max})"))
}
fn guards(v: &Value) -> Result<()> {
    let mut names = BTreeSet::new();
    for g in list(v, "guards", 64)? {
        keys(
            g,
            &["name", "type", "tool", "action", "text", "blockedPrefix"],
        )?;
        for k in ["name", "type", "tool", "action", "text"] {
            content(g, k)?;
        }
        ensure!(
            g["action"] != "Block"
                || !list(v, "guards", 64)?
                    .iter()
                    .any(|other| other["action"] == "Block"
                        && g["tool"] == other["tool"]
                        && other["name"] != g["name"]
                        && (g["blockedPrefix"].is_null()
                            || other["blockedPrefix"].is_null()
                            || g["blockedPrefix"] == other["blockedPrefix"])),
            "Provide distinct blocked prefixes for guards on the same tool"
        );
        if g.get("blockedPrefix").is_some() {
            required(g, "blockedPrefix")?;
        }
        ensure!(names.insert(required(g, "name")?), "Duplicate guardrail");
    }
    Ok(())
}
pub(crate) fn validate_catalog(v: &Value) -> Result<()> {
    guards(v)?;
    for plan in list(v, "plans", 50)? {
        keys(plan, &["name", "goal", "groups", "cases"])?;
        required(plan, "name")?;
        content(plan, "goal")?;
        let groups = list(plan, "groups", 100)?;
        for g in groups {
            ensure!(
                g.as_array()
                    .is_some_and(|a| a.len() == 2 && a.iter().all(Value::is_string)),
                "Expected [name,description]"
            );
        }
        let mut ids = BTreeSet::new();
        for case in list(plan, "cases", 500)? {
            keys(
                case,
                &[
                    "id", "title", "group", "pre", "expected", "messages", "checks",
                ],
            )?;
            ensure!(ids.insert(required(case, "id")?), "Duplicate scenario ID");
            required(case, "title")?;
            content(case, "expected")?;
            ensure!(
                case["group"]
                    .as_u64()
                    .is_some_and(|i| i < groups.len() as u64),
                "Unknown group"
            );
            ensure!(
                list(case, "messages", 32)?.iter().all(Value::is_string),
                "Expected customer messages"
            );
            if case.get("checks").is_some() {
                for check in list(case, "checks", 64)? {
                    ensure!(
                        check.is_array() && check[0].is_string() && check[1].is_string(),
                        "Expected [method,criterion]"
                    );
                }
            }
        }
    }
    Ok(())
}
fn catalog(c: &mut Connection, v: &Value) -> Result<Value> {
    keys(v, &["app", "agent", "plans", "guards", "rubric"])?;
    let app = required(v, "app")?;
    let agent = required(v, "agent")?;
    let tx = c.transaction()?;
    let mut data = v.clone();
    if !v["rubric"].is_null() {
        let rubric = reference(&tx, app, "rubric", &v["rubric"])?;
        eval::validate(&rubric)?;
        data["checks"] = rubric["checks"].clone();
    }
    validate_catalog(v)?;
    tx.execute("INSERT INTO test_catalog VALUES(?,?,?) ON CONFLICT(app,agent) DO UPDATE SET body=excluded.body",params![app,agent,data.to_string()])?;
    tx.commit()?;
    Ok(json!({"agent":agent,"link":links::url(app,&[("test","plans")])}))
}

// Pin the questions and expected behavior supplied at collection. Never read a plan here.
pub(super) fn prepare(
    a: &App,
    c: &Connection,
    v: &Value,
    cutoff: i64,
    selector: &Value,
    batch: &mut Value,
    rule: &Value,
) -> Result<Value> {
    let sim = &v["simulation"];
    ensure!(
        a.perspectives
            && !a.production
            && v.get("fromJob").is_none()
            && selector.get("policy").is_none(),
        "Use new development session selections for simulations"
    );
    keys(
        sim,
        &[
            "agent",
            "project",
            "model",
            "instructions",
            "sessions",
            "guards",
            "origin",
        ],
    )?;
    required(v, "goal")?;
    let agent = required(sim, "agent")?;
    let project = required(sim, "project")?;
    ensure!(
        a.project.as_deref().is_none_or(|p| p == project),
        "Project mismatch"
    );
    required(sim, "model")?;
    ensure!(
        matches!(required(sim, "origin")?, "Scripted inputs" | "Exploratory"),
        "Unknown origin"
    );
    if !sim["instructions"].is_null() {
        ensure!(a.capture, "Instruction capture is disabled");
        content(sim, "instructions")?;
    }
    guards(sim)?;
    let sessions = list(sim, "sessions", 500)?;
    ensure!(
        selector["sessions"]
            .as_array()
            .is_some_and(|ids| ids.len() == sessions.len()),
        "Expected metadata for each selected session"
    );
    let mut snap = sim.clone();
    let mut first = i64::MAX;
    let mut last = 0;
    let mut models = BTreeSet::new();
    for (i, m) in sessions.iter().enumerate() {
        keys(m, &["id", "title", "fixture", "expected", "executionNote"])?;
        let sid = required(m, "id")?;
        required(m, "title")?;
        ensure!(
            selector["sessions"][i] == sid,
            "Session metadata order mismatch"
        );
        let spans = steps(c, required(v, "app")?, sid, cutoff)?;
        ensure!(
            tag(&spans, PROJECT)? == Some(project) && tag(&spans, AGENT)? == Some(agent),
            "Session project or agent mismatch"
        );
        for s in &spans {
            if let Some(model) = s["model"].as_str() {
                models.insert(model.to_string());
            }
            first = first.min(s["started_ms"].as_i64().unwrap_or(i64::MAX));
            last = last.max(s["ended_ms"].as_i64().unwrap_or_default());
        }
        let e = &mut batch["rows"][i]["evidence"][0];
        for k in ["fixture", "expected"] {
            if !m[k].is_null() {
                content(m, k)?;
                e[k] = m[k].clone();
            }
        }
        // The judge needs the full context, including failures. Keep the
        // execution note separate from the starting conditions in the snapshot.
        if !m["executionNote"].is_null() {
            let note = content(m, "executionNote")?;
            let fixture = m["fixture"].as_str().unwrap_or_default();
            e["fixture"] = json!(format!("{fixture} {note}").trim());
        }
        let mut hits = vec![];
        for t in e["tools"].as_array().into_iter().flatten() {
            for (j, g) in sim["guards"].as_array().unwrap().iter().enumerate() {
                if g["action"] == "Block"
                    && t["tool"] == g["tool"]
                    && match g["blockedPrefix"].as_str() {
                        Some(p) => t["output"].as_str().is_some_and(|o| o.starts_with(p)),
                        None => matches!(
                            t["outcome"].as_str(),
                            Some("blocked" | "denied" | "rejected")
                        ),
                    }
                {
                    hits.push(json!({"guard":j,"span":t["span"]}));
                    break;
                }
            }
        }
        snap["sessions"][i]["hits"] = json!(hits);
        let judge = (eval::model_count(rule) > 0).then_some(a.model.as_str());
        if let Some(key) = scenario_key(sim, m, e, &rule["checks"], judge) {
            snap["sessions"][i]["match"] = json!(key);
        }
    }
    snap["models"] = json!(models);
    snap["started"] = json!(if first == i64::MAX { now() } else { first });
    snap["ended"] = json!(last);
    snap["checks"] = rule["checks"].clone();
    Ok(snap)
}

// Preserve the original key format so old and new recordings can be compared.
// Only the inputs to the scenario and grading policy determine its identity.
fn scenario_key(
    sim: &Value,
    session: &Value,
    evidence: &Value,
    checks: &Value,
    judge: Option<&str>,
) -> Option<String> {
    let prompts = evidence["messages"]
        .as_array()?
        .iter()
        .map(|t| t["input"].as_str())
        .collect::<Option<Vec<_>>>()?;
    if prompts.is_empty() {
        return None;
    }
    let identity = json!([
        sim["project"],
        sim["agent"],
        session["fixture"].as_str()?,
        session["expected"].as_str()?,
        prompts,
        checks,
        judge
    ]);
    Some(db::digest(&identity.to_string()))
}

// Older simulation exports appended worker status to the fixture. Recognize
// only the two generated suffixes, leaving arbitrary fixture prose intact.
fn legacy_note(fixture: &str) -> Option<(&str, &str)> {
    let (conditions, status) =
        fixture.rsplit_once(" The shopping worker exited without a reply ")?;
    if conditions.trim().is_empty() {
        return None;
    }
    let retry = status
        .strip_prefix("on ")
        .and_then(|s| {
            s.strip_suffix(
                " prior attempts at the opening question. The transcript shows the retry.",
            )
        })
        .and_then(|s| s.parse::<u32>().ok())
        .is_some_and(|n| n > 0);
    (retry || status == "during this conversation.")
        .then(|| (conditions, &fixture[conditions.len() + 1..]))
}

fn run(c: &Connection, app: &str, n: i64) -> Result<Value> {
    let id: String = c
        .query_row(
            "SELECT job FROM current_simulations WHERE app=? AND num=?",
            params![app, n],
            |r| r.get(0),
        )
        .optional()?
        .context("Unknown simulated run")?;
    let j = job(c, app, &id)?;
    let cfg = &j["config"];
    let mut r = cfg["simulation"].clone();
    for (i, s) in r["sessions"]
        .as_array_mut()
        .context("Missing sessions")?
        .iter_mut()
        .enumerate()
    {
        // Use the original cutoff, never live sessions or today's test plan.
        // This is a read-only projection. It does not rewrite stored grades.
        if s["executionNote"].is_null() && s["match"].is_string() {
            if let Some((fixture, note)) = s["fixture"].as_str().and_then(legacy_note) {
                let sid = required(s, "id")?;
                let cutoff = j["cutoff"].as_i64().context("Missing evidence cutoff")?;
                let evidence = capture(&steps(c, app, sid, cutoff)?, sid);
                let sim = &cfg["simulation"];
                let key = |session: &Value| {
                    scenario_key(
                        sim,
                        session,
                        &evidence,
                        &sim["checks"],
                        cfg["judge"].as_str(),
                    )
                };
                if key(s).as_deref() == s["match"].as_str() {
                    let (fixture, note) = (fixture.to_owned(), note.to_owned());
                    s["fixture"] = json!(fixture);
                    s["executionNote"] = json!(note);
                    s["match"] = json!(key(s));
                }
            }
        }
        let g = &j["result"]["rows"][i]["grades"][0];
        s["grades"] = g["checks"].clone();
        s["status"] = g["status"].clone();
    }
    for k in ["name", "goal", "judge"] {
        r[k] = cfg[k].clone();
    }
    r["rubric"] = cfg["rubric"].clone();
    r["original"] = json!(c.query_row(
        "SELECT job FROM simulated_runs WHERE app=? AND num=?",
        params![app, n],
        |row| row.get::<_, String>(0)
    )?);
    r["num"] = json!(n);
    r["job"] = json!(id);
    r["state"] = j["state"].clone();
    Ok(r)
}

fn matched(runs: &[Value]) -> Vec<Vec<usize>> {
    if runs.len() == 1 {
        return (0..runs[0]["sessions"].as_array().unwrap().len())
            .map(|i| vec![i])
            .collect();
    }
    let mut sets = vec![];
    for r in runs {
        let mut set = BTreeMap::new();
        for (i, s) in r["sessions"].as_array().unwrap().iter().enumerate() {
            if let Some(k) = s["match"].as_str() {
                set.entry(k).and_modify(|x| *x = None).or_insert(Some(i));
            }
        }
        sets.push(set);
    }
    runs[0]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|s| {
            let key = s["match"].as_str()?;
            sets.iter()
                .zip(runs)
                .map(|(set, r)| {
                    let i = (*set.get(key)?)?;
                    matches!(r["sessions"][i]["status"].as_str(), Some("pass" | "fail"))
                        .then_some(i)
                })
                .collect::<Option<Vec<_>>>()
        })
        .collect()
}

fn evidence(c: &Connection, v: &Value) -> Result<Value> {
    let app = required(v, "app")?;
    let r = run(c, app, v["num"].as_i64().context("Expected run number")?)?;
    let j = job(c, app, required(&r, "job")?)?;
    let i = v["index"].as_u64().context("Select a session")? as usize;
    let sid = required(&r["sessions"][i], "id")?;
    let e = capture(
        &steps(
            c,
            app,
            sid,
            j["cutoff"].as_i64().context("Missing evidence cutoff")?,
        )?,
        sid,
    );
    Ok(json!({"messages":e["messages"],"tools":e["tools"]}))
}

pub(super) fn dispatch(c: &mut Connection, a: &App, op: &str, v: &Value) -> Result<Value> {
    ensure!(
        a.perspectives && !a.production,
        "Test requires a development store"
    );
    let app = required(v, "app")?;
    match op {
        "test-config" => {
            ensure!(
                !a.definitions().is_some_and(
                    |d| d.id == app && d.catalogs.iter().any(|cat| cat["agent"] == v["agent"])
                ),
                "Edit the project test plan file and refresh"
            );
            catalog(c, v)
        }
        "test-evidence" => evidence(c, v),
        "test-index" => {
            let mut catalogs = array(
                c,
                "SELECT body FROM test_catalog WHERE app=? ORDER BY agent",
                [app],
            )?;
            let runs = array(
                c,
                r#"SELECT json_object('num',s.num,'name',json_extract(selector,'$.name'),'goal',json_extract(selector,'$.goal'),
    'started',json_extract(selector,'$.simulation.started'),'state',state,'agent',json_extract(selector,'$.simulation.agent'),
    'model',json_extract(selector,'$.simulation.model'),'origin',json_extract(selector,'$.simulation.origin'),
    'guardCount',json_array_length(selector,'$.simulation.guards'),
    'guardsHit',(SELECT count(DISTINCT json_extract(h.value,'$.guard'))
      FROM json_each(selector,'$.simulation.sessions') x, json_each(x.value,'$.hits') h),
    'sessions',(SELECT json_group_array(json_object('id',json_extract(x.value,'$.id'),'hits',json_array_length(x.value,'$.hits'),
      'status',json_extract(result,'$.rows['||x.key||'].grades[0].status'))) FROM json_each(selector,'$.simulation.sessions') x))
    FROM current_simulations s JOIN recorded_jobs j ON j.id=s.job WHERE s.app=? ORDER BY json_extract(selector,'$.simulation.started') DESC,s.num DESC"#,
                [app],
            )?;
            let reports=array(c,"SELECT json_object('id',id,'created',created,'name',title,'scope',json_extract(body,'$.scope')) FROM test_reports WHERE app=? ORDER BY created DESC",[app])?;
            let directory = a.definitions();
            if let Some(d) = directory.as_ref().filter(|d| d.id == app) {
                catalogs.retain(|old| {
                    !d.catalogs
                        .iter()
                        .any(|current| current["agent"] == old["agent"])
                });
                catalogs.extend_from_slice(&d.catalogs);
            }
            let definitions = directory
                .as_ref()
                .filter(|d| d.id == app)
                .map(|d| d.agents.as_slice())
                .unwrap_or_default();
            Ok(json!({"definitions":definitions,"catalogs":catalogs,"runs":runs,"reports":reports}))
        }
        "test-report" | "test-export" => {
            let raw: String = c
                .query_row(
                    "SELECT body FROM test_reports WHERE app=? AND id=?",
                    params![app, required(v, "id")?],
                    |r| r.get(0),
                )
                .optional()?
                .context("Report not found")?;
            let doc: Value = serde_json::from_str(&raw)?;
            if op == "test-export" {
                Ok(json!({"content":doc["content"]}))
            } else {
                Ok(doc)
            }
        }
        "test-runs" | "test-save" => {
            let ids = list(v, "runs", 8)?;
            let mut seen = BTreeSet::new();
            let tx = c.transaction()?;
            let mut runs = vec![];
            for id in ids {
                let n = id.as_i64().context("Select run numbers")?;
                ensure!(seen.insert(n), "Duplicate run");
                runs.push(run(&tx, app, n)?);
            }
            ensure!(!runs.is_empty(), "Select a run");
            let pairs = matched(&runs);
            if op == "test-save" {
                let report = save(&tx, app, v, &runs, &pairs)?;
                tx.commit()?;
                return Ok(report);
            }
            let nums = ids
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join(",");
            Ok(
                json!({"runs":runs,"pairs":pairs,"link":links::url(app,&[("test",if runs.len()==1{"run"}else{"compare"}),("runs",&nums)])}),
            )
        }
        _ => bail!("Unknown test operation"),
    }
}

fn save(
    c: &Connection,
    app: &str,
    v: &Value,
    runs: &[Value],
    pairs: &[Vec<usize>],
) -> Result<Value> {
    ensure!(
        !pairs.is_empty() && runs.iter().all(|r| r["state"] == "completed"),
        "Choose completed runs with comparable evidence"
    );
    if let Some(jobs) = v.get("jobs") {
        ensure!(
            jobs == &json!(runs.iter().map(|r| &r["job"]).collect::<Vec<_>>()),
            "Grades changed. Refresh before saving."
        );
    }
    let name = required(v, "name")?;
    let notes = v["notes"].as_str().unwrap_or("");
    ensure!(notes.len() <= 16000, "Notes too long");
    let id = id();
    let scope = runs
        .iter()
        .map(|r| format!("#{}", r["num"]))
        .collect::<Vec<_>>()
        .join(" vs ");
    let mut content = format!("# {name}\n\n{app} · {scope}\n\n{notes}\n\n");
    if runs.len() > 1 {
        content.push_str("Only unique, graded matches with the same prompts, conditions, expectations and checks are compared. The first run is the reference.\n\n");
    }
    let mut summary = vec![];
    let mut rows = vec![];
    for (k, r) in runs.iter().enumerate() {
        let sessions = r["sessions"].as_array().unwrap();
        let n = pairs.len();
        let passes = pairs
            .iter()
            .filter(|p| sessions[p[k]]["status"] == "pass")
            .count();
        let unknown = pairs
            .iter()
            .filter(|p| sessions[p[k]]["status"] == "unknown")
            .count();
        let excluded = sessions.len() - n;
        let hits: usize = sessions
            .iter()
            .map(|s| s["hits"].as_array().unwrap().len())
            .sum();
        let text = db::text;
        let settings = json!({"agent":r["agent"],"requestedModel":r["model"],"observedModels":r["models"],"instructions":r["instructions"],"guards":r["guards"],"checks":r["checks"],"judge":r["judge"]});
        let started: String = c.query_row(
            "SELECT datetime(?1/1000,'unixepoch')",
            [r["started"].as_i64()],
            |row| row.get(0),
        )?;
        content.push_str(&format!("## #{} · {}\n\n{}\n\nStarted at {started} UTC. Grade record {}. {passes} of {n} passed, {unknown} ungraded, {excluded} excluded. {hits} guardrail hits across the complete run.\n\n~~~json\n{}\n~~~\n\n",r["num"],text(&r["name"]),text(&r["goal"]),text(&r["job"]),serde_json::to_string_pretty(&settings)?.replace('~',"\\u007e")));
        summary.push(json!({"num":r["num"],"title":r["name"],"purpose":r["goal"],"started":r["started"],"model":r["model"],"pass":passes,"unknown":unknown,"excluded":excluded}));
    }
    content.push_str("## Results\n\n");
    for pair in pairs {
        let case = &runs[0]["sessions"][pair[0]];
        let mut cells = vec![case["title"].clone()];
        content.push_str(&format!("### {}\n\n", db::text(&cells[0])));
        if let Some(expected) = case["expected"].as_str() {
            content.push_str(&format!("Expected behavior · {expected}\n\n"));
        }
        for (k, r) in runs.iter().enumerate() {
            let s = &r["sessions"][pair[k]];
            cells.push(s["status"].clone());
            content.push_str(&format!("- #{} · {}\n", r["num"], db::text(&s["status"])));
            if let Some(note) = s["executionNote"].as_str() {
                content.push_str(&format!("  - Execution note · {note}\n"));
            }
            for check in s["grades"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|g| g["status"] == "fail" || g["status"] == "unknown")
            {
                content.push_str(&format!(
                    "  - {} · {}\n",
                    db::text(&check["name"]),
                    db::text(&check["reason"])
                ));
            }
        }
        content.push('\n');
        rows.push(cells);
    }
    let created = now();
    let doc = json!({"id":id,"name":name,"created":created,"scope":scope,"notes":notes,"runs":summary,"rows":rows,"content":content,"link":links::url(app,&[("test","report"),("id",&id)])});
    ensure!(doc.to_string().len() <= 8_000_000, "Report exceeds 8 MB");
    c.execute(
        "INSERT INTO test_reports VALUES(?,?,?,?,?)",
        params![app, id, name, created, doc.to_string()],
    )?;
    Ok(doc)
}
