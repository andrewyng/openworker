// SDK registrations are durable. Leases and pending callbacks are process-local.
use super::*;

pub fn init(tx: &Transaction, _: &Definition) -> Result<()> {
    tx.execute_batch("
      CREATE TABLE IF NOT EXISTS dispatch(run TEXT PRIMARY KEY REFERENCES runs(rid),owner TEXT NOT NULL,destination TEXT);
      CREATE TABLE IF NOT EXISTS variants(family TEXT, label TEXT, pin TEXT UNIQUE REFERENCES revisions(name), PRIMARY KEY(family,label));
      CREATE TABLE IF NOT EXISTS last_seen(pin TEXT PRIMARY KEY REFERENCES revisions(name), seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS effects(seq INTEGER PRIMARY KEY,run TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS run_effects ON effects(run,seq);
      CREATE TABLE IF NOT EXISTS timelines(run TEXT PRIMARY KEY,steps TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_recall(sid TEXT PRIMARY KEY REFERENCES sessions(sid),config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_tags(sid TEXT PRIMARY KEY REFERENCES sessions(sid),tag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS origins(sid TEXT PRIMARY KEY REFERENCES sessions(sid),source TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_runs ON runs(sid,started);
    ")?;
    // A previous SDK owner cannot have survived a process restart.
    let mut q = tx.prepare("SELECT rid FROM runs WHERE status IN ('queued','waiting')")?;
    let ids = q
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for rid in ids {
        store::finish(
            tx,
            &rid,
            "failed",
            None,
            Some("SDK connection ended before execution"),
            None,
        )?;
    }
    Ok(())
}
pub fn service_name(family: &str) -> String {
    family.to_owned()
}
pub fn resolve(c: &Connection, name: &str) -> Result<String> {
    if name.contains('@') {
        store::definition(c, name)?;
        return Ok(name.to_owned());
    }
    Ok(c.query_row(
        "SELECT pin FROM variants WHERE family=? ORDER BY rowid LIMIT 1",
        [name],
        |r| r.get(0),
    )?)
}
pub fn versions(c: &Connection, name: &str) -> Result<Vec<(String, String)>> {
    let mut stmt = c.prepare("SELECT label,pin FROM variants WHERE family=? ORDER BY rowid")?;
    let rows = stmt.query_map([name], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
pub fn register(tx: &Transaction, mut d: Definition) -> Result<String> {
    let prior = tx
        .query_row(
            "SELECT definition FROM variants JOIN revisions ON name=pin WHERE family=? AND label=?",
            params![d.family, d.variation],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    if let Some(raw) = prior {
        let old: Definition = serde_json::from_str(&raw)?;
        d.revision = old.revision;
        if serde_json::to_string(&d)? == raw {
            return Ok(old.name());
        }
    }
    d.revision=tx.query_row("SELECT coalesce(max(CAST(substr(name,length(?1)+2) AS INTEGER)),0)+1 FROM revisions WHERE name GLOB ?1||'@*'",[&d.family],|r|r.get(0))?;
    let pin = d.name();
    tx.execute(
        "INSERT INTO revisions VALUES(?,?)",
        params![pin, serde_json::to_string(&d)?],
    )?;
    tx.execute("INSERT INTO variants VALUES(?,?,?) ON CONFLICT(family,label) DO UPDATE SET pin=excluded.pin",params![d.family,d.variation,pin])?;
    Ok(pin)
}
