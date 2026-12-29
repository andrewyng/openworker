use super::*;
use rusqlite::OpenFlags;

impl App {
    pub fn db(&self) -> Result<Connection> {
        let flags = if self.builtin {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        };
        let conn = Connection::open_with_flags(&self.path, flags)?;
        conn.busy_timeout(Duration::from_secs(3))?;
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")?;
        Ok(conn)
    }
    pub fn initialize(&self) -> Result<()> {
        if self.builtin {
            let c = self.db()?;
            ensure!(
                c.query_row(
                    "SELECT version FROM ow_observation_version WHERE singleton=1",
                    [],
                    |r| r.get::<_, i64>(0)
                )? == 1,
                "Unsupported SDK recording version"
            );
            return Ok(());
        }
        if !self.path.exists() {
            let mut f = std::fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                f.mode(0o600);
            }
            f.write(true).create_new(true).open(&self.path)?;
        }
        let c = self.db()?;
        let app_id: i64 = c.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        ensure!(
            app_id == 0x4f574f42
                || (app_id == 0
                    && c.query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| r
                        .get::<_, u64>(0))?
                        == 0),
            "Use an empty Observe database, not an existing application or recorder store"
        );
        ensure!(
            c.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))? <= 1,
            "Newer Observe database"
        );
        c.execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;
 PRAGMA application_id=0x4f574f42;
 CREATE TABLE IF NOT EXISTS spans(seq INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, sid TEXT NOT NULL, trace TEXT NOT NULL, span TEXT NOT NULL, start INTEGER NOT NULL,end INTEGER NOT NULL,received INTEGER NOT NULL,data TEXT NOT NULL,UNIQUE(app,trace,span));
 CREATE INDEX IF NOT EXISTS by_session ON spans(app,sid,start);
 CREATE INDEX IF NOT EXISTS by_receipt ON spans(app,sid,received,seq);
 CREATE INDEX IF NOT EXISTS by_time ON spans(app,end);
 CREATE INDEX IF NOT EXISTS spans_by_start ON spans(app,start);
 CREATE VIEW IF NOT EXISTS guardrail_hits AS
 SELECT s.app,s.sid,s.start,s.span,
    json_extract(d.value,'$.tool') AS tool,json_extract(d.value,'$.phase') AS point,
    json_extract(d.value,'$.check') AS name,
    CASE json_extract(d.value,'$.outcome') WHEN 'blocked' THEN 'block' WHEN 'redacted' THEN 'redact' ELSE 'flag' END AS action
 FROM spans s, json_each(s.data,'$.guardrails.decisions') d
 WHERE json_extract(d.value,'$.outcome') IN ('blocked','redacted','alerted','would_block')
 UNION ALL
 SELECT s.app,s.sid,s.start,s.span,coalesce(json_extract(data,'$.attributes.\"observe.guardrail.tool\"'),json_extract(data,'$.tool')),
    json_extract(data,'$.operation'),json_extract(data,'$.attributes.\"observe.guardrail.name\"'),
    coalesce(json_extract(data,'$.attributes.\"observe.guardrail.action\"'),json_extract(data,'$.enforcement'),json_extract(data,'$.outcome'))
 FROM spans s WHERE
 (json_extract(data,'$.outcome') IN ('blocked','denied','rejected') OR json_extract(data,'$.attributes.\"observe.guardrail.action\"') IN ('block','blocked','redact','flag','deny') OR json_extract(data,'$.enforcement') IN ('blocked','denied','rejected','redacted','flagged'))
 AND NOT EXISTS(SELECT 1 FROM spans t WHERE t.app=s.app AND t.sid=s.sid AND t.trace=s.trace AND json_extract(t.data,'$.guardrails') IS NOT NULL);

 CREATE TABLE IF NOT EXISTS docs(app TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,name TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(app,kind,id,rev));
 CREATE TABLE IF NOT EXISTS evaluations(app TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(app,id,rev));
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,app TEXT NOT NULL,name TEXT NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,request TEXT NOT NULL,result TEXT);
 CREATE INDEX IF NOT EXISTS history ON runs(app,created);
 CREATE TABLE IF NOT EXISTS test_catalog(app TEXT NOT NULL,agent TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(app,agent));
 CREATE TABLE IF NOT EXISTS monitoring_reports(app TEXT NOT NULL,id TEXT NOT NULL,created INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(app,id));
 CREATE TABLE IF NOT EXISTS test_reports(app TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,created INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(app,id));
 CREATE TABLE IF NOT EXISTS simulated_runs(num INTEGER PRIMARY KEY AUTOINCREMENT,app TEXT NOT NULL,job TEXT NOT NULL UNIQUE REFERENCES recorded_jobs(id));
 CREATE TABLE IF NOT EXISTS simulation_regrades(num INTEGER NOT NULL REFERENCES simulated_runs(num), job TEXT PRIMARY KEY REFERENCES recorded_jobs(id));
 CREATE INDEX IF NOT EXISTS simulation_attempt ON simulation_regrades(num);
 CREATE VIEW IF NOT EXISTS current_simulations AS
 SELECT s.num,s.app,coalesce((SELECT g.job FROM simulation_regrades g JOIN recorded_jobs j ON g.job=j.id WHERE g.num=s.num AND j.state='completed' ORDER BY j.created DESC,g.rowid DESC LIMIT 1),s.job) job FROM simulated_runs s;
 CREATE INDEX IF NOT EXISTS sim_service ON simulated_runs(app,num);
 CREATE TABLE IF NOT EXISTS recorded_jobs(id TEXT PRIMARY KEY, app TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, cutoff INTEGER NOT NULL, selector TEXT NOT NULL, result TEXT, UNIQUE(app,key));
 CREATE TABLE IF NOT EXISTS saved_reports(app TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,created INTEGER NOT NULL,title TEXT NOT NULL,author TEXT NOT NULL,source TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(app,id,rev));
 CREATE INDEX IF NOT EXISTS saved_latest ON saved_reports(app,created DESC);
 CREATE INDEX IF NOT EXISTS recorded_app ON recorded_jobs(app,created);
 CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY,app TEXT NOT NULL,request TEXT NOT NULL,due INTEGER NOT NULL,period INTEGER NOT NULL,status TEXT NOT NULL,last_run TEXT REFERENCES runs(id));
 CREATE INDEX IF NOT EXISTS due_schedules ON schedules(status,due);
 CREATE TABLE IF NOT EXISTS policy_pauses(app TEXT,id TEXT,PRIMARY KEY(app,id));
 CREATE TABLE IF NOT EXISTS ticks(app TEXT,policy TEXT,rev INTEGER,last INTEGER,PRIMARY KEY(app,policy,rev));
 CREATE TABLE IF NOT EXISTS online(id TEXT PRIMARY KEY,app TEXT,policy TEXT,rev INTEGER,sid TEXT,turn TEXT,created INTEGER,day INTEGER,units INTEGER,status TEXT,report TEXT,UNIQUE(app,policy,rev,sid,turn));
 CREATE INDEX IF NOT EXISTS online_session ON online(app,sid);
 CREATE INDEX IF NOT EXISTS by_day ON online(app,policy,day);
 CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY REFERENCES online(id),state TEXT,assignee TEXT,note TEXT,rev INTEGER,added TEXT);
 PRAGMA user_version=1; COMMIT;")?;
        Ok(())
    }
    pub async fn query<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection, &App) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let app = self.clone();
        tokio::task::spawn_blocking(move || f(&mut app.db()?, &app)).await?
    }
}
pub fn array(c: &Connection, sql: &str, p: impl rusqlite::Params) -> Result<Vec<Value>> {
    let mut q = c.prepare(sql)?;
    let mut rows = q.query(p)?;
    let mut result = vec![];
    let mut total = 0;
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        total += raw.len();
        ensure!(
            total <= 32_000_000,
            "Result too large. Narrow the selection."
        );
        result.push(serde_json::from_str(&raw)?);
    }
    Ok(result)
}
pub fn get(c: &Connection, app: &str, kind: &str, key: &str, rev: i64) -> Result<Value> {
    let data: String = c
        .query_row(
            "SELECT body FROM docs WHERE app=? AND kind=? AND id=? AND rev=?",
            params![app, kind, key, rev],
            |r| r.get(0),
        )
        .optional()?
        .context("Saved revision not found")?;
    Ok(serde_json::from_str(&data)?)
}
pub fn required<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    let text = v[key].as_str().context("Missing field")?;
    ensure!(
        !text.trim().is_empty() && text.len() <= 512,
        "Invalid {key}"
    );
    Ok(text)
}
pub fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}
pub fn digest(s: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
pub fn steps(c: &Connection, app: &App, service: &str, sid: &str) -> Result<Vec<Value>> {
    let sql = if app.builtin {
        "SELECT data FROM ow_observation_steps WHERE deployment=?1 AND COALESCE(session_hash,json_extract(data,'$.trace_id'))=?2 ORDER BY ended_ms,cursor LIMIT 2001"
    } else {
        "SELECT data FROM spans WHERE app=?1 AND sid=?2 ORDER BY start,seq LIMIT 2001"
    };
    let mut rows = array(c, sql, params![service, sid])?;
    ensure!(
        rows.len() <= 2000,
        "Session exceeds the 2,000 span inspection limit"
    );
    rows.sort_by_key(|e| e["started_ms"].as_i64());
    Ok(rows)
}
