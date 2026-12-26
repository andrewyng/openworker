use openworker_runtime::{
    control::{Action, Binding, Command, Status},
    store::{Session, StateStore},
};
use openworker_store_postgres::{Config, PostgresStore, Tls, TurnSubmission};
use serde_json::{json, Value};
use std::sync::{Arc, Barrier};

fn fixture() -> (Config, PostgresStore, Command) {
    fixture_for("test__probe", json!({}))
}

fn fixture_for(name: &str, arguments: Value) -> (Config, PostgresStore, Command) {
    let mut c = Config::new(
        std::env::var("OW_PG_TEST_URL").expect("disposable DB required"),
        format!("ow_ctl_{}", uuid::Uuid::new_v4().simple()),
    );
    c.tls = Tls::LoopbackPlaintext;
    PostgresStore::migrate(&c).unwrap();
    let mut owner = PostgresStore::open(c.clone()).unwrap();
    let mut s:Session=serde_json::from_value(json!({"id":"s_ctl","name":"Control","workspace":"/work","coworker":"test","bundle_digest":"bundle","schema_digest":"schema","interactions":[],"turn":null,"sandbox":null,"closed":false,"resource_policy":openworker_runtime::resource_policy::Resolved::default()})).unwrap();
    s.tool_policy.digest = "policy".into();
    s.resource_policy.digest = "resource".into();
    owner.save(&s, "session_created", json!({})).unwrap();
    let (mut s, _, _) = owner.accept("s_ctl", "turn", "Task").unwrap();
    let tid = s.turn.as_ref().unwrap().id.clone();
    let call = json!({"type":"function_call","call_id":"call_one","name":name,"arguments":arguments.to_string()});
    s.history.push(call.clone());
    s.turn.as_mut().unwrap().queue = vec![call.clone()];
    s.turn.as_mut().unwrap().status = "waiting".into();
    s.interactions.push(serde_json::from_value(json!({"id":"i_one","turn_id":tid,"kind":"approval","call":call,"bundle_digest":"bundle","schema_digest":"schema","response":null,"resource_policy_digest":"resource","policy_digest":"policy"})).unwrap());
    owner
        .save(
            &s,
            "interaction_required",
            json!({"interaction_id":"i_one"}),
        )
        .unwrap();
    let command = Command {
        session_id: "s_ctl".into(),
        request_id: "control-one".into(),
        turn_id: tid,
        actor: "principal-1".into(),
        action: Action::Response {
            interaction_id: "i_one".into(),
            response: "once".into(),
            binding: Binding {
                bundle_digest: "bundle".into(),
                schema_digest: "schema".into(),
                policy_digest: "policy".into(),
                resource_policy_digest: "resource".into(),
            },
        },
    };
    (c, owner, command)
}
fn admin(c: &Config) -> postgres::Client {
    let mut db = postgres::Client::connect(&c.connection, postgres::NoTls).unwrap();
    db.batch_execute(&format!(
        "SET ow.runtime_schema='7'; SET search_path={},pg_catalog",
        c.schema
    ))
    .unwrap();
    db
}
fn applied(owner: &mut PostgresStore, c: &Command) -> anyhow::Result<()> {
    let mut s = owner.get(&c.session_id)?;
    if let Action::Response { response, .. } = &c.action {
        s.interactions[0].response = Some(response.clone());
        s.interactions[0].origin = Some("human".into());
        s.turn.as_mut().unwrap().status = "accepted".into();
        owner.save(
            &s,
            "interaction_resolved",
            json!({"interaction_id":"i_one","control_request_id":c.request_id,"actor":c.actor}),
        )?;
    } else {
        s.turn.as_mut().unwrap().status = "cancelling".into();
        owner.save(
            &s,
            "turn_cancelling",
            json!({"control_request_id":c.request_id,"actor":c.actor}),
        )?;
    }
    Ok(())
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn closed_session_rejects_new_cancel_but_preserves_prior_receipts() {
    let (config, mut owner, command) = fixture();
    let api = PostgresStore::open(config).unwrap();
    api.submit_control(command.clone()).unwrap();
    applied(&mut owner, &command).unwrap();
    let mut session = owner.get("s_ctl").unwrap();
    session.turn.as_mut().unwrap().status = "completed".into();
    session.turn.as_mut().unwrap().queue.clear();
    session.closed = true;
    owner.save(&session, "session_closed", json!({})).unwrap();
    assert_eq!(
        api.submit_control(command.clone()).unwrap().status,
        Status::Applied
    );
    let cancel = Command {
        request_id: "closed-cancel".into(),
        action: Action::Cancel,
        ..command
    };
    assert_eq!(
        api.submit_control(cancel)
            .unwrap_err()
            .downcast_ref::<openworker_store_postgres::SubmissionError>(),
        Some(&openworker_store_postgres::SubmissionError::Closed)
    );
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn late_control_defers_turn_admission_without_consuming_or_replacing_it() {
    use openworker_store_postgres::{SubmissionError, SubmissionStatus};
    let (c, mut owner, command) = fixture();
    let api = PostgresStore::open(c).unwrap();
    let mut session = owner.get("s_ctl").unwrap();
    session.turn.as_mut().unwrap().status = "completed".into();
    session.turn.as_mut().unwrap().queue.clear();
    owner
        .save(&session, "turn_completed", json!({"status":"completed"}))
        .unwrap();
    let receipt = api
        .submit_turn(TurnSubmission {
            limits: None,
            session_id: "s_ctl".into(),
            submission_id: "next".into(),
            text: "Next".into(),
        })
        .unwrap();
    let peek = owner.next_turn("s_ctl").unwrap().unwrap();
    // Deterministic interleaving: the worker has peeked, but not admitted work.
    let cancel = Command {
        request_id: "late-cancel".into(),
        action: Action::Cancel,
        ..command
    };
    api.submit_control(cancel.clone()).unwrap();
    let error = owner
        .accept(&peek.session_id, &peek.submission_id, &peek.text)
        .unwrap_err();
    assert_eq!(
        error.downcast_ref::<SubmissionError>(),
        Some(&SubmissionError::ControlsPending)
    );
    assert_eq!(
        api.submission("s_ctl", "next").unwrap().status,
        SubmissionStatus::Queued
    );
    owner
        .settle_control("s_ctl", &cancel.request_id, false, "already_terminal")
        .unwrap();
    let (started, fresh, _) = owner
        .accept(&peek.session_id, &peek.submission_id, &peek.text)
        .unwrap();
    assert!(fresh);
    assert_eq!(started.turn.unwrap().id, receipt.turn_id);
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn control_domain_errors_are_typed_and_do_not_poison_the_connection() {
    use openworker_store_postgres::SubmissionError as E;
    let (c, _owner, command) = fixture();
    let api = PostgresStore::open(c).unwrap();
    let mut bad = command.clone();
    bad.request_id.clear();
    assert_eq!(
        api.submit_control(bad).unwrap_err().downcast_ref::<E>(),
        Some(&E::InvalidRequest)
    );
    assert_eq!(
        api.control_receipt("s_ctl", "missing")
            .unwrap_err()
            .downcast_ref::<E>(),
        Some(&E::NotFound)
    );
    api.submit_control(command.clone()).unwrap();
    let mut bad = command.clone();
    bad.actor = "different".into();
    assert_eq!(
        api.submit_control(bad).unwrap_err().downcast_ref::<E>(),
        Some(&E::Conflict)
    );
    let mut bad = command.clone();
    bad.request_id = "another-id".into();
    assert_eq!(
        api.submit_control(bad).unwrap_err().downcast_ref::<E>(),
        Some(&E::ControlConflict)
    );
    assert_eq!(api.submit_control(command).unwrap().status, Status::Pending);
    api.ready().unwrap();
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn closing_cannot_strand_a_control_admitted_before_the_close() {
    use openworker_store_postgres::SubmissionError;
    let (c, mut owner, command) = fixture();
    let api = PostgresStore::open(c).unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.turn.as_mut().unwrap().status = "completed".into();
    s.turn.as_mut().unwrap().queue.clear();
    owner
        .save(&s, "turn_completed", json!({"status":"completed"}))
        .unwrap();
    let cancel = Command {
        request_id: "before-close".into(),
        action: Action::Cancel,
        ..command
    };
    api.submit_control(cancel.clone()).unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.closed = true;
    assert_eq!(
        owner
            .save(&s, "session_closed", json!({}))
            .unwrap_err()
            .downcast_ref::<SubmissionError>(),
        Some(&SubmissionError::ControlsPending)
    );
    assert!(!owner.get("s_ctl").unwrap().closed);
    owner
        .settle_control("s_ctl", &cancel.request_id, false, "already_terminal")
        .unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.closed = true;
    owner.save(&s, "session_closed", json!({})).unwrap();
    assert_eq!(api.submit_control(cancel).unwrap().status, Status::Applied);
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn concurrent_decisions_are_durable_idempotent_and_attributed() {
    let (c, mut owner, command) = fixture();
    let a = PostgresStore::open(c.clone()).unwrap();
    let b = PostgresStore::open(c.clone()).unwrap();
    let gate = Arc::new(Barrier::new(3));
    let ga = gate.clone();
    let gb = gate.clone();
    let ca = command.clone();
    let cb = command.clone();
    let first = std::thread::spawn(move || {
        ga.wait();
        a.submit_control(ca).unwrap()
    });
    let second = std::thread::spawn(move || {
        gb.wait();
        b.submit_control(cb).unwrap()
    });
    gate.wait();
    assert_eq!(first.join().unwrap(), second.join().unwrap());
    let api = PostgresStore::open(c).unwrap();
    assert!(owner.get("s_ctl").unwrap().interactions[0]
        .response
        .is_none());
    let mut conflict = command.clone();
    conflict.actor = "other".into();
    assert!(api.submit_control(conflict).is_err());
    let mut conflict = command.clone();
    if let Action::Response { response, .. } = &mut conflict.action {
        *response = "deny".into();
    }
    assert!(api.submit_control(conflict).is_err());
    assert!(api.next_control("s_ctl").is_err());
    applied(&mut owner, &command).unwrap();
    assert_eq!(
        api.control_receipt("s_ctl", &command.request_id)
            .unwrap()
            .status,
        Status::Applied
    );
    assert_eq!(api.submit_control(command).unwrap().status, Status::Applied);
    assert!(owner.next_control("s_ctl").unwrap().is_none());
    let events = owner.audit("s_ctl", 0).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["actor"] == "principal-1")
            .count(),
        2
    );
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn cancellation_overtakes_response_and_fences_new_tool_intents() {
    let (c, mut owner, response) = fixture();
    let api = PostgresStore::open(c).unwrap();
    api.submit_turn(TurnSubmission {
        limits: None,
        session_id: "s_ctl".into(),
        submission_id: "next".into(),
        text: "Next".into(),
    })
    .unwrap();
    api.submit_control(response.clone()).unwrap();
    let cancel = Command {
        request_id: "cancel-one".into(),
        action: Action::Cancel,
        ..response.clone()
    };
    api.submit_control(cancel.clone()).unwrap();
    assert_eq!(
        owner
            .next_control("s_ctl")
            .unwrap()
            .unwrap()
            .command
            .request_id,
        "cancel-one"
    );
    assert!(owner.next_turn("s_ctl").unwrap().is_none());
    assert!(owner
        .append_event("s_ctl", "tool_started", json!({"call_id":"call_one"}))
        .is_err());
    assert!(applied(&mut owner, &response).is_err());
    assert!(owner.get("s_ctl").unwrap().interactions[0]
        .response
        .is_none());
    applied(&mut owner, &cancel).unwrap();
    assert_eq!(
        api.control_receipt("s_ctl", "cancel-one").unwrap().status,
        Status::Applied
    );
    assert!(owner.uncertain_calls("s_ctl").unwrap().is_empty());
    owner
        .settle_control("s_ctl", "control-one", true, "stale_identity_or_target")
        .unwrap();
    assert_eq!(
        api.control_receipt("s_ctl", "control-one").unwrap().status,
        Status::Rejected
    );
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn saved_identity_questions_and_stale_turns_are_validated() {
    let (c, mut owner, command) = fixture();
    let api = PostgresStore::open(c.clone()).unwrap();
    let mut bad = command.clone();
    bad.turn_id = "not_current".into();
    assert!(api.submit_control(bad).is_err());
    let mut bad = command.clone();
    if let Action::Response { binding, .. } = &mut bad.action {
        binding.resource_policy_digest = "changed".into();
    }
    assert!(api.submit_control(bad).is_err());
    let mut bad = command.clone();
    if let Action::Response { response, .. } = &mut bad.action {
        *response = "always_forever".into();
    }
    assert!(api.submit_control(bad).is_err());
    let mut s = owner.get("s_ctl").unwrap();
    s.interactions[0].kind = "question".into();
    s.interactions[0].call["arguments"] = json!(json!({"options":["Yes","No"]}).to_string());
    owner.save(&s, "question", json!({})).unwrap();
    assert!(api.submit_control(command.clone()).is_err());
    let mut question = command.clone();
    if let Action::Response { response, .. } = &mut question.action {
        *response = "Yes".into();
    }
    api.submit_control(question.clone()).unwrap();
    applied(&mut owner, &question).unwrap();
    assert_eq!(
        owner.get("s_ctl").unwrap().interactions[0]
            .response
            .as_deref(),
        Some("Yes")
    );
    let mut bad = question;
    bad.request_id = "another".into();
    assert!(api.submit_control(bad).is_err());
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn receipt_application_and_audit_roll_back_together() {
    let (c, mut owner, command) = fixture();
    let api = PostgresStore::open(c.clone()).unwrap();
    admin(&c).batch_execute("CREATE FUNCTION fail_control() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'SECRET_CONTROL_SQL'; END $$; CREATE TRIGGER fail_control BEFORE INSERT ON audit FOR EACH ROW WHEN (NEW.kind='control_received') EXECUTE FUNCTION fail_control()").unwrap();
    assert!(!api
        .submit_control(command.clone())
        .unwrap_err()
        .to_string()
        .contains("SECRET_CONTROL_SQL"));
    admin(&c)
        .batch_execute("DROP TRIGGER fail_control ON audit")
        .unwrap();
    let api = PostgresStore::open(c.clone()).unwrap();
    assert!(api.control_receipt("s_ctl", "control-one").is_err());
    api.submit_control(command.clone()).unwrap();
    admin(&c).batch_execute("CREATE TRIGGER fail_control BEFORE INSERT ON audit FOR EACH ROW WHEN (NEW.kind='interaction_resolved') EXECUTE FUNCTION fail_control()").unwrap();
    assert!(applied(&mut owner, &command).is_err());
    assert_eq!(
        api.control_receipt("s_ctl", "control-one").unwrap().status,
        Status::Pending
    );
    assert!(api.inspect("s_ctl").unwrap().interactions[0]
        .response
        .is_none());
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn takeover_preserves_pending_decision_and_rejects_old_owner() {
    let (c, mut old, command) = fixture();
    let api = PostgresStore::open(c.clone()).unwrap();
    api.submit_control(command.clone()).unwrap();
    admin(&c)
        .execute(
            "UPDATE sessions SET expires=clock_timestamp()-interval '1 second'",
            &[],
        )
        .unwrap();
    let mut new = PostgresStore::open(c.clone()).unwrap();
    new.claim("s_ctl").unwrap();
    new.recover().unwrap();
    assert_eq!(new.next_control("s_ctl").unwrap().unwrap().command, command);
    assert!(applied(&mut old, &command).is_err());
    applied(&mut new, &command).unwrap();
    assert_eq!(
        api.control_receipt("s_ctl", "control-one").unwrap().status,
        Status::Applied
    );
    admin(&c).execute("DELETE FROM controls", &[]).unwrap();
    assert!(api.control_receipt("s_ctl", "control-one").is_err());
    assert!(api.submit_control(command).is_err());
    assert!(new
        .append_event("s_ctl", "tool_started", Value::Null)
        .is_err());
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL"]
fn safety_resume_is_durable_scoped_and_does_not_override_cancellation() {
    let (config, mut owner, mut command) = fixture();
    let api = PostgresStore::open(config.clone()).unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.interactions.clear();
    s.turn.as_mut().unwrap().queue.clear();
    s.turn.as_mut().unwrap().status = "waiting_safety".into();
    owner
        .save(
            &s,
            "safety_waiting",
            json!({"code":"GUARDRAIL_UNAVAILABLE"}),
        )
        .unwrap();
    let result = api.service_run("s_ctl", "turn").unwrap();
    assert_eq!(result["status"], "interrupted");
    assert_eq!(result["interruptions"][0]["kind"], "safety");
    command.action = Action::ResumeSafety;
    command.request_id = "resume-one".into();
    api.submit_control(command.clone()).unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.turn.as_mut().unwrap().status = "accepted".into();
    owner
        .save(
            &s,
            "safety_resumed",
            json!({"control_request_id":command.request_id,"actor":command.actor}),
        )
        .unwrap();
    assert_eq!(
        api.control_receipt("s_ctl", "resume-one").unwrap().status,
        Status::Applied
    );
    let mut s = owner.get("s_ctl").unwrap();
    s.turn.as_mut().unwrap().status = "waiting_safety".into();
    owner.save(&s, "safety_waiting", json!({})).unwrap();
    command.request_id = "resume-two".into();
    api.submit_control(command.clone()).unwrap();
    let mut cancel = command.clone();
    cancel.request_id = "cancel-priority".into();
    cancel.action = Action::Cancel;
    api.submit_control(cancel).unwrap();
    let mut s = owner.get("s_ctl").unwrap();
    s.turn.as_mut().unwrap().status = "accepted".into();
    assert!(owner
        .save(
            &s,
            "safety_resumed",
            json!({"control_request_id":command.request_id,"actor":command.actor})
        )
        .is_err());
    assert_eq!(
        api.control_receipt("s_ctl", "resume-two").unwrap().status,
        Status::Pending
    );
    admin(&config)
        .batch_execute(&format!("DROP SCHEMA {} CASCADE", config.schema))
        .unwrap();
}

/// PostgreSQL service boundary. The test worker owns the file, no gateway.
#[test]
#[ignore = "requires isolated OW_PG_TEST_URL; full qualification waits five minutes"]
fn reconnect_before_tool_dispatch() {
    let cases = ["once", "deny"].map(|response| {
        let (config, owner, mut command) = fixture();
        let api = PostgresStore::open(config.clone()).unwrap();
        let pending = api.service_run("s_ctl", "turn").unwrap();
        assert_eq!(pending["status"], "interrupted");
        let interaction = &pending["interruptions"][0];
        assert_eq!(interaction["call"]["name"], "test__probe");
        let Action::Response {
            response: choice, ..
        } = &mut command.action
        else {
            unreachable!()
        };
        *choice = response.to_string();
        (config, owner, command, pending)
    });
    let ms = std::env::var("PARITY_DELAY_MS")
        .map(|v| v.parse().unwrap())
        .unwrap_or(25);
    // Only the decision clients go offline. Keep the test workers alive
    // under their normal leases while the operator is away.
    let until = std::time::Instant::now() + std::time::Duration::from_millis(ms);
    while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
        std::thread::sleep(left.min(std::time::Duration::from_secs(5)));
        for (_, owner, _, _) in &cases {
            owner.renew("s_ctl").unwrap();
        }
    }
    for (config, mut owner, command, pending) in cases {
        let api = PostgresStore::open(config.clone()).unwrap();
        assert_eq!(pending, api.service_run("s_ctl", "turn").unwrap());
        let mut stale = command.clone();
        if let Action::Response { binding, .. } = &mut stale.action {
            binding.policy_digest = "stale".into();
        }
        assert!(api.submit_control(stale).is_err());
        let first = api.submit_control(command.clone()).unwrap();
        assert_eq!(first, api.submit_control(command.clone()).unwrap());
        let queued = owner.next_control("s_ctl").unwrap().unwrap();
        assert_eq!(queued.command, command);
        applied(&mut owner, &queued.command).unwrap();
        assert!(owner.next_control("s_ctl").unwrap().is_none());
        let receipt = api.control_receipt("s_ctl", &command.request_id).unwrap();
        assert_eq!(receipt.status, Status::Applied);
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("answer");
        let state = owner.get("s_ctl").unwrap();
        if state.interactions[0].response.as_deref() == Some("once") {
            std::fs::write(&target, "after").unwrap();
            owner
                .save(
                    &state,
                    "tool_finished",
                    json!({"name":"test__probe","call_id":"call_one","result":"after"}),
                )
                .unwrap();
        }
        let allowed = matches!(&command.action, Action::Response{response,..} if response=="once");
        assert_eq!(target.exists(), allowed);
        let api = PostgresStore::open(config).unwrap();
        assert_eq!(receipt, api.submit_control(command).unwrap());
        assert!(owner.next_control("s_ctl").unwrap().is_none());
        let after = pending["cursor"].as_i64().unwrap();
        let replay = || {
            api.read_events("s_ctl", after)
                .unwrap()
                .into_iter()
                .map(|e| (e.event_id, e.kind))
                .collect::<Vec<_>>()
        };
        let rows = replay();
        assert_eq!(rows, replay());
        assert_eq!(
            rows.iter()
                .filter(|(_, kind)| kind == "tool_finished")
                .count(),
            usize::from(allowed)
        );
    }
}

#[test]
#[ignore = "requires isolated OW_PG_TEST_URL and Python 3"]
fn checkout_edit_requires_current_decision_and_revision() {
    use openworker_runtime::bundle::digest;
    use std::{fs, process::Command as Process};
    let source = include_str!("../../tests/parity/checkout/shipping.py");
    let tests = include_str!("../../tests/parity/checkout/test_shipping.py");
    for mode in ["deny", "stale", "once"] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("shipping.py");
        fs::write(&file, source).unwrap();
        fs::write(dir.path().join("test_shipping.py"), tests).unwrap();
        let check = || {
            Process::new("python3")
                .args(["-B", "-m", "unittest", "-v"])
                .current_dir(dir.path())
                .env_remove("PYTHONPATH")
                .output()
                .unwrap()
        };
        let initial = check();
        assert!(String::from_utf8_lossy(&initial.stderr).contains("4800 != 5495"));
        let args = json!({"name":"shipping.py","revision":digest(source.as_bytes()),"before":"if subtotal_cents >=","after":"if discounted_cents >="});
        let (cfg, mut worker, mut cmd) = fixture_for("app__edit_file", args.clone());
        let service = PostgresStore::open(cfg).unwrap();
        let proposed = service.service_run("s_ctl", "turn").unwrap();
        let call = &proposed["interruptions"][0]["call"];
        assert_eq!(call["name"], "app__edit_file");
        let proposal: Value = serde_json::from_str(call["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(proposal, args);
        if mode == "deny" {
            let Action::Response { response, .. } = &mut cmd.action else {
                unreachable!()
            };
            *response = "deny".into();
        }
        if mode == "stale" {
            fs::write(&file, format!("{source}# changed\n")).unwrap();
        }
        let before = fs::read_to_string(&file).unwrap();
        service.submit_control(cmd).unwrap();
        let record = worker.next_control("s_ctl").unwrap().unwrap();
        applied(&mut worker, &record.command).unwrap();
        let state = worker.get("s_ctl").unwrap();
        // Test executor accepts only the fixed operation in this disposable directory.
        if state.interactions[0].response.as_deref() == Some("once")
            && proposal["revision"] == digest(before.as_bytes())
        {
            fs::write(
                &file,
                before.replacen(
                    proposal["before"].as_str().unwrap(),
                    proposal["after"].as_str().unwrap(),
                    1,
                ),
            )
            .unwrap();
        }
        if mode == "once" {
            assert!(check().status.success());
        } else {
            assert_eq!(fs::read_to_string(&file).unwrap(), before);
        }
    }
}
