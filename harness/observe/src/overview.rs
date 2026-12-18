//! Read-only index of observations. Each service owns its quality assets. Labels in OTLP
//! are descriptive and never allow access to a different service or to execution.
use super::*;
use axum::extract::Query;
#[derive(Deserialize)]
pub(super) struct Scope {
    #[serde(default)]
    app: String,
}
pub(super) async fn index(State(app): State<App>, Query(scope): Query<Scope>) -> Reply {
    Ok(Json(
        app.query(move |c, a| summary(c, a, &scope.app)).await?,
    ))
}
fn summary(c: &mut Connection, a: &App, name: &str) -> Result<Value> {
    let tx = c.transaction()?;
    let sources=db::array(&tx,"SELECT json_quote(app) FROM (SELECT app FROM spans UNION SELECT app FROM docs UNION SELECT app FROM recorded_jobs) ORDER BY app",[])?;
    let service = if name.is_empty() {
        sources.first().and_then(Value::as_str).unwrap_or("")
    } else {
        name
    };
    let mut rows = db::array(&tx, include_str!("overview.sql"), [service])?;
    let partial = rows.len() > 5000;
    rows.truncate(5000);
    let reports = db::array(
        &tx,
        r#"SELECT json_object('id',id,'created',created,'state',state,
      'config',json(selector),'summary',json_extract(result,'$.summary'),
      'outcomes',(SELECT json_group_array(json_extract(value,'$.outcome')) FROM json_each(j.result,'$.rows')))
      FROM recorded_jobs j WHERE app=? ORDER BY created DESC LIMIT 200"#,
        [service],
    )?;
    let issues = db::array(
        &tx,
        r#"SELECT json_object('id',r.id,'session',o.sid,'policy',o.policy,
      'state',r.state,'created',o.created,'added',r.added,'name',json_extract(o.report,'$.name'),
      'reason',(SELECT json_extract(value,'$.name') FROM json_each(o.report,'$.grade.checks')
        WHERE json_extract(value,'$.status')='fail' LIMIT 1))
      FROM reviews r JOIN online o USING(id) WHERE o.app=? ORDER BY o.created DESC LIMIT 5000"#,
        [service],
    )?;
    let policy_tags = db::array(
        &tx,
        r#"SELECT DISTINCT json_quote(json_extract(body,'$.tag'))
        FROM docs d WHERE app=? AND kind='policy' AND id LIKE 'repo-online-%'
        AND json_extract(body,'$.project')=? AND json_extract(body,'$.removed') IS NOT 1
        AND rev=(SELECT max(rev) FROM docs WHERE app=d.app AND kind=d.kind AND id=d.id)
        ORDER BY 1"#,
        params![service, a.project],
    )?;
    Ok(
        json!({"policyTags":policy_tags,"app":service,"sources":sources,"prod":a.production,"partial":partial,
       "sessions":rows,"reports":reports,"issues":issues}),
    )
}
