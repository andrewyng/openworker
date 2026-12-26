//! Read-only project inputs. Reconcile only on startup, after acquiring the writer lock.
pub(super) mod definitions;
use super::*;
use db::{required, text};
use std::{collections::BTreeSet, fs, path::Path};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Policy {
    id: String,
    name: String,
    description: String,
    owner: String,
    agent: String,
    evaluator: String,
    service: Option<String>,
    tag: Option<String>,
    scope: String,
    sampling: Sampling,
    inactivity_timeout_minutes: Option<u64>,
    scan_minutes: Option<u64>,
    schedule_minutes: Option<u64>,
    lookback_hours: Option<u64>,
    review_on_failure: bool,
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sampling {
    percentage: u8,
}
pub(super) struct Plan {
    pub project: String,
    root: PathBuf,
    manifest: Value,
    entries: Vec<(Policy, Value)>,
}
fn read(root: &Path, relative: &str) -> Result<Value> {
    let path = root.join(relative);
    let canonical = path
        .canonicalize()
        .with_context(|| format!("Missing {relative}"))?;
    ensure!(
        canonical.starts_with(root)
            && canonical.is_file()
            && canonical.metadata()?.len() <= 1_048_576,
        "Invalid project file {relative}"
    );
    serde_json::from_slice(&fs::read(canonical)?)
        .with_context(|| format!("Invalid JSON in {relative}"))
}
fn slug(s: &str) -> bool {
    s.len() <= 40
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}
fn check_tool_names(root: &Path, agent_id: &str, r: &Value) -> Result<()> {
    let path = format!("agents/{}.json", agent_id);
    if !root.join(&path).try_exists()? {
        return Ok(());
    }
    let agent = read(root, &path)?;
    ensure!(agent["id"] == agent_id, "Wrong agent in {path}");
    let tools = agent["tools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    for check in r["checks"].as_array().unwrap() {
        if !matches!(
            check["type"].as_str(),
            Some("Tool called" | "Tool order" | "Tool count" | "Tool result")
        ) {
            continue;
        }
        for name in required(
            check,
            if check["type"] == "Tool result" {
                "tool"
            } else {
                "text"
            },
        )?
        .split(',')
        .map(str::trim)
        {
            ensure!(
                tools
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|t| eval::tool_matches(name, t, None, true)),
                "Tool {name} not declared by {}",
                agent_id
            )
        }
    }
    Ok(())
}
fn evaluator(root: &Path, agent: &str, id: &str, file: &str) -> Result<Value> {
    ensure!(slug(id), "Invalid evaluator ID in {file}");
    let rule = read(root, &format!("quality/evaluators/{}.json", id))?;
    ensure!(
        rule.as_object().is_some_and(|obj| obj
            .keys()
            .all(|key| matches!(key.as_str(), "id" | "name" | "checks"))),
        "Evaluator must contain only id, name and checks in {file}"
    );
    ensure!(rule["id"] == id, "Evaluator ID mismatch for {file}");
    required(&rule, "name")?;
    eval::validate(&rule).with_context(|| format!("Invalid evaluator for {file}"))?;
    for c in rule["checks"].as_array().unwrap() {
        ensure!(
            c["when"].is_null() || c["when"].is_string(),
            "Invalid when in {file}"
        );
        ensure!(
            c.as_object().unwrap().keys().all(|k| matches!(
                k.as_str(),
                "name" | "type" | "text" | "when"
            ) || k == "count" && c["type"] == "Tool count"
                || matches!(k.as_str(), "turn" | "tool") && c["type"] == "Tool result"),
            "Unknown evaluator field in {file}"
        );
    }
    check_tool_names(root, agent, &rule)?;
    Ok(rule)
}
pub(super) fn load(path: &Path) -> Result<Plan> {
    let root = path
        .canonicalize()
        .context("Cannot open project directory")?;
    let manifest = read(&root, "project.json")?;
    ensure!(
        manifest["format"] == "openworker/v1",
        "Expected openworker/v1"
    );
    let project = required(&manifest, "id")?.to_owned();
    ensure!(slug(&project), "Invalid project ID");
    let agents = manifest["agents"]
        .as_array()
        .context("Declare agents in project.json")?;
    let dir = root.join("quality/online-evaluations");
    let mut entries = vec![];
    if dir.try_exists()? {
        ensure!(
            dir.canonicalize()?.starts_with(&root),
            "Policy directory escapes project"
        );
        let mut files = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
        files.sort_by_key(|f| f.file_name());
        for f in files {
            if f.path().extension().is_none_or(|x| x != "json") {
                continue;
            }
            ensure!(
                entries.len() < 100,
                "At most 100 online policies per project"
            );
            let file = f
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("Invalid filename"))?;
            let p: Policy =
                serde_json::from_value(read(&root, &format!("quality/online-evaluations/{file}"))?)
                    .with_context(|| file.clone())?;
            ensure!(
                slug(&p.id) && file == format!("{}.json", p.id),
                "Policy ID must match {file}"
            );
            ensure!(
                slug(&p.agent) && agents.iter().any(|a| a == &p.agent),
                "Unknown agent in {file}"
            );
            ensure!(slug(&p.evaluator), "Invalid evaluator ID in {file}");
            for field in [&p.owner, &p.name, &p.description] {
                ensure!(
                    !field.trim().is_empty() && field.len() <= 512,
                    "Empty or oversized metadata in {file}"
                )
            }
            for field in [&p.service, &p.tag].into_iter().flatten() {
                ensure!(
                    !field.trim().is_empty() && field.len() <= 256,
                    "Invalid service or tag in {file}"
                );
            }
            ensure!(
                (1..=100).contains(&p.sampling.percentage),
                "Sampling must be 1–100 in {file}"
            );
            ensure!(
                !(p.schedule_minutes.is_some() && p.scan_minutes.is_some())
                    && (1..=10080).contains(&p.schedule_minutes.or(p.scan_minutes).unwrap_or(5))
                    && p.schedule_minutes
                        .is_none_or(|m| m <= 60 * p.lookback_hours.unwrap_or(24))
                    && (1..=720).contains(&p.lookback_hours.unwrap_or(24)),
                "Invalid scan or lookback in {file}"
            );
            ensure!(
                match p.scope.as_str() {
                    "session" => (1..=43200).contains(&p.inactivity_timeout_minutes.unwrap_or(10)),
                    "turn" => p.inactivity_timeout_minutes.is_none(),
                    _ => false,
                },
                "Invalid scope or timeout in {file}"
            );
            let rule = evaluator(&root, &p.agent, &p.evaluator, &file)?;
            entries.push((p, rule));
        }
    }
    Ok(Plan {
        project,
        entries,
        root,
        manifest,
    })
}
pub fn validate_project(path: &Path) -> Result<Value> {
    let plan = load(path)?;
    plan.directory()?;
    let policies=plan.entries.iter().map(|(p,r)|json!({"id":p.id,"service":p.service.as_ref().unwrap_or(&plan.project),"agent":p.agent,"evaluator":p.evaluator,"enabled":p.enabled,"judgeChecks":eval::model_count(r)})).collect::<Vec<_>>();
    Ok(json!({"project":plan.project,"policies":policies}))
}
fn revision(
    c: &Connection,
    service: &str,
    kind: &str,
    id: &str,
    name: &str,
    mut body: Value,
) -> Result<i64> {
    let old:Option<(i64,String,String)>=c.query_row("SELECT rev,name,body FROM docs WHERE app=? AND kind=? AND id=? ORDER BY rev DESC LIMIT 1",params![service,kind,id],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let mut rev = 1;
    if let Some((n, label, raw)) = old {
        let mut before: Value = serde_json::from_str(&raw)?;
        before
            .as_object_mut()
            .context("Invalid stored configuration")?
            .remove("afterSeq");
        if before == body && label == name {
            return Ok(n);
        }
        rev = n + 1;
    }
    if kind == "policy" {
        let last: i64 = c.query_row(
            "SELECT coalesce(max(seq),0) FROM spans WHERE app=?",
            [service],
            |r| r.get(0),
        )?;
        body["afterSeq"] = json!(last)
    }
    c.execute(
        "INSERT INTO docs VALUES(?,?,?,?,?,?,?)",
        params![service, kind, id, rev, name, body.to_string(), now()],
    )?;
    Ok(rev)
}
pub(super) fn install(c: &mut Connection, a: &App, plan: Plan) -> Result<()> {
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if let Some(source) = &a.directory {
        source.pin(&tx)?;
    }
    let mut seen = BTreeSet::new();
    let project = &plan.project;
    for (p, r) in plan.entries {
        let service = p.service.as_ref().unwrap_or(project);
        let key = format!("repo-online-{project}.{}", p.id);
        let rid = format!("repo-online-{project}.{}", p.evaluator);
        let rr = revision(
            &tx,
            service,
            "rubric",
            &rid,
            required(&r, "name")?,
            json!({"checks":r["checks"]}),
        )?;
        let tag = p.tag.unwrap_or_default();
        let judge = eval::model_count(&r) > 0;
        let budget = if a.monitoring && judge && p.enabled {
            let limit = setting("OW_OBSERVE_JUDGE_DAILY_LIMIT")
                .context("Set OW_OBSERVE_JUDGE_DAILY_LIMIT for file-managed judge policies")?
                .parse::<usize>()?;
            ensure!(
                limit >= eval::model_count(&r),
                "Daily judge limit is below one grading pass"
            );
            limit
        } else {
            0
        };
        let mut body = json!({"project":project,"agent":p.agent,"owner":p.owner,"description":p.description,
            "file":format!("quality/online-evaluations/{}.json",p.id),"active":a.monitoring && p.enabled,
            "tag":tag,"scope":p.scope,"sample":p.sampling.percentage,"interval":p.schedule_minutes.or(p.scan_minutes).unwrap_or(5),
            "hours":p.lookback_hours.unwrap_or(24),"review":p.review_on_failure,"budget":budget,
            "rubric":{"id":rid,"rev":rr}});
        if p.schedule_minutes.is_some() {
            body["scheduled"] = json!(true);
        }
        if !a.monitoring {
            body["configured"] = json!(p.enabled);
        }
        if p.scope == "session" {
            body["inactivityMinutes"] = json!(p.inactivity_timeout_minutes.unwrap_or(10))
        }
        if judge {
            body["judgeConfig"] = json!(schedules::judge_id(a))
        }
        if a.monitoring && p.enabled {
            jobs::validate_policy(&tx, a, service, &body)?;
        }
        let revision = revision(&tx, service, "policy", &key, &p.name, body)?;
        if a.monitoring && p.enabled && p.schedule_minutes.is_some() {
            tx.execute(
                "INSERT OR IGNORE INTO ticks VALUES(?,?,?,?)",
                params![service, key, revision, now()],
            )?;
        }
        seen.insert((service.to_owned(), key));
    }
    let previous=db::array(&tx,"SELECT json_object('service',app,'id',id,'name',name,'data',json(body)) FROM docs d WHERE kind='policy' AND id LIKE 'repo-online-%' AND json_extract(body,'$.project')=? AND rev=(SELECT max(rev) FROM docs WHERE app=d.app AND kind=d.kind AND id=d.id)",[project])?;
    for item in previous {
        let service = text(&item["service"]);
        let id = text(&item["id"]);
        if !seen.contains(&(service.clone(), id.clone())) && item["data"]["removed"] != true {
            let mut data = item["data"].clone();
            data.as_object_mut().unwrap().remove("afterSeq");
            data["removed"] = json!(true);
            data["active"] = json!(false);
            revision(&tx, &service, "policy", &id, required(&item, "name")?, data)?;
        }
    }
    tx.commit()?;
    Ok(())
}
pub(super) fn enabled(
    c: &Connection,
    a: &App,
    service: &str,
    key: &str,
    rev: i64,
    v: &Value,
) -> Result<bool> {
    if a.perspectives && !a.monitoring {
        return Ok(false);
    }
    if !key.starts_with("repo-online-") {
        return Ok(!a.monitoring);
    }
    if a.project.as_deref() != v["project"].as_str() || v["active"] != true {
        return Ok(false);
    }
    Ok(c.query_row("SELECT max(rev)=?3 AND NOT EXISTS(SELECT 1 FROM policy_pauses WHERE app=?1 AND id=?2) FROM docs WHERE app=?1 AND kind='policy' AND id=?2",params![service,key,rev],|r|r.get(0))?)
}
pub(super) async fn pause(State(app): State<App>, Json(v): Json<Value>) -> Reply {
    app.query(move |c, a| {
        let service = required(&v, "app")?;
        let key = required(&v, "id")?;
        let rev = v["rev"].as_i64().context("Pin the policy revision")?;
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let policy = db::get(&tx, service, "policy", key, rev)?;
        ensure!(
            key.starts_with("repo-online-")
                && a.project.is_some()
                && policy["project"].as_str() == a.project.as_deref()
                && policy["active"] == true,
            "Select an enabled project policy"
        );
        let latest: i64 = tx.query_row(
            "SELECT max(rev) FROM docs WHERE app=? AND kind='policy' AND id=?",
            params![service, key],
            |r| r.get(0),
        )?;
        ensure!(rev == latest, "Policy changed. Refresh first");
        match required(&v, "action")? {
            "pause" => {
                tx.execute(
                    "INSERT OR IGNORE INTO policy_pauses VALUES(?,?)",
                    params![service, key],
                )?;
            }
            "resume" => {
                tx.execute(
                    "DELETE FROM policy_pauses WHERE app=? AND id=?",
                    params![service, key],
                )?;
                tx.execute(
                    "DELETE FROM ticks WHERE app=? AND policy=?",
                    params![service, key],
                )?;
            }
            _ => bail!("Use pause or resume"),
        }
        tx.commit()?;
        Ok(())
    })
    .await?;
    Ok(Json(json!({"ok":true})))
}
