//! Read-only Test metadata. Never resolve a provider, load executable code or
//! persist a project definition as a recording or as a historical run.
use super::{read, slug, Plan};
use crate::{App, Json, Reply, State};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

pub(crate) struct Source {
    root: PathBuf,
    project: String,
    current: RwLock<Option<Arc<Directory>>>,
}

impl App {
    pub(crate) fn definitions(&self) -> Option<Arc<Directory>> {
        self.directory.as_ref()?.current.read().unwrap().clone()
    }
}

// Refresh the read-only projection only. Online policy changes require a
// separate operation. Readers see either the previous or the complete new set.
pub(crate) async fn refresh(State(app): State<App>) -> Reply {
    tokio::task::spawn_blocking(move || -> Result<()> {
        if let Some(source) = &app.directory {
            let manifest = read(&source.root, "project.json")?;
            ensure!(
                manifest["format"] == "openworker/v1" && manifest["agents"].is_array(),
                "Invalid project.json"
            );
            ensure!(
                manifest["id"] == source.project,
                "Restart Observe to change the project ID"
            );
            let mut next = load(&source.root, &source.project, &manifest)?;
            let mut conn = app.db()?;
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(d) = &mut next {
                d.pin(&tx)?;
            }
            tx.commit()?;
            *source.current.write().unwrap() = next.map(Arc::new);
        }
        Ok(())
    })
    .await
    .context("Could not refresh project definitions")??;
    Ok(Json(serde_json::json!({"refreshed":true})))
}

pub(crate) struct Directory {
    pub id: String,
    pub name: String,
    pub agents: Vec<Agent>,
    pub catalogs: Vec<Value>,
}

// Explicit projection: unknown fields from a developer's files must never
// become part of the dashboard payload.
#[derive(Deserialize, Serialize)]
pub(crate) struct Agent {
    id: String,
    name: String,
    description: String,
    model: String,
    tools: Vec<String>,
    instructions: String,
    #[serde(skip_deserializing)]
    variations: Vec<Variation>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Variation {
    id: String,
    agent: String,
    name: String,
    hypothesis: String,
    append_instructions: String,
    add_tools: Vec<String>,
    snapshot: Option<Snapshot>,
}

#[derive(Deserialize, Serialize)]
struct Snapshot {
    model: Option<String>,
    instructions: String,
    tools: Vec<String>,
}

fn ids<'a>(manifest: &'a Value, field: &str) -> Result<Vec<&'a str>> {
    let Some(list) = manifest.get(field) else {
        return Ok(vec![]);
    };
    let entries = list
        .as_array()
        .context("Expected an array of project IDs")?;
    ensure!(entries.len() <= 128, "Too many {field} in project.json");
    let mut seen = BTreeSet::new();
    let mut keys = Vec::new();
    for value in entries {
        let id = value.as_str().unwrap_or_default();
        ensure!(
            slug(id) && seen.insert(id),
            "Invalid or repeated ID in project.json {field}"
        );
        keys.push(id);
    }
    Ok(keys)
}

fn load(root: &Path, project: &str, manifest: &Value) -> Result<Option<Directory>> {
    let mut agents = Vec::new();
    for id in ids(manifest, "agents")? {
        let path = format!("agents/{id}.json");
        // External producers may declare only the IDs needed by online
        // policies, without supplying any SDK definitions.
        if !root.join(&path).try_exists()? {
            continue;
        }
        let agent: Agent = serde_json::from_value(read(root, &path)?)
            .with_context(|| format!("Invalid agent in {path}"))?;
        ensure!(
            agent.id == id
                && !agent.name.trim().is_empty()
                && !agent.model.trim().is_empty()
                && !agent.instructions.trim().is_empty()
                && agent.instructions.len() <= 32000,
            "Invalid agent identity or definition in {path}"
        );
        agents.push(agent);
    }
    for id in ids(manifest, "variations")? {
        let path = format!("variations/{id}.json");
        let v: Variation = serde_json::from_value(read(root, &path)?)
            .with_context(|| format!("Invalid variation in {path}"))?;
        ensure!(
            v.id == id && id != "original",
            "Invalid variation ID in {path}"
        );
        let agent = agents
            .iter_mut()
            .find(|a| a.id == v.agent)
            .with_context(|| format!("Undeclared base agent in {path}"))?;
        agent.variations.push(v);
    }
    let catalogs = catalogs(root, project, manifest)?;
    if agents.is_empty() && catalogs.is_empty() {
        return Ok(None);
    }
    Ok(Some(Directory {
        id: project.to_owned(),
        name: manifest["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(project)
            .into(),
        agents,
        catalogs,
    }))
}

impl Plan {
    pub(crate) fn directory(&self) -> Result<Option<Directory>> {
        load(&self.root, &self.project, &self.manifest)
    }
    pub(crate) fn source(&self) -> Result<Source> {
        Ok(Source {
            root: self.root.clone(),
            project: self.project.clone(),
            current: RwLock::new(self.directory()?.map(Arc::new)),
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestFile {
    agent: String,
    evaluators: Vec<String>,
    plans: Vec<Value>,
}

fn catalogs(root: &Path, project: &str, manifest: &Value) -> Result<Vec<Value>> {
    let path = root.join("quality/test-plans");
    if !path.try_exists()? {
        return Ok(vec![]);
    }
    ensure!(
        path.canonicalize()?.starts_with(root),
        "Test directory escapes project"
    );
    let agents = ids(manifest, "agents")?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let file = entry?
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("Invalid test filename"))?;
        if !file.ends_with(".json") {
            continue;
        }
        let test: TestFile =
            serde_json::from_value(read(root, &format!("quality/test-plans/{file}"))?)?;
        let agent = test.agent;
        ensure!(
            agents.contains(&agent.as_str()) && file == format!("{agent}.json"),
            "Use a declared agent ID as the filename in {file}"
        );
        let mut checks = Vec::new();
        let mut seen = BTreeSet::new();
        for id in &test.evaluators {
            ensure!(seen.insert(id), "Duplicate evaluator {id} in {file}");
            let rule = super::evaluator(root, &agent, id, &file)?;
            checks.extend_from_slice(rule["checks"].as_array().unwrap());
            ensure!(checks.len() <= 32, "More than 32 combined checks in {file}");
        }
        let guard_path = format!("guardrails/{agent}.json");
        let guards = if root.join(&guard_path).try_exists()? {
            read(root, &guard_path)?
        } else {
            json!([])
        };
        let catalog = json!({"app":project,"agent":agent,"guards":guards,"plans":test.plans,"checks":checks,"evaluators":test.evaluators});
        crate::recorded::simulations::validate_catalog(&catalog)?;
        if !checks.is_empty() {
            crate::eval::validate(&catalog)?;
        }
        out.push(catalog);
    }
    out.sort_by_key(|v| v["agent"].as_str().unwrap().to_string());
    Ok(out)
}

impl Directory {
    fn pin(&mut self, tx: &rusqlite::Connection) -> Result<()> {
        for catalog in &mut self.catalogs {
            if catalog["checks"].as_array().unwrap().is_empty() {
                continue;
            }
            let agent = catalog["agent"].as_str().unwrap();
            let id = format!("repo-test-{}.{agent}", self.id);
            let rev = super::revision(
                tx,
                &self.id,
                "rubric",
                &id,
                &format!("{agent} post-run checks"),
                json!({"checks":catalog["checks"]}),
            )?;
            catalog["rubric"] = json!({"id":id,"rev":rev});
        }
        Ok(())
    }
}
impl Source {
    pub(super) fn pin(&self, tx: &rusqlite::Connection) -> Result<()> {
        if let Some(d) = self.current.write().unwrap().as_mut() {
            Arc::get_mut(d)
                .context("Test startup already in use")?
                .pin(tx)?;
        }
        Ok(())
    }
}
