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
    let mut sources=db::array(&tx,"SELECT json_quote(app) FROM (SELECT app FROM spans UNION SELECT app FROM docs UNION SELECT app FROM test_catalog UNION SELECT app FROM recorded_jobs) ORDER BY app",[])?;
    // The selected Test project exists before its first trace. Prefer it over
    // older sources in the same store, without adding a synthetic database row.
    let directory = a.definitions();
    if let Some(project) = &directory {
        sources.retain(|s| s.as_str() != Some(project.id.as_str()));
        sources.insert(0, json!(project.id));
    }
    let runtime_service = a.combined.then(|| a.project.as_deref().unwrap_or("serve"));
    if let Some(id) = runtime_service {
        sources.retain(|s| s.as_str() != Some(id));
        sources.insert(0, json!(id));
    }
    let service = if name.is_empty() {
        sources.first().and_then(Value::as_str).unwrap_or("")
    } else {
        name
    };
    let project_name = directory
        .as_ref()
        .filter(|d| d.id == service)
        .map(|d| &d.name);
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
    Ok(
        json!({"app":service,"runtimeService":runtime_service,"projectName":project_name,"sources":sources,"prod":a.production,"monitoring":a.monitoring,"partial":partial,
       "sessions":rows,"reports":reports,"issues":issues}),
    )
}
