//! Bounded, read-only source adapters. The server never executes imported content.
use super::*;
use projects::required;
use regex::Regex;
use std::{collections::BTreeMap, fs, path::Path as FsPath, sync::LazyLock};
const LIMIT: usize = 8 * 1024 * 1024;
static MASK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:[0-9][ -]?){12,18}[0-9]\b|\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b|(?:sk-|api[_-]?key\s*[:=]\s*|bearer\s+)[a-z0-9._-]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}").unwrap()
});
fn clean(v: &mut Value) {
    match v {
        Value::String(s) => *s = MASK.replace_all(s, "[REDACTED]").into_owned(),
        Value::Array(a) => a.iter_mut().for_each(clean),
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                // Numeric span IDs can look like card numbers. Preserve graph edges with
                // a deterministic pseudonym instead of collapsing different spans.
                if matches!(
                    k.as_str(),
                    "span_id"
                        | "parent_span_id"
                        | "trace_id"
                        | "parent_trace_id"
                        | "turn_hash"
                        | "session_hash"
                ) && x.is_string()
                {
                    let raw = x.as_str().unwrap();
                    if MASK.is_match(raw) {
                        *x = json!(digest(raw));
                    }
                } else if matches!(
                    k.to_lowercase().as_str(),
                    "password" | "authorization" | "api_key" | "token" | "secret" | "cookie"
                ) {
                    *x = json!("[REDACTED]")
                } else {
                    clean(x)
                }
            }
        }
        _ => (),
    }
}
fn files(path: &FsPath, kind: &str) -> Result<Vec<PathBuf>> {
    let ext = if kind == "openworker" {
        "sqlite"
    } else {
        "jsonl"
    };
    let mut items = vec![];
    if path.is_dir() {
        for e in fs::read_dir(path)? {
            let file = e?.path();
            if file.extension().is_some_and(|x| x == ext) {
                items.push(file);
                ensure!(items.len() <= 100, "Select a smaller folder");
            }
        }
    } else {
        items.push(path.into())
    }
    ensure!(
        !items.is_empty() && items.len() <= 100,
        "Select a file or folder containing 1–100 .{ext} files"
    );
    items.sort();
    Ok(items)
}
// SQLite's ordinary read-only mode can create WAL sidecars. Only accept
// checkpointed snapshots. The query's normalized rows stay private in memory.
fn snapshot(file: &FsPath) -> Result<(u64, SystemTime)> {
    for ext in ["sqlite-wal", "sqlite-journal"] {
        let journal = file.with_extension(ext);
        ensure!(!journal.try_exists()?||journal.metadata()?.len()==0,"Recording has an active journal. Use a checkpointed SDK recording or send live traces over OTLP.");
    }
    let m = file.metadata()?;
    Ok((m.len(), m.modified()?))
}
fn read(path: &FsPath, kind: &str, redact: bool) -> Result<(Vec<Value>, usize)> {
    let mut items = vec![];
    let mut invalid = 0;
    let mut size = 0;
    for file in files(path, kind)? {
        ensure!(
            file.symlink_metadata()?.is_file(),
            "Expected regular source files without links"
        );
        if kind == "openworker" {
            ensure!(
                file.extension().is_some_and(|s| s == "sqlite"),
                "Choose an SDK .sqlite recording"
            );
            let before = snapshot(&file)?;
            let mut uri = reqwest::Url::from_file_path(&file)
                .map_err(|_| anyhow::anyhow!("Expected absolute recording path"))?;
            uri.set_query(Some("immutable=1&mode=ro"));
            let c = Connection::open_with_flags(
                uri.as_str(),
                rusqlite::OpenFlags::SQLITE_OPEN_URI | rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            c.execute_batch(
                "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON",
            )?;
            ensure!(
                c.query_row(
                    "SELECT version FROM ow_observation_version WHERE singleton=1",
                    [],
                    |r| r.get::<_, i64>(0)
                )? == 1,
                "Unknown recording version"
            );
            let mut q=c.prepare("SELECT deployment,coalesce(session_hash,json_extract(data,'$.trace_id')),data FROM ow_observation_steps WHERE session_hash IS NOT NULL ORDER BY cursor LIMIT 10001")?;
            let mut rows = q.query([])?;
            let mut sessions = BTreeMap::<String, Vec<Value>>::new();
            while let Some(row) = rows.next()? {
                let raw: String = row.get(2)?;
                size += raw.len();
                ensure!(size <= LIMIT, "Split recordings into smaller sources");
                let sid = digest(
                    &json!([
                        file.file_name().and_then(|x| x.to_str()),
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?
                    ])
                    .to_string(),
                );
                sessions
                    .entry(sid)
                    .or_default()
                    .push(serde_json::from_str(&raw)?);
            }
            ensure!(
                sessions.values().map(Vec::len).sum::<usize>() <= 10000,
                "Split recording at 10,000 steps"
            );
            ensure!(
                snapshot(&file)? == before,
                "Recording changed during preview. Retry after the writer closes."
            );
            for (id, steps) in sessions {
                items.push(json!({"id":id,"steps":steps}));
            }
        } else {
            ensure!(
                file.extension().is_some_and(|s| s == "jsonl"),
                "Select a .jsonl file or directory"
            );
            size += file.metadata()?.len() as usize;
            ensure!(size <= LIMIT, "Maximum 8 MiB per source");
            for line in fs::read_to_string(file)?
                .lines()
                .filter(|l| !l.trim().is_empty())
            {
                match serde_json::from_str::<Value>(line) {
                    Ok(v) if v.is_object() => items.push(v),
                    _ => invalid += 1,
                }
                ensure!(items.len() <= 500, "Select at most 500 records");
            }
        }
    }
    ensure!(items.len() <= 500, "Select at most 500 records");
    let mut normalized = vec![];
    for v in items {
        match normalize(v, kind) {
            Ok(mut value) => {
                let id = value["id"].take();
                if redact {
                    clean(&mut value);
                }
                value["id"] = json!(digest(&id.to_string()));
                normalized.push(value)
            }
            Err(_) => invalid += 1,
        }
    }
    ensure!(
        serde_json::to_vec(&normalized)?.len() <= LIMIT,
        "Normalized source exceeds 8 MiB"
    );
    Ok((normalized, invalid))
}
fn normalize(v: Value, kind: &str) -> Result<Value> {
    let id = v["id"]
        .as_str()
        .or(v["session_id"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| digest(&v.to_string()));
    ensure!(!id.is_empty() && id.len() <= 256, "Invalid ID");
    let name = v["name"].as_str().unwrap_or(&id);
    if kind == "dataset" {
        let input = required(&v, "input")?;
        let mut entry =
            json!({"id":id,"name":name,"input":input,"expected":required(&v,"expected")?});
        if let Some(turns) = v.get("messages") {
            let turns = turns.as_array().context("Invalid messages")?;
            ensure!(
                (1..=32).contains(&turns.len()) && turns[0]["input"] == input,
                "Check first user turn"
            );
            entry["messages"] = json!(turns
                .iter()
                .map(|m| required(m, "input").map(|t| json!({"input":t})))
                .collect::<Result<Vec<_>>>()?);
        }
        if let Some(reply) = v["reply"].as_str() {
            entry["reply"] = json!(reply);
        }
        return Ok(entry);
    }
    let mut steps = vec![];
    if let Some(raw) = v.get("steps") {
        let mut spans = std::collections::BTreeSet::new();
        for step in raw.as_array().context("Invalid steps")? {
            required(step, "operation")?;
            let ids = (required(step, "trace_id")?, required(step, "span_id")?);
            ensure!(spans.insert(ids), "Duplicate trace span");
            for key in ["tool", "model", "turn_hash", "parent_span_id", "outcome"] {
                ensure!(
                    step[key].is_null() || step[key].is_string(),
                    "Invalid {key}"
                );
            }
            ensure!(
                step["started_ms"].as_i64().is_some_and(|x| x >= 0)
                    && step["ended_ms"].as_i64() >= step["started_ms"].as_i64(),
                "Invalid time"
            );
            let mut step = step.clone();
            step["sdk"] = json!(kind == "openworker");
            steps.push(step)
        }
    } else {
        let turns = match v.get("messages") {
            Some(a) => a.as_array().context("Invalid messages")?.as_slice(),
            None => std::slice::from_ref(&v),
        };
        for (i, t) in turns.iter().enumerate() {
            let start = t["started_ms"].as_i64().unwrap_or(0);
            let trace = digest(&json!([id, i]).to_string())[..32].to_owned();
            let span = |n: usize| format!("a{:015x}", n + 1);
            let base = json!({"trace_id":trace,"span_id":span(0),"turn_hash":trace,"operation":"agent.turn","started_ms":start,"ended_ms":start,"duration_us":0,"sdk":false,"model":t["model"].as_str(),"outcome":"ok","input":required(t,"input")?,"output":t["output"].as_str().or(t["reply"].as_str()),"attributes":{"observe.tools.complete":t["tools"].is_array()}});
            steps.push(base);
            if let Some(tools) = t.get("tools") {
                for (n, tool) in tools
                    .as_array()
                    .context("Expected tool array")?
                    .iter()
                    .enumerate()
                {
                    let tool_name = tool["name"]
                        .as_str()
                        .or(tool["tool"].as_str())
                        .context("Tool needs a name")?;
                    steps.push(json!({"trace_id":trace,"span_id":span(n+1),"parent_span_id":span(0),"turn_hash":trace,"operation":"tool.call","tool":tool_name,"outcome":tool["outcome"].as_str().unwrap_or("ok"),"input":tool["input"],"output":tool["output"],"attributes":{},"started_ms":start,"ended_ms":start,"duration_us":0,"sdk":false}));
                }
            }
        }
    }
    ensure!((1..=2000).contains(&steps.len()), "Invalid session size");
    if let Some(tags) = v.get("correlation") {
        for (key, value) in tags.as_object().context("Invalid correlation attributes")? {
            ensure!(
                openworker_observe::correlation_key(key)
                    && value
                        .as_str()
                        .is_some_and(|x| !x.trim().is_empty() && x.len() <= 256),
                "Invalid correlation attribute"
            );
            for step in &mut steps {
                let attrs = &mut step["attributes"];
                ensure!(
                    attrs.is_object() || attrs.is_null(),
                    "Invalid span attributes"
                );
                ensure!(
                    attrs[key].is_null() || attrs[key] == *value,
                    "Conflicting correlation attribute"
                );
                attrs[key] = value.clone();
            }
        }
    }
    Ok(json!({"id":id,"steps":steps}))
}
fn service(kind: &str, id: &str, path: &str, family: &str) -> String {
    match kind {
        "dataset" => catalog::service_name(family),
        "otlp" => path.into(),
        _ => format!("local.source.{id}"),
    }
}
pub fn list(c: &Connection, s: &Server) -> Result<Vec<Value>> {
    let mut q=c.prepare("SELECT id,family,kind,location,watch,redact,last_sync,records FROM imports ORDER BY last_sync DESC")?;
    let rows = q.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, bool>(4)?,
            r.get::<_, bool>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, i64>(7)?,
        ))
    })?;
    let mut items = vec![];
    for row in rows {
        let (id, family, kind, path, watch, redact, at, mut records) = row?;
        let app = service(&kind, &id, &path, &family);
        if kind == "otlp" {
            records = c.query_row(
                "SELECT count(distinct sid) FROM quality.spans WHERE app=?",
                [&app],
                |r| r.get(0),
            )?;
        }
        let issue = if kind == "otlp" {
            None
        } else {
            registry::access(s, &path, false)
                .err()
                .map(|e| e.to_string())
        };
        let issue = issue.or(c
            .query_row(
                "SELECT reason FROM sync_errors WHERE source=?",
                [&id],
                |r| r.get::<_, String>(0),
            )
            .optional()?);
        items.push(json!({"id":id,"family":family,"kind":kind,"path":path,"watch":watch,"redact":redact,"at":at,"count":records,"issue":issue,"app":app}))
    }
    Ok(items)
}
fn process(tx: &Transaction, s: &Server, v: &Value, action: &str) -> Result<Value> {
    let family = required(v, "family")?;
    ensure!(
        tx.prepare("SELECT 1 FROM families WHERE id=?")?
            .exists([family])?,
        "Unknown agent"
    );
    let kind = required(v, "kind")?;
    ensure!(
        matches!(kind, "otlp" | "jsonl" | "openworker" | "dataset"),
        "Unsupported format"
    );
    let live = kind == "otlp";
    let path = required(v, "path")?;
    let path = if live {
        ensure!(
            !path.starts_with("local.") && path != "support-assistant" && path.len() <= 256,
            "Choose an external OTLP service"
        );
        path.to_owned()
    } else {
        registry::access(s, path, false)?
            .to_str()
            .context("Invalid path")?
            .to_owned()
    };
    let sid = if let Some(key) = v["id"].as_str() {
        ensure!(
            tx.prepare("SELECT 1 FROM imports WHERE id=? AND family=? AND kind=?")?
                .exists(params![key, family, kind])?,
            "Source changed"
        );
        key.to_owned()
    } else {
        tx.query_row(
            "SELECT id FROM imports WHERE family=? AND kind=? AND location=?",
            params![family, kind, path],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| digest(&json!([family, kind, path]).to_string())[..24].into())
    };
    let app = service(kind, &sid, &path, family);
    let previous: Option<(String, bool, bool)> = tx
        .query_row(
            "SELECT location,watch,redact FROM imports WHERE id=?",
            [&sid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if action == "sync" {
        ensure!(
            previous
                .as_ref()
                .is_some_and(|(p, w, r)| *w && *p == path && v["redact"] == *r),
            "Watcher changed"
        );
    }
    let redact = v["redact"] != false;
    let watch = v["watch"] == true && !live;
    let (items, invalid) = if live {
        (vec![], 0)
    } else {
        read(FsPath::new(&path), kind, redact)?
    };
    let mut keys = BTreeMap::new();
    let mut same = std::collections::BTreeSet::new();
    let mut duplicates = 0;
    let mut fresh = 0;
    let mut changes = 0;
    for row in &items {
        let key = required(row, "id")?;
        ensure!(!keys.contains_key(key), "Repeated source ID in input");
        let old: Option<String> = tx
            .query_row(
                "SELECT hash FROM imported_keys WHERE source=? AND record=?",
                params![sid, key],
                |r| r.get(0),
            )
            .optional()?;
        let hash = digest(&row.to_string());
        if let Some(existing) = old {
            if existing == hash {
                same.insert(key.to_string());
                duplicates += 1
            } else {
                changes += 1
            }
        } else {
            fresh += 1
        }
        keys.insert(key, hash);
    }
    let stamp = digest(
        &json!([
            family, path, kind, redact, watch, keys, invalid, duplicates, changes, previous, sid
        ])
        .to_string(),
    );
    let apply = matches!(action, "commit" | "sync");
    if matches!(action, "inspect" | "convert") && v.get("stamp").is_some() {
        ensure!(v["stamp"] == stamp, "Source changed. Preview again.")
    }
    if apply {
        if action == "commit" {
            ensure!(v["stamp"] == stamp, "Source changed. Preview again.")
        }
        ensure!(live || !items.is_empty(), "No valid records found.");
        ensure!(
            live || kind == "dataset" || s.observe.captures_content(),
            "Restart with --capture-content to store sessions."
        );
        if live {
            ensure!(
                !tx.prepare(
                    "SELECT 1 FROM imports WHERE kind='otlp' AND location=? AND family!=?"
                )?
                .exists(params![path, family])?,
                "Service already linked to another agent"
            );
        } else if kind == "dataset" {
            ensure!(
                invalid == 0,
                "Correct skipped cases before saving a test set"
            );
            let key = format!("repo-import-{sid}");
            let last:Option<(i64,String)>=tx.query_row("SELECT rev,body FROM quality.docs WHERE app=? AND kind='test_set' AND id=? ORDER BY rev DESC LIMIT 1",params![app,key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            let body = json!({"cases":items}).to_string();
            if last.as_ref().is_none_or(|r| r.1 != body) {
                let rev = last.map_or(1, |r| r.0 + 1);
                let name = FsPath::new(&path)
                    .file_stem()
                    .unwrap_or_default()
                    .to_string_lossy();
                tx.execute(
                    "INSERT INTO quality.docs VALUES(?,'test_set',?,?,?,?,?)",
                    params![app, key, rev, format!("{name} · external"), body, now()],
                )?;
            }
            tx.execute("DELETE FROM imported_keys WHERE source=?", [&sid])?;
        } else {
            for row in &items {
                let key = required(row, "id")?;
                if same.contains(key) {
                    continue;
                }
                // An edited external record creates a new evidence snapshot. Old trace links stay valid.
                let session = digest(&json!([sid, key, keys[key]]).to_string());
                for (i, t) in row["steps"].as_array().unwrap().iter().enumerate() {
                    let mut step = t.clone();
                    let trace = t["trace_id"].as_str().unwrap();
                    let span = t["span_id"].as_str().unwrap();
                    let start = t["started_ms"]
                        .as_i64()
                        .filter(|v| *v > 0)
                        .unwrap_or_else(|| now() + i as i64);
                    let end = t["ended_ms"]
                        .as_i64()
                        .filter(|v| *v >= start)
                        .unwrap_or(start);
                    step["started_ms"] = json!(start);
                    step["ended_ms"] = json!(end);
                    step["session_hash"] = json!(session);
                    let key_trace = digest(&json!([session, trace]).to_string());
                    tx.execute("INSERT INTO quality.spans(app,sid,trace,span,start,end,received,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(app,trace,span) DO NOTHING",params![app,session,key_trace,span,start,end,now(),step.to_string()])?;
                }
            }
        }
        for (k, h) in &keys {
            tx.execute(
                "INSERT OR REPLACE INTO imported_keys VALUES(?,?,?)",
                params![sid, k, h],
            )?;
        }
        let total: i64 = if !live && kind != "dataset" {
            tx.query_row(
                "SELECT count(distinct sid) FROM quality.spans WHERE app=?",
                [&app],
                |r| r.get(0),
            )?
        } else {
            tx.query_row(
                "SELECT count(*) FROM imported_keys WHERE source=?",
                [&sid],
                |r| r.get(0),
            )?
        };
        tx.execute("DELETE FROM sync_errors WHERE source=?", [&sid])?;
        tx.execute("INSERT INTO imports VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET location=excluded.location,watch=excluded.watch,redact=excluded.redact,last_sync=excluded.last_sync,records=excluded.records,stamp=excluded.stamp",params![sid,family,kind,path,watch,redact,now(),total,stamp])?;
    }
    let mut response = json!({"id":sid,"app":app,"stamp":stamp,"found":items.len()+invalid,"invalid":invalid,"new":fresh,"changed":changes,"duplicates":duplicates,"sample":items.first()});
    if action == "inspect" || action == "convert" {
        response["items"] = json!(items);
    }
    Ok(response)
}
pub async fn handle(State(s): State<Shared>, Json(v): Json<Value>) -> Response {
    let act = v["action"].as_str().unwrap_or_default().to_owned();
    projects::transaction(s, act == "commit", move |tx, s| {
        ensure!(
            matches!(act.as_str(), "commit" | "preview" | "inspect" | "convert"),
            "Invalid action"
        );
        process(tx, s, &v, &act)
    })
    .await
}
pub fn start(s: &Shared) {
    let weak = Arc::downgrade(s);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let Some(s) = weak.upgrade() else { break };
            let _ = tokio::task::spawn_blocking(move || -> Result<()> {
                let mut c = registry::db(&s)?;
                for source in list(&c, &s)? {
                    if source["watch"] == true {
                        let tx =
                            c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                        match process(&tx, &s, &source, "sync") {
                            Ok(_) => tx.commit()?,
                            Err(_) => {
                                tx.rollback()?;
                                c.execute("INSERT OR REPLACE INTO sync_errors VALUES(?,'Refresh failed. Preview the source to review the error.')",[source["id"].as_str().context("Source ID missing")?])?;
                            }
                        }
                    }
                }
                Ok(())
            })
            .await;
        }
    });
}
