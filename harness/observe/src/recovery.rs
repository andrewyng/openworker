//! Reconcile work while the process holds the database lock, before spawning workers.
//! A new submit is required for anything that depended on execution or lacks judge consent.
use super::*;

pub(super) fn saved_answers(v: &Value, service: &str) -> bool {
    v["app"] == service
        && v["versions"].as_array().is_some_and(Vec::is_empty)
        && v["pins"].as_array().is_some_and(Vec::is_empty)
        && v["execute"] == false
        && v.get("workspace").is_none()
        && v.get("evaluation").is_none()
        && v.get("expectedPins").is_none()
}

pub(super) fn permitted(c: &Connection, v: &Value, service: &str) -> bool {
    if !saved_answers(v, service) {
        return false;
    }
    let asset = |kind: &str| -> Result<Value> {
        let r = &v[kind];
        db::get(
            c,
            service,
            kind,
            db::required(r, "id")?,
            r["rev"].as_i64().context("Missing revision")?,
        )
    };
    let (Ok(rule), Ok(ds)) = (asset("rubric"), asset("test_set")) else {
        return false;
    };
    let Some(cases) = ds["cases"].as_array() else {
        return false;
    };
    let calls = eval::model_count(&rule).saturating_mul(cases.len());
    calls == 0
        || (v["judgeConfig"].is_string()
            && v["budget"]
                .as_u64()
                .is_some_and(|b| calls as u64 <= b && b <= 1000))
}

pub(super) fn recover(c: &mut Connection, recorded_only: bool) -> Result<()> {
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if recorded_only {
        for (query,update) in [
            ("SELECT id,app,request FROM runs WHERE state IN ('queued','running')",
             "UPDATE runs SET state='quarantined' WHERE id=?"),
            ("SELECT id,app,request FROM schedules WHERE status IN ('active','paused','judge changed')",
             "UPDATE schedules SET status='quarantined' WHERE id=?")
        ] {
            let mut read=tx.prepare(query)?;
            let mut rows=read.query([])?;
            let mut blocked=Vec::new();
            while let Some(row)=rows.next()? {
                let service:String=row.get(1)?;
                let cfg:Value=serde_json::from_str(&row.get::<_,String>(2)?)?;
                if !permitted(&tx,&cfg,&service) {blocked.push(row.get::<_,String>(0)?)}
            }
            for id in blocked {tx.execute(update,[id])?;}
        }
    }
    // Crashes may occur after a billable call. Preserve the claim and its budget.
    tx.execute_batch(
        "UPDATE recorded_jobs SET state='interrupted' WHERE state='running';
        UPDATE runs SET state='interrupted' WHERE state='running';
        UPDATE online SET status='interrupted' WHERE status='running';",
    )?;
    tx.commit()?;
    Ok(())
}

pub(super) fn pending(c: &Connection, service: &str) -> Result<Vec<Value>> {
    db::array(c, "SELECT json_object('kind','run','id',id,'name',name,'created',created)
        FROM runs WHERE app=?1 AND state='quarantined'
        UNION ALL SELECT json_object('kind','schedule','id',id,'name',json_extract(request,'$.name'),'created',due)
        FROM schedules WHERE app=?1 AND status='quarantined'",[service])
}

pub(super) async fn acknowledge(State(a): State<App>, Json(v): Json<Value>) -> Reply {
    a.query(move |c,_|{
        let sql=match db::required(&v,"kind")?{
            "schedule"=>"UPDATE schedules SET status='archived' WHERE app=? AND id=? AND status='quarantined'",
            "run"=>"UPDATE runs SET state='archived' WHERE app=? AND id=? AND state='quarantined'",
            _=>bail!("Choose a quarantined run or schedule")
        };
        ensure!(c.execute(sql,params![db::required(&v,"app")?,db::required(&v,"id")?])?==1,"Quarantined item unavailable");
        Ok(())
    }).await?;
    Ok(Json(json!({"archived":true})))
}
