//! Repository handoff and reversible reconciliation of workspace variations.
use super::*;
use openworker_sdk::project::{check_id, read_file};
use projects::{required, Input};
use std::{fs, io::Write, path::Path as FsPath};
fn behavior(d: &Definition) -> String {
    digest(
        &json!([
            d.instructions,
            d.model,
            d.endpoint,
            d.tools,
            d.skills,
            d.rules,
            d.require_approval,
            d.resources
        ])
        .to_string(),
    )
}
fn def(c: &Connection, pin: &str) -> Result<Definition> {
    Ok(serde_json::from_str(&store::definition(c, pin)?)?)
}
fn managed(c: &Connection, pin: &str) -> Result<bool> {
    Ok(c.prepare("SELECT 1 FROM project_pins WHERE pin=?")?
        .exists([pin])?)
}
fn current(c: &Connection, pin: &str) -> Result<Definition> {
    let d = def(c, pin)?;
    ensure!(
        c.prepare("SELECT 1 FROM variants WHERE pin=?")?
            .exists([pin])?,
        "Revision changed. Refresh first."
    );
    Ok(d)
}
fn base(c: &Connection, d: &Definition) -> Result<(Option<String>, Option<String>)> {
    Ok(c.query_row(
        "SELECT base,ignored FROM local_edits WHERE family=? AND label=?",
        params![d.family, d.variation],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .unwrap_or_default())
}
pub fn annotate(c: &Connection, d: &Definition, v: &mut Value) -> Result<()> {
    let fingerprint = behavior(d);
    v["fingerprint"] = json!(fingerprint);
    let pin = d.name();
    if managed(c, &pin)? {
        let key: String = c.query_row(
            "SELECT resource FROM project_pins WHERE pin=?",
            [pin],
            |r| r.get(0),
        )?;
        v["resource"] = json!(key);
    } else {
        let (parent, ignore) = base(c, d)?;
        v["modified"] = json!(c
            .prepare("SELECT 1 FROM working_copies WHERE family=? AND label=?")?
            .exists(params![d.family, d.variation])?);
        if let Some(parent) = parent {
            let old = def(c, &parent)?;
            v["basePin"] = json!(parent);
            v["baseName"] = json!(old.variation);
            let new: Option<String> = c
                .query_row(
                    "SELECT pin FROM project_pins WHERE family=? AND label=?",
                    params![d.family, old.variation],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(new) = new {
                if v["modified"] == true
                    && new != parent
                    && behavior(&def(c, &new)?) != behavior(&old)
                {
                    v["conflict"] = json!(new);
                }
            }
        }
        for (_, p) in catalog::versions(c, &d.service())? {
            if managed(c, &p)?
                && behavior(&def(c, &p)?) == fingerprint
                && ignore.as_ref() != Some(&fingerprint)
            {
                v["duplicate"] = json!(p);
                break;
            }
        }
    }
    Ok(())
}
fn archive(tx: &Transaction, d: &Definition, owner: &str) -> Result<()> {
    ensure!(
        !tx.prepare("SELECT 1 FROM families WHERE id=? AND chosen=?")?
            .exists(params![d.family, d.variation])?,
        "Choose a different default before archiving this variation."
    );
    tx.execute(
        "INSERT OR REPLACE INTO retained VALUES(?,?,?)",
        params![d.family, d.name(), owner],
    )?;
    tx.execute("DELETE FROM variants WHERE pin=?", [d.name()])?;
    tx.execute(
        "DELETE FROM working_copies WHERE family=? AND label=?",
        params![d.family, d.variation],
    )?;
    tx.execute(
        "DELETE FROM local_edits WHERE family=? AND label=?",
        params![d.family, d.variation],
    )?;
    Ok(())
}
fn staged(path: &FsPath, bytes: &[u8]) -> Result<tempfile::NamedTempFile> {
    let mut f = tempfile::NamedTempFile::new_in(path)?;
    f.write_all(bytes)?;
    f.as_file().sync_all()?;
    Ok(f)
}
fn export(tx: &Transaction, s: &Server, v: &Value, d: &Definition, apply: bool) -> Result<Value> {
    let (project, agent) = d
        .family
        .split_once("--")
        .context("Open a registered project before exporting")?;
    let root = registry::root(tx, s, project)?;
    ensure!(
        !root.join("current.json").try_exists()?,
        "Signed releases are read-only"
    );
    let snapshot: String = tx.query_row(
        "SELECT snapshot FROM registrations WHERE project=?",
        [project],
        |r| r.get(0),
    )?;
    let mut input = Input::read(&root)?;
    ensure!(
        input.runtime.manifest.id == project && registry::source_digest(&input)? == snapshot,
        "Project changed on disk. Review changes first."
    );
    let manifest = read_file(&root, "project.json")?;
    let name = required(v, "id")?;
    check_id(name)?;
    ensure!(name != "original", "Choose a new variation ID");
    let dir = root.join("variations");
    let file = format!("variations/{name}.json");
    let path = root.join(&file);
    let before = if input.runtime.manifest.variations.iter().any(|n| n == name) {
        ensure!(
            tx.prepare("SELECT 1 FROM working_copies WHERE family=? AND label=?")?
                .exists(params![d.family, d.variation])?,
            "Only a modified working copy can replace an existing file"
        );
        let src: String = tx
            .query_row(
                "SELECT pin FROM project_pins WHERE family=? AND resource=?",
                params![d.family, name],
                |r| r.get(0),
            )
            .context("That ID belongs to another agent")?;
        ensure!(
            base(tx, d)?.0.as_ref() == Some(&src),
            "Only the unchanged source of this edit can be replaced. Choose a new ID."
        );
        Some(read_file(&root, &file)?)
    } else {
        ensure!(!path.try_exists()?, "Destination already exists");
        None
    };
    let index = input
        .runtime
        .variations
        .iter()
        .position(|item| item.id == name);
    let label = index
        .map(|n| input.runtime.variations[n].name.clone())
        .unwrap_or_else(|| d.variation.clone());
    let mut model = None;
    if d.model != s.active.model {
        model = Some(d.model.clone())
    }
    let doc = json!({"id":name,"agent":agent,"name":label,"hypothesis":if d.description.trim().is_empty(){&label}else{&d.description},"appendInstructions":"","addTools":[],"snapshot":{"instructions":d.instructions,"tools":d.tools.iter().map(|t|format!("billing.{t}")).collect::<Vec<_>>(),"model":model,"skills":d.skills,"rules":d.rules}});
    let variation = serde_json::from_value(doc.clone())?;
    if let Some(n) = index {
        input.runtime.variations[n] = variation
    } else {
        input.runtime.manifest.variations.push(name.to_owned());
        input.runtime.variations.push(variation);
        // Reserve the original display name for the managed copy. History stays pinned.
        let local = format!("{} (local)", d.variation);
        ensure!(
            !tx.prepare("SELECT 1 FROM families WHERE id=? AND chosen=?")?
                .exists(params![d.family, d.variation])?,
            "Select another default first"
        );
        tx.execute("DELETE FROM variants WHERE pin=?", [d.name()])?;
        if v["cleanup"] != true {
            catalog::write(
                tx,
                s,
                catalog::Change::Save {
                    family: d.family.clone(),
                    variation: local.clone(),
                    description: d.description.clone(),
                    title: tx.query_row(
                        "SELECT title FROM families WHERE id=?",
                        [&d.family],
                        |r| r.get(0),
                    )?,
                    prompt: d.instructions.clone(),
                    model: d.model.clone(),
                    tools: d.tools.clone(),
                    skills: d.skills.clone(),
                    rules: d.rules.clone(),
                    base: None,
                    from_draft: false,
                },
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO local_edits VALUES(?,?,NULL,?)",
                params![d.family, local, behavior(d)],
            )?;
        }
    }
    let diff = registry::register(tx, s, &root, &input, false)?;
    let target: String = tx.query_row(
        "SELECT pin FROM project_pins WHERE family=? AND resource=?",
        params![d.family, name],
        |r| r.get(0),
    )?;
    ensure!(
        behavior(&def(tx, &target)?) == behavior(d),
        "Resolved settings differ. Keep the draft."
    );
    if v["cleanup"] == true {
        archive(tx, d, &target)?;
    } else if index.is_some() {
        tx.execute(
            "INSERT OR REPLACE INTO local_edits VALUES(?,?,?,?)",
            params![d.family, d.variation, target, behavior(d)],
        )?;
    } else {
        tx.execute(
            "DELETE FROM local_edits WHERE family=? AND label=?",
            params![d.family, d.variation],
        )?;
    }
    let stamp = digest(
        &json!([
            snapshot,
            d.name(),
            target,
            doc,
            manifest,
            before,
            v["cleanup"],
            diff["plan"]
        ])
        .to_string(),
    );
    let after = serde_json::to_string_pretty(&doc)? + "\n";
    let next = serde_json::to_string_pretty(&input.runtime.manifest)? + "\n";
    if apply {
        ensure!(
            v["plan"] == stamp,
            "Stale export. Review the current files."
        );
        if !dir.try_exists()? {
            fs::create_dir(&dir)?;
        }
        ensure!(
            fs::symlink_metadata(&dir)?.is_dir(),
            "Refusing linked output folder"
        );
        let new = staged(&dir, after.as_bytes())?;
        let pointer = staged(&root, next.as_bytes())?;
        ensure!(
            read_file(&root, "project.json")? == manifest
                && registry::source_digest(&Input::read(&root)?)? == snapshot,
            "Source changed during export"
        );
        if let Some(prev) = &before {
            ensure!(
                read_file(&root, &file)? == *prev,
                "Variation changed during export"
            );
            new.persist(&path)?;
        } else {
            new.persist_noclobber(&path)?;
            if let Err(error) = pointer.persist(root.join("project.json")) {
                if read_file(&root, &file).ok() == Some(after) {
                    let _ = fs::remove_file(&path);
                }
                return Err(error.into());
            }
        }
        let expected = registry::source_digest(&input)?;
        if Input::read(&root)
            .and_then(|input| registry::source_digest(&input))
            .ok()
            .as_ref()
            != Some(&expected)
        {
            // Restore only if the files we installed have not been edited concurrently.
            if read_file(&root, &file).as_deref().ok() == Some(after.as_str()) {
                if let Some(prev) = &before {
                    staged(&dir, prev.as_bytes())?.persist(&path)?;
                } else if read_file(&root, "project.json").as_deref().ok() == Some(next.as_str()) {
                    staged(&root, manifest.as_bytes())?.persist(root.join("project.json"))?;
                    fs::remove_file(path)?;
                }
            }
            bail!("Verification failed. Draft preserved. Review files and resync.");
        }
    }
    Ok(
        json!({"path":file,"before":before,"after":after,"manifest":if index.is_none(){Some(next)}else{None},"pin":target,"plan":stamp,"changes":diff["changes"],"applied":apply}),
    )
}
pub async fn handle(State(s): State<Shared>, Json(v): Json<Value>) -> Response {
    let act = v["action"].as_str().unwrap_or("").to_owned();
    projects::transaction(s, act != "preview", move |tx, s| {
        let pin = required(&v, "pin")?;
        let d = current(tx, pin)?;
        if act == "create" {
            let mut cfg = v["config"].clone();
            ensure!(cfg.is_object(), "Invalid variation");
            let label = required(&cfg, "variation")?.to_string();
            cfg["action"] = json!("save");
            cfg["family"] = json!(d.family);
            cfg["base"] = Value::Null;
            catalog::write(tx, s, serde_json::from_value(cfg)?)?;
            tx.execute(
                "INSERT OR REPLACE INTO local_edits VALUES(?,?,?,NULL)",
                params![d.family, label, pin],
            )?;
            tx.execute(
                "DELETE FROM working_copies WHERE family=? AND label=?",
                params![d.family, label],
            )?;
            if v["modify"] == true {
                ensure!(managed(tx, pin)?, "Only project variations can be modified");
                tx.execute(
                    "INSERT INTO working_copies VALUES(?,?)",
                    params![d.family, label],
                )?;
            }
            return Ok(json!({"name":label}));
        }
        ensure!(!managed(tx, pin)?, "Edit a private draft first");
        match act.as_str() {
            "preview" | "export" => export(tx, s, &v, &d, act == "export"),
            "keep" => {
                tx.execute(
                    "DELETE FROM working_copies WHERE family=? AND label=?",
                    params![d.family, d.variation],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO local_edits VALUES(?,?,NULL,?)",
                    params![d.family, d.variation, behavior(&d)],
                )?;
                Ok(json!({}))
            }
            "merge" | "accept" => {
                let other = current(tx, required(&v, "target")?)?;
                ensure!(
                    other.family == d.family && managed(tx, &other.name())?,
                    "Invalid project target"
                );
                let mut meta = json!({});
                annotate(tx, &d, &mut meta)?;
                ensure!(
                    (act == "merge" && meta["duplicate"] == v["target"])
                        || (act == "accept" && meta["conflict"] == v["target"]),
                    "Configuration changed. Refresh."
                );
                archive(tx, &d, &other.name())?;
                Ok(json!({"name":other.variation}))
            }
            _ => bail!("Unknown variation action"),
        }
    })
    .await
}
