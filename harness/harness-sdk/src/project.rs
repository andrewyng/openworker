//! Pure v1 project resolver. It never registers tools, opens sessions or reads quality data.
use crate::{
    agents::{Agent, Approvals},
    BuiltinTools,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub format: String,
    pub id: String,
    pub name: String,
    pub agents: Vec<String>,
    pub variations: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Base {
    pub id: String,
    pub name: String,
    pub description: String,
    pub model: String,
    pub instructions: String,
    pub tools: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Variation {
    pub id: String,
    pub name: String,
    pub agent: String,
    pub hypothesis: String,
    pub append_instructions: String,
    pub add_tools: Vec<String>,
    /// Full configuration exported from a reviewed workspace draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Snapshot>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub instructions: String,
    pub tools: Vec<String>,
    pub model: Option<String>,
    pub skills: Vec<String>,
    pub rules: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub manifest: Manifest,
    pub agents: Vec<Base>,
    pub variations: Vec<Variation>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub provider: String,
    pub name: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectBindings {
    pub models: BTreeMap<String, Model>,
    pub tools: Vec<String>,
    /// Increment when the host changes its tool contracts or provider mapping.
    #[serde(default)]
    pub revision: String,
}
#[derive(Clone, Debug)]
pub struct Resolved {
    pub base: Base,
    pub variation: Option<Variation>,
    pub model: Model,
    pub tools: Vec<String>,
    pub prompt: String,
    pub digest: String,
}
pub struct Project {
    pub id: String,
    pub definitions: BTreeMap<(String, String), Resolved>,
}
impl Project {
    pub fn agent(&self, id: &str, variation: &str) -> Result<Agent> {
        let d = self
            .definitions
            .get(&(id.into(), variation.into()))
            .context("Unknown agent or variation")?;
        ensure!(
            d.variation
                .as_ref()
                .and_then(|v| v.snapshot.as_ref())
                .is_none_or(|s| s.rules.is_empty() && s.skills.is_empty()),
            "Server skills or rules require openworker-server"
        );
        Ok(
            Agent::new(format!("{}-{}", &id[..id.len().min(16)], &d.digest[..32]))
                .instructions(&d.prompt)
                .description(&d.base.description)
                .tools(d.tools.clone())
                .model(&d.model.provider, &d.model.name)
                .planning(false)
                .memory(false)
                .scheduling(false)
                .approvals(Approvals::Always)
                .builtin_tools(BuiltinTools {
                    ask_user: Some(false),
                    read_history: Some(false),
                }),
        )
    }
}
pub fn check_id(id: &str) -> Result<()> {
    ensure!(
        (1..=40).contains(&id.len())
            && id.as_bytes()[0].is_ascii_lowercase()
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "Expected a lowercase resource ID (1–40 letters, digits or hyphens)"
    );
    Ok(())
}
pub fn read_file(root: &Path, path: &str) -> Result<String> {
    let mut p = root.to_owned();
    for part in path.split('/') {
        ensure!(
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
            "Invalid path"
        );
        p.push(part);
        ensure!(
            !fs::symlink_metadata(&p)
                .with_context(|| path.to_owned())?
                .is_symlink(),
            "Symlink refused: {path}"
        );
    }
    let m = fs::metadata(&p)?;
    ensure!(
        m.is_file() && m.len() <= 1048576,
        "Expected a file up to 1 MiB: {path}"
    );
    fs::read_to_string(p).with_context(|| path.to_owned())
}
fn read<T: serde::de::DeserializeOwned>(root: &Path, path: &str) -> Result<T> {
    serde_json::from_str(&read_file(root, path)?).with_context(|| path.to_owned())
}
fn ids(values: &[String]) -> Result<()> {
    ensure!(values.len() <= 128, "Too many entries");
    let mut seen = BTreeSet::new();
    for v in values {
        check_id(v)?;
        ensure!(seen.insert(v), "Duplicate ID {v}");
    }
    Ok(())
}
pub fn active_path(path: &Path) -> Result<PathBuf> {
    if !path.join("current.json").try_exists()? {
        return Ok(path.to_owned());
    }
    let p: serde_json::Value = read(path, "current.json")?;
    let key = p["active"].as_str().context("Missing active revision")?;
    ensure!(
        key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid deployment pointer"
    );
    let dest = path.join("releases").join(key);
    for entry in [path.join("releases"), dest.clone()] {
        ensure!(
            fs::symlink_metadata(entry)?.is_dir(),
            "Invalid deployment directory"
        )
    }
    Ok(dest)
}
impl Source {
    pub fn read(root: &Path) -> Result<Self> {
        let root = active_path(root)?;
        let manifest: Manifest = read(&root, "project.json")?;
        ids(&manifest.agents)?;
        ids(&manifest.variations)?;
        let agents = manifest
            .agents
            .iter()
            .map(|k| read(&root, &format!("agents/{k}.json")))
            .collect::<Result<_>>()?;
        let variations = manifest
            .variations
            .iter()
            .map(|k| read(&root, &format!("variations/{k}.json")))
            .collect::<Result<_>>()?;
        Ok(Self {
            manifest,
            agents,
            variations,
        })
    }
    pub fn resolve(&self, b: &ProjectBindings) -> Result<Project> {
        let m = &self.manifest;
        ensure!(
            m.format == "openworker/v1" && !m.name.trim().is_empty(),
            "project.json: invalid format or name"
        );
        check_id(&m.id)?;
        ids(&m.agents)?;
        ids(&m.variations)?;
        ensure!(
            !self.agents.is_empty()
                && self.agents.iter().map(|a| &a.id).eq(m.agents.iter())
                && self
                    .variations
                    .iter()
                    .map(|v| &v.id)
                    .eq(m.variations.iter()),
            "project.json: resource IDs must match their files"
        );
        let mut out = Project {
            id: m.id.clone(),
            definitions: Default::default(),
        };
        for v in &self.variations {
            ensure!(
                v.id != "original"
                    && self.agents.iter().any(|a| a.id == v.agent)
                    && (v.snapshot.is_some() || !v.append_instructions.trim().is_empty())
                    && [&v.name, &v.hypothesis]
                        .iter()
                        .all(|s| !s.trim().is_empty()),
                "variations/{}.json: invalid base or missing intent",
                v.id
            );
        }
        for a in &self.agents {
            check_id(&a.model)?;
            let model = b
                .models
                .get(&a.model)
                .with_context(|| format!("agents/{}.json: unresolved model {}", a.id, a.model))?;
            ensure!(
                [
                    &a.name,
                    &a.description,
                    &a.instructions,
                    &model.name,
                    &model.provider
                ]
                .iter()
                .all(|v| !v.trim().is_empty()),
                "agents/{}.json: missing required text",
                a.id
            );
            for v in std::iter::once(None)
                .chain(self.variations.iter().filter(|v| v.agent == a.id).map(Some))
            {
                let key = v.map_or("original", |v| v.id.as_str());
                let mut prompt = a.instructions.clone();
                let mut tools = a.tools.clone();
                let mut model = model;
                if let Some(snapshot) = v.and_then(|v| v.snapshot.as_ref()) {
                    ensure!(
                        v.is_some_and(
                            |x| x.append_instructions.is_empty() && x.add_tools.is_empty()
                        ) && !snapshot.instructions.trim().is_empty(),
                        "Snapshot must supply all instructions and tools"
                    );
                    prompt.clone_from(&snapshot.instructions);
                    tools.clone_from(&snapshot.tools);
                    if let Some(alias) = &snapshot.model {
                        model = b
                            .models
                            .get(alias)
                            .context("Unknown snapshot model binding")?;
                    }
                    ensure!(
                        !model.name.trim().is_empty() && !model.provider.trim().is_empty(),
                        "Missing snapshot model binding"
                    );
                } else if let Some(v) = v {
                    prompt.push('\n');
                    prompt.push_str(&v.append_instructions);
                    tools.extend(v.add_tools.clone())
                }
                ensure!(
                    prompt.len() <= 32000,
                    "{} / {key}: prompt exceeds 32000 bytes",
                    a.id
                );
                for (i, t) in tools.iter().enumerate() {
                    ensure!(
                        !t.is_empty() && b.tools.contains(t) && !tools[..i].contains(t),
                        "{} / {key}: unavailable or duplicate tool {t}",
                        a.id
                    )
                }
                let mut bytes = serde_json::to_vec(&(
                    &m.format,
                    &m.id,
                    &a.id,
                    key,
                    &a.description,
                    &prompt,
                    &tools,
                    &model.provider,
                    &model.name,
                    &b.revision,
                ))?;
                if let Some(snapshot) = v
                    .and_then(|v| v.snapshot.as_ref())
                    .filter(|s| !s.rules.is_empty() || !s.skills.is_empty())
                {
                    let mut identity: Vec<serde_json::Value> = serde_json::from_slice(&bytes)?;
                    identity.push(serde_json::to_value(&snapshot.rules)?);
                    identity.push(serde_json::to_value(&snapshot.skills)?);
                    bytes = serde_json::to_vec(&identity)?;
                }
                let digest = format!("{:x}", Sha256::digest(bytes));
                out.definitions.insert(
                    (a.id.clone(), key.into()),
                    Resolved {
                        base: a.clone(),
                        variation: v.cloned(),
                        tools,
                        prompt,
                        digest,
                        model: model.clone(),
                    },
                );
            }
        }
        Ok(out)
    }
}
pub fn load_project(path: impl AsRef<Path>, bindings: &ProjectBindings) -> Result<Project> {
    Source::read(path.as_ref())?.resolve(bindings)
}
