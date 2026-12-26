use super::*;
use rusqlite::TransactionBehavior::Immediate;

pub fn connect(root: &std::path::Path) -> Result<Connection> {
    let db = Connection::open(root.join("service.sqlite"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;",
    )?;
    Ok(db)
}

pub fn init(root: &std::path::Path, active: &Definition) -> Result<String> {
    let mut db = connect(root)?;
    #[cfg(not(feature = "combined-preview"))]
    {
        let tag: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let empty: bool =
            db.query_row("SELECT NOT EXISTS(SELECT 1 FROM sqlite_master)", [], |r| {
                r.get(0)
            })?;
        ensure!(
            empty || tag == 0x4f575356,
            "Choose a dedicated Serve state directory"
        );
        db.pragma_update(None, "application_id", 0x4f575356)?;
    }
    db.execute_batch("PRAGMA journal_mode=WAL;")?;
    let tx = db.transaction_with_behavior(Immediate)?;
    tx.execute_batch(
        "
    CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),service TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revisions(name TEXT PRIMARY KEY,definition TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY,agent TEXT NOT NULL REFERENCES revisions(name),closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS runs(rid TEXT PRIMARY KEY,sid TEXT NOT NULL REFERENCES sessions(sid),submission TEXT UNIQUE NOT NULL,
      request TEXT NOT NULL,status TEXT NOT NULL,approval TEXT,started INTEGER NOT NULL,ended INTEGER,answer TEXT, failure TEXT,usage TEXT,capture INTEGER NOT NULL,exported INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS active ON runs(sid) WHERE status IN ('queued','running','waiting','cancelling');
    CREATE INDEX IF NOT EXISTS pending ON runs(status,started);
    CREATE TABLE IF NOT EXISTS run_options(run TEXT PRIMARY KEY REFERENCES runs(rid),due INTEGER NOT NULL,compact INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notices(run TEXT REFERENCES runs(rid),notice TEXT,body TEXT,PRIMARY KEY(run,notice));
    CREATE TABLE IF NOT EXISTS receipts(scope TEXT, key TEXT,hash TEXT NOT NULL,reply TEXT NOT NULL,PRIMARY KEY(scope,key));
    CREATE TABLE IF NOT EXISTS events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,sid TEXT NOT NULL,rid TEXT,kind TEXT NOT NULL,data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS stream ON events(sid,cursor);",
    )?;
    tx.execute("INSERT OR IGNORE INTO identity VALUES(1,?)", [id()])?;
    let service = tx.query_row("SELECT service FROM identity", [], |r| r.get(0))?;
    #[cfg(feature = "combined-preview")]
    {
        let spec = serde_json::to_string(active)?;
        tx.execute(
            "INSERT OR IGNORE INTO revisions VALUES(?,?)",
            params![active.name(), spec],
        )?;
        let stored: Definition = serde_json::from_str(&definition(&tx, &active.name())?)?;
        ensure!(
            serde_json::to_string(&stored)? == spec,
            "This revision is immutable. Choose a new revision in --config."
        );
    }
    catalog::init(&tx, active)?;
    // An in-flight provider call has an unknown outcome. Never replay it after a crash.
    let interrupted = tx
        .prepare("SELECT rid,status FROM runs WHERE status IN ('running','cancelling')")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (rid, status) in interrupted {
        if status == "cancelling" {
            finish(&tx, &rid, "cancelled", None, None, None)?;
        } else {
            finish(
                &tx,
                &rid,
                "failed",
                None,
                Some("Server stopped during inference. Check the session before retrying."),
                None,
            )?;
        }
    }
    tx.commit()?;
    Ok(service)
}

pub fn definition(c: &Connection, name: &str) -> Result<String> {
    Ok(c.query_row(
        "SELECT definition FROM revisions WHERE name=?",
        [name],
        |r| r.get(0),
    )?)
}

impl Server {
    pub async fn db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || f(&connect(&root)?)).await?
    }
    pub async fn write<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Transaction) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let root = self.root.clone();
        let v = tokio::task::spawn_blocking(move || -> Result<T> {
            let mut db = connect(&root)?;
            let tx = db.transaction_with_behavior(Immediate)?;
            let v = f(&tx)?;
            tx.commit()?;
            Ok(v)
        })
        .await??;
        self.updates.send_modify(|v| *v = v.wrapping_add(1));
        Ok(v)
    }
}

pub fn event(
    tx: &Transaction,
    sid: &str,
    rid: Option<&str>,
    kind: &str,
    data: Value,
) -> Result<()> {
    tx.execute(
        "INSERT INTO events(sid,rid,kind,data) VALUES(?,?,?,?)",
        params![sid, rid, kind, data.to_string()],
    )?;
    Ok(())
}

pub fn finish(
    tx: &Transaction,
    rid: &str,
    status: &str,
    answer: Option<&str>,
    failure: Option<&str>,
    usage: Option<Value>,
) -> Result<()> {
    let (sid, prior): (String, String) =
        tx.query_row("SELECT sid,status FROM runs WHERE rid=?", [rid], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    ensure!(
        matches!(
            prior.as_str(),
            "queued" | "running" | "cancelling" | "waiting"
        ),
        "Already ended"
    );
    // A finishing turn may race a queued notice. Report that it was
    // never accepted by this submission instead of silently losing it.
    let mut clear = tx.prepare(
        "UPDATE notices SET body=NULL WHERE run=? AND body IS NOT NULL RETURNING notice",
    )?;
    let missed = clear
        .query_map([rid], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for notice in missed {
        event(
            tx,
            &sid,
            Some(rid),
            "steering_result",
            json!({"noticeId":notice,"accepted":false}),
        )?;
    }
    let cancelled = prior == "cancelling" || status == "cancelled";
    let status = if cancelled { "cancelled" } else { status };
    let reply = if cancelled { None } else { answer };
    tx.execute(
        "UPDATE runs SET status=?,answer=?,failure=?,ended=?,usage=? WHERE rid=?",
        params![
            status,
            reply,
            failure,
            now(),
            usage.map(|u| u.to_string()),
            rid
        ],
    )?;
    if let Some(text) = reply {
        event(
            tx,
            &sid,
            Some(rid),
            "assistant_message",
            json!({"text":text}),
        )?;
    }
    event(
        tx,
        &sid,
        Some(rid),
        "turn_completed",
        json!({"status":status}),
    )
}

pub fn active(c: &Connection, sid: &str) -> Result<bool> {
    Ok(c.prepare(
        "SELECT 1 FROM runs WHERE sid=? AND status IN ('waiting','queued','running','cancelling')",
    )?
    .exists([sid])?)
}

pub fn cursor(c: &Connection, sid: &str) -> Result<i64> {
    Ok(c.query_row(
        "SELECT coalesce(max(cursor),0) FROM events WHERE sid=?",
        [sid],
        |r| r.get(0),
    )?)
}

pub fn approval(sid: &str, rid: &str, agent: &str, text: &str) -> Value {
    let binding = json!({"bundle_digest":digest(agent),"schema_digest":digest("model.request/v1"),"policy_digest":digest("approve-each-model-request"),"resource_policy_digest":digest(text)});
    let mut result = json!({"id":id(),"kind":"approval","turn_id":rid,"session_id":sid,
        "call":{"tool":"model.request","arguments":{"agent":agent,"input":text}},"response":null});
    result
        .as_object_mut()
        .unwrap()
        .extend(binding.as_object().unwrap().clone());
    result
}
