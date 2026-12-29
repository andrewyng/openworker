use openworker_runtime::environment::{Binding, Management, Sharing, Spec};
use openworker_runtime::store::{Session, StateStore};
use openworker_store_postgres::{service_catalog::*, Config, PostgresStore, Tls};
use serde_json::{json, Value};
fn setup() -> (Config, PostgresStore, PostgresStore, PostgresStore) {
    let mut c = Config::new(
        std::env::var("OW_PG_TEST_URL").unwrap(),
        format!("ow_catalog_{}", uuid::Uuid::new_v4().simple()),
    );
    c.tls = Tls::LoopbackPlaintext;
    PostgresStore::migrate(&c).unwrap();
    let store = PostgresStore::open(c.clone()).unwrap();
    let admin = "admin-test-key-".repeat(5);
    let user = "user-test-key-".repeat(5);
    store.auth_bootstrap(&admin, "admin").unwrap();
    let a = store.authorized(&admin).unwrap();
    a.auth_issue(
        "user",
        serde_json::from_value(
            json!({"principal":"alice","role":"operator","scope":{"kind":"owned"}}),
        )
        .unwrap(),
        &user,
    )
    .unwrap();
    let u = store.authorized(&user).unwrap();
    (c, store, a, u)
}
#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn installer_status_is_trusted_only_and_counts_pending_environments() {
    let (_config, store, admin, user) = setup();
    assert_eq!(store.service_install_status().unwrap()["openSessions"], 0);
    assert_eq!(
        store.service_install_status().unwrap()["liveEnvironments"],
        0
    );
    assert!(admin.service_install_status().is_err());
    assert!(user.service_install_status().is_err());
    let (r, p) = catalog(&admin);
    user.service_admit("installer-count", admission(), r, p, spec())
        .unwrap();
    let status = store.service_install_status().unwrap();
    assert_eq!(status["liveEnvironments"], 1);
    assert_eq!(status["pendingAdmissions"], 1);
    assert!(status.as_object().unwrap().keys().all(|k| [
        "schemaVersion",
        "openSessions",
        "liveEnvironments",
        "pendingAdmissions",
        "queuedTurns"
    ]
    .contains(&k.as_str())));
}
fn profile() -> Value {
    json!({"id":"shared@1","provider":"openshell","cpu":1,"memoryMB":512,"sharing":"shared","allowedPrincipals":["alice"]})
}
fn release() -> Value {
    json!({"id":"coder@1","instructions":"Build games","tools":["read_file","write_file"],"runtimeProfiles":["shared@1"],"defaultRuntimeProfile":"shared@1","allowedPrincipals":["alice"]})
}
fn spec() -> Spec {
    Spec {
        provider: "openshell-k8s".into(),
        provider_identity: "local".into(),
        profile_digest: "accepted".into(),
        image: format!("runner@sha256:{}", "a".repeat(64)),
        workspace_root: "/sandbox".into(),
        sharing: Sharing::Shared,
        management: Management::Harness,
    }
}
fn admission() -> Admission {
    serde_json::from_value(json!({"agent":"coder@1","project":"p"})).unwrap()
}
fn catalog(a: &PostgresStore) -> (Entry, Entry) {
    let p = a.catalog_put("p", "profile", profile(), "install").unwrap();
    a.catalog_activate("pa", "profile", &p.id, None).unwrap();
    let r = a.catalog_put("r", "release", release(), "install").unwrap();
    a.catalog_activate("ra", "release", &r.id, Some("coder".into()))
        .unwrap();
    (r, p)
}
fn session(id: &str, binding: Binding) -> Session {
    let mut s:Session=serde_json::from_value(json!({"id":id,"name":"Game","workspace":"/sandbox","coworker":"test","bundle_digest":"test","schema_digest":null,"interactions":[],"turn":null,"sandbox":null,"closed":false,"resource_policy":openworker_runtime::resource_policy::Resolved::default()})).unwrap();
    s.resource_policy.workspace = "/sandbox".into();
    s.resource_policy.digest = binding.fingerprint().unwrap();
    s.environment = Some(binding);
    s
}
#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn immutable_catalog_admission_ownership_and_one_dispatch() {
    let (c, store, a, u) = setup();
    assert!(u
        .catalog_put("forbidden", "profile", profile(), "install")
        .is_err());
    let (r, p) = catalog(&a);
    assert_eq!(u.catalog_get("release", "coder").unwrap().id, r.id);
    let mut changed = profile();
    changed["cpu"] = json!(2);
    assert!(a.catalog_put("p2", "profile", changed, "install").is_err());
    let mut forbidden_model = admission();
    forbidden_model.model = Some(openworker_runtime::connections::Choice::new(
        "not-allowed",
        "model",
    ));
    assert!(u
        .service_admit("bad-model", forbidden_model, r.clone(), p.clone(), spec())
        .is_err());
    let o = u
        .service_admit("create", admission(), r.clone(), p.clone(), spec())
        .unwrap();
    assert_eq!(o.status, "queued");
    assert_eq!(
        u.service_admit("create", admission(), r.clone(), p.clone(), spec())
            .unwrap()
            .id,
        o.id
    );
    let mut changed = admission();
    changed.project = "different".into();
    assert!(u
        .service_admit("create", changed, r.clone(), p.clone(), spec())
        .is_err());
    assert!(store
        .service_claim_for(Some("incompatible-worker-installation"))
        .unwrap()
        .is_none());
    let (_, first) = store.service_claim_for(Some("install")).unwrap().unwrap();
    assert!(first);
    assert!(store.service_claim().unwrap().is_none());
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!(
        "SET ow.runtime_schema='7'; SET search_path={},pg_catalog",
        c.schema
    ))
    .unwrap();
    pg.execute(
        "UPDATE service_operations SET next_check=clock_timestamp() WHERE id=$1",
        &[&o.id],
    )
    .unwrap();
    let (reclaimed, again) = store.service_claim().unwrap().unwrap();
    assert_eq!(o.id, reclaimed.id);
    assert!(
        !again,
        "claim after a crash must never authorize another provider create"
    );
    let env = store.clone().environment(&o.environment_id).unwrap();
    let binding = Binding {
        environment_id: env.id.clone(),
        spec: env.spec.clone(),
        remote_id: "uid".into(),
        remote_name: "name".into(),
        workspace_scope: "default".into(),
        policy_hash: "policy".into(),
        policy_version: 1,
    };
    store
        .complete_environment(&env.id, env.revision, Some(binding.clone()))
        .unwrap();
    store
        .service_update_operation(&o.id, "ready", None)
        .unwrap();
    store
        .service_finish(&o.id, session("prepared", binding.clone()), "svc", "test")
        .unwrap();
    store
        .service_finish(&o.id, session("prepared", binding), "svc", "test")
        .unwrap();
    assert_eq!(
        u.read_snapshot(&o.session_id).unwrap()["session"]["id"],
        o.session_id
    );
    assert_eq!(u.service_operation(&o.id).unwrap().status, "complete");
    let bob = "bob-test-key-".repeat(5);
    a.auth_issue(
        "bob",
        serde_json::from_value(
            json!({"principal":"bob","role":"operator","scope":{"kind":"owned"}}),
        )
        .unwrap(),
        &bob,
    )
    .unwrap();
    let bob = store.authorized(&bob).unwrap();
    assert!(bob.service_operation(&o.id).is_err());
    assert!(bob.service_environment(&o.environment_id).is_err());
    assert!(bob.catalog_get("release", &r.id).is_err());
    let mut share = admission();
    share.environment_id = Some(o.environment_id.clone());
    let second = u
        .service_admit("share", share.clone(), r.clone(), p.clone(), spec())
        .unwrap();
    assert_eq!(second.environment_id, o.environment_id);
    assert_ne!(second.session_id, o.session_id);
    share.project = "other-project".into();
    assert!(u.service_admit("share-other", share, r, p, spec()).is_err());
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}
#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn admission_failure_rolls_back_environment_and_receipt() {
    let (c, store, a, u) = setup();
    let (r, p) = catalog(&a);
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!(
        "SET ow.runtime_schema='7'; SET search_path={},pg_catalog",
        c.schema
    ))
    .unwrap();
    pg.batch_execute("CREATE FUNCTION fail_admission() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fault'; END $$; CREATE TRIGGER fail_admission BEFORE INSERT ON api_security_audit FOR EACH ROW EXECUTE FUNCTION fail_admission()").unwrap();
    assert!(u.service_admit("fail", admission(), r, p, spec()).is_err());
    for table in [
        "service_operations",
        "environments",
        "service_environment_owners",
    ] {
        assert_eq!(
            pg.query_one(&format!("SELECT count(*) FROM {table}"), &[])
                .unwrap()
                .get::<_, i64>(0),
            0
        );
    }
    drop(store);
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn profile_quota_and_alias_updates_do_not_change_existing_admissions() {
    let (c, _store, a, u) = setup();
    let (r, p) = catalog(&a);
    let first = u
        .service_admit("first", admission(), r.clone(), p.clone(), spec())
        .unwrap();
    let mut new = release();
    new["id"] = json!("coder@2");
    new["instructions"] = json!("Updated instructions");
    a.catalog_put("new-release", "release", new, "install")
        .unwrap();
    a.catalog_activate("new-alias", "release", "coder@2", Some("coder".into()))
        .unwrap();
    assert_eq!(u.catalog_get("release", "coder").unwrap().id, "coder@2");
    assert_eq!(
        u.service_operation(&first.id).unwrap().release_id,
        "coder@1"
    );
    for n in 1..16 {
        u.service_admit(
            &format!("quota-{n}"),
            admission(),
            r.clone(),
            p.clone(),
            spec(),
        )
        .unwrap();
    }
    let error = u
        .service_admit("over-limit", admission(), r.clone(), p.clone(), spec())
        .unwrap_err();
    assert_eq!(
        error.downcast_ref::<openworker_store_postgres::SubmissionError>(),
        Some(&openworker_store_postgres::SubmissionError::QueueFull)
    );
    assert_eq!(
        u.service_admit("first", admission(), r, p, spec())
            .unwrap()
            .id,
        first.id
    );
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn combined_submission_commits_once_and_rolls_back_as_one_unit() {
    let (c, store, a, u) = setup();
    let (r, p) = catalog(&a);
    let mut input = admission();
    input.limits = Some(openworker_runtime::budget::Limits {
        max_model_calls: 1,
        max_output_tokens: 2048,
        summary_tokens: 512,
        ..Default::default()
    });
    assert!(u
        .service_admit("empty-limits", input.clone(), r.clone(), p.clone(), spec())
        .is_err());
    input.initial_message = Some("first task".into());
    let o = u
        .service_admit("combined", input.clone(), r.clone(), p.clone(), spec())
        .unwrap();
    assert!(o.run_id.is_some() && o.submission_id.is_some());
    assert!(u.read_snapshot(&o.session_id).is_err());
    let env = store.clone().environment(&o.environment_id).unwrap();
    let binding = Binding {
        environment_id: env.id.clone(),
        spec: env.spec.clone(),
        remote_id: "uid".into(),
        remote_name: "name".into(),
        workspace_scope: "default".into(),
        policy_hash: "policy".into(),
        policy_version: 1,
    };
    store
        .complete_environment(&env.id, env.revision, Some(binding.clone()))
        .unwrap();
    store
        .service_update_operation(&o.id, "ready", None)
        .unwrap();
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!(
        "SET ow.runtime_schema='7'; SET search_path={},pg_catalog",
        c.schema
    ))
    .unwrap();
    pg.batch_execute("CREATE FUNCTION fail_initial_task() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fault'; END $$; CREATE TRIGGER fail_initial_task BEFORE INSERT ON submissions FOR EACH ROW EXECUTE FUNCTION fail_initial_task()").unwrap();
    assert!(store
        .service_finish(&o.id, session("prepared", binding.clone()), "svc", "test")
        .is_err());
    for table in ["sessions", "submissions", "creations"] {
        assert_eq!(
            pg.query_one(&format!("SELECT count(*) FROM {table}"), &[])
                .unwrap()
                .get::<_, i64>(0),
            0
        );
    }
    pg.batch_execute("DROP TRIGGER fail_initial_task ON submissions")
        .unwrap();
    let store = PostgresStore::open(c.clone()).unwrap();
    store
        .service_finish(&o.id, session("prepared", binding.clone()), "svc", "test")
        .unwrap();
    store
        .service_finish(&o.id, session("prepared", binding), "svc", "test")
        .unwrap();
    let user = store.authorized(&"user-test-key-".repeat(5)).unwrap();
    assert_eq!(
        user.service_run_id(&o.session_id, o.run_id.as_deref().unwrap())
            .unwrap()["status"],
        "running"
    );
    assert!(user.service_close(&o.session_id).is_err());
    assert_eq!(
        pg.query_one("SELECT count(*) FROM submissions", &[])
            .unwrap()
            .get::<_, i64>(0),
        1
    );
    let mut owner = PostgresStore::open(c.clone()).unwrap();
    owner.claim(&o.session_id).unwrap();
    let next = owner.next_turn(&o.session_id).unwrap().unwrap();
    assert_eq!(next.limits, input.limits);
    let (mut state, _, _) = owner
        .accept_with_limits(&o.session_id, &next.submission_id, &next.text, next.limits)
        .unwrap();
    assert_eq!(
        state.turn.as_ref().unwrap().budget.limits,
        input.limits.clone().unwrap()
    );
    // A submission override belongs to this turn, never the session's package.
    assert!(state.package.limits.is_none());
    assert_eq!(state.turn.as_ref().unwrap().id, o.run_id.clone().unwrap());
    state.turn.as_mut().unwrap().status = "completed".into();
    owner
        .save(&state, "turn_completed", json!({"status":"completed"}))
        .unwrap();
    assert!(user.service_close(&o.session_id).is_err());
    owner.release(&o.session_id).unwrap();
    assert_eq!(user.service_close(&o.session_id).unwrap()["closed"], true);
    assert_eq!(user.service_close(&o.session_id).unwrap()["closed"], true);
    let replay = user.service_admit("combined", input, r, p, spec()).unwrap();
    assert_eq!(replay.run_id, o.run_id);
    assert_eq!(replay.receipt.unwrap()["runId"], o.run_id.unwrap());
    let a = store.authorized(&"admin-test-key-".repeat(5)).unwrap();
    let delete_key = "11111111111111111111111111111111";
    let (deleting, fresh) = a
        .begin_environment_delete(&o.environment_id, delete_key, "admin")
        .unwrap();
    assert!(fresh);
    assert!(user
        .service_queue_delete(&o.environment_id, delete_key)
        .is_err());
    a.service_queue_delete(&o.environment_id, delete_key)
        .unwrap();
    a.service_queue_delete(&o.environment_id, delete_key)
        .unwrap();
    assert!(a.service_claim_delete("install").is_err());
    assert!(store
        .service_claim_delete("other-installation")
        .unwrap()
        .is_none());
    let (_, k, _, dispatch) = store.service_claim_delete("install").unwrap().unwrap();
    assert!(dispatch);
    assert_eq!(k, delete_key);
    assert!(store.service_claim_delete("install").unwrap().is_none());
    pg.batch_execute("UPDATE service_deletions SET next_check=clock_timestamp()")
        .unwrap();
    let (_, _, _, dispatch) = store.service_claim_delete("install").unwrap().unwrap();
    assert!(!dispatch, "lost delete must never dispatch twice");
    store
        .complete_environment_delete(&o.environment_id, delete_key, deleting.revision)
        .unwrap();
    assert!(store.service_claim_delete("install").unwrap().is_none());
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn configuration_revisions_pause_and_pin_admission_defaults() {
    use openworker_store_postgres::service_admin::Configuration;
    let (c, store, a, u) = setup();
    let (r, p) = catalog(&a);
    let mut cfg = Configuration::default();
    cfg.compaction.context_window = 64000;
    assert!(u.service_configure("denied", 1, cfg.clone()).is_err());
    assert_eq!(
        a.service_configure("edit-1", 1, cfg.clone())
            .unwrap()
            .revision,
        2
    );
    let op = u
        .service_admit("first", admission(), r.clone(), p.clone(), spec())
        .unwrap();
    assert_eq!(
        store
            .service_operation_configuration(&op.id)
            .unwrap()
            .configuration
            .compaction
            .context_window,
        64000
    );
    cfg.admissions_paused = true;
    cfg.compaction.context_window = 32000;
    assert!(a.service_configure("stale", 1, cfg.clone()).is_err());
    a.service_configure("pause", 2, cfg.clone()).unwrap();
    assert!(u
        .service_admit("new", admission(), r.clone(), p.clone(), spec())
        .is_err());
    assert_eq!(
        u.service_admit("first", admission(), r.clone(), p.clone(), spec())
            .unwrap()
            .id,
        op.id
    );
    assert_eq!(
        store
            .service_operation_configuration(&op.id)
            .unwrap()
            .configuration
            .compaction
            .context_window,
        64000
    );
    cfg.admissions_paused = false;
    a.service_configure("resume", 3, cfg.clone()).unwrap();
    assert_eq!(
        a.service_configure("resume", 3, cfg.clone())
            .unwrap()
            .revision,
        4
    );
    cfg.max_environments = 0;
    assert!(a.service_configure("invalid", 4, cfg).is_err());
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn pool_ownership_revisions_and_observed_state_do_not_fight_infrastructure() {
    use openworker_store_postgres::service_pools::{Binding, Ownership};
    let (c, store, a, u) = setup();
    let binding = Binding {
        id: "coder".into(),
        namespace: "ow-test".into(),
        deployment: "coder".into(),
        uid: "original".into(),
        ownership: Ownership::Manual,
        max_replicas: 4,
    };
    assert!(a.service_bind_pool(binding.clone(), 1).is_err());
    store.service_bind_pool(binding.clone(), 1).unwrap();
    assert!(u.service_scale_pool("coder", "denied", 1, 2).is_err());
    assert!(a.service_scale_pool("coder", "oversized", 1, 5).is_err());
    let desired = a.service_scale_pool("coder", "scale", 1, 3).unwrap();
    assert_eq!(desired.revision, 2);
    assert_eq!(desired.observed["status"], "pending");
    assert_eq!(
        store
            .service_bind_pool(binding.clone(), 1)
            .unwrap()
            .desired_replicas,
        3
    );
    assert_eq!(
        a.service_scale_pool("coder", "scale", 1, 3)
            .unwrap()
            .revision,
        2
    );
    assert!(a.service_scale_pool("coder", "conflict", 1, 2).is_err());
    store
        .service_observe_pool("coder", 1, json!({"status":"applied"}))
        .unwrap();
    assert_eq!(a.service_pools().unwrap()[0].observed["status"], "pending");
    let mut replacement = binding.clone();
    replacement.uid = "replacement".into();
    assert!(store.service_bind_pool(replacement, 1).is_err());
    store
        .service_observe_pool("coder", 2, json!({"status":"applied"}))
        .unwrap();
    assert_eq!(a.service_pools().unwrap()[0].observed["status"], "applied");
    let mut stale = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    stale.batch_execute(&format!("UPDATE {}.service_pools SET observed=jsonb_set(observed,'{{checkedAt}}','1') WHERE id='coder'",c.schema)).unwrap();
    assert_eq!(a.service_pools().unwrap()[0].observed["status"], "unknown");
    for owner in [Ownership::Autoscaled, Ownership::Gitops] {
        let mut b = binding.clone();
        b.id = format!("owned-{owner:?}");
        b.ownership = owner;
        store.service_bind_pool(b.clone(), 1).unwrap();
        assert!(a.service_scale_pool(&b.id, "override", 1, 2).is_err());
    }
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn credential_expiring_during_provisioning_cannot_commit_a_session() {
    let (c, store, a, u) = setup();
    let (r, p) = catalog(&a);
    let o = u
        .service_admit("expiry-admission", admission(), r, p, spec())
        .unwrap();
    let e = store.clone().environment(&o.environment_id).unwrap();
    let binding = Binding {
        environment_id: e.id.clone(),
        spec: e.spec.clone(),
        remote_id: "original".into(),
        remote_name: "name".into(),
        workspace_scope: "default".into(),
        policy_hash: "policy".into(),
        policy_version: 1,
    };
    store
        .complete_environment(&e.id, e.revision, Some(binding.clone()))
        .unwrap();
    store
        .service_update_operation(&o.id, "ready", None)
        .unwrap();
    let mut pg = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    pg.batch_execute(&format!(
        "SET ow.runtime_schema='7'; SET search_path={},pg_catalog",
        c.schema
    ))
    .unwrap();
    pg.batch_execute("UPDATE api_credentials SET spec=jsonb_set(spec,'{expires_at}',to_jsonb(1::bigint)) WHERE spec->>'principal'='alice'").unwrap();
    assert!(store
        .service_finish(&o.id, session("prepared", binding), "svc", "test")
        .is_err());
    assert_eq!(
        pg.query_one("SELECT count(*) FROM sessions", &[])
            .unwrap()
            .get::<_, i64>(0),
        0
    );
    pg.batch_execute(&format!("DROP SCHEMA {} CASCADE", c.schema))
        .unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn visible_catalog_matches_individual_read_authority() {
    let (_c, root, a, alice) = setup();
    catalog(&a);
    let mut draft = release();
    draft["id"] = json!("draft@1");
    a.catalog_put("draft", "release", draft, "install").unwrap();
    let mut hidden = release();
    hidden["id"] = json!("hidden@1");
    hidden["allowedPrincipals"] = json!(["bob"]);
    a.catalog_put("hidden", "release", hidden, "install")
        .unwrap();
    a.catalog_activate("hidden-active", "release", "hidden@1", None)
        .unwrap();
    assert_eq!(
        alice
            .catalog_visible("release")
            .unwrap()
            .iter()
            .map(|e| e.id.as_str())
            .collect::<Vec<_>>(),
        vec!["coder@1"]
    );
    assert_eq!(a.catalog_visible("release").unwrap().len(), 3);
    let publisher = "publisher-key-".repeat(5);
    a.auth_issue(
        "publisher",
        serde_json::from_value(
            json!({"principal":"publisher","role":"publisher","scope":{"kind":"all"}}),
        )
        .unwrap(),
        &publisher,
    )
    .unwrap();
    let p = root.authorized(&publisher).unwrap();
    assert_eq!(p.catalog_visible("release").unwrap().len(), 3);
    assert!(
        p.catalog_list().is_err(),
        "Private worker catalog enumeration remains admin-only"
    );
    assert!(alice.catalog_visible("unknown").is_err());
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn integration_policy_on_an_existing_session_and_recovered_worker() {
    use openworker_runtime::integrations::{Decision, Mode, Source};
    use openworker_store_postgres::SessionCreation;
    let (c, mut owner, admin, user) = setup();
    let sid = "policy-session";
    let mut state:Session=serde_json::from_value(json!({"id":sid,"name":"Observer","workspace":"/sandbox","coworker":"test","bundle_digest":"test","interactions":[],"closed":false,"resource_policy":openworker_runtime::resource_policy::Resolved::default()})).unwrap();
    state.integrations.cluster_policy = true;
    state.integrations.observers.insert("watch".into());
    state.integrations.choices.insert(
        "watch".into(),
        Decision {
            enabled: false,
            source: Source::Session,
            revision: 1,
        },
    );
    owner
        .create_session(
            SessionCreation {
                request_id: "start-policy".into(),
                actor: "alice".into(),
                parameters: json!({}),
            },
            state,
        )
        .unwrap();
    owner.claim(sid).unwrap();
    for (index, mode) in [Mode::OnByDefault, Mode::Required, Mode::Forbidden]
        .into_iter()
        .enumerate()
    {
        let previous = admin.service_configuration().unwrap();
        let mut updated = previous.configuration;
        updated.integration_policies.insert("watch".into(), mode);
        assert!(user
            .service_configure("no-authority", previous.revision, updated.clone())
            .is_err());
        admin
            .service_configure(&format!("policy-{index}"), previous.revision, updated)
            .unwrap();
        if index == 2 {
            owner.release(sid).unwrap();
            owner = PostgresStore::open(c.clone()).unwrap();
            owner.claim(sid).unwrap();
        }
        let event = owner
            .append_event(
                sid,
                "tool_started",
                json!({"call_id":"fixture","arguments":"PRIVATE"}),
            )
            .unwrap();
        let receipts = owner.pending_observers(sid).unwrap();
        let receipt = receipts.iter().find(|r| r["cursor"] == event.event_id);
        assert_eq!(receipt.is_some(), mode == Mode::Required);
        if let Some(receipt) = receipt {
            assert_eq!(receipt["hook"]["integration"], "watch");
            assert!(!receipt.to_string().contains("PRIVATE"));
            owner.settle_observer(sid, receipt, true).unwrap();
        }
    }
    owner.release(sid).unwrap();
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn loop_companion_is_reserved_once_and_cannot_fall_back_to_service() {
    let (_cfg, store, admin, user) = setup();
    let mut profile_def = profile();
    profile_def["loopPlacement"] = json!("sandbox");
    let p = admin
        .catalog_put("loop-p", "profile", profile_def, "install")
        .unwrap();
    admin
        .catalog_activate("loop-pa", "profile", &p.id, Some("sandboxedloop".into()))
        .unwrap();
    let r = admin
        .catalog_put("loop-r", "release", release(), "install")
        .unwrap();
    admin
        .catalog_activate("loop-ra", "release", &r.id, None)
        .unwrap();
    assert!(user
        .service_admit("missing-loop", admission(), r.clone(), p.clone(), spec())
        .is_err());
    let mut companion = spec();
    companion.provider = "openshell-loop".into();
    companion.sharing = Sharing::Exclusive;
    let create = || {
        user.service_admit_with_loop(
            "pair",
            admission(),
            r.clone(),
            p.clone(),
            spec(),
            Some(companion.clone()),
        )
        .unwrap()
    };
    let original = create();
    let retry = create();
    assert_eq!(original.id, retry.id);
    assert_eq!(original.environment_id, retry.environment_id);
    assert_eq!(original.loop_environment_id, retry.loop_environment_id);
    assert_ne!(
        original.loop_environment_id.as_ref(),
        Some(&original.environment_id)
    );
    assert_eq!(
        store.service_install_status().unwrap()["liveEnvironments"],
        2
    );
    // Only a private controller that has completed tool provisioning may launch the loop.
    assert!(user.claim_loop_launch(&original.id).is_err());
    assert!(!store.claim_loop_launch(&original.id).unwrap());
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn scoped_apps_share_runs_pin_model_defaults_and_rotate_without_losing_ownership() {
    use openworker_runtime::connections::Choice;
    use openworker_store_postgres::{app_agents::Grants, auth::Action, model_registry::Provider};
    let (_db, store, admin, _) = setup();
    store
        .install_app_tool_defaults(
            "install",
            vec!["read_file".into(), "write_file".into(), "run_shell".into()],
        )
        .unwrap();
    let issued = |principal: &str| {
        serde_json::from_value(json!({"principal":principal,"role":"app","scope":{"kind":"owned"},"expires_at":openworker_runtime::store::now_ms()/1000+3600})).unwrap()
    };
    let key_a = "alpha-token-".repeat(5);
    let key_b = "bravo-token-".repeat(5);
    let grants = Grants {
        model_profiles: vec!["coding".into()],
        ..Default::default()
    };
    let genie = admin
        .issue_app_token("genie-token", issued("app_genie"), &key_a, grants.clone())
        .unwrap();
    admin
        .issue_app_token("other-token", issued("app_other"), &key_b, grants.clone())
        .unwrap();
    let a = store.authorized(&key_a).unwrap();
    let b = store.authorized(&key_b).unwrap();
    let provider:Provider=serde_json::from_value(json!({"name":"qwen","api":"chat-completions","baseUrl":"https://model.example/v1","contextLimit":4096})).unwrap();
    assert!(a.provider_put(provider.clone(), vec![1; 48], "no").is_err());
    admin
        .provider_put(provider.clone(), vec![1; 48], "add")
        .unwrap();
    let one = Choice::new("qwen", "first");
    admin
        .model_profile_put("coding", one.clone(), "profile-one")
        .unwrap();
    let mut profile = profile();
    profile["allowedPrincipals"] = json!(["app_genie", "app_other"]);
    admin
        .catalog_put("runtime", "profile", profile, "install")
        .unwrap();
    let p = admin
        .catalog_activate("runtime.activate", "profile", "shared@1", None)
        .unwrap();
    let mut def = release();
    def["modelProfile"] = json!("coding");
    let publish = |s: &PostgresStore, k: &str, msg: &str, restricted: Vec<String>| {
        let mut definition = def.clone();
        definition["instructions"] = json!(msg);
        if !restricted.is_empty() {
            definition["tools"] = json!(restricted);
        }
        s.app_publish(
            k,
            "builder",
            serde_json::from_value(definition).unwrap(),
            "install",
        )
    };
    assert!(publish(&a, "external", "search", vec!["web_search".into()]).is_err());
    let first = publish(&a, "genie-first", "one", vec![]).unwrap();
    let other = publish(&b, "other-first", "other", vec![]).unwrap();
    assert_ne!(first.id, other.id);
    assert!(b.catalog_get("release", &first.id).is_err());
    assert!(b
        .share_app_agent(&first.id, vec!["app_other".into()], "deny")
        .is_err());
    let request = |s: &PostgresStore, key: &str, e: &Entry| {
        let mut input = admission();
        input.agent = e.id.clone();
        s.service_admit(key, input, e.clone(), p.clone(), spec())
    };
    let old = request(&a, "run-one", &first).unwrap();
    assert_eq!(store.operation_model(&old.id).unwrap(), Some(one));
    let two = Choice::new("qwen", "second");
    admin
        .model_profile_put("coding", two.clone(), "profile-two")
        .unwrap();
    let second = publish(&a, "genie-second", "two", vec![]).unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(a.app_agents().unwrap()["agents"][0]["releaseId"], second.id);
    let new = request(&a, "run-two", &second).unwrap();
    assert_eq!(store.operation_model(&new.id).unwrap(), Some(two));
    // Replaying the first admin update must not revert the profile to its old default.
    admin
        .model_profile_put("coding", Choice::new("qwen", "first"), "profile-one")
        .unwrap();
    assert_eq!(
        admin.current_profile_model("coding").unwrap().model,
        "second"
    );
    assert_eq!(request(&a, "run-one", &first).unwrap().id, old.id);
    assert_eq!(
        store.operation_model(&old.id).unwrap().unwrap().model,
        "first"
    );
    assert_eq!(
        store
            .service_operation_configuration(&new.id)
            .unwrap()
            .configuration
            .compaction
            .context_window,
        4096
    );
    assert!(b.service_operation(&old.id).is_err());
    admin
        .share_app_agent(&second.id, vec!["app_other".into()], "share")
        .unwrap();
    assert_eq!(b.catalog_get("release", &second.id).unwrap().id, second.id);
    let their_run = request(&b, "other-run", &second).unwrap();
    for op in [&old, &new, &their_run] {
        let env = store.clone().environment(&op.environment_id).unwrap();
        let binding = Binding {
            environment_id: env.id.clone(),
            spec: env.spec.clone(),
            remote_id: format!("uid-{}", env.id),
            remote_name: env.id.clone(),
            workspace_scope: "default".into(),
            policy_hash: "policy".into(),
            policy_version: 1,
        };
        store
            .complete_environment(&env.id, env.revision, Some(binding.clone()))
            .unwrap();
        store
            .service_update_operation(&op.id, "ready", None)
            .unwrap();
        store
            .service_finish(&op.id, session("fixture", binding), "svc", "test")
            .unwrap();
    }
    assert!(a.read_snapshot(&old.session_id).is_ok() && a.read_snapshot(&new.session_id).is_ok());
    assert!(
        b.read_snapshot(&old.session_id).is_err() && b.read_events(&new.session_id, 0).is_err()
    );
    assert!(
        b.read_snapshot(&their_run.session_id).is_ok()
            && a.read_snapshot(&their_run.session_id).is_err()
    );
    assert!(b.service_operation(&new.id).is_err());
    let replacement = "replacement-key-".repeat(4);
    admin
        .rotate_app_token(
            "rotate",
            genie["id"].as_str().unwrap(),
            issued("app_genie"),
            &replacement,
        )
        .unwrap();
    assert!(a.authorize(Action::Identify, None, None).is_err());
    let renewed = store.authorized(&replacement).unwrap();
    assert!(renewed.service_operation(&old.id).is_ok());
    assert!(renewed.read_snapshot(&old.session_id).is_ok());
    assert!(renewed.catalog_get("release", &other.id).is_err());
    assert!(renewed.model_key_ciphertext("qwen").is_err());
    admin
        .provider_change("qwen", Some(vec![2; 48]), "new-provider-key")
        .unwrap();
    assert_eq!(store.model_key_ciphertext("qwen").unwrap(), vec![2; 48]);
    admin.provider_change("qwen", None, "disable").unwrap();
    assert!(store.model_key_ciphertext("qwen").is_err());
    assert!(request(&renewed, "disabled", &second).is_err());
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn managed_versions_pin_assets_and_move_channels_without_rebinding_sessions() {
    use openworker_store_postgres::{managed_agents::Change, SubmissionError};

    let (_config, _, admin, app) = setup();
    catalog(&admin);
    let command = |key: &str, body: Value, validated: Option<String>| {
        admin.change_managed_agent(
            "support".into(),
            "install".into(),
            key.into(),
            serde_json::from_value::<Change>(body).unwrap(),
            validated,
        )
    };
    command("create", json!({"action":"create","name":"Support"}), None).unwrap();
    let definition = release();
    let draft = |label: &str,
                 expected_revision: Option<&str>,
                 base: Option<&str>,
                 revision: i32| {
        json!({"action":"saveDraft","label":label,"expectedRevision":expected_revision,"base":base,
               "definition":definition,"pins":[{"id":"refund-policy","revision":revision}]})
    };
    let upload = |revision: i32, text: &str| {
        let body = json!({"action":"uploadAsset","assetId":"refund-policy","name":"Refund policy",
                         "kind":"document","content":text});
        assert_eq!(
            command(&format!("asset-{revision}"), body.clone(), None).unwrap()["revision"],
            revision
        );
        assert_eq!(
            command(&format!("asset-{revision}"), body, None).unwrap()["revision"],
            revision
        );
    };
    let publish = |key: &str, revision: &Value| {
        let body = json!({"action":"publish","draftRevision":revision});
        let first = command(key, body.clone(), revision.as_str().map(str::to_owned)).unwrap();
        assert_eq!(command(key, body, None).unwrap(), first);
        first
    };
    upload(1, "Ask a supervisor.");
    let first = command("draft-1", draft("First policy", None, None, 1), None).unwrap();
    assert!(app.catalog_get("release", "support").is_err());
    assert!(app.managed_agent("support".into()).is_err());
    assert!(app
        .change_managed_agent(
            "support".into(),
            "install".into(),
            "foreign".into(),
            serde_json::from_value(json!({"action":"publish","draftRevision":first["revision"]}))
                .unwrap(),
            None,
        )
        .is_err());
    assert_eq!(
        publish("publish-1", &first["revision"])["release"],
        "support@1"
    );
    let channel = |key: &str, channel: &str, release: &str, expected: Option<&str>| {
        command(
            key,
            json!({"action":"setChannel","channel":channel,"release":release,"expectedRelease":expected}),
            None,
        )
    };
    channel("first-production", "production", "support@1", None).unwrap();
    let profile = app.catalog_get("profile", "shared@1").unwrap();
    let input: Admission =
        serde_json::from_value(json!({"agent":"support","project":"support"})).unwrap();
    let pinned = app.admission_release("first-admission", "support").unwrap();
    let operation = app
        .service_admit(
            "first-admission",
            input.clone(),
            pinned,
            profile.clone(),
            spec(),
        )
        .unwrap();
    upload(2, "Open a ticket first.");
    let second = command(
        "draft-2",
        draft("Escalate refund", None, Some("support@1"), 2),
        None,
    )
    .unwrap();
    let invalid = command(
        "stale-draft",
        draft("Stale", Some("unknown"), Some("support@1"), 2),
        None,
    )
    .unwrap_err();
    assert_eq!(
        invalid.downcast_ref::<SubmissionError>(),
        Some(&SubmissionError::Conflict)
    );
    assert_eq!(
        publish("publish-2", &second["revision"])["release"],
        "support@2"
    );
    assert_eq!(
        app.catalog_get("release", "support@1").unwrap().assets[0].content,
        "Ask a supervisor."
    );
    assert_eq!(
        app.catalog_get("release", "support@2").unwrap().assets[0].content,
        "Open a ticket first."
    );
    channel("staging", "staging", "support@2", None).unwrap();
    channel("promote", "production", "support@2", Some("support@1")).unwrap();
    assert!(channel("stale-channel", "production", "support@1", None).is_err());
    assert!(admin
        .catalog_activate(
            "legacy-override",
            "release",
            "coder@1",
            Some("support".into())
        )
        .is_err());
    assert_eq!(
        app.catalog_get("release", "support@production").unwrap().id,
        "support@2"
    );
    assert_eq!(
        app.catalog_get("release", "support@staging").unwrap().id,
        "support@2"
    );
    let cached = app.admission_release("first-admission", "support").unwrap();
    assert_eq!(cached.id, "support@1");
    assert_eq!(
        app.service_admit(
            "first-admission",
            input.clone(),
            cached,
            profile.clone(),
            spec()
        )
        .unwrap()
        .id,
        operation.id
    );
    let new_release = app
        .admission_release("second-admission", "support")
        .unwrap();
    let new_session = app
        .service_admit("second-admission", input, new_release, profile, spec())
        .unwrap();
    assert_eq!(new_session.release_id, "support@2");
    channel("rollback", "production", "support@1", Some("support@2")).unwrap();
    assert_eq!(
        app.catalog_get("release", "support").unwrap().id,
        "support@1"
    );
    assert_eq!(
        app.service_operation(&new_session.id).unwrap().release_id,
        "support@2"
    );
    let view = admin.managed_agent("support".into()).unwrap();
    assert_eq!(view["previousProduction"], "support@2");
    assert_eq!(view["versions"].as_array().unwrap().len(), 2);
    assert!(view["history"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| event["action"] == "Set production to support@1"));
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn studio_resumes_private_draft_and_freezes_authorized_trial() {
    use openworker_store_postgres::managed_agents::Change;
    let (_, store, admin, _) = setup();
    let publisher_key = "studio-publisher-key".repeat(4);
    admin
        .auth_issue(
            "second-author",
            serde_json::from_value(
                json!({"principal":"second","role":"publisher","scope":{"kind":"all"}}),
            )
            .unwrap(),
            &publisher_key,
        )
        .unwrap();
    let publisher = store.authorized(&publisher_key).unwrap();
    let begin = |db: &PostgresStore, id: &str| {
        db.change_managed_agent(
            id.into(),
            "install".into(),
            format!("start-{id}"),
            Change::BeginDraft { app: None },
            None,
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let (a, b) = std::thread::scope(|scope| {
        let task = scope.spawn(|| begin(&admin, "agent-first"));
        (begin(&admin, "agent-second"), task.join().unwrap())
    });
    assert_eq!(a, b);
    assert!(publisher.managed_agent(a.clone()).is_err());
    assert!(publisher.managed_agents().unwrap()["agents"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_ne!(begin(&publisher, "agent-third"), a);
    catalog(&admin);
    let command = |key: &str, body: Value, validated: Option<String>| {
        admin.change_managed_agent(
            a.clone(),
            "install".into(),
            key.into(),
            serde_json::from_value(body).unwrap(),
            validated,
        )
    };
    let mut def = release();
    def["modelProfile"] = json!("spark");
    def["redactKnownSecrets"] = json!(cfg!(feature = "guardrails"));
    let save = |rev: Option<&str>, def: &Value| json!({"action":"saveDraft","label":"Trial","definition":def,"expectedRevision":rev,"pins":[],"base":null});
    let draft = command("edit-1", save(None, &def), None).unwrap();
    let rev = draft["revision"].as_str().unwrap();
    let prepare = json!({"action":"prepareTrial","draftRevision":rev});
    let snapshot = command("snapshot-1", prepare.clone(), Some(rev.into())).unwrap();
    let trial = snapshot["release"].as_str().unwrap();
    assert_eq!(
        command("snapshot-retry", prepare.clone(), Some(rev.into())).unwrap(),
        snapshot
    );
    assert!(publisher.catalog_get("release", trial).is_err());
    assert!(admin
        .catalog_visible("release")
        .unwrap()
        .iter()
        .all(|e| e.id != trial));
    def["redactKnownSecrets"] = json!(false);
    let updated = command("edit-2", save(Some(rev), &def), None).unwrap();
    assert!(command("stale-try", prepare, Some(rev.into())).is_err());
    assert_eq!(
        admin.catalog_get("release", trial).unwrap().definition["redactKnownSecrets"]
            .as_bool()
            .unwrap_or_default(),
        cfg!(feature = "guardrails")
    );
    assert!(admin.managed_agent(a.clone()).unwrap()["production"].is_null());
    let rev2 = updated["revision"].as_str().unwrap();
    command(
        "publish",
        json!({"action":"publish","draftRevision":rev2}),
        Some(rev2.into()),
    )
    .unwrap();
    assert_ne!(begin(&admin, "agent-next"), a);
}

#[test]
#[ignore = "requires disposable OW_PG_TEST_URL"]
fn studio_rechecks_app_model_and_tool_grants_for_trials() {
    use openworker_store_postgres::managed_agents::Change;
    let (_, _, admin, _) = setup();
    catalog(&admin);
    let key = "studio-app-key-".repeat(5);
    let spec = serde_json::from_value(
        json!({"principal":"app_studio","role":"app","scope":{"kind":"owned"},"expires_at":openworker_runtime::store::now_ms()/1000+3600}),
    )
    .unwrap();
    let grants =
        serde_json::from_value(json!({"tools":["read_file"],"modelProfiles":["allowed"]})).unwrap();
    admin.issue_app_token("scoped", spec, &key, grants).unwrap();
    let change = |name: &str, key: &str, body: Value, revision: Option<String>| {
        admin.change_managed_agent(
            name.into(),
            "install".into(),
            key.into(),
            serde_json::from_value::<Change>(body).unwrap(),
            revision,
        )
    };
    let agent = "agent-scope";
    change(
        agent,
        "begin-app",
        json!({"action":"beginDraft","app":"app_studio"}),
        None,
    )
    .unwrap();
    let global = change(
        "agent-global",
        "begin-global",
        json!({"action":"beginDraft"}),
        None,
    )
    .unwrap();
    assert_ne!(global["id"], agent);
    let mut def = release();
    let mut rev = None;
    for (index, (profile, tools, allowed)) in [
        ("ungranted", vec!["read_file"], false),
        ("allowed", vec!["read_file", "write_file"], false),
        ("allowed", vec!["read_file"], true),
    ]
    .into_iter()
    .enumerate()
    {
        def["modelProfile"] = json!(profile);
        def["tools"] = json!(tools);
        let draft=change(agent,&format!("save-{index}"),json!({"action":"saveDraft","expectedRevision":rev,"label":"scope","definition":def,"pins":[]}),None).unwrap();
        rev = draft["revision"].as_str().map(String::from);
        assert_eq!(
            change(
                agent,
                &format!("try-{index}"),
                json!({"action":"prepareTrial","draftRevision":rev}),
                rev.clone()
            )
            .is_ok(),
            allowed
        );
    }
}
