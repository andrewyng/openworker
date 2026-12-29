//! Operator-managed drafts and release channels over the immutable service catalog.
use crate::{
    auth::{self, Action, Identity},
    service_catalog::{self as catalog, Release},
    submissions::validate_id,
    PostgresStore, SubmissionError,
};
use anyhow::{ensure, Result};
use postgres::Transaction;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub(crate) fn migrate(tx: &mut Transaction<'_>) -> Result<()> {
    tx.batch_execute(
        "CREATE TABLE IF NOT EXISTS managed_agents(
            id TEXT PRIMARY KEY, name TEXT NOT NULL,
            draft JSONB, production TEXT, staging TEXT, previous_production TEXT
        );
        ALTER TABLE managed_agents ADD COLUMN IF NOT EXISTS creation_owner TEXT;
        ALTER TABLE managed_agents ADD COLUMN IF NOT EXISTS app_principal TEXT;
        DROP INDEX IF EXISTS managed_agent_creation_owner;
        CREATE UNIQUE INDEX IF NOT EXISTS managed_agent_creation_scope ON managed_agents(creation_owner,COALESCE(app_principal,'')) WHERE creation_owner IS NOT NULL;
        CREATE TABLE IF NOT EXISTS managed_agent_trials(
            release TEXT PRIMARY KEY, agent TEXT NOT NULL REFERENCES managed_agents(id),
            owner TEXT NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        );
        CREATE TABLE IF NOT EXISTS managed_agent_versions(
            agent TEXT NOT NULL REFERENCES managed_agents(id), version INT NOT NULL,
            release TEXT NOT NULL UNIQUE, label TEXT NOT NULL, base TEXT,
            actor TEXT NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY(agent,version)
        );
        CREATE TABLE IF NOT EXISTS managed_agent_assets(
            agent TEXT NOT NULL REFERENCES managed_agents(id), id TEXT NOT NULL, revision INT NOT NULL,
            name TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(agent,id,revision)
        );
        CREATE TABLE IF NOT EXISTS managed_agent_datasets(
            agent TEXT NOT NULL REFERENCES managed_agents(id), dataset TEXT NOT NULL REFERENCES eval_datasets(id),
            version INT NOT NULL, PRIMARY KEY(agent,dataset,version)
        );
        CREATE TABLE IF NOT EXISTS managed_agent_activity(
            sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            agent TEXT NOT NULL REFERENCES managed_agents(id),
            action TEXT NOT NULL, actor TEXT NOT NULL,
            created TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS managed_agent_activity_recent ON managed_agent_activity(agent,sequence DESC);",
    )?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Document,
    Skill,
}
impl AssetKind {
    fn name(self) -> &'static str {
        match self {
            Self::Document => "document",
            Self::Skill => "skill",
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Pin {
    pub id: String,
    pub revision: i32,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Asset {
    pub pin: Pin,
    pub name: String,
    pub kind: AssetKind,
    pub content: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub revision: String,
    pub label: String,
    pub definition: Release,
    #[serde(default)]
    pub pins: Vec<Pin>,
    pub base: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Change {
    BeginDraft {
        app: Option<String>,
    },
    PrepareTrial {
        draft_revision: String,
    },
    Create {
        name: String,
    },
    SaveDraft {
        name: Option<String>,
        expected_revision: Option<String>,
        label: String,
        definition: Box<Release>,
        pins: Vec<Pin>,
        base: Option<String>,
    },
    Publish {
        draft_revision: String,
    },
    UploadAsset {
        asset_id: String,
        name: String,
        kind: AssetKind,
        content: String,
    },
    LinkDataset {
        dataset: String,
        version: i32,
    },
    SetChannel {
        channel: Channel,
        release: String,
        expected_release: Option<String>,
    },
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Staging,
    Production,
}
impl Change {
    pub fn authority(&self) -> Action {
        match self {
            Self::SetChannel { .. } => Action::Activate,
            _ => Action::Publish,
        }
    }
}
fn slug(id: &str) -> Result<()> {
    ensure!(
        !id.is_empty()
            && id.len() <= 56
            && id.as_bytes()[0].is_ascii_lowercase()
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        SubmissionError::InvalidRequest
    );
    Ok(())
}

/// The legacy operator API must not override a managed release ID or alias.
pub(crate) fn reserve_check(tx: &mut Transaction<'_>, id: &str) -> Result<()> {
    ensure!(!id.starts_with("studio-trial-"), SubmissionError::Conflict);
    let series = id.split('@').next().unwrap_or(id);
    ensure!(
        tx.query_opt("SELECT 1 FROM managed_agents WHERE id=$1", &[&series])?
            .is_none(),
        SubmissionError::Conflict
    );
    Ok(())
}

fn capture_assets(tx: &mut Transaction<'_>, agent: &str, pins: &[Pin]) -> Result<Vec<Asset>> {
    ensure!(pins.len() <= 8, SubmissionError::InvalidRequest);
    let mut unique = BTreeSet::new();
    let mut assets = Vec::new();
    for pin in pins {
        ensure!(unique.insert(&pin.id), SubmissionError::InvalidRequest);
        let row = tx.query_opt(
            "SELECT name,kind,content FROM managed_agent_assets WHERE agent=$1 AND id=$2 AND revision=$3",
            &[&agent,&pin.id,&pin.revision],
        )?.ok_or(SubmissionError::InvalidRequest)?;
        let kind: String = row.get(1);
        assets.push(Asset {
            pin: pin.clone(),
            name: row.get(0),
            kind: if kind == "skill" {
                AssetKind::Skill
            } else {
                AssetKind::Document
            },
            content: row.get(2),
        });
    }
    Ok(assets)
}

fn manager(tx: &mut Transaction<'_>, auth: Option<&auth::Context>) -> Result<Identity> {
    let who = auth::guard(tx, auth, Action::Read, None, None)?.ok_or(auth::Error::Unauthorized)?;
    ensure!(
        [Action::Publish, Action::Activate, Action::Admin]
            .into_iter()
            .any(|action| who.role.permits(action)),
        auth::Error::Forbidden
    );
    Ok(who)
}

impl PostgresStore {
    pub fn studio_apps(&self) -> Result<Vec<String>> {
        self.call(move |db| {
            let mut tx = db.client.transaction()?;
            let who = manager(&mut tx, db.auth.as_ref())?;
            if !who.role.permits(Action::Admin) {
                return Ok(vec![]);
            }
            Ok(tx
                .query(
                    "SELECT principal FROM service_app_grants ORDER BY principal LIMIT 256",
                    &[],
                )?
                .iter()
                .map(|r| r.get(0))
                .collect())
        })
    }
    pub fn studio_app_grants(&self, agent: String) -> Result<Option<crate::app_agents::Grants>> {
        self.call(move |db|{
            let mut tx=db.client.transaction()?;
            let who=manager(&mut tx,db.auth.as_ref())?;
            let row=tx.query_opt("SELECT app_principal FROM managed_agents WHERE id=$1 AND (creation_owner IS NULL OR creation_owner=$2)",&[&agent,&who.principal])?.ok_or(SubmissionError::NotFound)?;
            row.get::<_,Option<String>>(0).map(|p|crate::app_agents::grants(&mut tx,&p)).transpose()
        })
    }
    /// The descriptor keeps a movable channel on a reused SDK handle.
    /// This is called only after the concrete release has passed catalog authorization.
    pub fn managed_selector(&self, selector: &str, release: &str) -> Result<Option<String>> {
        let Some((family, _)) = release.split_once('@') else {
            return Ok(None);
        };
        if selector != family
            && selector != format!("{family}@staging")
            && selector != format!("{family}@production")
        {
            return Ok(None);
        }
        let (selector, release) = (selector.to_owned(), release.to_owned());
        self.call(move |db| {
            let row = db.client.query_opt(
                "SELECT 1 FROM managed_agent_versions WHERE release=$1",
                &[&release],
            )?;
            Ok(row.map(|_| selector))
        })
    }

    pub fn managed_agents(&self) -> Result<Value> {
        self.call(|db| {
            let mut tx = db.client.transaction()?;
            let who = manager(&mut tx, db.auth.as_ref())?;
            let rows = tx.query(
                "SELECT id,name,production,staging FROM managed_agents WHERE creation_owner IS NULL OR creation_owner=$1 ORDER BY name,id",
                &[&who.principal],
            )?;
            Ok(json!({"agents": rows.iter().map(|r| json!({
                "id":r.get::<_,String>(0), "name":r.get::<_,String>(1),
                "production":r.get::<_,Option<String>>(2),"staging":r.get::<_,Option<String>>(3)
            })).collect::<Vec<_>>() }))
        })
    }

    pub fn managed_agent(&self, id: String) -> Result<Value> {
        slug(&id)?;
        self.call(move |db| {
            let mut tx = db.client.transaction()?;
            let who=manager(&mut tx, db.auth.as_ref())?;
            let row = tx.query_opt(
                "SELECT name,draft,production,staging,previous_production,app_principal FROM managed_agents WHERE id=$1 AND (creation_owner IS NULL OR creation_owner=$2) FOR SHARE",
                &[&id,&who.principal],
            )?.ok_or(SubmissionError::NotFound)?;
            let versions = tx.query(
                "SELECT version,release,label,base,actor,(extract(epoch FROM created)*1000)::bigint
                 FROM managed_agent_versions WHERE agent=$1 ORDER BY version DESC",
                &[&id],
            )?.iter().map(|r| json!({"version":r.get::<_,i32>(0),"release":r.get::<_,String>(1),
                "label":r.get::<_,String>(2),"base":r.get::<_,Option<String>>(3),
                "actor":r.get::<_,String>(4),"createdMs":r.get::<_,i64>(5)})).collect::<Vec<_>>();
            let assets = tx.query(
                "SELECT id,revision,name,kind FROM managed_agent_assets WHERE agent=$1 ORDER BY id,revision DESC",
                &[&id],
            )?.iter().map(|r| json!({"id":r.get::<_,String>(0),"revision":r.get::<_,i32>(1),
                "name":r.get::<_,String>(2),"kind":r.get::<_,String>(3)})).collect::<Vec<_>>();
            let datasets = tx.query(
                "SELECT d.dataset,d.version,e.name FROM managed_agent_datasets d
                 JOIN eval_datasets e ON e.id=d.dataset WHERE d.agent=$1 ORDER BY e.name,d.dataset,d.version DESC",
                &[&id],
            )?.iter().map(|r| json!({"id":r.get::<_,String>(0),"version":r.get::<_,i32>(1),
                "name":r.get::<_,String>(2)})).collect::<Vec<_>>();
            let replays = tx.query(
                "SELECT r.id,r.request,r.created_ms,e.name FROM eval_replays r
                 JOIN eval_datasets e ON e.id=r.dataset
                 JOIN managed_agent_datasets d ON d.agent=$1 AND d.dataset=r.dataset AND d.version=(r.request->>'version')::int
                 JOIN managed_agent_versions baseline ON baseline.agent=$1 AND baseline.release=r.request->>'baseline'
                 JOIN managed_agent_versions candidate ON candidate.agent=$1 AND candidate.release=r.request->>'candidate'
                 ORDER BY r.created_ms DESC,r.id DESC LIMIT 50", &[&id],
            )?.iter().map(|r| json!({"id":r.get::<_,String>(0),"request":r.get::<_,Value>(1),
                "createdMs":r.get::<_,i64>(2),"name":r.get::<_,String>(3)})).collect::<Vec<_>>();
            let history = tx.query(
                "SELECT action,actor,(extract(epoch FROM created)*1000)::bigint FROM managed_agent_activity
                 WHERE agent=$1 ORDER BY sequence DESC LIMIT 50", &[&id],
            )?.iter().map(|r| json!({"action":r.get::<_,String>(0),"actor":r.get::<_,String>(1),
                "createdMs":r.get::<_,i64>(2)})).collect::<Vec<_>>();
            Ok(json!({
                "appPrincipal":row.get::<_,Option<String>>(5), "id": id, "name": row.get::<_,String>(0), "draft":row.get::<_,Option<Value>>(1),
                "production":row.get::<_,Option<String>>(2),"staging":row.get::<_,Option<String>>(3),
                "previousProduction":row.get::<_,Option<String>>(4),
                "versions": versions,"assets":assets,"datasets":datasets,"replays":replays,"history":history
            }))
        })
    }

    pub fn managed_asset(&self, id: String, asset: String, revision: i32) -> Result<Asset> {
        slug(&id)?;
        slug(&asset)?;
        ensure!(revision > 0, SubmissionError::InvalidRequest);
        self.call(move |db| {
            let mut tx = db.client.transaction()?;
            let who=manager(&mut tx,db.auth.as_ref())?;
            tx.query_opt("SELECT id FROM managed_agents WHERE id=$1 AND (creation_owner IS NULL OR creation_owner=$2)", &[&id,&who.principal])?.ok_or(SubmissionError::NotFound)?;
            let pins = [Pin {
                id: asset,
                revision,
            }];
            let asset = capture_assets(&mut tx, &id, &pins)?
                .pop()
                .ok_or(SubmissionError::NotFound)?;
            Ok(asset)
        })
    }

    pub fn managed_publish_material(
        &self,
        id: String,
        revision: String,
    ) -> Result<Option<(Draft, Vec<Asset>)>> {
        slug(&id)?;
        self.call(move |db| {
            let mut tx = db.client.transaction()?;
            let who=auth::guard(&mut tx, db.auth.as_ref(), Action::Publish, None, None)?
                .ok_or(auth::Error::Unauthorized)?;
            let row = tx
                .query_opt(
                    "SELECT draft FROM managed_agents WHERE id=$1 AND (creation_owner IS NULL OR creation_owner=$2) FOR SHARE",
                    &[&id,&who.principal],
                )?
                .ok_or(SubmissionError::NotFound)?;
            let draft: Option<Draft> = row
                .get::<_, Option<Value>>(0)
                .map(serde_json::from_value)
                .transpose()?;
            draft
                .filter(|d| d.revision == revision)
                .map(|draft| {
                    let assets = capture_assets(&mut tx, &id, &draft.pins)?;
                    Ok((draft, assets))
                })
                .transpose()
        })
    }

    pub fn change_managed_agent(
        &self,
        id: String,
        installation: String,
        request: String,
        change: Change,
        validated_draft: Option<String>,
    ) -> Result<Value> {
        slug(&id)?;
        self.call(move |db| {
            let mut tx = db.client.transaction()?;
            let action = change.authority();
            let who = auth::guard(&mut tx, db.auth.as_ref(), action, None, None)?
                .ok_or(auth::Error::Unauthorized)?;
            tx.query_one("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('service-catalog'))",&[])?;
            let payload = json!(["managed-agent",&installation,&id,&who.principal,&change]);
            if let Some(row) = tx.query_opt("SELECT payload,result FROM service_management_receipts WHERE id=$1", &[&request])? {
                ensure!(row.get::<_,Value>(0)==payload,SubmissionError::Conflict);
                return Ok(row.get(1));
            }
            let current = tx.query_opt(
                "SELECT draft,production,staging,app_principal FROM managed_agents WHERE id=$1 AND (creation_owner IS NULL OR creation_owner=$2) FOR UPDATE",
                &[&id,&who.principal],
            )?;
            let (result, event) = match change {
                Change::BeginDraft { app } => {
                    if let Some(app)=&app {
                        ensure!(who.role.permits(Action::Admin),auth::Error::Forbidden);
                        crate::app_agents::grants(&mut tx,app)?;
                    }
                    if let Some(row) = tx.query_opt("SELECT id FROM managed_agents WHERE creation_owner=$1 AND app_principal IS NOT DISTINCT FROM $2", &[&who.principal,&app])? {
                        let result=json!({"id":row.get::<_,String>(0)});
                        tx.execute("INSERT INTO service_management_receipts(id,payload,result) VALUES($1,$2,$3)", &[&request,&payload,&result])?;
                        tx.commit()?;return Ok(result)
                    }
                    ensure!(current.is_none() && id.starts_with("agent-"),SubmissionError::Conflict);
                    ensure!(tx.query_one("SELECT count(*) FROM managed_agents",&[])?.get::<_,i64>(0)<64,SubmissionError::QueueFull);
                    ensure!(tx.query_opt("SELECT 1 FROM service_catalog WHERE kind='release' AND split_part(id,'@',1)=$1 UNION ALL SELECT 1 FROM service_aliases WHERE kind='release' AND split_part(alias,'@',1)=$1",&[&id])?.is_none(),SubmissionError::Conflict);
                    tx.execute("INSERT INTO managed_agents(id,name,creation_owner,app_principal) VALUES($1,'Untitled agent',$2,$3)", &[&id,&who.principal,&app])?;
                    (json!({"id":id}),"Started agent draft".into())
                }
                Change::Create { name } => {
                    ensure!(!id.starts_with("app-") && !id.starts_with("studio-trial-"), SubmissionError::InvalidRequest);
                    validate_id(&name, 100)?;
                    ensure!(current.is_none(), SubmissionError::Conflict);
                    ensure!(tx.query_one("SELECT count(*) FROM managed_agents",&[])?.get::<_,i64>(0)<64,SubmissionError::QueueFull);
                    ensure!(tx.query_opt(
                        "SELECT 1 FROM service_catalog WHERE kind='release' AND split_part(id,'@',1)=$1
                         UNION ALL SELECT 1 FROM service_aliases WHERE kind='release' AND split_part(alias,'@',1)=$1",
                        &[&id],
                    )?.is_none(), SubmissionError::Conflict);
                    ensure!(tx.execute(
                        "INSERT INTO managed_agents(id,name) VALUES($1,$2) ON CONFLICT DO NOTHING",
                        &[&id,&name],
                    )? == 1,SubmissionError::Conflict);
                    (json!({"id":id}), "Created agent".into())
                }
                other => {
                    let current = current.ok_or(SubmissionError::NotFound)?;
                    apply(&mut tx, &id, &installation, &who, &current, other, validated_draft.as_deref())?
                }
            };
            tx.execute(
                "INSERT INTO service_management_receipts(id,payload,result) VALUES($1,$2,$3)",
                &[&request,&payload,&result],
            )?;
            tx.execute("INSERT INTO managed_agent_activity(agent,action,actor) VALUES($1,$2,$3)",&[&id,&event,&who.principal])?;
            auth::audit_target(&mut tx, Some(&who), action, &request, &id)?;
            tx.commit()?;
            Ok(result)
        })
    }
}

fn apply(
    tx: &mut Transaction<'_>,
    id: &str,
    installation: &str,
    who: &Identity,
    current: &postgres::Row,
    change: Change,
    validated_draft: Option<&str>,
) -> Result<(Value, String)> {
    match change {
        Change::BeginDraft { .. } | Change::Create { .. } => unreachable!(),
        Change::SaveDraft {
            name,
            expected_revision,
            label,
            mut definition,
            pins,
            base,
        } => {
            let stored: Option<Value> = current.get(0);
            ensure!(
                stored.as_ref().and_then(|v| v["revision"].as_str())
                    == expected_revision.as_deref(),
                SubmissionError::Conflict
            );
            validate_id(&label, 100)?;
            if let Some(base) = &base {
                catalog::entry(tx, "release", base)?;
            }
            definition.id = format!("{id}@draft");
            // Drafts can be incomplete. Publication and trial admission validate the full release.
            ensure!(
                definition.instructions.len() <= 32000
                    && definition.tools.len() <= 64
                    && definition.runtime_profiles.len() <= 16,
                SubmissionError::InvalidRequest
            );
            if let Some(name) = &name {
                validate_id(name, 100)?;
            }
            capture_assets(tx, id, &pins)?;
            let draft = Draft {
                revision: openworker_runtime::id("draft"),
                label,
                definition: *definition,
                pins,
                base,
            };
            tx.execute(
                "UPDATE managed_agents SET draft=$2,name=COALESCE($3,name) WHERE id=$1",
                &[&id, &json!(draft), &name],
            )?;
            Ok((json!(draft), "Saved draft".into()))
        }
        Change::PrepareTrial { draft_revision } => {
            ensure!(
                validated_draft == Some(draft_revision.as_str()),
                SubmissionError::Conflict
            );
            let stored: Option<Value> = current.get(0);
            let mut draft: Draft =
                serde_json::from_value(stored.ok_or(SubmissionError::Conflict)?)?;
            ensure!(draft.revision == draft_revision, SubmissionError::Conflict);
            ensure!(
                draft.definition.model_profile.is_some(),
                SubmissionError::InvalidRequest
            );
            let digest = openworker_runtime::bundle::digest(&serde_json::to_vec(&(
                id,
                &draft_revision,
                &who.principal,
                installation,
            ))?);
            draft.definition.id = format!("studio-trial-{}@1", &digest[..32]);
            draft.definition.allowed_principals = vec![who.principal.clone()];
            draft.definition.validate()?;
            if let Some(app) = current.get::<_, Option<String>>(3) {
                crate::app_agents::require_grants(tx, &app, installation, &draft.definition)?;
            }
            catalog::validate_release_profiles(tx, &draft.definition, installation)?;
            let assets = capture_assets(tx, id, &draft.pins)?;
            let release = catalog::catalog_entry(
                "release",
                &draft.definition.id,
                json!(draft.definition),
                installation,
                assets,
                true,
            )?;
            // Keep recent chat launches retryable and every live session runnable.
            // Retire only idle previews; keep their immutable records for trace inspection.
            tx.execute("UPDATE service_catalog c SET activated=false FROM managed_agent_trials t
                WHERE c.kind='release' AND c.id=t.release AND c.activated AND t.created < now()-interval '1 day'
                AND NOT EXISTS(SELECT 1 FROM service_operations o LEFT JOIN sessions s ON s.id=o.session_id
                    WHERE o.release_id=t.release AND (o.status NOT IN ('complete','failed')
                    OR (o.status='complete' AND NOT COALESCE((s.data->>'closed')::boolean,false))))",&[])?;
            ensure!(tx.query_one("SELECT count(*) FROM managed_agent_trials t JOIN service_catalog c
                ON c.kind='release' AND c.id=t.release AND c.activated WHERE t.owner=$1 AND t.release<>$2",
                &[&who.principal,&release.id])?.get::<_,i64>(0)<64, SubmissionError::QueueFull);
            tx.execute(
                "INSERT INTO service_catalog(kind,id,data,activated) VALUES('release',$1,$2,true)
                ON CONFLICT(kind,id) DO UPDATE SET activated=true",
                &[&release.id, &json!(release)],
            )?;
            tx.execute(
                "INSERT INTO managed_agent_trials(release,agent,owner) VALUES($1,$2,$3)
                ON CONFLICT(release) DO UPDATE SET created=clock_timestamp()",
                &[&release.id, &id, &who.principal],
            )?;
            Ok((
                json!({"release":release.id,"revision":draft_revision}),
                "Prepared draft trial".into(),
            ))
        }
        Change::Publish { draft_revision } => {
            ensure!(
                validated_draft == Some(draft_revision.as_str()),
                SubmissionError::Conflict
            );
            let stored: Option<Value> = current.get(0);
            let mut draft: Draft =
                serde_json::from_value(stored.ok_or(SubmissionError::Conflict)?)?;
            ensure!(draft.revision == draft_revision, SubmissionError::Conflict);
            let sequence: i32 = tx
                .query_one(
                    "SELECT coalesce(max(version),0)+1 FROM managed_agent_versions WHERE agent=$1",
                    &[&id],
                )?
                .get(0);
            ensure!(sequence <= 64, SubmissionError::QueueFull);
            draft.definition.id = format!("{id}@{sequence}");
            draft.definition.validate()?;
            if let Some(app) = current.get::<_, Option<String>>(3) {
                crate::app_agents::require_grants(tx, &app, installation, &draft.definition)?;
            }
            catalog::validate_release_profiles(tx, &draft.definition, installation)?;
            let assets = capture_assets(tx, id, &draft.pins)?;
            let release = catalog::catalog_entry(
                "release",
                &draft.definition.id,
                json!(draft.definition),
                installation,
                assets,
                true,
            )?;
            tx.execute(
                "INSERT INTO service_catalog(kind,id,data,activated) VALUES('release',$1,$2,true)",
                &[&release.id, &json!(release)],
            )?;
            tx.execute(
                "INSERT INTO managed_agent_versions(agent,version,release,label,base,actor) VALUES($1,$2,$3,$4,$5,$6)",
                &[&id,&sequence,&release.id,&draft.label,&draft.base,&who.principal],
            )?;
            tx.execute(
                "UPDATE managed_agents SET draft=NULL,creation_owner=NULL WHERE id=$1",
                &[&id],
            )?;
            Ok((
                json!({"release":release.id}),
                format!("Published {}", release.id),
            ))
        }
        Change::UploadAsset {
            asset_id,
            name,
            kind,
            content,
        } => {
            slug(&asset_id)?;
            validate_id(&name, 100)?;
            validate_id(&content, 8000)?;
            if kind == AssetKind::Skill {
                openworker_runtime::skills::parse(&content, &asset_id)
                    .map_err(|_| SubmissionError::InvalidRequest)?;
            }
            ensure!(
                tx.query_one(
                    "SELECT count(*) FROM managed_agent_assets WHERE agent=$1",
                    &[&id]
                )?
                .get::<_, i64>(0)
                    < 256,
                SubmissionError::QueueFull
            );
            let previous = tx.query_opt(
                "SELECT revision,kind FROM managed_agent_assets WHERE agent=$1 AND id=$2 ORDER BY revision DESC LIMIT 1",
                &[&id,&asset_id],
            )?;
            let revision = match previous {
                Some(row) => {
                    ensure!(
                        row.get::<_, String>(1) == kind.name(),
                        SubmissionError::Conflict
                    );
                    row.get::<_, i32>(0) + 1
                }
                None => 1,
            };
            tx.execute(
                "INSERT INTO managed_agent_assets VALUES($1,$2,$3,$4,$5,$6)",
                &[&id, &asset_id, &revision, &name, &kind.name(), &content],
            )?;
            Ok((
                json!({"id":asset_id,"revision":revision}),
                format!("Uploaded {name} v{revision}"),
            ))
        }
        Change::LinkDataset { dataset, version } => {
            let (name, latest) = crate::evals::owned_dataset(tx, who, &dataset)?;
            ensure!(
                (1..=latest).contains(&version),
                SubmissionError::InvalidRequest
            );
            ensure!(
                tx.query_one(
                    "SELECT count(*) FROM managed_agent_datasets WHERE agent=$1",
                    &[&id]
                )?
                .get::<_, i64>(0)
                    < 256,
                SubmissionError::QueueFull
            );
            tx.execute(
                "INSERT INTO managed_agent_datasets VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
                &[&id, &dataset, &version],
            )?;
            Ok((
                json!({"id":dataset,"version":version}),
                format!("Linked {name} v{version}"),
            ))
        }
        Change::SetChannel {
            channel,
            release,
            expected_release,
        } => {
            let (index, name) = match channel {
                Channel::Production => (1, "production"),
                Channel::Staging => (2, "staging"),
            };
            let current_release: Option<String> = current.get(index);
            ensure!(
                current_release == expected_release,
                SubmissionError::Conflict
            );
            ensure!(
                tx.query_opt(
                    "SELECT 1 FROM managed_agent_versions WHERE agent=$1 AND release=$2",
                    &[&id, &release]
                )?
                .is_some(),
                SubmissionError::NotFound
            );
            ensure!(
                catalog::entry(tx, "release", &release)?.installation == installation,
                SubmissionError::Conflict
            );
            if current_release.as_deref() != Some(&release) {
                match channel {
                    Channel::Production => {
                        tx.execute("UPDATE managed_agents SET previous_production=production,production=$2 WHERE id=$1",&[&id,&release])?;
                        set_alias(tx, id, &release)?;
                    }
                    Channel::Staging => {
                        tx.execute(
                            "UPDATE managed_agents SET staging=$2 WHERE id=$1",
                            &[&id, &release],
                        )?;
                    }
                }
                set_alias(tx, &format!("{id}@{name}"), &release)?;
            }
            Ok((
                json!({"channel":name,"release":release}),
                format!("Set {name} to {release}"),
            ))
        }
    }
}

fn set_alias(tx: &mut Transaction<'_>, alias: &str, release: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO service_aliases VALUES('release',$1,$2)
         ON CONFLICT(kind,alias) DO UPDATE SET target=EXCLUDED.target",
        &[&alias, &release],
    )?;
    Ok(())
}
