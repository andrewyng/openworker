//! One operator transaction across the local catalog and Observe. Plan always rolls back.
use super::*;
use openworker_sdk::project::{check_id, read_file, Model, ProjectBindings, Source};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub runtime: Source,
    pub files: BTreeMap<String, Value>,
}

pub(super) fn required<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 2000)
        .with_context(|| format!("Missing or invalid {k}"))
}
fn exact(v: &Value, names: &str) -> Result<()> {
    let keys = v.as_object().context("Expected an object")?;
    for k in keys.keys() {
        ensure!(
            names.split_whitespace().any(|n| n == k),
            "Unknown field {k}"
        )
    }
    Ok(())
}
fn quality_path(kind: &str, id: &str) -> Result<String> {
    check_id(id)?;
    Ok(format!("quality/{kind}/{id}.json"))
}
fn json_file(dir: &Path, p: &str) -> Result<Value> {
    serde_json::from_str(&read_file(dir, p)?).with_context(|| p.to_owned())
}
fn ids(index: &Value) -> Result<Vec<&str>> {
    exact(index, "format evaluations")?;
    ensure!(
        index["format"] == "openworker.quality/v1",
        "quality/index.json: unsupported format"
    );
    let mut ids = vec![];
    for v in index["evaluations"]
        .as_array()
        .context("Missing evaluations")?
    {
        let key = v.as_str().context("Invalid evaluation ID")?;
        check_id(key)?;
        ensure!(!ids.contains(&key), "Duplicate evaluation {key}");
        ids.push(key)
    }
    ensure!(ids.len() <= 100, "At most 100 evaluations");
    Ok(ids)
}
impl Input {
    pub fn read(dir: &Path) -> Result<Self> {
        let runtime = Source::read(dir)?;
        let mut files = BTreeMap::new();
        if dir.join("quality").try_exists()? {
            let index = json_file(dir, "quality/index.json")?;
            for key in ids(&index)? {
                let path = quality_path("evaluations", key)?;
                let ev = json_file(dir, &path)?;
                for (field, kind) in [("dataset", "datasets"), ("evaluator", "evaluators")] {
                    let name = required(&ev, field).with_context(|| path.clone())?;
                    let p = quality_path(kind, name)?;
                    if !files.contains_key(&p) {
                        let resource = json_file(dir, &p)?;
                        files.insert(p, resource);
                        if field == "dataset" {
                            let lines = format!("quality/datasets/{name}.jsonl");
                            let cases = read_file(dir, &lines)?
                                .lines()
                                .enumerate()
                                .map(|(i, line)| {
                                    serde_json::from_str::<Value>(line)
                                        .with_context(|| format!("{lines} line {}", i + 1))
                                })
                                .collect::<Result<Vec<_>>>()?;
                            files.insert(lines, Value::Array(cases));
                        }
                    }
                }
                files.insert(path, ev);
            }
            files.insert("quality/index.json".into(), index);
        }
        Ok(Self { runtime, files })
    }
    fn file(&self, path: &str) -> Result<&Value> {
        self.files
            .get(path)
            .with_context(|| format!("Missing {path}"))
    }
    pub fn validate(&self, model: &str) -> Result<openworker_sdk::project::Project> {
        ensure!(
            serde_json::to_vec(self)?.len() <= 3_800_000,
            "Project exceeds the 3.8 MB import limit"
        );
        let mut bindings = bindings(model);
        for v in &self.runtime.variations {
            if let Some(alias) = v.snapshot.as_ref().and_then(|s| s.model.as_ref()) {
                ensure!(
                    alias != "support-model" && alias.len() <= 128 && !alias.trim().is_empty(),
                    "Invalid model ID"
                );
                bindings.models.insert(
                    alias.clone(),
                    Model {
                        provider: "Local".into(),
                        name: alias.clone(),
                    },
                );
            }
        }
        let project = self.runtime.resolve(&bindings)?;
        for d in project.definitions.values() {
            // The standalone catalog combines these two IDs into one family.
            for id in [&project.id, &d.base.id] {
                ensure!(
                    !id.contains("--"),
                    "The standalone server reserves -- in project and agent IDs"
                );
            }
            ensure!(
                project.id.len() + 2 + d.base.id.len() <= 56,
                "Combined project and agent IDs exceed 54 characters"
            );
            for label in std::iter::once(&d.base.name).chain(d.variation.iter().map(|v| &v.name)) {
                ensure!(
                    label.len() <= 96
                        && label.trim() == label
                        && !label.chars().any(char::is_control),
                    "Agent and variation names must be short, trimmed labels up to 96 bytes"
                );
            }
        }
        if !self.files.is_empty() {
            for k in ids(self.file("quality/index.json")?)? {
                self.evaluation(k, &project)
                    .with_context(|| format!("quality/evaluations/{k}.json"))?;
            }
        }
        Ok(project)
    }
    fn evaluation(&self, key: &str, project: &openworker_sdk::project::Project) -> Result<Value> {
        let path = quality_path("evaluations", key)?;
        let ev = self.file(&path)?;
        exact(ev,"id name purpose why owner agent variation dataset evaluator minimumPassRate schedule reason")?;
        ensure!(ev["id"] == key, "ID must match filename");
        validate_intent(ev)?;
        let a = required(ev, "agent")?;
        let var = required(ev, "variation")?;
        let d = project
            .definitions
            .get(&(a.into(), var.into()))
            .context("Unknown agent or variation")?;
        let ds = required(ev, "dataset")?;
        let rule = required(ev, "evaluator")?;
        let dp = quality_path("datasets", ds)?;
        let rp = quality_path("evaluators", rule)?;
        let cp = format!("quality/datasets/{ds}.jsonl");
        let dataset = self.file(&dp)?;
        let rubric = self.file(&rp)?;
        exact(dataset, "id name origin cases")?;
        exact(rubric, "id name checks")?;
        required(dataset, "name")?;
        required(rubric, "name")?;
        ensure!(
            dataset["id"] == ds
                && dataset["cases"] == format!("{ds}.jsonl")
                && rubric["id"] == rule,
            "Resource name mismatch"
        );
        let cases = self.file(&cp)?.as_array().context("Expected JSONL")?;
        ensure!((1..=500).contains(&cases.len()), "Expected 1–500 cases");
        let mut seen = BTreeSet::new();
        for c in cases {
            exact(c, "id name input expected messages")?;
            let case = required(c, "id")?;
            check_id(case)?;
            ensure!(seen.insert(case), "Duplicate case {case}");
            for field in ["name", "input", "expected"] {
                required(c, field)?;
            }
            if let Some(messages) = c.get("messages") {
                let turns = messages.as_array().context("Invalid conversation")?;
                ensure!(
                    (1..=32).contains(&turns.len()) && turns[0]["input"] == c["input"],
                    "Invalid turns for {case}"
                );
                for turn in turns {
                    exact(turn, "input")?;
                    required(turn, "input")?;
                }
            }
        }
        let mut mapped = rubric.clone();
        openworker_observe::validate_rubric(rubric)?;
        for check in mapped["checks"].as_array_mut().context("No checks")? {
            exact(check, "type name text when")?;
            if check["type"] == "Tool called" || check["type"] == "Tool order" {
                let mut names = vec![];
                for name in required(check, "text")?.split(',').map(str::trim) {
                    ensure!(
                        d.tools.iter().any(|t| t == name),
                        "Tool {name} unavailable in target"
                    );
                    names.push(name.trim_start_matches("billing."));
                }
                check["text"] = json!(names.join(","));
            }
        }
        if !ev["schedule"].is_null() {
            cadence(&ev["schedule"])?;
        }
        let mut files = BTreeMap::from([
            (path.clone(), ev.clone()),
            (dp, dataset.clone()),
            (rp, rubric.clone()),
            (cp, json!(cases)),
            (format!("agents/{a}.json"), json!(d.base)),
        ]);
        if let Some(v) = &d.variation {
            files.insert(format!("variations/{var}.json"), json!(v));
        }
        let mut entry = ev.clone();
        entry["files"] = json!(files);
        entry["path"] = json!(path);
        entry["project"] = json!(project.id);
        entry["agent"] = json!(d.base);
        entry["variation"] = match &d.variation {
            Some(v) => json!(v),
            None => json!({"id":"original","name":"Original","hypothesis":d.base.description}),
        };
        entry["dataset"] = dataset.clone();
        entry["cases"] = json!(cases);
        entry["rubric"] = mapped;
        Ok(entry)
    }
}
pub fn bindings(model: &str) -> ProjectBindings {
    ProjectBindings {
        revision: format!("billing-v{}", schema()),
        models: BTreeMap::from([(
            "support-model".to_owned(),
            Model {
                provider: "Local".into(),
                name: model.into(),
            },
        )]),
        tools: capabilities::TOOLS
            .iter()
            .map(|(k, _)| format!("billing.{k}"))
            .collect(),
    }
}
fn validate_intent(e: &Value) -> Result<()> {
    for k in ["name", "purpose", "why", "owner", "reason"] {
        required(e, k)?;
    }
    ensure!(e["name"].as_str().unwrap().len() <= 120, "Name too long");
    ensure!(
        e["minimumPassRate"].as_u64().is_some_and(|v| v <= 100),
        "Expected minimumPassRate from 0 to 100"
    );
    Ok(())
}
fn cadence(v: &Value) -> Result<()> {
    exact(v, "repeat day time timezone")?;
    ensure!(
        v["timezone"] == "UTC"
            && ((v["repeat"] == "daily" && v.get("day").is_none())
                || (v["repeat"] == "weekly" && v["day"] == "monday")),
        "Expected UTC daily or weekly on Monday"
    );
    let t = required(v, "time")?.as_bytes();
    ensure!(
        t.len() == 5
            && t[2] == b':'
            && [0, 1, 3, 4].iter().all(|&i| t[i].is_ascii_digit())
            && t[..2] <= b"23"[..]
            && t[3..] <= b"59"[..],
        "Invalid HH:MM"
    );
    Ok(())
}

fn save_doc(
    tx: &Transaction,
    app: &str,
    kind: &str,
    resource: &Value,
    data: &Value,
) -> Result<Value> {
    let key = format!("repo-{}", required(resource, "id")?);
    let name = required(resource, "name")?;
    let prev:Option<(i64,String,String)>=tx.query_row("SELECT rev,name,body FROM quality.docs WHERE app=? AND kind=? AND id=? ORDER BY rev DESC LIMIT 1",params![app,kind,key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let encoded = data.to_string();
    let rev = match prev {
        Some((n, old, body)) if old == name && body == encoded => n,
        prev => {
            let rev = prev.map_or(1, |v| v.0 + 1);
            tx.execute(
                "INSERT INTO quality.docs VALUES(?,?,?,?,?,?,?)",
                params![app, kind, key, rev, name, encoded, now()],
            )?;
            rev
        }
    };
    Ok(json!({"id":key,"rev":rev}))
}
fn record(tx: &Transaction, app: &str, mut e: Value) -> Result<Value> {
    let key = required(&e, "id")?.to_owned();
    let hash = digest(&e.to_string());
    e["revision"] = json!(hash);
    let prev:Option<(i64,String)>=tx.query_row("SELECT rev,body FROM quality.evaluations WHERE app=? AND id=? ORDER BY rev DESC LIMIT 1",params![app,key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let encoded = e.to_string();
    let changed = prev.as_ref().is_none_or(|(_, s)| *s != encoded);
    let prior = prev
        .as_ref()
        .map(|(_, s)| serde_json::from_str::<Value>(s))
        .transpose()?
        .unwrap_or(Value::Null);
    let fields: Vec<_> = e
        .as_object()
        .context("Evaluation object required")?
        .keys()
        .filter(|k| !matches!(k.as_str(), "revision" | "files") && prior[*k] != e[*k])
        .collect();
    let old = prev.map_or(0, |v| v.0);
    let rev = if changed { old + 1 } else { old };
    if changed {
        tx.execute(
            "INSERT INTO quality.evaluations VALUES(?,?,?,?,?)",
            params![app, key, rev, encoded, now()],
        )?;
    }
    Ok(
        json!({"kind":"evaluation","app":app,"id":key,"rev":rev,"previousRev":old,"fields":fields,"changed":changed,"pin":e["pin"],"path":e["path"]}),
    )
}
pub(super) fn import(tx: &Transaction, s: &Server, input: &Input) -> Result<Value> {
    let project = input.validate(&s.active.model)?;
    let mut changes = vec![];
    let mut pins = BTreeMap::new();
    let mut names = BTreeSet::new();
    // Original is always created first, independent of variation sort order.
    for d in project
        .definitions
        .values()
        .filter(|v| v.variation.is_none())
        .chain(
            project
                .definitions
                .values()
                .filter(|v| v.variation.is_some()),
        )
    {
        let family = format!("{}--{}", project.id, d.base.id);
        let label = d.variation.as_ref().map_or("Original", |v| v.name.as_str());
        let key = d.variation.as_ref().map_or("original", |v| v.id.as_str());
        ensure!(
            names.insert((family.clone(), label.to_ascii_lowercase())),
            "Duplicate variation name"
        );
        let hash = digest(
            &json!([
                d.digest,
                d.variation,
                d.base.name,
                s.active.endpoint,
                s.active.require_approval
            ])
            .to_string(),
        );
        let old: Option<(String, String, String, String)> = tx
            .query_row(
                "SELECT project,resource,digest,pin FROM project_pins WHERE family=? AND label=?",
                params![family, label],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let current: Option<String> = tx
            .query_row(
                "SELECT pin FROM variants WHERE family=? AND label=?",
                params![family, label],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(
            current.as_ref() == old.as_ref().map(|x| &x.3),
            "Conflict with workspace variation {family}/{label}"
        );
        if let Some(o) = &old {
            if key == "original" && o.0 == project.id && o.1 == key {
                tx.execute(
                    "UPDATE families SET title=? WHERE id=?",
                    params![d.base.name, family],
                )?;
            }
            ensure!(
                o.0 == project.id && o.1 == key,
                "Another resource owns {label}"
            );
        } else {
            ensure!(
                !tx.prepare("SELECT 1 FROM project_pins WHERE family=? AND resource=?")?
                    .exists(params![family, key])?,
                "Variation display name is immutable. Create a new ID."
            );
            if key == "original" {
                ensure!(
                    !tx.prepare("SELECT 1 FROM families WHERE id=?")?
                        .exists([&family])?,
                    "Workspace already owns {family}"
                );
            }
        }
        let changed = old.as_ref().is_none_or(|v| v.2 != hash);
        let snap = d.variation.as_ref().and_then(|v| v.snapshot.as_ref());
        let pin = if changed {
            catalog::write(
                tx,
                s,
                catalog::Change::Save {
                    family: family.clone(),
                    title: d.base.name.clone(),
                    variation: label.into(),
                    description: d
                        .variation
                        .as_ref()
                        .map_or(&d.base.description, |v| &v.hypothesis)
                        .clone(),
                    prompt: d.prompt.clone(),
                    model: d.model.name.clone(),
                    tools: d
                        .tools
                        .iter()
                        .map(|k| k.trim_start_matches("billing.").to_owned())
                        .collect(),
                    skills: snap.map(|s| s.skills.clone()).unwrap_or_default(),
                    rules: snap.map(|s| s.rules.clone()).unwrap_or_default(),
                    base: current,
                    from_draft: false,
                },
            )?;
            let pin: String = tx.query_row(
                "SELECT pin FROM variants WHERE family=? AND label=?",
                params![family, label],
                |r| r.get(0),
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO project_pins VALUES(?,?,?,?,?,?)",
                params![family, label, project.id, key, hash, pin],
            )?;
            pin
        } else {
            current.context("Missing revision")?
        };
        let restored = tx.execute("DELETE FROM archived_variants WHERE pin=?", [&pin])? > 0;
        let changed = changed || restored;
        changes.push(json!({"previousPin":old.map(|o|o.3),"kind":"agent","family":family,"variation":label,"pin":pin,"changed":changed,"model":d.model.name,"tools":d.tools}));
        pins.insert(
            (d.base.id.clone(), key.to_string()),
            (catalog::service_name(&family), pin),
        );
    }
    // Preserve immutable evidence when managed agents or variations disappear.
    let mut prior=tx.prepare("SELECT family,resource,label,pin FROM project_pins WHERE project=? AND pin NOT IN (SELECT pin FROM archived_variants)")?;
    for entry in prior.query_map([&project.id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })? {
        let (family, resource, label, pin) = entry?;
        let agent = family
            .split_once("--")
            .context("Invalid project family")?
            .1
            .to_owned();
        if !pins.contains_key(&(agent.clone(), resource)) {
            if pins.contains_key(&(agent.clone(), "original".into())) {
                ensure!(
                    !tx.prepare("SELECT 1 FROM families WHERE id=? AND chosen=?")?
                        .exists(params![family, label])?,
                    "Choose a new default before removing {label}"
                );
            } else {
                ensure!(!tx.prepare("SELECT 1 FROM variants WHERE family=? AND pin NOT IN (SELECT pin FROM project_pins)")?.exists([&family])?,"Project still has private drafts for {agent}. Keep the agent in the manifest.");
            }
            tx.execute("INSERT INTO archived_variants VALUES(?)", [&pin])?;
            changes.push(json!({"kind":"archive","family":family,"variation":label,"pin":pin,"changed":true}));
        }
    }
    if !input.files.is_empty() {
        let mut total = 0;
        for k in ids(input.file("quality/index.json")?)? {
            let mut e = input.evaluation(k, &project)?;
            let (app, pin) = &pins[&(
                required(&e["agent"], "id")?.into(),
                required(&e["variation"], "id")?.into(),
            )];
            e["pin"] = json!(pin);
            e["test_setRef"] = save_doc(
                tx,
                app,
                "test_set",
                &e["dataset"],
                &json!({"cases":e["cases"]}),
            )?;
            e["rubricRef"] = save_doc(
                tx,
                app,
                "rubric",
                &e["rubric"],
                &json!({"checks":e["rubric"]["checks"]}),
            )?;
            total += e.to_string().len();
            ensure!(total < 12_000_000, "Resolved project too large");
            changes.push(record(tx, app, e)?);
        }
    }
    let token = digest(&json!([s.service, input, changes]).to_string());
    Ok(json!({"plan":token,"changes":changes,"project":project.id,"scheduled":false}))
}
pub(super) async fn transaction(
    s: Shared,
    apply: bool,
    f: impl FnOnce(&Transaction, &Server) -> Result<Value> + Send + 'static,
) -> Response {
    let result = tokio::task::spawn_blocking(move || {
        let mut db = store::connect(&s.root)?;
        db.execute(
            "ATTACH DATABASE ? AS quality",
            [s.root
                .join("observe.sqlite")
                .to_str()
                .context("Invalid path")?],
        )?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let reply = f(&tx, &s)?;
        if apply {
            tx.commit()?;
        }
        Ok(reply)
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("Project operation failed")));
    workspace::reply(result)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Command {
    input: Input,
    plan: Option<String>,
}
pub async fn endpoint(State(s): State<Shared>, Json(cmd): Json<Command>) -> Response {
    let apply = cmd.plan.is_some();
    transaction(s, apply, move |tx, s| {
        let mut result = import(tx, s, &cmd.input)?;
        if let Some(plan) = cmd.plan {
            ensure!(
                result["plan"] == plan,
                "Stale plan. Review the current configuration."
            );
        }
        result["applied"] = json!(apply);
        Ok(result)
    })
    .await
}
pub async fn create_evaluation(State(s): State<Shared>, Json(v): Json<Value>) -> Response {
    transaction(s, true, move |tx, _| workspace_evaluation(tx, &v)).await
}

fn workspace_evaluation(tx: &Transaction, v: &Value) -> Result<Value> {
    validate_intent(v)?;
    let app = required(v, "app")?;
    let pin = required(v, "pin")?;
    let d: Definition = serde_json::from_str(&store::definition(tx, pin)?)?;
    ensure!(
        d.service() == app && catalog::versions(tx, app)?.iter().any(|(_, p)| p == pin),
        "Invalid variation"
    );
    let lookup = |k: &str, kind: &str| -> Result<Value> {
        let (name, body): (String, String) = tx.query_row(
            "SELECT name,body FROM quality.docs WHERE app=? AND id=? AND rev=? AND kind=?",
            params![
                app,
                required(&v[k], "id")?,
                v[k]["rev"].as_i64().context("Missing revision")?,
                kind
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut data: Value = serde_json::from_str(&body)?;
        data["name"] = json!(name);
        Ok(data)
    };
    let set = lookup("test_setRef", "test_set")?;
    let rule = lookup("rubricRef", "rubric")?;
    ensure!(
        set["cases"].as_array().is_some_and(|x| !x.is_empty()),
        "Test set is empty"
    );
    let key = format!("ws-{}", id());
    let mut config = json!({"id":key,"agent":d.family,"variation":d.variation,"dataset":v["test_setRef"],"evaluator":v["rubricRef"]});
    for k in [
        "name",
        "purpose",
        "why",
        "owner",
        "reason",
        "minimumPassRate",
    ] {
        config[k] = v[k].clone();
    }
    let path = format!("workspace/{key}.json");
    let mut e = config.clone();
    e["files"] = json!({path.clone():config});
    e["path"] = json!(path);
    e["local"] = json!(true);
    e["pin"] = json!(pin);
    e["agent"] = json!({"name":d.family,"description":d.description});
    e["variation"] = json!({"name":d.variation,"hypothesis":d.description});
    e["cases"] = set["cases"].clone();
    e["dataset"] = json!({"name":set["name"]});
    e["rubric"] = rule;
    for k in ["test_setRef", "rubricRef"] {
        e[k] = v[k].clone();
    }
    record(tx, app, e)
}
