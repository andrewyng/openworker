use crate::{
    http::{ApiError, App},
    management,
};
use axum::{extract::Path, http::HeaderMap, Extension, Json};
use openworker_store_postgres::{
    managed_agents::{Asset, AssetKind, Change},
    SubmissionError,
};
use serde_json::Value;

pub(crate) async fn list(Extension(app): Extension<App>) -> Result<Json<Value>, ApiError> {
    Ok(Json(app.store.managed_agents()?))
}

pub(crate) async fn get(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(app.store.managed_agent(id)?))
}

pub(crate) async fn asset(
    Extension(app): Extension<App>,
    Path((id, asset, revision)): Path<(String, String, i32)>,
) -> Result<Json<Asset>, ApiError> {
    Ok(Json(app.store.managed_asset(id, asset, revision)?))
}

pub(crate) async fn change(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(change): Json<Change>,
) -> Result<Json<Value>, ApiError> {
    app.store.authorize(change.authority(), None, None)?;
    if app
        .service
        .as_ref()
        .is_some_and(|service| service.agent.split('@').next() == Some(id.as_str()))
    {
        return Err(ApiError(SubmissionError::Conflict.into()));
    }
    let key = crate::service::key(&app, &headers, "managed-agent")?;
    let mut validated = None;
    if let Change::Publish { draft_revision } | Change::PrepareTrial { draft_revision } = &change {
        if let Some((draft, assets)) = app
            .store
            .managed_publish_material(id.clone(), draft_revision.clone())?
        {
            management::validate_release(&app, &draft.definition)?;
            let base = app.config.load_bundle()?;
            let installed = base.root.join("coworker/skills");
            let installed_count = if installed.exists() {
                std::fs::read_dir(&installed)
                    .map_err(anyhow::Error::from)?
                    .count()
            } else {
                0
            };
            let skills = assets.iter().filter(|a| a.kind == AssetKind::Skill);
            let document_bytes = assets
                .iter()
                .filter(|a| a.kind == AssetKind::Document)
                .map(|a| a.content.len() + a.name.len() + 64)
                .sum::<usize>();
            if installed_count + skills.clone().count() > 32
                || skills
                    .clone()
                    .any(|a| installed.join(&a.pin.id).symlink_metadata().is_ok())
                || document_bytes > 24000
            {
                return Err(ApiError(SubmissionError::InvalidRequest.into()));
            }
            validated = Some(draft.revision);
        }
    }
    let installation = management::installation(&app.config)?;
    Ok(Json(app.store.change_managed_agent(
        id,
        installation,
        key,
        change,
        validated,
    )?))
}

#[derive(serde::Deserialize)]
pub(crate) struct OptionsQuery {
    agent: Option<String>,
}
pub(crate) async fn options(
    Extension(app): Extension<App>,
    axum::extract::Query(query): axum::extract::Query<OptionsQuery>,
) -> Result<Json<Value>, ApiError> {
    app.store
        .authorize(openworker_store_postgres::auth::Action::Publish, None, None)?;
    let tools = app
        .config
        .load_bundle()?
        .tools
        .bindings
        .into_iter()
        .map(|(id, b)| serde_json::json!({"id":id,"group":b.server,"tool":b.tool}))
        .collect::<Vec<_>>();
    let mut models = app.store.eval_judge_profiles()?;
    if let Some(id) = query.agent {
        if let Some(grants) = app.store.studio_app_grants(id)? {
            models.retain(|m| grants.model_profiles.contains(m));
        }
    }
    Ok(Json(
        serde_json::json!({"tools":tools,"models":models,"apps":app.store.studio_apps()?}),
    ))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Sample {
    text: String,
}
pub(crate) async fn test_secrets(
    Extension(app): Extension<App>,
    Json(sample): Json<Sample>,
) -> Result<Json<Value>, ApiError> {
    use openworker_runtime::safety::Config;
    app.store
        .authorize(openworker_store_postgres::auth::Action::Publish, None, None)?;
    if sample.text.len() > 32000 {
        return Err(ApiError(SubmissionError::InvalidRequest.into()));
    }
    let mut checks = Config::default();
    checks
        .guardrails
        .user_input
        .push(openworker_store_postgres::service_catalog::Release::known_secret_rule());
    let r = app
        .runtime
        .inspect_ingress("studio-sample", &checks, &Default::default(), &sample.text)
        .await?;
    if r.unavailable || r.block.is_some() {
        return Err(ApiError(
            crate::service_safety::InputError::Unavailable.into(),
        ));
    }
    Ok(Json(
        serde_json::json!({"text":r.text,"findings":r.findings}),
    ))
}
