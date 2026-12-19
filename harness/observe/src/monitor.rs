//! Monitoring queries never invoke models or start policy workers.
use super::*;
use db::{array, required, text};
use std::collections::BTreeMap;

fn window(v: &Value) -> Result<i64> {
    let days = v["days"].as_i64().unwrap_or(7);
    ensure!([1, 7, 30].contains(&days), "Choose 1, 7 or 30 days");
    Ok(days)
}
fn report(c: &Connection, v: &Value, save: bool) -> Result<Value> {
    let app = required(v, "app")?;
    let key = required(v, "policy")?;
    let rev = v["rev"].as_i64().context("Choose a revision")?;
    let cfg = db::get(c, app, "policy", key, rev)?;
    let days = window(v)?;
    let end = now();
    let start = end - days * 86400000;
    let title: String = c.query_row(
        "SELECT name FROM docs WHERE app=? AND kind='policy' AND id=? AND rev=?",
        params![app, key, rev],
        |r| r.get(0),
    )?;
    let groups = array(
        c,
        r#"SELECT json_object('variation',coalesce(json_extract(report,'$.variation'),'Unlabeled'),
     'total',count(*),'passed',sum(status='pass'),'failed',sum(status='fail'),
     'unknown',sum(status NOT IN ('pass','fail')),'flagged',sum(r.id IS NOT NULL),
     'confirmed',sum(coalesce(r.state='Confirmed',0)),'units',sum(o.units))
     FROM online o LEFT JOIN reviews r USING(id) WHERE app=? AND policy=? AND o.rev=? AND created BETWEEN ? AND ?
     GROUP BY json_extract(report,'$.variation') ORDER BY 1"#,
        params![app, key, rev, start, end],
    )?;
    let mut doc = json!({"app":app,"title":title,"policy":key,"rev":rev,"scope":cfg["scope"],"agent":cfg["agent"],"tag":cfg["tag"],"rubric":cfg["rubric"],"sample":cfg["sample"],"start":start,"end":end,"groups":groups});
    if save {
        ensure!(!groups.is_empty(), "No observations in this window");
        let notes = v["notes"].as_str().unwrap_or_default();
        ensure!(notes.len() <= 16000, "Notes too long");
        let id = id();
        let range: String = c.query_row(
            "SELECT datetime(?1/1000,'unixepoch') || ' to ' || datetime(?2/1000,'unixepoch')",
            params![start, end],
            |r| r.get(0),
        )?;
        let mut md=format!("# {title}\n\n{app} · {range} UTC\n\nPolicy {key} v{rev} · {} scope · {}% sample · {} · evaluator {} v{}\n\n{notes}\n\nDifferent variations may receive different traffic. Rates exclude ungraded observations. This comparison does not establish causality.\n\n| Variation | Observations | Passed | Failed | Ungraded | Flagged | Confirmed |\n|---|---:|---:|---:|---:|---:|---:|\n",text(&cfg["scope"]),cfg["sample"],cfg["tag"].as_str().unwrap_or("All tags"),text(&cfg["rubric"]["id"]),cfg["rubric"]["rev"]);
        for group in &groups {
            md.push_str(&format!(
                "| {} | {} | {} | {} | {} | {} | {} |\n",
                text(&group["variation"])
                    .replace('|', "\\|")
                    .replace(['\r', '\n'], " "),
                group["total"],
                group["passed"],
                group["failed"],
                group["unknown"],
                group["flagged"],
                group["confirmed"]
            ));
        }
        doc["notes"] = json!(notes);
        doc["id"] = json!(id);
        doc["content"] = json!(md);
        doc["link"] = json!(links::url(
            app,
            &[("monitor", "reports"), ("snapshot", &id)]
        ));
        c.execute(
            "INSERT INTO monitoring_reports VALUES(?,?,?,?,?)",
            params![app, id, end, title, doc.to_string()],
        )?;
    }
    Ok(doc)
}

fn activity(c: &Connection, v: &Value) -> Result<Value> {
    let app = required(v, "app")?;
    let days = window(v)?;
    let since = now() - days * 86400000;
    let policies = array(
        c,
        r#"SELECT json_object('key',p.id,'rev',p.rev,'last',t.last,
  'total',count(o.id),'passed',coalesce(sum(o.status='pass'),0),'failed',coalesce(sum(o.status='fail'),0),
  'unknown',coalesce(sum(o.status NOT IN ('pass','fail')),0),'units',coalesce(sum(o.units),0),
  'reviews',count(r.id))
  FROM docs p LEFT JOIN ticks t ON p.app=t.app AND p.id=t.policy AND p.rev=t.rev
  LEFT JOIN online o ON o.app=p.app AND o.policy=p.id AND o.rev=p.rev AND o.created>=?2
  LEFT JOIN reviews r ON r.id=o.id
  WHERE p.app=?1 AND p.kind='policy' AND p.rev=(SELECT max(rev) FROM docs d WHERE d.app=p.app AND d.id=p.id AND d.kind=p.kind)
  GROUP BY p.id,p.rev"#,
        params![app, since],
    )?;
    let reports=array(c,"SELECT json_object('id',id,'created',created,'title',title,'notes',json_extract(body,'$.notes')) FROM monitoring_reports WHERE app=? ORDER BY created DESC LIMIT 500",[app])?;
    let manual = array(
        c,
        r#"SELECT json_object('id',id,'name',json_extract(selector,'$.name'),'state',state,'created',created,'summary',json_extract(result,'$.summary'))
 FROM recorded_jobs WHERE app=?1 AND created>=?2 AND json_extract(selector,'$.monitor')=1 ORDER BY created DESC LIMIT 200"#,
        params![app, since],
    )?;
    let events = array(
        c,
        r#"SELECT json_object('sid',sid,'at',start,'span',span,'tool',coalesce(json_extract(data,'$.attributes."observe.guardrail.tool"'),json_extract(data,'$.tool')),
 'point',json_extract(data,'$.operation'),'name',json_extract(data,'$.attributes."observe.guardrail.name"'),
 'action',coalesce(json_extract(data,'$.attributes."observe.guardrail.action"'),json_extract(data,'$.enforcement'),json_extract(data,'$.outcome')))
 FROM spans WHERE app=? AND start>=? AND
 (json_extract(data,'$.outcome') IN ('blocked','denied','rejected') OR json_extract(data,'$.attributes."observe.guardrail.action"') IN ('block','blocked','redact','flag','deny') OR json_extract(data,'$.enforcement') IN ('blocked','denied','rejected','redacted','flagged'))
 ORDER BY start DESC LIMIT 5001"#,
        params![app, since],
    )?;
    let mut guards: BTreeMap<(String, String, String), Vec<&Value>> = BTreeMap::new();
    for e in events.iter().take(5000) {
        let label = e["name"].as_str().unwrap_or("Unnamed guardrail").to_owned();
        let tool = e["tool"]
            .as_str()
            .or_else(|| e["point"].as_str())
            .unwrap_or("Unknown")
            .to_owned();
        guards
            .entry((label, tool, text(&e["action"])))
            .or_default()
            .push(e);
    }
    let guards:Vec<_>=guards.into_iter().map(|((name,tool,action),hits)|json!({"name":name,"tool":tool,"action":action,"hits":hits})).collect();
    Ok(
        json!({"policies":policies,"reports":reports,"manual":manual,"guards":guards,"partial":events.len()>5000}),
    )
}
pub(super) async fn handle(
    State(app): State<App>,
    axum::extract::Path(op): axum::extract::Path<String>,
    Json(v): Json<Value>,
) -> Reply {
    Ok(Json(
        app.query(move |c, _| {
            let tx = c.transaction()?;
            let result = match op.as_str() {
                "activity" => activity(&tx, &v)?,
                "compare" | "save" => report(&tx, &v, op == "save")?,
                "report" => {
                    let raw: String = tx
                        .query_row(
                            "SELECT body FROM monitoring_reports WHERE app=? AND id=?",
                            params![required(&v, "app")?, required(&v, "id")?],
                            |r| r.get(0),
                        )
                        .optional()?
                        .context("Unknown report")?;
                    serde_json::from_str(&raw)?
                }
                _ => bail!("Unknown monitoring operation"),
            };
            tx.commit()?;
            Ok(result)
        })
        .await?,
    ))
}
