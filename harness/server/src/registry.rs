//! Paths are authorized by the operator at launch. A stored path alone never grants access.
use super::*;
use projects::{required, Input};
use std::{collections::BTreeMap, fs, path::Path as FsPath};
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Workspace {
    projects: Vec<Entry>,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Entry {
    path: String,
    sessions: BTreeMap<String, Value>,
    datasets: BTreeMap<String, Value>,
}
pub struct Registry {
    pub roots: Vec<PathBuf>,
    pub sources: Vec<Value>,
    pub allowed: Vec<PathBuf>,
    pub warnings: Vec<String>,
}
fn expand(p: &str, base: &FsPath) -> Result<PathBuf> {
    ensure!(!p.is_empty(), "Missing path");
    let path = if let Some(path) = p.strip_prefix("~/") {
        PathBuf::from(env::var_os("HOME").context("No home directory")?).join(path)
    } else {
        base.join(p)
    };
    ensure!(
        !path
            .components()
            .any(|v| matches!(v, std::path::Component::ParentDir)),
        "Use absolute paths without .."
    );
    Ok(path)
}
pub fn authorized(s: &Server, path: &FsPath, project: bool) -> Result<PathBuf> {
    let p = path
        .canonicalize()
        .context("Path unavailable. Check workspace settings.")?;
    let root = s.root.canonicalize()?;
    ensure!(!p.starts_with(root), "Private state is not a source");
    let permitted = if project {
        s.registry.roots.contains(&p)
    } else {
        s.registry
            .sources
            .iter()
            .any(|v| v["path"].as_str().is_some_and(|t| FsPath::new(t) == p))
    };
    ensure!(permitted||s.registry.allowed.iter().any(|r|p.starts_with(r)),"Path outside registered locations. Restart with --allow-dir DIR or register it in --workspace.");
    Ok(p)
}
pub fn access(s: &Server, dir: &str, project: bool) -> Result<PathBuf> {
    authorized(s, &expand(dir, &env::current_dir()?)?, project)
}
pub fn discover(
    state: &FsPath,
    workspace: Option<PathBuf>,
    allowed: Vec<PathBuf>,
) -> Result<Registry> {
    let cwd = env::current_dir()?;
    let conventional = cwd.join("openworker");
    let config = workspace.or_else(|| {
        if conventional.join("project.json").is_file() {
            return None;
        }
        env::var_os("HOME")
            .map(|p| PathBuf::from(p).join(".openworker/workspace.json"))
            .filter(|p| p.exists())
    });
    let (base, entries) = if let Some(f) = config {
        let path = f
            .canonicalize()
            .with_context(|| format!("Cannot open --workspace {}", f.display()))?;
        let w: Workspace =
            serde_json::from_slice(&fs::read(&path)?).context("Invalid workspace JSON")?;
        ensure!(
            !w.projects.is_empty(),
            "Workspace needs at least one project"
        );
        (path.parent().unwrap().to_owned(), w.projects)
    } else if conventional.join("project.json").is_file() {
        (
            cwd,
            vec![Entry {
                path: "openworker".into(),
                ..Default::default()
            }],
        )
    } else {
        (cwd, vec![])
    };
    let mut r = Registry {
        roots: vec![],
        sources: vec![],
        allowed: vec![],
        warnings: vec![],
    };
    for dir in allowed {
        let p = dir.canonicalize()?;
        ensure!(
            p.is_dir() && p.parent().is_some() && !state.canonicalize()?.starts_with(&p),
            "Allow a specific source folder outside server state"
        );
        r.allowed.push(p);
    }
    for entry in entries {
        let path = expand(&entry.path, &base)?;
        let Ok(dir) = path.canonicalize() else {
            r.warnings.push(format!(
                "Missing project {}. Repair the workspace file and restart.",
                path.display()
            ));
            continue;
        };
        ensure!(
            dir.is_dir() && !dir.starts_with(state.canonicalize()?),
            "Invalid project root"
        );
        r.roots.push(dir.clone());
        for (kind, items) in [("session", entry.sessions), ("dataset", entry.datasets)] {
            for (id, v) in items {
                let list = v.as_array().cloned().unwrap_or_else(|| vec![v]);
                for value in list {
                    let mut spec = if value.is_string() {
                        json!({"path":value})
                    } else {
                        value
                    };
                    ensure!(spec.is_object(), "Invalid source");
                    for field in spec.as_object().unwrap().keys() {
                        ensure!(
                            matches!(
                                field.as_str(),
                                "type" | "agent" | "path" | "service" | "watch" | "redact" | "name"
                            ),
                            "Unknown source field: {field}"
                        );
                    }
                    if kind == "session" {
                        ensure!(
                            matches!(spec["type"].as_str(), Some("openworker" | "otlp" | "jsonl")),
                            "Choose openworker, jsonl or otlp for {id}"
                        );
                    }
                    for field in ["watch", "redact"] {
                        ensure!(
                            spec.get(field).is_none_or(Value::is_boolean),
                            "Invalid {field}"
                        );
                    }
                    spec["root"] = json!(dir);
                    if kind == "dataset" {
                        spec["type"] = json!("dataset");
                        spec["name"] = json!(id)
                    } else {
                        spec["agent"] = json!(id)
                    }
                    if spec["type"] == "otlp" {
                        spec["path"] = json!(required(&spec, "service")?)
                    } else {
                        let p = expand(required(&spec, "path")?, &base)?;
                        spec["path"] = json!(p.canonicalize().unwrap_or(p));
                    }
                    r.sources.push(spec);
                }
            }
        }
    }
    Ok(r)
}
pub fn db(s: &Server) -> Result<Connection> {
    let c = store::connect(&s.root)?;
    c.execute(
        "ATTACH DATABASE ? AS quality",
        [s.root
            .join("observe.sqlite")
            .to_str()
            .context("UTF-8 state directory required")?],
    )?;
    Ok(c)
}
pub fn source_digest(input: &Input) -> Result<String> {
    Ok(digest(&serde_json::to_string(input)?))
}
pub(super) fn register(
    tx: &Transaction,
    s: &Server,
    root: &FsPath,
    input: &Input,
    relink: bool,
) -> Result<Value> {
    let m = &input.runtime.manifest;
    let path = root.to_str().context("UTF-8 project directory required")?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT location FROM registrations WHERE project=?",
            [&m.id],
            |r| r.get(0),
        )
        .optional()?;
    ensure!(relink||existing.as_deref().is_none_or(|p|p==path),"Project ID belongs to a different checkout. Review and relink, or choose an isolated --state-dir");
    ensure!(
        !tx.prepare("SELECT 1 FROM registrations WHERE location=? AND project!=?")?
            .exists(params![path, m.id])?,
        "Directory belongs to another project"
    );
    let plan = projects::import(tx, s, input)?;
    tx.execute("INSERT INTO registrations VALUES(?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET location=excluded.location,title=excluded.title,snapshot=excluded.snapshot,synced=excluded.synced",params![m.id,path,m.name,source_digest(input)?,now()])?;
    Ok(plan)
}
pub fn initialize(s: &Shared) -> Result<()> {
    let mut c = db(s)?;
    for root in &s.registry.roots {
        let read = match Input::read(root) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("Check project {}: {e:#}", root.display());
                continue;
            }
        };
        let key = &read.runtime.manifest.id;
        let old: Option<String> = c
            .query_row(
                "SELECT location FROM registrations WHERE project=?",
                [key],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(path) = old {
            if FsPath::new(&path) != root {
                eprintln!("Project {key} requires explicit relink or isolated state.");
            }
            continue;
        }
        // Never replace previously applied CLI definitions on startup.
        let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let prior = tx
            .prepare("SELECT 1 FROM project_pins WHERE project=?")?
            .exists([key])?;
        let plan = match register(&tx, s, root, &read, false) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("Project pending review: {e:#}");
                continue;
            }
        };
        if !prior
            || plan["changes"]
                .as_array()
                .unwrap()
                .iter()
                .all(|v| v["changed"] != true)
        {
            tx.commit()?;
        }
    }
    sources::start(s);
    Ok(())
}
pub fn root(c: &Connection, s: &Server, key: &str) -> Result<PathBuf> {
    let path: String = c
        .query_row(
            "SELECT location FROM registrations WHERE project=?",
            [key],
            |r| r.get(0),
        )
        .context("Open the project's directory first")?;
    let dir = access(s, &path, true)?;
    ensure!(dir == FsPath::new(&path), "The root moved. Relink first.");
    Ok(dir)
}
fn rows(c: &Connection, s: &Server) -> Result<Value> {
    let mut items = vec![];
    let mut bindings = vec![];
    let mut stmt = c.prepare(
        "SELECT project,title,location,snapshot,synced FROM registrations ORDER BY rowid",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let (key, title, path, stamp, synced): (String, String, String, String, i64) =
            (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?);
        let dir = FsPath::new(&path);
        let mut item = json!({"id":key,"name":title,"path":path,"synced":synced,"active":s.registry.roots.contains(&dir.to_owned())});
        let read = root(c, s, &key).and_then(|p| Input::read(&p));
        match read {
            Ok(input) => {
                item["changed"] = json!(source_digest(&input)? != stamp);
                item["manifest"] = json!(input.runtime.manifest);
                for src in &s.registry.sources {
                    if src["root"] == path {
                        let mut val = src.clone();
                        if val["agent"].is_null() && input.runtime.agents.len() == 1 {
                            val["agent"] = json!(input.runtime.agents[0].id);
                        }
                        val["project"] = json!(key);
                        bindings.push(val);
                    }
                }
            }
            Err(err) => {
                item["error"] = json!(format!("{err:#}"));
            }
        }
        items.push(item)
    }
    let mut missing = vec![];
    for path in &s.registry.roots {
        if !items.iter().any(|x| x["path"] == json!(path)) {
            missing.push(path)
        }
    }
    let mut summary = BTreeMap::new();
    let mut apps = c.prepare("SELECT id FROM families")?;
    for family in apps.query_map([], |r| r.get::<_, String>(0))? {
        let family = family?;
        let app = catalog::service_name(&family);
        let n: i64 = c.query_row(
            "SELECT count(distinct sid) FROM quality.spans WHERE app=?",
            [&app],
            |r| r.get(0),
        )?;
        let mut ev=c.prepare("SELECT e.id,e.rev,json_extract(e.body,'$.name'),json_extract(e.body,'$.purpose'),json_extract(e.body,'$.variation.name'),json_extract(e.body,'$.minimumPassRate'),(SELECT json_object('at',created,'grade',json_extract(result,'$.summary')) FROM quality.runs WHERE app=e.app AND json_extract(request,'$.evaluation.id')=e.id AND json_extract(request,'$.evaluation.rev')=e.rev AND state='completed' ORDER BY created DESC LIMIT 1) FROM quality.evaluations e WHERE e.app=? AND rev=(SELECT max(rev) FROM quality.evaluations WHERE app=e.app AND id=e.id)")?;
        let rows=ev.query_map([&app],|r|{
            let run:Option<String>=r.get(6)?;
            Ok(json!({"id":r.get::<_,String>(0)?,"rev":r.get::<_,i64>(1)?,"name":r.get::<_,String>(2)?,"purpose":r.get::<_,String>(3)?,"variation":r.get::<_,String>(4)?,"target":r.get::<_,i64>(5)?,"last":run.and_then(|s|serde_json::from_str::<Value>(&s).ok())}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut q=c.prepare("SELECT json_extract(request,'$.pins[0]'),name,created,json_extract(result,'$.summary.passed'),json_extract(result,'$.summary.total') FROM quality.runs WHERE app=? AND state='completed' AND json_array_length(request,'$.pins')=1 ORDER BY created DESC LIMIT 2000")?;
        let mut latest = BTreeMap::new();
        for value in q.query_map([&app], |row|{
            Ok((row.get::<_,String>(0)?,json!({"name":row.get::<_,String>(1)?,"at":row.get::<_,i64>(2)?,"passed":row.get::<_,Option<i64>>(3)?,"total":row.get::<_,Option<i64>>(4)?})))
        })?{let (pin,last)=value?;latest.entry(pin).or_insert(last);}
        summary.insert(family, json!({"sessions":n,"evals":rows,"latest":latest}));
    }
    Ok(
        json!({"summary":summary,"items":items,"unlinked":missing,"warnings":s.registry.warnings,"allowed":s.registry.allowed,"bindings":bindings,"state":s.root,"sources":sources::list(c,s)?}),
    )
}
pub async fn list(State(s): State<Shared>) -> Response {
    workspace::reply(
        tokio::task::spawn_blocking(move || rows(&db(&s)?, &s))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("Project lookup failed"))),
    )
}
pub async fn change(State(s): State<Shared>, Json(v): Json<Value>) -> Response {
    let apply = v["action"] == "apply";
    projects::transaction(s, apply, move |tx, s| {
        let dir = access(s, required(&v, "path")?, true)?;
        let input = Input::read(&dir)?;
        let key = &input.runtime.manifest.id;
        let old: Option<(String, String)> = tx
            .query_row(
                "SELECT location,snapshot FROM registrations WHERE project=?",
                [key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let relink = old.as_ref().is_some_and(|(p, _)| FsPath::new(p) != dir);
        ensure!(
            !apply || !relink || v["relink"] == true,
            "Confirm the change of checkout"
        );
        let mut output = register(tx, s, &dir, &input, true)?;
        for row in output["changes"].as_array_mut().context("Expected changes")?{
            if row["changed"]==true && row["kind"]=="agent"{
                let definition=|key:&str|->Result<Value>{
                    let Some(pin)=row[key].as_str() else{return Ok(Value::Null)};
                    let d:Definition=serde_json::from_str(&store::definition(tx,pin)?)?;
                    Ok(json!({"model":d.model,"prompt":d.instructions,"tools":d.tools,"rules":d.rules,"skills":d.skills,"requireApproval":d.require_approval}))
                };
                row["diff"]=json!({"before":definition("previousPin")?,"after":definition("pin")?});
            }
        }
        let plan = digest(&json!([output["plan"], dir, old]).to_string());
        if apply {
            ensure!(v["plan"] == plan, "Stale plan. Review again.")
        }
        output["plan"] = json!(plan);
        output["relink"] = json!(relink);
        output["old"] = json!(old.map(|x| x.0));
        output["path"] = json!(dir);
        output["name"] = json!(input.runtime.manifest.name);
        Ok(output)
    })
    .await
}
