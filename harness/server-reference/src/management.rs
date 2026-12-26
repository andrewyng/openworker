//! Service management never runs tools in the API. Definitions select from the
//! operator-installed bundle; controller and existing workers own all execution.
use crate::{
    http::{ApiError, App},
    Config,
};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::Path,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use openworker_runtime::store::StateStore;
use openworker_runtime::{
    bundle::{digest, Bundle},
    environment::{Management, Provider},
    runtime::Runtime,
};
use openworker_store_postgres::{
    managed_agents::{Asset, AssetKind},
    service_catalog::{
        Admission, AdmissionPreparation, Entry, Profile, Release, ReplayPreparation,
    },
    PostgresStore, SubmissionError,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn installation(config: &Config) -> Result<String> {
    let base = config.load_bundle()?;
    config.validate_git_grants()?;
    config.validate_repository_grants()?;
    let mut identity = json!({"bundle":base.digest,"runner":digest(&std::fs::read(&config.runner)?),"gateway":config.openshell.endpoint,"gatewayIdentity":config.openshell.identity,"workspace":config.openshell.workspace,"image":config.openshell.image});
    if !config.conversation_sinks.is_empty() {
        identity["conversationSinks"] = json!(config.conversation_sinks);
    }
    if let Some(route) = &config.openshell.loop_inference {
        identity["sandboxLoopV1"] = json!(route);
    }
    if let Some(registry) = &base.registry_digest {
        identity["registry"] = json!(registry);
    }
    if !config.openshell.git_grants.is_empty() {
        identity["gitGrants"] = json!(config.openshell.git_grants);
    }
    if !config.repository_grants.is_empty() {
        identity["repositoryGrants"] = json!(config.repository_grants);
    }
    Ok(digest(&serde_json::to_vec(&identity)?))
}
pub fn provider(
    config: &Config,
    profile: &Entry,
) -> Result<Arc<openworker_runtime::environment_openshell::OpenShell>> {
    ensure!(
        profile.installation == installation(config)?,
        "Installed service bundle/provider changed; new release required"
    );
    let p: Profile =
        serde_json::from_value(profile.definition.clone()).map_err(anyhow::Error::from)?;
    p.validate()?;
    let c = config.profile_config(&p)?;
    c.provider()
}
fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let ty = e.file_type()?;
        ensure!(!ty.is_symlink(), "Installed skill symlink rejected");
        if ty.is_dir() {
            copy_tree(&e.path(), &to.join(e.file_name()))?;
        } else {
            std::fs::copy(e.path(), to.join(e.file_name()))?;
        }
    }
    Ok(())
}
/// Content-addressed installed bundle cache. Generated files contain no secrets.
pub fn release_config(config: &Config, release: &Entry, profile: &Entry) -> Result<Config> {
    ensure!(
        release.installation == installation(config)?
            && release.installation == profile.installation,
        "Release installation changed"
    );
    let r: Release =
        serde_json::from_value(release.definition.clone()).map_err(anyhow::Error::from)?;
    r.validate()?;
    let p: Profile =
        serde_json::from_value(profile.definition.clone()).map_err(anyhow::Error::from)?;
    p.validate()?;
    ensure!(
        r.runtime_profiles.contains(&p.id),
        "Release/profile incompatible"
    );
    ensure!(
        !r.subagents.as_ref().is_some_and(|c| c.enabled)
            || p.sharing == openworker_runtime::environment::Sharing::Shared,
        "Standalone sub-agents require a shared RuntimeProfile"
    );
    let base = config.load_bundle()?;
    let mut manifest = base.manifest.clone();
    manifest.id = format!("svc-{}", &release.digest[..24]);
    manifest.name = r.id.clone();
    let cache_key = if p.loop_placement.is_service() {
        release.digest.clone()
    } else {
        digest(
            format!(
                "{}:{}:{}",
                openworker_runtime::loop_channel::PROTOCOL,
                release.digest,
                profile.digest
            )
            .as_bytes(),
        )
    };
    manifest.version = cache_key.clone();
    manifest.integrations = r.integrations;
    manifest.default_model = r.default_model;
    manifest.limits = r.limits;
    manifest.standalone_subagents = r.subagents;
    manifest.memory_scope = None;
    let tools = base.tools.select(&r.tools)?;
    let mut instructions = r.instructions;
    for asset in &release.assets {
        match asset.kind {
            AssetKind::Document => {
                instructions.push_str(&format!(
                    "\n\nReference document: {} (revision {})\n\n{}",
                    asset.name, asset.pin.revision, asset.content
                ));
            }
            AssetKind::Skill if !manifest.skills.is_empty() => {
                manifest.skills.push(asset.pin.id.clone())
            }
            AssetKind::Skill => {}
        }
    }
    let manifest_text = format!(
        "---\n{}\n---\n{}\n",
        serde_json::to_string(&manifest)?,
        instructions
    );
    let tools_text = base.selection_text(&tools)?;
    let dir = publish_bundle(
        config,
        &cache_key,
        &base,
        &manifest_text,
        &tools_text,
        &release.assets,
    )?;
    config.repository_grant(&p)?;
    let mut c = config.profile_config(&p)?;
    c.bundle = dir;
    c.openshell.cpu = Some(p.cpu);
    c.openshell.memory_mb = Some(p.memory_mb);
    Ok(c)
}
/// Both published releases and scoped types use deterministic, verified files.
pub(crate) fn publish_bundle(
    config: &Config,
    key: &str,
    base: &Bundle,
    manifest_text: &str,
    tools_text: &str,
    assets: &[Asset],
) -> Result<std::path::PathBuf> {
    ensure!(
        key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid cache key"
    );
    ensure!(
        manifest_text.len() <= 64000,
        "Release manifest exceeds package limit"
    );
    let skills = assets.iter().filter(|asset| asset.kind == AssetKind::Skill);
    for asset in skills.clone() {
        openworker_runtime::skills::parse(&asset.content, &asset.pin.id)?;
    }
    let root = config.state_root.join("service-bundles");
    std::fs::create_dir_all(&root)?;
    let dir = root.join(key);
    if !dir.exists() {
        let tmp = root.join(openworker_runtime::id("prepare"));
        std::fs::create_dir_all(tmp.join("coworker"))?;
        std::fs::write(tmp.join("coworker/manifest.md"), manifest_text)?;
        std::fs::write(tmp.join("tools.json"), tools_text)?;
        if base.root.join("coworker/skills").exists() {
            copy_tree(
                &base.root.join("coworker/skills"),
                &tmp.join("coworker/skills"),
            )?;
        }
        for asset in skills.clone() {
            let skill = tmp.join("coworker/skills").join(&asset.pin.id);
            std::fs::create_dir_all(skill.parent().context("Invalid skill path")?)?;
            std::fs::create_dir(&skill)?;
            std::fs::write(skill.join("SKILL.md"), &asset.content)?;
        }
        if let Err(e) = std::fs::rename(&tmp, &dir) {
            std::fs::remove_dir_all(&tmp)?;
            ensure!(dir.exists(), "Cannot publish generated bundle: {e}");
        }
    }
    ensure!(
        !std::fs::symlink_metadata(&dir)?.file_type().is_symlink(),
        "Bundle cache symlink rejected"
    );
    ensure!(
        std::fs::read_to_string(dir.join("coworker/manifest.md"))? == manifest_text
            && std::fs::read_to_string(dir.join("tools.json"))? == tools_text,
        "Installed release cache changed"
    );
    for asset in skills {
        let skill = dir.join("coworker/skills").join(&asset.pin.id);
        ensure!(
            !std::fs::symlink_metadata(&skill)?.file_type().is_symlink()
                && openworker_runtime::bundle::read_limited(&skill.join("SKILL.md"), 8000)?
                    == asset.content.as_bytes(),
            "Installed release skill changed"
        );
    }
    Ok(dir)
}

pub(crate) async fn put_profile(
    Extension(app): Extension<App>,
    headers: HeaderMap,
    Json(p): Json<Profile>,
) -> Result<Json<Value>, ApiError> {
    p.validate()?;
    app.config.profile_config(&p)?;
    Ok(Json(json!(app.store.catalog_put(
        &crate::service::key(&app, &headers, "profile")?,
        "profile",
        json!(p),
        &installation(&app.config)?
    )?)))
}
pub(crate) async fn put_release(
    Extension(app): Extension<App>,
    headers: HeaderMap,
    Json(r): Json<Release>,
) -> Result<Json<Value>, ApiError> {
    validate_release(&app, &r)?;
    Ok(Json(json!(app.store.catalog_put(
        &crate::service::key(&app, &headers, "release")?,
        "release",
        json!(r),
        &installation(&app.config)?
    )?)))
}
pub(crate) fn validate_release(app: &App, r: &Release) -> Result<(), ApiError> {
    if !openworker_service_core::valid_agent(&r.instructions, r.tools.iter().map(String::as_str)) {
        return Err(ApiError(SubmissionError::InvalidRequest.into()));
    }
    crate::model_registry::refresh(app)?;
    if let Some(name) = &r.model_profile {
        app.runtime
            .connections
            .resolve(&app.store.current_profile_model(name)?)?;
    }
    r.validate()?;
    if app.service.as_ref().is_some_and(|s| s.agent == r.id) {
        return Err(ApiError(SubmissionError::Conflict.into()));
    }
    let base = app.config.load_bundle()?;
    if base.tools.select(&r.tools).is_err() {
        return Err(ApiError(SubmissionError::InvalidRequest.into()));
    }
    for m in r
        .default_model
        .iter()
        .chain(r.reviewer_model.iter())
        .chain(&r.model_overrides)
    {
        m.validate()?;
        app.runtime.connections.resolve(m)?;
    }
    for p in &r.runtime_profiles {
        app.store.catalog_get("profile", p)?;
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Activate {
    pub alias: Option<String>,
}
pub(crate) async fn activate_profile(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(a): Json<Activate>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!(app.store.catalog_activate(
        &crate::service::key(&app, &headers, "activate-profile")?,
        "profile",
        &id,
        a.alias
    )?)))
}
pub(crate) async fn activate_release(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(a): Json<Activate>,
) -> Result<Json<Value>, ApiError> {
    if a.alias
        .as_ref()
        .is_some_and(|alias| app.service.as_ref().is_some_and(|s| s.agent == *alias))
    {
        return Err(ApiError(SubmissionError::Conflict.into()));
    }
    Ok(Json(json!(app.store.catalog_activate(
        &crate::service::key(&app, &headers, "activate-release")?,
        "release",
        &id,
        a.alias
    )?)))
}
pub(crate) async fn get_profile(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!(app.store.catalog_get("profile", &id)?)))
}
pub(crate) async fn get_environment(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(app.store.service_environment(&id)?))
}
pub(crate) async fn get_operation(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!(app.store.service_operation(&id)?)))
}
pub(crate) async fn admit(
    app: App,
    headers: HeaderMap,
    input: Admission,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_kind(app, headers, input, "session").await
}

pub(crate) fn admission_checks(
    app: &App,
    release: &Release,
    model: Option<&openworker_runtime::connections::Selection>,
    requested: Option<&openworker_runtime::connections::Choice>,
    preferences: &openworker_runtime::integrations::Preferences,
    principal: Option<String>,
) -> Result<openworker_runtime::safety::Config> {
    let configured = &app.runtime.integrations;
    let mut agent_prefs = release.integrations.clone();
    let mut session_prefs = preferences.clone();
    configured.model_preference(
        &mut agent_prefs,
        release.default_model.as_ref().filter(|choice| {
            model.is_some_and(|selection| selection.connection == choice.connection)
        }),
    )?;
    configured.model_preference(&mut session_prefs, requested)?;
    let admission = configured.admit_for_model(&agent_prefs, &session_prefs, model)?;
    configured
        .checks_for_app(&admission, || Ok(principal))?
        .merge(&release.input_guardrails())
}
pub(crate) async fn admit_kind(
    app: App,
    headers: HeaderMap,
    input: Admission,
    kind: &str,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    admit_with_fixture(app, headers, input, kind, None).await
}

pub(crate) async fn admit_with_fixture(
    app: App,
    headers: HeaderMap,
    mut input: Admission,
    kind: &str,
    replay_fixture: Option<openworker_runtime::replay_fixture::Fixture>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if !app.config.conversation_sinks.is_empty()
        || input.memory.is_some()
        || input.memory_scope.is_some()
        || input.conversation_sinks.is_some()
    {
        let principal = app
            .store
            .authorize(openworker_store_postgres::auth::Action::Submit, None, None)?
            .principal;
        crate::conversation::options(&app.config, &input, &principal)
            .map_err(|_| ApiError(SubmissionError::InvalidRequest.into()))?;
        crate::conversation::resolve(&app.config, &app.runtime.integrations, &input, &principal)
            .map_err(|_| ApiError(SubmissionError::InvalidRequest.into()))?;
    }
    if input.runtime_profile.is_some() && input.environment_id.is_some() {
        return Err(ApiError(SubmissionError::InvalidRequest.into()));
    }
    if let Some(reference) = &input.workspace_id {
        crate::workspace_api::validate(&app, reference).await?;
    }
    let request = crate::service::key(&app, &headers, kind)?;
    let release = app.store.admission_release(&request, &input.agent)?;
    let r: Release =
        serde_json::from_value(release.definition.clone()).map_err(anyhow::Error::from)?;
    let implicit_default = input.runtime_profile.is_none()
        && input.environment_id.is_none()
        && r.default_runtime_profile.is_none();
    let profile_id = if let Some(env) = &input.environment_id {
        app.store.service_environment(env)?["runtimeProfile"]
            .as_str()
            .context("Environment profile missing")?
            .to_owned()
    } else {
        input
            .runtime_profile
            .clone()
            .or_else(|| r.default_runtime_profile.clone())
            .unwrap_or_else(|| "default".into())
    };
    let profile = match app.store.catalog_get("profile", &profile_id) {
        Ok(p) => p,
        Err(e)
            if implicit_default
                && profile_id == "default"
                && e.downcast_ref::<SubmissionError>() == Some(&SubmissionError::NotFound) =>
        {
            let default = app
                .service
                .as_ref()
                .and_then(|s| s.default_runtime_profile.as_ref())
                .ok_or_else(|| ApiError(SubmissionError::InvalidRequest.into()))?;
            app.store.catalog_get("profile", default)?
        }
        Err(e) => return Err(e.into()),
    };
    let p: Profile =
        serde_json::from_value(profile.definition.clone()).map_err(anyhow::Error::from)?;
    if input.workspace_id.is_some() {
        let bundle = app.config.load_bundle()?;
        let selected = bundle.tools.select(&r.tools)?;
        openworker_runtime::workspaces::validate_tools(&bundle, selected.bindings.keys())
            .map_err(|_| ApiError(SubmissionError::InvalidRequest.into()))?;
    }
    let spec = provider(&app.config, &profile)?.spec(p.sharing.clone(), Management::Harness);
    crate::model_registry::refresh(&app)?;
    let pinned = if input.model.is_none() {
        r.model_profile
            .as_deref()
            .map(|n| app.store.current_profile_model(n))
            .transpose()?
    } else {
        None
    };
    if let Some(text) = &input.initial_message {
        let model = input
            .model
            .as_ref()
            .or(pinned.as_ref())
            .or(r.default_model.as_ref())
            .map(|c| app.runtime.connections.resolve(c))
            .transpose()?;
        let checks = admission_checks(
            &app,
            &r,
            model.as_ref(),
            input.model.as_ref(),
            &input.integrations,
            Some(
                app.store
                    .authorize(openworker_store_postgres::auth::Action::Submit, None, None)?
                    .principal,
            ),
        )?;
        input.initial_message = Some(
            crate::service_safety::inspect_with(&app, None, &request, text, Some(&checks)).await?,
        );
    }
    let loop_spec = if p.loop_placement.is_service() {
        None
    } else {
        // Native sandbox inference uses OpenShell's provisioned provider identity.
        // A registry credential is held on workers and cannot substitute for that identity.
        if let Some(choice) = input
            .model
            .as_ref()
            .or(pinned.as_ref())
            .or(r.default_model.as_ref())
        {
            if app
                .store
                .model_routes()?
                .iter()
                .any(|p| p.name == choice.connection)
            {
                return Err(ApiError(
                    openworker_store_postgres::model_registry::RegistryError::NativeRouteRequired
                        .into(),
                ));
            }
        }
        let c = app.config.profile_config(&p)?;
        let route = c
            .openshell
            .loop_inference
            .as_ref()
            .context("Sandbox inference route missing")?;
        if !c.scripted
            && input
                .model
                .as_ref()
                .or(pinned.as_ref())
                .or(r.default_model.as_ref())
                .is_none_or(|m| m.connection != route.connection)
        {
            return Err(ApiError(SubmissionError::InvalidRequest.into()));
        }
        Some(c.openshell_provider(true)?.spec(
            openworker_runtime::environment::Sharing::Exclusive,
            Management::Harness,
        ))
    };
    let op = app.store.service_admit_prepared(
        &request,
        input,
        release,
        profile,
        spec,
        AdmissionPreparation {
            loop_spec,
            reviewed: pinned,
            replay_fixture,
        },
    )?;
    Ok((
        if op.status == "complete" {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        },
        Json(json!({"operation":op})),
    ))
}
/// Private controller. A claim permits one create only; all subsequent visits
/// inspect the original remote name/UID and never issue another create.
pub async fn control_once(config: &Config, store: &PostgresStore) -> Result<bool> {
    control_matching(config, store, &installation(config)?).await
}
async fn control_matching(config: &Config, store: &PostgresStore, installed: &str) -> Result<bool> {
    let Some((op, create)) = store.service_claim_for(Some(installed))? else {
        return Ok(false);
    };
    let work: Result<()> = async {
        let rel = store.catalog_get("release", &op.release_id)?;
        let profile = store.catalog_get("profile", &op.profile_id)?;
        let provider = provider(config, &profile)?;
        let mut env = store.clone().environment(&op.environment_id)?;
        if op.status != "ready" {
            let result = if create {
                provider.create(env.clone()).await
            } else {
                let raw = env.id.strip_prefix("env_").context("Bad environment ID")?;
                provider
                    .bind_existing(&env, &format!("owr-{}", &raw[..15]))
                    .await
            };
            match result {
                Ok(binding) => {
                    env = store.complete_environment(&env.id, env.revision, Some(binding))?;
                    store.service_update_operation(&op.id, "ready", None)?;
                }
                Err(_) => {
                    store.complete_environment(&env.id, env.revision, None)?;
                    store.service_update_operation(
                        &op.id,
                        "unknown",
                        Some(
                            "Provisioning outcome unknown; inspecting original environment only"
                                .into(),
                        ),
                    )?;
                    return Ok(());
                }
            }
        }
        provider
            .inspect(env.binding.clone().context("Environment not ready")?)
            .await?;
        match store.claim_replay_fixture(&op.id)? {
            ReplayPreparation::Ready => {}
            ReplayPreparation::Pending => return Ok(()),
            ReplayPreparation::Restore {
                fixture,
                verify_only,
            } => {
                let outcome = crate::eval_replay::restore_fixture(
                    provider.as_ref(),
                    env.binding
                        .clone()
                        .context("Replay environment not ready")?,
                    &fixture,
                    verify_only,
                )
                .await;
                match outcome {
                    Ok(receipt) => store.complete_replay_fixture(&op.id, receipt)?,
                    Err(_) if verify_only => {
                        store.service_update_operation(
                            &op.id,
                            "failed",
                            Some("Workspace fixture could not be verified".into()),
                        )?;
                        return Ok(());
                    }
                    Err(_) => return Ok(()), // Reconcile only by verifying the original sandbox.
                }
            }
        }
        if let Some(id) = &op.loop_environment_id {
            let settings: Profile = serde_json::from_value(profile.definition.clone())?;
            let loop_provider = config.profile_config(&settings)?.openshell_provider(true)?;
            let companion = store.clone().environment(id)?;
            if companion.binding.is_none() {
                let observed = if store.claim_loop_launch(&op.id)? {
                    loop_provider.create(companion.clone()).await
                } else {
                    let raw = id
                        .strip_prefix("env_")
                        .context("Invalid loop environment identity")?;
                    loop_provider
                        .bind_existing(&companion, &format!("owr-{}", &raw[..15]))
                        .await
                };
                match observed {
                    Ok(binding) => {
                        store.complete_environment(id, companion.revision, Some(binding))?;
                    }
                    Err(_) => {
                        store.service_update_operation(
                            &op.id,
                            "ready",
                            Some("Waiting for the originally requested loop sandbox".into()),
                        )?;
                        return Ok(());
                    }
                }
            }
        }
        finish_ready_admission(config, store, &op, &rel, &profile).await
    }
    .await;
    if let Err(error) = work {
        if error
            .downcast_ref::<openworker_store_postgres::auth::Error>()
            .is_some()
        {
            store.service_update_operation(
                &op.id,
                "failed",
                Some("Admission authorization no longer valid".into()),
            )?;
        } else {
            return Err(error);
        }
    }
    Ok(true)
}
async fn finish_ready_admission(
    config: &Config,
    store: &PostgresStore,
    op: &openworker_store_postgres::service_catalog::Operation,
    release: &Entry,
    profile: &Entry,
) -> Result<()> {
    let config = release_config(config, release, profile)?;
    let runtime = config.api_runtime(&format!("admit-{}", &op.id[3..19]), store.clone())?;
    let input = store.service_input(&op.id)?;
    let release: Release = serde_json::from_value(release.definition.clone())?;
    let profile: Profile = serde_json::from_value(profile.definition.clone())?;
    let configured = store.service_operation_configuration(&op.id)?;
    let data = crate::conversation::options(&config, &input, &op.principal)?;
    let sinks =
        crate::conversation::resolve(&config, &runtime.integrations, &input, &op.principal)?;
    let mut parameters = json!({
        "data_options":data,
        "coworker":runtime.coworker(), "workspace":"/sandbox", "environment_id":op.environment_id,
        "name":input.name.as_ref().unwrap_or(&op.release_id),
        "permissions":{
            "mode":profile.approval_mode,
            "auto_skip_questions":profile.auto_skip_questions,
            "never_allow_read_write_outside_workspace":profile.never_allow_read_write_outside_workspace
        },
        "integrations":input.integrations, "compaction":configured.configuration.compaction,
        "safety": release.input_guardrails()
    });
    if let Some(reference) = &input.workspace_id {
        parameters["workspace_id"] = json!(reference);
    }
    let pin = store.operation_model_pin(&op.id)?;
    if let Some(model) = pin.as_ref().map(|p| p.choice.clone()).or(input.model) {
        parameters["model"] = json!(model);
    }
    if let Some(model) = release.reviewer_model {
        parameters["reviewer_model"] = json!(model);
    }
    let mut session = runtime.prepare_session(parameters)?;
    session.integrations.conversation_sinks = sinks;
    if let Some(pin) = pin {
        ensure!(
            session
                .model_selection
                .as_ref()
                .is_some_and(|m| m.identity == pin.selection.identity
                    && m.connection == pin.choice.connection
                    && m.model == pin.choice.model),
            SubmissionError::Conflict
        );
    }
    session.allow_workspace_reads = profile.allow_workspace_reads.clone();
    if let Some(id) = &op.loop_environment_id {
        session.loop_environment = Some(
            store
                .clone()
                .environment(id)?
                .binding
                .context("Loop sandbox is not ready")?,
        );
    }
    anyhow::ensure!(
        session.loop_environment.is_none() == profile.loop_placement.is_service(),
        "Loop placement is inconsistent"
    );
    let service = config.service.as_ref().context("Service config required")?;
    if let Some(reference) = &input.workspace_id {
        // The operation already reserved the final session ID. A controller retry
        // attaches that same session, including after ambiguous provider delivery.
        if let Err(error) = runtime.workspaces.attach(reference, &op.session_id).await {
            use openworker_runtime::workspaces::WorkspaceError;
            let (status, reason) = match error.downcast_ref::<WorkspaceError>() {
                Some(WorkspaceError::Missing | WorkspaceError::Invalid) => {
                    ("failed", "Workspace unavailable for admission")
                }
                _ => ("ready", "Workspace attachment pending reconciliation"),
            };
            store.service_update_operation(&op.id, status, Some(reason.into()))?;
            runtime.shutdown().await?;
            return Ok(());
        }
    }
    let result = store.service_finish(&op.id, session, &service.id, &service.namespace);
    if result
        .as_ref()
        .is_err_and(|e| e.is::<openworker_store_postgres::auth::Error>())
    {
        if let Some(reference) = &input.workspace_id {
            runtime.workspaces.detach(reference, &op.session_id).await?;
        }
    }
    runtime.shutdown().await?;
    result
}
#[cfg(all(test, feature = "workspace-reference", not(windows)))]
#[path = "workspace_qualification.rs"]
mod workspace_qualification;

pub async fn controller(
    config: Config,
    store: PostgresStore,
    stop: tokio_util::sync::CancellationToken,
) -> Result<()> {
    config.require_execution()?;
    let service = config
        .service
        .as_ref()
        .context("Service configuration required")?;
    service.validate()?;
    store.bind_service(&service.id, &service.namespace)?;
    let installed = installation(&config)?;
    let mut type_cursor = String::new();
    let mut placement_cursor = String::new();
    // Bounded source I/O has its own task so a slow bundle cannot block
    // cancellation, environment cleanup or other control-plane reconciliation.
    // JoinSet aborts this task if its owning controller exits unexpectedly.
    let mut source_tasks = tokio::task::JoinSet::new();
    if let Some(artifacts) = config.artifacts.as_ref().map(|c| c.build()).transpose()? {
        #[cfg(feature = "trusted-git")]
        if !config.repository_grants.is_empty() {
            let (c, s, i, a, cancel) = (
                config.clone(),
                store.clone(),
                installed.clone(),
                artifacts.clone(),
                stop.clone(),
            );
            source_tasks.spawn(async move {while !cancel.is_cancelled(){if !crate::service_team_publications::prepare_once(&c,&s,&i,&a,&cancel).await?{tokio::select!{_=cancel.cancelled()=>break,_=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}}}}Ok::<_,anyhow::Error>(())});
        }
        let (config, store, installed, stop) = (
            config.clone(),
            store.clone(),
            installed.clone(),
            stop.clone(),
        );
        let (import_config, import_store, import_installed, import_stop, import_artifacts) = (
            config.clone(),
            store.clone(),
            installed.clone(),
            stop.clone(),
            artifacts.clone(),
        );
        let (
            submission_config,
            submission_store,
            submission_installed,
            submission_stop,
            submission_artifacts,
        ) = (
            config.clone(),
            store.clone(),
            installed.clone(),
            stop.clone(),
            artifacts.clone(),
        );
        let (integration_config, integration_store, integration_installed, integration_stop) = (
            config.clone(),
            store.clone(),
            installed.clone(),
            stop.clone(),
        );
        source_tasks.spawn(async move {
            while !integration_stop.is_cancelled() {
                if !crate::service_team_integrations::prepare_once(&integration_config,&integration_store,&integration_installed).await? {
                    tokio::select!{_=integration_stop.cancelled()=>break,_=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}}
                }
            }
            Ok::<_,anyhow::Error>(())
        });
        source_tasks.spawn(async move {
            while !submission_stop.is_cancelled() {
                if !crate::service_team_submissions::prepare_once(&submission_config,&submission_store,&submission_installed,Some(&submission_artifacts),&submission_stop).await? {
                    tokio::select! {_=submission_stop.cancelled()=>break,_=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}}
                }
            }
            Ok::<_,anyhow::Error>(())
        });
        source_tasks.spawn(async move {
            while !stop.is_cancelled() {
                if !crate::service_team_sources::prepare_once(&config, &store, &installed, Some(&artifacts), &stop).await? {
                    tokio::select! { _=stop.cancelled()=>break, _=tokio::time::sleep(std::time::Duration::from_millis(500))=>{} }
                }
            }
            Ok::<_,anyhow::Error>(())
        });
        source_tasks.spawn(async move {
            while !import_stop.is_cancelled() {
                if !crate::service_team_imports::prepare_once(&import_config,&import_store,&import_installed,&import_artifacts,&import_stop).await? {
                    tokio::select! { _=import_stop.cancelled()=>break, _=tokio::time::sleep(std::time::Duration::from_millis(500))=>{} }
                }
            }
            Ok::<_,anyhow::Error>(())
        });
    }
    while !stop.is_cancelled() {
        crate::service_team_types::refresh(&config, &store, &installed, &mut type_cursor).await?;
        crate::service_team_placements::refresh(&config, &store, &installed, &mut placement_cursor)
            .await?;
        if let Some(result) = source_tasks.try_join_next() {
            result??;
        }
        crate::service_team_workspaces::prepare_once(&config, &store, &installed).await?;
        delete_once(&config, &store, &installed).await?;
        store.provision_agent_team_child_for(Some(&installed))?;
        store.reconcile_stopped_agent_team()?;
        store.reconcile_unstarted_retirement()?;
        if !control_matching(&config, &store, &installed).await? {
            tokio::select! {_=stop.cancelled()=>break,_=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}}
        }
    }
    source_tasks.shutdown().await;
    Ok(())
}

pub fn selector(
    config: &Config,
    rt: &Arc<Runtime>,
) -> Result<openworker_store_postgres::worker::Selector> {
    let env = config.provider()?.spec(
        openworker_runtime::environment::Sharing::Exclusive,
        Management::Harness,
    );
    Ok(openworker_store_postgres::worker::Selector {
        coworker: rt.coworker().into(),
        bundle_digest: rt.execution_digest().into(),
        backend: openworker_runtime::execution::Backend::Openshell,
        scripted: config.scripted,
        fallback_model: config.model.clone(),
        model_provider: config.model_provider,
        model_connections: rt.connections.host_identities()?,
        environment_provider: Some(env.provider),
        environment_identity: Some(env.provider_identity),
        environment_profile: Some(env.profile_digest),
    })
}
pub async fn worker(
    config: Config,
    store: PostgresStore,
    slots: usize,
    stop: tokio_util::sync::CancellationToken,
) -> Result<()> {
    worker_with_options(
        config,
        store,
        slots,
        stop,
        tokio_util::sync::CancellationToken::new(),
        "service-worker".into(),
        None,
        300,
    )
    .await
}
#[allow(clippy::too_many_arguments)] // Worker resource and shutdown ownership are explicit.
pub async fn worker_with_options(
    config: Config,
    store: PostgresStore,
    slots: usize,
    stop: tokio_util::sync::CancellationToken,
    abort: tokio_util::sync::CancellationToken,
    node: String,
    health_listen: Option<std::net::SocketAddr>,
    drain_seconds: u64,
) -> Result<()> {
    use openworker_store_postgres::worker::{Catalog, Factory, Options, Worker};
    let _abort_guard = abort.clone().drop_guard();
    config.require_execution()?;
    anyhow::ensure!(
        health_listen.is_none_or(|a| a.ip().is_loopback()),
        "Worker health must bind loopback"
    );
    anyhow::ensure!(
        openworker_runtime::bundle::safe_name(&node),
        "Invalid worker node name"
    );
    let provider = config.provider()?;
    provider.check_gateway().await?;
    let drain = openworker_store_postgres::worker::Drain::default();
    let health = crate::readiness::Readiness::new(drain.clone());
    let health_stop = tokio_util::sync::CancellationToken::new();
    let _health_guard = health_stop.clone().drop_guard();
    let health_server = if let Some(address) = health_listen {
        let listener = tokio::net::TcpListener::bind(address).await?;
        let router = health.router();
        let done = health_stop.clone();
        Some(tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(done.cancelled_owned())
                .await
        }))
    } else {
        None
    };
    let signal_stop = stop.clone();
    let signal_abort = abort.clone();
    let signal_drain = drain.clone();
    let signal = tokio::spawn(async move {
        tokio::select! {_=signal_stop.cancelled()=>signal_drain.request(),_=signal_abort.cancelled()=>{}}
    });

    let service = config
        .service
        .as_ref()
        .context("Service configuration required")?;
    service.validate()?;
    store.bind_service(&service.id, &service.namespace)?;
    let base = config.runtime("service-worker-base", store.clone())?;
    let base_selector = selector(&config, &base)?;
    if !config.conversation_sinks.is_empty() {
        let grants = config.conversation_sinks.clone();
        openworker_runtime::conversation::start_checked(
            base.store.clone(),
            base.integrations.clone(),
            stop.child_token(),
            Arc::new(move |job| {
                crate::conversation::permitted(
                    &grants,
                    &job.binding,
                    job.principal.as_deref().context("Missing session owner")?,
                )
            }),
        );
    }
    base.shutdown().await?;
    let cache = Arc::new(std::sync::Mutex::new(std::collections::BTreeMap::<
        String,
        (openworker_store_postgres::worker::Selector, Factory),
    >::new()));
    let cached = cache.clone();
    let catalog: Catalog = Arc::new(move || Ok(cached.lock().unwrap().values().cloned().collect()));
    // Slot connections must retain the process-owned instrumentation. Rebuilding
    // only database credentials here silently disabled model/tool/turn recording
    // for catalog-deployed agents, while the monitor still emitted storage spans.
    let mut db = config.database()?;
    db.telemetry = store.telemetry();
    let default_config = config.clone();
    let default_factory: Factory = Arc::new(move |sid, s| {
        default_config.runtime(&format!("svc-{}", &digest(sid.as_bytes())[..16]), s)
    });
    cache.lock().unwrap().insert(
        "legacy".into(),
        (base_selector.clone(), default_factory.clone()),
    );
    let mut registered_routes = None;
    let mut advertised = base_selector.clone();
    let work = Worker::new(
        db,
        base_selector.clone(),
        Options {
            slots,
            ..Default::default()
        },
        default_factory.clone(),
    )?
    .with_catalog(catalog)
    .run_with_drain(
        drain.clone(),
        abort.clone(),
        std::time::Duration::from_secs(drain_seconds),
    );
    let installed = installation(&config)?;
    let monitor = async {
        let mut type_cursor = String::new();
        while !abort.is_cancelled() {
            provider.check_gateway().await?;
            let routes = store.model_routes()?;
            if registered_routes.as_ref() != Some(&routes) {
                let template = config.api_runtime("service-worker-base", store.clone())?;
                let next = selector(&config, &template)?;
                // A model registration changes the advertised selector. Withdraw
                // this process's old presence before advertising the new identity.
                if registered_routes.is_some() {
                    store.withdraw_worker()?;
                }
                advertised = next;
                template.shutdown().await?;
                let mut catalog = cache.lock().unwrap();
                catalog.clear();
                catalog.insert(
                    "legacy".into(),
                    (advertised.clone(), default_factory.clone()),
                );
                registered_routes = Some(routes);
            }
            store.advertise_worker(
                &node,
                advertised.clone(),
                slots as u16,
                drain.is_requested(),
            )?;
            health.checked();
            let entries = store.catalog_list()?;
            for release in entries
                .iter()
                .filter(|e| e.kind == "release" && e.activated && e.installation == installed)
            {
                let r: Release = serde_json::from_value(release.definition.clone())
                    .map_err(anyhow::Error::from)?;
                for pid in r.runtime_profiles {
                    let key = format!("{}:{pid}", release.digest);
                    if cache.lock().unwrap().contains_key(&key) {
                        continue;
                    }
                    let profile = entries
                        .iter()
                        .find(|p| p.kind == "profile" && p.id == pid && p.activated)
                        .context("Active profile missing")?;
                    let c = release_config(&config, release, profile)?;
                    let rt = c.runtime(
                        &format!("template-{}", &digest(key.as_bytes())[..16]),
                        store.clone(),
                    )?;
                    let select = selector(&c, &rt)?;
                    rt.shutdown().await?;
                    let factory: Factory = Arc::new(move |sid, s| {
                        c.runtime(&format!("svc-{}", &digest(sid.as_bytes())[..16]), s)
                    });
                    cache.lock().unwrap().insert(key, (select, factory));
                }
            }
            let page = store.service_team_type_page(&installed, &type_cursor, 8)?;
            if page.is_empty() {
                type_cursor.clear()
            }
            for team in page {
                type_cursor = team.document.id.clone();
                if !team.release.activated || !team.profile.activated {
                    continue;
                }
                let Some(types) = &team.document.type_catalog else {
                    continue;
                };
                for record in
                    types.records.values().flatten().filter(|r| {
                        r.status == openworker_runtime::team_type_catalog::Status::Approved
                    })
                {
                    let runtime_id = record.runtime_id();
                    if !store.service_team_type_ready(&team.document.id, &runtime_id)? {
                        continue;
                    }
                    let mut profiles = std::collections::BTreeSet::from([team.profile.id.clone()]);
                    if team.document.placement_selection {
                        profiles.extend(types.ceiling.profiles.keys().cloned());
                    }
                    for pid in profiles {
                        let key = format!("{runtime_id}:{pid}");
                        if cache.lock().unwrap().contains_key(&key) {
                            continue;
                        }
                        let Some(profile) = entries
                            .iter()
                            .find(|p| p.kind == "profile" && p.id == pid && p.activated)
                        else {
                            continue;
                        };
                        let c = crate::service_team_types::placed_config(
                            &config, &team, record, profile,
                        )?;
                        let rt = c.runtime(
                            &format!("private-{}", &digest(key.as_bytes())[..20]),
                            store.clone(),
                        )?;
                        let select = selector(&c, &rt)?;
                        rt.shutdown().await?;
                        store.verify_service_team_type_runtime(
                            &team.document.id,
                            &runtime_id,
                            &select.bundle_digest,
                        )?;
                        let factory: Factory = Arc::new(move |sid, s| {
                            c.runtime(&format!("svc-{}", &digest(sid.as_bytes())[..16]), s)
                        });
                        cache.lock().unwrap().insert(key, (select, factory));
                    }
                }
            }
            tokio::select! {_=abort.cancelled()=>break,_=tokio::time::sleep(std::time::Duration::from_secs(1))=>{}}
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::pin!(work);
    tokio::pin!(monitor);
    let result = tokio::select! {result=&mut work=>result,result=&mut monitor=>{health.clear();abort.cancel();let joined=work.await;result.and(joined)}};
    abort.cancel();
    signal.abort();
    health.clear();
    health_stop.cancel();
    if let Some(server) = health_server {
        let _ = server.await;
    }
    result
}

/// The API records intent only; gateway credentials stay on private controllers.
pub(crate) async fn delete_environment(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    app.store.service_environment(&id)?;
    let key = crate::service::key(&app, &headers, &format!("delete-environment:{id}"))?;
    let operation = &key[..32];
    let (record, _) = app
        .store
        .begin_environment_delete(&id, operation, &app.actor)?;
    if record.phase != openworker_runtime::environment::Phase::Deleted {
        app.store.service_queue_delete(&id, operation)?;
    }
    Ok(Json(json!({"id":id,"phase":record.phase})))
}
async fn delete_once(config: &Config, store: &PostgresStore, installed: &str) -> Result<()> {
    let Some((record, key, profile, fresh)) = store.service_claim_delete(installed)? else {
        return Ok(());
    };
    let entry = store.catalog_get("profile", &profile)?;
    let provider = if record.spec.provider == "openshell-loop" {
        config
            .profile_config(&serde_json::from_value(entry.definition)?)?
            .openshell_provider(true)?
    } else {
        provider(config, &entry)?
    };
    let binding = record.binding.context("Environment binding missing")?;
    // A lost connection is not retry permission. Only the first claim can delete;
    // after that, read the original object's state and never delete a replacement.
    let deleted = if fresh {
        provider.delete(binding, key.clone()).await.is_ok()
    } else {
        provider.confirm_deleted(binding).await.unwrap_or(false)
    };
    if deleted {
        store.complete_environment_delete(&record.id, &key, record.revision)?;
    } else {
        store.service_recheck_delete(&record.id)?;
    }
    Ok(())
}

pub(crate) async fn get_release(
    Extension(app): Extension<App>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!(app.store.catalog_get("release", &id)?)))
}
