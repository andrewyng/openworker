//! Schedule an immutable evaluation. The existing worker owns all inference.
use super::*;
use db::{required, text};
pub(super) fn judge_id(a: &App) -> String {
    db::digest(&json!([a.judge, a.model]).to_string())
}
pub fn create(
    c: &Connection,
    a: &App,
    key: &str,
    mut request: Value,
    spec: &Value,
    judge: bool,
) -> Result<()> {
    ensure!(
        !a.perspectives || a.production,
        "Schedules require production mode"
    );
    let at = spec["at"].as_i64().context("Choose a start time")?;
    let minutes = spec["minutes"].as_i64().context("Choose a frequency")?;
    ensure!(
        (now()..=now() + 366 * 86400000).contains(&at),
        "Select a future time within one year"
    );
    ensure!(
        matches!(minutes, 0 | 60 | 1440 | 10080),
        "Invalid frequency"
    );
    let targets = request["pins"].as_array().context("Missing targets")?;
    ensure!(
        targets.len() <= 1 && (targets.is_empty() || a.workspace.get().is_some()),
        "Only saved answers or one installed variation can be scheduled"
    );
    ensure!(spec["authorized"] == true, "Confirm the schedule first");
    if judge {
        request["judgeConfig"] = json!(judge_id(a));
    }
    let app = required(&request, "app")?;
    ensure!(request.to_string().len() <= 4096, "Schedule too large");
    c.execute(
        "INSERT INTO schedules VALUES(?,?,?,?,?,'active',NULL)",
        params![key, app, request.to_string(), at, minutes * 60000],
    )?;
    Ok(())
}
pub fn list(c: &Connection, app: &str) -> Result<Vec<Value>> {
    db::array(
        c,
        "SELECT json_object('id',s.id,'config',json(s.request),'next',s.due,'minutes',s.period/60000,'status',s.status,'run',s.last_run,'lastState',r.state) FROM schedules s LEFT JOIN runs r ON r.id=s.last_run WHERE s.app=? AND s.status NOT IN ('archived','quarantined') ORDER BY s.status='active' DESC,s.due",
        [app],
    )
}
pub async fn manage(State(a): State<App>, Json(v): Json<Value>) -> Reply {
    a.query(move |c, _| {
        let args = params![required(&v, "app")?, required(&v, "id")?];
        let sql = match required(&v, "action")? {
            "pause" => "UPDATE schedules SET status='paused' WHERE app=? AND id=? AND status='active'",
            "resume" => "UPDATE schedules SET status='active' WHERE app=? AND id=? AND status IN ('paused','judge changed')",
            "remove" => "DELETE FROM schedules WHERE app=? AND id=? AND status NOT IN ('archived','quarantined')",
            _ => bail!("Unknown schedule action"),
        };
        ensure!(c.execute(sql, args)? == 1, "Schedule changed. Refresh and retry.");
        Ok(())
    })
    .await?;
    Ok(Json(json!({"ok":true})))
}
pub fn judge_matches(a: &App, v: &Value) -> bool {
    !v["judgeConfig"].is_string() || v["judgeConfig"] == judge_id(a)
}
pub fn dispatch(c: &mut Connection, a: &App) -> Result<()> {
    let time = now();
    let mut q = c.prepare("SELECT id,request,due,period,app FROM schedules s WHERE status='active' AND due<=? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=s.last_run AND state IN ('queued','running')) ORDER BY due LIMIT 20")?;
    let rows = q
        .query_map([time], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    for (key, body, due, period, service) in rows {
        let mut v: Value = serde_json::from_str(&body)?;
        if a.perspectives && !recovery::permitted(c, &v, &service) {
            c.execute(
                "UPDATE schedules SET status='quarantined' WHERE id=? AND status='active'",
                [key],
            )?;
            continue;
        }
        if !judge_matches(a, &v) {
            c.execute(
                "UPDATE schedules SET status='judge changed' WHERE id=? AND status='active'",
                [key],
            )?;
            continue;
        }
        let tx = c.transaction()?;
        let run = id();
        v["scheduleId"] = json!(key);
        v["scheduledFor"] = json!(due);
        // Enqueue and advance in the same transaction. A concurrent pause wins
        // if it commits before the claim. Missed ticks collapse into one run.
        let (status, next) = advance(time, due, period);
        let inserted = tx.execute("INSERT INTO runs SELECT ?,app,?,?,'queued',?,NULL FROM schedules WHERE id=? AND status='active' AND due=?", params![run, text(&v["name"]), time, v.to_string(), key, due])?;
        if inserted == 1 {
            tx.execute(
                "UPDATE schedules SET status=?,due=?,last_run=? WHERE id=?",
                params![status, next, run, key],
            )?;
            tx.commit()?;
        }
    }
    Ok(())
}
fn advance(time: i64, due: i64, period: i64) -> (&'static str, i64) {
    if period == 0 {
        ("finished", due)
    } else {
        ("active", due + ((time - due) / period + 1) * period)
    }
}
#[test]
fn catch_up_once_without_clock_drift() {
    assert_eq!(advance(123, 10, 0), ("finished", 10));
    assert_eq!(advance(123, 10, 10), ("active", 130));
    assert_eq!(advance(130, 10, 10), ("active", 140));
}
