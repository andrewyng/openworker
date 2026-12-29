//! The logical name moves. Execution references and the configuration behind each pin never do.
use super::*;

pub fn service_name(family: &str) -> String {
    if family == "support-assistant" {
        family.into()
    } else {
        format!("local.{family}")
    }
}
pub fn init(tx: &Transaction, seed: &Definition) -> Result<()> {
    tx.execute_batch(
        "
 CREATE TABLE IF NOT EXISTS registrations(project TEXT PRIMARY KEY, location TEXT UNIQUE NOT NULL,title TEXT NOT NULL,snapshot TEXT, synced INTEGER);
 CREATE TABLE IF NOT EXISTS local_edits(family TEXT,label TEXT COLLATE NOCASE,base TEXT,ignored TEXT,PRIMARY KEY(family,label));
 CREATE TABLE IF NOT EXISTS archived_variants(pin TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS working_copies(family TEXT,label TEXT COLLATE NOCASE,PRIMARY KEY(family,label));
 CREATE TABLE IF NOT EXISTS retained(family TEXT,pin TEXT,owner TEXT,PRIMARY KEY(family,pin));
 CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY,family TEXT,kind TEXT,location TEXT,watch INTEGER,redact INTEGER,last_sync INTEGER,records INTEGER,stamp TEXT,UNIQUE(family,kind,location));
 CREATE TABLE IF NOT EXISTS sync_errors(source TEXT PRIMARY KEY,reason TEXT);
 CREATE TABLE IF NOT EXISTS imported_keys(source TEXT,record TEXT,hash TEXT,PRIMARY KEY(source,record));
 CREATE TABLE IF NOT EXISTS project_pins(family TEXT NOT NULL,label TEXT COLLATE NOCASE NOT NULL,project TEXT NOT NULL,resource TEXT NOT NULL,digest TEXT NOT NULL,pin TEXT NOT NULL,PRIMARY KEY(family,label));
 CREATE TABLE IF NOT EXISTS models(id TEXT PRIMARY KEY,endpoint TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS families(id TEXT PRIMARY KEY,title TEXT NOT NULL,chosen TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS variants(family TEXT NOT NULL REFERENCES families(id),label TEXT NOT NULL COLLATE NOCASE,pin TEXT NOT NULL UNIQUE REFERENCES revisions(name),PRIMARY KEY(family,label));
 CREATE TABLE IF NOT EXISTS seed(pin TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS drafts(slot INTEGER PRIMARY KEY CHECK(slot=1),body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS effects(seq INTEGER PRIMARY KEY,run TEXT NOT NULL,body TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS run_effects ON effects(run,seq);
 CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY,session TEXT NOT NULL UNIQUE,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS session_tags(sid TEXT PRIMARY KEY REFERENCES sessions(sid),tag TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS origins(sid TEXT PRIMARY KEY REFERENCES sessions(sid),source TEXT NOT NULL);
 ",
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO models VALUES(?,?)",
        params![seed.model, seed.endpoint],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO families VALUES(?, 'Support assistant','Original')",
        [&seed.family],
    )?;
    if tx.execute("INSERT OR IGNORE INTO seed VALUES(?)", [seed.name()])? == 1 {
        tx.execute("INSERT INTO variants VALUES(?,?,?) ON CONFLICT(family,label) DO UPDATE SET pin=excluded.pin", params![seed.family, seed.variation, seed.name()])?;
    }
    Ok(())
}

pub fn resolve(db: &Connection, selector: &str) -> Result<String> {
    if selector.contains('@') {
        ensure!(
            !db.prepare("SELECT 1 FROM archived_variants WHERE pin=?")?
                .exists([selector])?,
            "Archived project revision"
        );
        store::definition(db, selector)?;
        return Ok(selector.into());
    }
    Ok(db.query_row("SELECT pin FROM variants v JOIN families f ON f.id=v.family WHERE f.id=? AND v.label=f.chosen AND v.pin NOT IN (SELECT pin FROM archived_variants)", [selector], |r| r.get(0))?)
}
pub fn versions(db: &Connection, service: &str) -> Result<Vec<(String, String)>> {
    let Some(family) = service
        .strip_prefix("local.")
        .or_else(|| (service == "support-assistant").then_some(service))
    else {
        return Ok(vec![]);
    };
    if service_name(family) != service {
        return Ok(vec![]);
    }
    let mut q = db.prepare("SELECT label,pin FROM variants WHERE family=? AND pin NOT IN (SELECT pin FROM archived_variants) ORDER BY rowid")?;
    let rows = q
        .query_map([family], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}
pub fn view(c: &Connection, s: &Server) -> Result<Value> {
    let mut agents = vec![];
    let mut stmt = c.prepare("SELECT id,title,chosen FROM families ORDER BY rowid")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let (family, title, default): (String, String, String) =
            (row.get(0)?, row.get(1)?, row.get(2)?);
        let mut variants = vec![];
        let mut index = 0;
        for (label, pin) in versions(c, &service_name(&family))? {
            let d: Definition = serde_json::from_str(&store::definition(c, &pin)?)?;
            if label == default {
                index = variants.len()
            }
            let managed = c
                .prepare("SELECT 1 FROM project_pins WHERE pin=?")?
                .exists([&pin])?;
            variants.push(json!({"managed":managed,"name":label,"pin":pin,"description":d.description,"model":d.model,"prompt":d.instructions,
        "tools":d.tools,"skills":d.skills,"rules":d.rules,"requiresApproval":d.require_approval,"available":d.endpoint==s.active.endpoint}));
            drafts::annotate(c, &d, variants.last_mut().unwrap())?;
        }
        let project: Option<String> = c
            .query_row(
                "SELECT project FROM project_pins WHERE family=? LIMIT 1",
                [&family],
                |r| r.get(0),
            )
            .optional()?;
        if variants.is_empty() {
            continue;
        }
        agents.push(json!({"project":project,"id":family,"name":title,"service":service_name(&family),"active":index,"variants":variants}));
    }
    let models = c
        .prepare("SELECT id FROM models WHERE endpoint=? ORDER BY rowid")?
        .query_map([&s.active.endpoint], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let draft: Option<String> = c
        .query_row("SELECT body FROM drafts", [], |r| r.get(0))
        .optional()?;
    Ok(
        json!({"agents":agents,"models":models,"capture":s.observe.captures_content(),"draft":draft.as_deref().map(serde_json::from_str::<Value>).transpose()?,"modelHost":reqwest::Url::parse(&s.active.endpoint)?.host_str()}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, tag = "action", rename_all = "camelCase")]
pub enum Change {
    Model {
        model: String,
    },
    Draft {
        body: Value,
    },
    Discard,
    Save {
        family: String,
        title: String,
        variation: String,
        description: String,
        prompt: String,
        model: String,
        tools: Vec<String>,
        skills: Vec<String>,
        rules: Vec<String>,
        base: Option<String>,
        #[serde(default)]
        from_draft: bool,
    },
    Default {
        family: String,
        pin: String,
        expected: String,
    },
}
pub fn apply(tx: &Transaction, s: &Server, cmd: Change) -> Result<Value> {
    if let Change::Save {
        family, variation, ..
    } = &cmd
    {
        ensure!(
            !tx.prepare("SELECT 1 FROM project_pins WHERE family=? AND label=?")?
                .exists(params![family, variation])?,
            "Repository definition. Edit the source or create a new variation."
        );
    }
    write(tx, s, cmd)?;
    view(tx, s)
}
pub fn write(tx: &Transaction, s: &Server, cmd: Change) -> Result<()> {
    match cmd {
        Change::Model { model } => {
            ensure!(
                model.trim() == model
                    && !model.is_empty()
                    && model.len() <= 128
                    && !model.chars().any(char::is_control),
                "Enter a valid model ID"
            );
            tx.execute(
                "INSERT OR IGNORE INTO models VALUES(?,?)",
                params![model, s.active.endpoint],
            )?;
            ensure!(
                tx.prepare("SELECT 1 FROM models WHERE id=? AND endpoint=?")?
                    .exists(params![model, s.active.endpoint])?,
                "Model belongs to another endpoint"
            );
        }
        Change::Draft { body } => {
            ensure!(
                body.is_object() && body.to_string().len() <= 64000,
                "Invalid draft"
            );
            tx.execute(
                "INSERT OR REPLACE INTO drafts VALUES(1,?)",
                [body.to_string()],
            )?;
        }
        Change::Discard => {
            tx.execute("DELETE FROM drafts", [])?;
        }
        Change::Save {
            family,
            title,
            variation,
            description,
            prompt,
            model,
            tools,
            skills,
            rules,
            base,
            from_draft,
        } => {
            ensure!(
                !family.is_empty()
                    && family.len() <= 56
                    && family
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                "Use lowercase letters, digits and hyphens for the agent ID"
            );
            for field in [&title, &variation] {
                ensure!(
                    !field.trim().is_empty()
                        && field.len() <= 96
                        && field.trim() == field
                        && !field.chars().any(char::is_control),
                    "Use a short agent and variation name"
                );
            }
            ensure!(description.len() <= 2000, "Description too long");
            ensure!(
                tx.prepare("SELECT 1 FROM models WHERE id=? AND endpoint=?")?
                    .exists(params![model, s.active.endpoint])?,
                "Register the model first"
            );
            let current: Option<String> = tx
                .query_row(
                    "SELECT pin FROM variants WHERE family=? AND label=?",
                    params![family, variation],
                    |r| r.get(0),
                )
                .optional()?;
            ensure!(
                current == base,
                "Variation changed or name taken. Reload and retry."
            );
            let exists = tx
                .prepare("SELECT 1 FROM families WHERE id=?")?
                .exists([&family])?;
            if !exists {
                tx.execute(
                    "INSERT INTO families VALUES(?,?,?)",
                    params![family, title, variation],
                )?;
            } else {
                ensure!(
                    !from_draft
                        && tx
                            .prepare("SELECT 1 FROM families WHERE id=? AND title=?")?
                            .exists(params![family, title])?,
                    "Agent ID already exists"
                );
            }
            let revision = tx.query_row("SELECT coalesce(max(CAST(substr(name,length(?1)+2) AS INTEGER)),0)+1 FROM revisions WHERE name GLOB ?1||'@*'", [&family], |r| r.get(0))?;
            let d = Definition {
                family,
                variation,
                description,
                revision,
                model,
                instructions: prompt,
                tools,
                skills,
                rules,
                resources: schema(),
                endpoint: s.active.endpoint.clone(),
                require_approval: s.active.require_approval,
            };
            d.validate()?;
            capabilities::validate(&d)?;
            tx.execute(
                "INSERT INTO revisions VALUES(?,?)",
                params![d.name(), serde_json::to_string(&d)?],
            )?;
            tx.execute("INSERT INTO variants VALUES(?,?,?) ON CONFLICT(family,label) DO UPDATE SET pin=excluded.pin,label=excluded.label", params![d.family, d.variation, d.name()])?;
            if let Some(base) = base {
                tx.execute("UPDATE families SET chosen=? WHERE id=? AND chosen=(SELECT json_extract(definition,'$.variation') FROM revisions WHERE name=?)", params![d.variation, d.family, base])?;
            }
            if from_draft {
                tx.execute("DELETE FROM drafts", [])?;
            }
        }
        Change::Default {
            family,
            pin,
            expected,
        } => {
            ensure!(
                resolve(tx, &family)? == expected,
                "Default changed. Refresh before promoting."
            );
            let label: String = tx
                .query_row(
                    "SELECT label FROM variants WHERE family=? AND pin=? AND pin NOT IN (SELECT pin FROM archived_variants)",
                    params![family, pin],
                    |r| r.get(0),
                )
                .context("Only a current variation can be promoted")?;
            tx.execute(
                "UPDATE families SET chosen=? WHERE id=?",
                params![label, family],
            )?;
        }
    }
    Ok(())
}
