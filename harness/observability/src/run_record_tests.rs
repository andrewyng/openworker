//! Entry bodies below are copied from journals written by real runs of the engine
//! (0.1.0-beta.5 and 0.1.0-beta.6) with a scripted model, shortened where the shape allows.
use super::*;
use crate::summary::{Canonical, Group, Usage as GroupUsage};

fn entry(id: i64, kind: &str, data: Value) -> Entry {
    Entry {
        id,
        kind: kind.into(),
        data,
    }
}
fn started(id: i64, call: &str, name: &str, arguments: Value) -> Entry {
    entry(
        id,
        "tool_started",
        json!({"call_id":call,"name":name,"remote_tool":name.replace("__", "."),"arguments":arguments,"execution_kind":"native"}),
    )
}
fn ok(id: i64, call: &str, name: &str, value: Value) -> Entry {
    entry(
        id,
        "tool_finished",
        json!({"call_id":call,"name":name,"executed":true,"outputBlocked":false,
        "result":{"content":[{"type":"text","text":value.to_string()}],"structuredContent":value,"isError":false}}),
    )
}
fn reply(id: i64, text: &str) -> Entry {
    entry(
        id,
        "assistant_message",
        json!({"messages":[{"role":"assistant","type":"message","content":[
        {"type":"reasoning","text":"private thoughts"},{"type":"output_text","text":text}]}]}),
    )
}
fn span(call: &str, tool: &str, outcome: &str, started_ms: u64) -> Step {
    Step {
        version: 1,
        deployment: "local".into(),
        role: "sdk".into(),
        trace_id: "a".repeat(32),
        span_id: format!("{:016x}", started_ms),
        parent_trace_id: None,
        parent_span_id: None,
        session_hash: None,
        action_hash: Some(action_hash(call)),
        turn_hash: None,
        links: vec![],
        operation: "tool.execute".into(),
        outcome: outcome.into(),
        started_ms,
        ended_ms: started_ms + 12,
        duration_us: Some(12_400),
        first_output_us: None,
        attempt: None,
        model: None,
        tool: Some(tool.into()),
        purpose: None,
        usage: None,
        output_bytes: None,
        sandbox: None,
        enforcement: None,
        policy_digest: None,
        approval_origin: None,
    }
}
fn usage(input: u64, output: u64) -> GroupUsage {
    let measure = |n| Measure {
        total: Some(n),
        known: 1,
        unknown: 0,
        overflow: false,
    };
    GroupUsage {
        input: measure(input),
        output: measure(output),
        ..Default::default()
    }
}
fn summary(groups: Vec<(&str, u64, Option<GroupUsage>)>) -> Summary {
    let mut summary = crate::summary::build(
        &crate::query::Page {
            steps: vec![],
            through: 0,
            next: None,
        },
        Canonical::default(),
    );
    summary.wall_elapsed_us = Some(2_345_600);
    summary.models = groups
        .into_iter()
        .map(|(purpose, calls, usage)| Group {
            purpose: Some(purpose.into()),
            calls,
            usage,
            ..Default::default()
        })
        .collect();
    summary
}
fn turn(entries: Vec<Entry>) -> TurnData {
    TurnData {
        session_id: "s_1".into(),
        turn_id: "t_1".into(),
        agent_id: None,
        status: None,
        input: Input::Text("Sort the files".into()),
        entries,
        entries_truncated: false,
        approvals: Some(vec![]),
        steps: Some(vec![]),
        steps_truncated: false,
        summary: Some(summary(vec![("main", 3, Some(usage(180, 60)))])),
        config: Some(Config {
            agent: "organizer".into(),
            model: "fixture".into(),
            bundle_digest: "b".into(),
            tool_schema_digest: "t".into(),
        }),
        sub_runs: SubRuns {
            listed: true,
            ..Default::default()
        },
    }
}
fn request(id: i64) -> Entry {
    entry(
        id,
        "model_request",
        json!({"attempt":1,"budget_summary":{}}),
    )
}
fn used(id: i64, input: u64, output: u64) -> Entry {
    entry(
        id,
        "model_usage",
        json!({"input_tokens":input,"output_tokens":output,"cached_input_tokens":0}),
    )
}
fn done() -> Entry {
    entry(90, "turn_completed", json!({"status":"completed"}))
}
fn complete(record: &RunRecord) -> bool {
    record.coverage.values().all(|c| *c == Coverage::Complete)
}

#[test]
fn classify_answers_every_shape_the_engine_writes() {
    // A call that ran and returned a value.
    assert_eq!(
        classify(Some(&ok(1, "c", "t", json!({"n":1})).data)),
        Outcome::Ok
    );
    // A tool that reported a failure itself.
    assert_eq!(
        classify(Some(
            &json!({"executed":true,"result":{"isError":true,"content":[{"type":"text","text":"No such folder"}]}})
        )),
        Outcome::Error
    );
    // Denied by a reviewer or a person: not an error, and not "not run for another reason".
    assert_eq!(
        classify(Some(
            &json!({"executed":false,"outputBlocked":false,"result":{"denied":true,"executed":false,
        "message":"Action denied.","reason":"Fixture reviewer says deny."}})
        )),
        Outcome::Denied
    );
    // Stopped by a turn limit before it ran. The engine marks it isError for the model.
    assert_eq!(
        classify(Some(
            &json!({"executed":false,"result":{"code":"turn_limit_exceeded","executed":false,"isError":true,"message":"limit"}})
        )),
        Outcome::NotRun
    );
    // Refused arguments, or a tool that is not available: same.
    assert_eq!(
        classify(Some(
            &json!({"executed":false,"result":{"code":"tool_unavailable","executed":false,"isError":true,"message":"x"}})
        )),
        Outcome::NotRun
    );
    // `executed` only inside the result.
    assert_eq!(
        classify(Some(&json!({"result":{"executed":false,"isError":true}}))),
        Outcome::NotRun
    );
    // Started and never finished: cancelled, or recovered after a crash.
    assert_eq!(classify(None), Outcome::Unknown);
    // A finish entry with no result at all.
    assert_eq!(classify(Some(&json!({"executed":true}))), Outcome::Unknown);
}

#[test]
fn a_lost_answer_is_unknown_and_an_unsent_call_did_not_run() {
    // What RemoteClient returns when the answer from a remote environment is lost
    // (runtime/src/environment_client.rs): stored as an error with the state inside the text.
    let lost = json!({"type":"tool_outcome_unknown","may_still_be_running":true,"message":"No confirmed result after possible delivery."});
    let unsent = json!({"type":"tool_not_dispatched","attachment_outcome_unknown":true,"message":"No tool method was sent."});
    let wrap = |inner: &Value| json!({"executed":true,"result":{"isError":true,"content":[{"type":"text","text":inner.to_string()}]}});
    assert_eq!(classify(Some(&wrap(&lost))), Outcome::Unknown);
    assert_eq!(classify(Some(&wrap(&unsent))), Outcome::NotRun);
    // The same state with `type` at the top of the result.
    assert_eq!(
        classify(Some(&json!({"executed":true,"result":lost}))),
        Outcome::Unknown
    );
    // A field written by the engine wins over anything inferred.
    assert_eq!(
        classify(Some(
            &json!({"executed":true,"outcome":"unknown","result":{"isError":true}})
        )),
        Outcome::Unknown
    );
    assert_eq!(
        classify(Some(
            &json!({"executed":true,"outcome":"not_dispatched","result":{"isError":true}})
        )),
        Outcome::NotRun
    );
    // An ordinary error whose text happens to be JSON stays an error.
    assert_eq!(
        classify(Some(
            &json!({"executed":true,"result":{"isError":true,"content":[{"type":"text","text":"{\"type\":\"not_found\"}"}]}})
        )),
        Outcome::Error
    );
    // Text that only mentions the words stays an error too.
    assert_eq!(
        classify(Some(
            &json!({"executed":true,"result":{"isError":true,"content":[{"type":"text","text":"tool_outcome_unknown"}]}})
        )),
        Outcome::Error
    );
}

#[test]
fn a_finished_run_gives_a_complete_record() {
    let mut data = turn(vec![
        entry(1, "turn_accepted", json!({"context_digest":"d"})),
        started(2, "call-0", "files__list_files", json!({"path":"."})),
        ok(
            3,
            "call-0",
            "files__list_files",
            json!({"files":["cat.txt"]}),
        ),
        reply(4, "Moving one file."),
        started(
            5,
            "call-1",
            "files__move_file",
            json!({"from":"cat.txt","to":"text/cat.txt"}),
        ),
        ok(6, "call-1", "files__move_file", json!({"moved":true})),
        reply(7, "Done."),
        request(80),
        used(81, 100, 20),
        request(82),
        used(83, 50, 25),
        request(84),
        used(85, 30, 15),
        done(),
    ]);
    data.steps = Some(vec![
        span("call-0", "files__list_files", "ok", 100),
        span("call-1", "files__move_file", "ok", 200),
    ]);
    let record = build(data, Policy::ALL);
    assert!(complete(&record), "{:?}", record.coverage_reasons);
    assert_eq!(record.status.as_deref(), Some("completed"));
    assert_eq!(
        record.limit,
        Some(Limit {
            reached: false,
            reason: None
        })
    );
    assert_eq!(record.failure, None);
    assert_eq!(record.input.as_deref(), Some("Sort the files"));
    // Reasoning parts never reach a record.
    assert_eq!(
        record
            .replies
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>(),
        ["Moving one file.", "Done."]
    );
    assert_eq!(record.final_output.as_deref(), Some("Done."));
    let step = &record.steps[1];
    assert_eq!(
        (
            step.id.as_str(),
            step.tool.as_deref(),
            step.qualified_tool.as_deref()
        ),
        (
            "tool:call-1",
            Some("files__move_file"),
            Some("files.move_file")
        )
    );
    assert_eq!(
        (step.outcome, step.executed, step.duration_ms, step.entry_id),
        (Outcome::Ok, Some(true), Some(12), Some(5))
    );
    assert_eq!(
        step.arguments,
        Some(json!({"from":"cat.txt","to":"text/cat.txt"}))
    );
    assert_eq!(step.span_id.as_deref(), Some("00000000000000c8"));
    // What the tool returned, out of the envelope, next to the envelope itself.
    assert_eq!(step.output, Some(json!({"moved":true})));
    assert_eq!(step.result.as_ref().unwrap()["isError"], json!(false));
    assert_eq!(
        record.usage.agent,
        Tokens {
            calls: 3,
            input: Some(180),
            output: Some(60),
            cache_read: None,
            reasoning: None
        }
    );
    assert_eq!(record.wall_ms, Some(2346));
}

#[test]
fn a_reply_before_the_last_tool_call_is_not_the_final_output() {
    let record = build(
        turn(vec![
            reply(1, "I will list the files."),
            started(2, "c", "files__list_files", json!({})),
            ok(3, "c", "files__list_files", json!([])),
            done(),
        ]),
        Policy::ALL,
    );
    assert_eq!(record.replies.len(), 1);
    assert_eq!(record.final_output, None);
}

#[test]
fn without_content_the_record_still_has_names_order_and_outcomes() {
    let record = build(
        turn(vec![
            started(
                2,
                "call-0",
                "files__list_files",
                json!({"path":"secret-dir"}),
            ),
            ok(
                3,
                "call-0",
                "files__list_files",
                json!({"files":["secret.txt"]}),
            ),
            reply(4, "Found secret.txt"),
            done(),
        ]),
        Policy::NO_CONTENT,
    );
    let all = serde_json::to_string(&record).unwrap();
    assert!(!all.contains("secret"), "{all}");
    assert!(!all.contains("Sort the files"));
    assert_eq!(record.steps.len(), 1);
    assert_eq!(
        (record.steps[0].tool.as_deref(), record.steps[0].outcome),
        (Some("files__list_files"), Outcome::Ok)
    );
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Unavailable);
    assert_eq!(record.coverage[&Part::Messages], Coverage::Unavailable);
}

#[test]
fn each_policy_switch_removes_only_its_own_content() {
    let entries = || {
        vec![
            started(2, "c", "files__read_file", json!({"path":"a.txt"})),
            ok(3, "c", "files__read_file", json!({"text":"hello"})),
            reply(4, "It says hello."),
            done(),
        ]
    };
    let record = build(
        turn(entries()),
        Policy {
            tool_results: false,
            ..Policy::ALL
        },
    );
    assert!(record.steps[0].arguments.is_some() && record.steps[0].result.is_none());
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Partial);
    assert_eq!(record.coverage[&Part::Messages], Coverage::Complete);
    let record = build(
        turn(entries()),
        Policy {
            tool_arguments: false,
            ..Policy::ALL
        },
    );
    assert!(record.steps[0].arguments.is_none() && record.steps[0].result.is_some());
    let record = build(
        turn(entries()),
        Policy {
            user_input: false,
            ..Policy::ALL
        },
    );
    assert_eq!(
        (record.input.as_deref(), record.final_output.as_deref()),
        (None, Some("It says hello."))
    );
    assert_eq!(record.coverage[&Part::Messages], Coverage::Partial);
    let record = build(
        turn(entries()),
        Policy {
            assistant_output: false,
            ..Policy::ALL
        },
    );
    assert!(record.replies.is_empty() && record.final_output.is_none() && record.input.is_some());
}

#[test]
fn a_blocked_result_is_never_included() {
    let mut blocked = ok(3, "c", "files__read_file", json!({"text":"card 4111"}));
    blocked.data["outputBlocked"] = json!(true);
    let record = build(
        turn(vec![
            started(2, "c", "files__read_file", json!({})),
            blocked,
            done(),
        ]),
        Policy::ALL,
    );
    assert_eq!(record.steps[0].result, None);
    assert!(!serde_json::to_string(&record).unwrap().contains("4111"));
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Partial);
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
}

#[test]
fn credentials_in_content_are_redacted() {
    let record = build(
        turn(vec![
            started(
                2,
                "c",
                "http__get",
                json!({"header":"Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"}),
            ),
            ok(3, "c", "http__get", json!({"ok":true})),
            done(),
        ]),
        Policy::ALL,
    );
    assert!(!serde_json::to_string(&record)
        .unwrap()
        .contains("abcdefghijklmnopqrstuvwxyz012345"));
}

#[test]
fn a_denied_call_is_listed_with_its_decision() {
    let mut data = turn(vec![
        entry(
            2,
            "tool_finished",
            json!({"call_id":"call-2","name":"files__delete_directory","executed":false,"outputBlocked":false,
            "result":{"denied":true,"executed":false,"message":"Action denied.","reason":"Fixture reviewer says deny."}}),
        ),
        reply(3, "One folder could not be deleted."),
        done(),
    ]);
    data.approvals = Some(vec![
        Approval {
            interaction_id: "i_1".into(),
            call_id: "call-2".into(),
            tool: "files__delete_directory".into(),
            origin: "reviewer".into(),
            verdict: "deny".into(),
            reason: Some("Fixture reviewer says deny.".into()),
        },
        Approval {
            interaction_id: "i_0".into(),
            call_id: "call-9".into(),
            tool: "files__list_files".into(),
            origin: "bypass".into(),
            verdict: "allow".into(),
            reason: None,
        },
    ]);
    let record = build(data, Policy::ALL);
    let step = &record.steps[0];
    assert_eq!(
        (step.outcome, step.executed, step.arguments.clone()),
        (Outcome::Denied, Some(false), None)
    );
    assert_eq!(record.approvals[0].id, "approval:1");
    assert_eq!(record.approvals[0].step_id.as_deref(), Some("tool:call-2"));
    assert_eq!(record.approvals[1].step_id, None);
    assert_eq!(record.coverage[&Part::Approvals], Coverage::Complete);
    // The tool entries of a denied call carry no arguments.
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Partial);
    // The decision is flat in JSON, next to its id.
    let json = serde_json::to_value(&record.approvals[0]).unwrap();
    assert_eq!(
        (
            json["verdict"].as_str(),
            json["origin"].as_str(),
            json["step_id"].as_str()
        ),
        (Some("deny"), Some("reviewer"), Some("tool:call-2"))
    );
}

#[test]
fn approvals_not_read_are_unavailable_not_empty() {
    let mut data = turn(vec![done()]);
    data.approvals = None;
    let record = build(data, Policy::ALL);
    assert!(record.approvals.is_empty());
    assert_eq!(record.coverage[&Part::Approvals], Coverage::Unavailable);
}

#[test]
fn a_run_cut_off_by_a_limit_says_so_even_when_its_status_is_completed() {
    let record = build(
        turn(vec![
            started(2, "a", "files__list_files", json!({})),
            ok(3, "a", "files__list_files", json!([])),
            entry(
                4,
                "turn_budget_exceeded",
                json!({"charged_output_tokens":80,"limits":{"maxModelCalls":4},"model_calls":4,"reason":"model_call_limit"}),
            ),
            entry(
                5,
                "tool_finished",
                json!({"call_id":"b","name":"files__read_file","executed":false,
            "result":{"code":"turn_limit_exceeded","executed":false,"isError":true,"message":"The configured turn token/step limit was reached."}}),
            ),
            entry(
                6,
                "turn_completed",
                json!({"limited":true,"status":"completed","stop_reason":"model_call_limit"}),
            ),
        ]),
        Policy::ALL,
    );
    assert_eq!(record.status.as_deref(), Some("completed"));
    assert_eq!(
        record.limit,
        Some(Limit {
            reached: true,
            reason: Some("model_call_limit".into())
        })
    );
    assert_eq!(record.coverage[&Part::Limit], Coverage::Complete);
    assert_eq!(
        (record.steps[1].outcome, record.steps[1].executed),
        (Outcome::NotRun, Some(false))
    );
}

#[test]
fn a_failed_run_keeps_the_engines_reason() {
    let record = build(
        turn(vec![entry(
            5,
            "turn_completed",
            json!({"error":"Model requested an unbound tool","provider_error":null,"status":"failed"}),
        )]),
        Policy::ALL,
    );
    assert_eq!(record.status.as_deref(), Some("failed"));
    assert_eq!(
        record.failure,
        Some(Failure {
            message: Some("Model requested an unbound tool".into()),
            provider_error: None
        })
    );
    // The call that caused it is not in the journal, so the list of calls cannot be trusted as complete.
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Partial);
    assert!(
        record.coverage_reasons[&Part::ToolCalls][0].contains("Model requested an unbound tool")
    );
}

#[test]
fn an_unknown_tool_the_engine_wrote_down_leaves_the_list_of_calls_complete() {
    let record = build(
        turn(vec![
            entry(
                4,
                "tool_finished",
                json!({"name":"files__format_disk","call_id":"ghost","executed":false,
                    "result":{"isError":true,"executed":false,"code":"tool_unbound","message":"This agent has no tool with that name."}}),
            ),
            entry(
                5,
                "turn_completed",
                json!({"error":"Model requested an unbound tool","provider_error":null,"status":"failed"}),
            ),
        ]),
        Policy::ALL,
    );
    assert_eq!(record.status.as_deref(), Some("failed"));
    assert_eq!(record.steps.len(), 1);
    assert_eq!(record.steps[0].tool.as_deref(), Some("files__format_disk"));
    assert_eq!(
        (record.steps[0].outcome, record.steps[0].executed),
        (Outcome::NotRun, Some(false))
    );
    assert_eq!(record.steps[0].code.as_deref(), Some("tool_unbound"));
    // The call that ended the turn is a step, so nothing is missing from the list.
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
}

#[test]
fn why_a_call_did_not_run_is_kept_as_a_label_and_never_as_content() {
    let refused = |id: i64, call: &str, code: Value| {
        entry(
            id,
            "tool_finished",
            json!({"name":"files__move_file","call_id":call,"executed":false,
                "result":{"isError":true,"executed":false,"code":code,"message":"secret words"}}),
        )
    };
    let record = build(
        turn(vec![
            refused(2, "a", json!("invalid_tool_arguments")),
            refused(3, "b", json!("turn_limit_exceeded")),
            // A guardrail gives its own code. One that could be a sentence is not kept.
            refused(4, "c", json!("PII.FOUND-2")),
            refused(5, "d", json!("secret words, which could be content")),
            refused(6, "e", json!("x".repeat(65))),
            refused(7, "f", json!(7)),
            // A tool that ran decides what its own result says: that is content.
            started(8, "g", "files__list_files", json!({})),
            ok(9, "g", "files__list_files", json!({"code":"tool_unbound"})),
            done(),
        ]),
        Policy::NO_CONTENT,
    );
    assert_eq!(
        record
            .steps
            .iter()
            .map(|s| (s.outcome, s.code.as_deref()))
            .collect::<Vec<_>>(),
        [
            (Outcome::NotRun, Some("invalid_tool_arguments")),
            (Outcome::NotRun, Some("turn_limit_exceeded")),
            (Outcome::NotRun, Some("PII.FOUND-2")),
            (Outcome::NotRun, None),
            (Outcome::NotRun, None),
            (Outcome::NotRun, None),
            (Outcome::Ok, None),
        ]
    );
    let all = serde_json::to_string(&record).unwrap();
    assert!(!all.contains("secret"), "{all}");
    // The label is part of the record that is sent and fingerprinted, and absent where there is none.
    let back: RunRecord = serde_json::from_str(&all).unwrap();
    assert_eq!(back, record);
    let sent = serde_json::to_value(&record).unwrap();
    assert_eq!(sent["steps"][0]["code"], "invalid_tool_arguments");
    assert!(sent["steps"][6].get("code").is_none());
}

#[test]
fn a_provider_outage_is_kept_apart_from_an_agent_mistake() {
    let record = build(
        turn(vec![entry(
            5,
            "turn_completed",
            json!({"error":"Model provider failed","provider_error":{"status":503,"kind":"unavailable"},"status":"failed"}),
        )]),
        Policy::ALL,
    );
    assert_eq!(
        record.failure.as_ref().unwrap().provider_error,
        Some(json!({"status":503,"kind":"unavailable"}))
    );
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
}

#[test]
fn a_turn_without_an_end_is_partial_and_its_limit_unknown() {
    let mut data = turn(vec![started(
        2,
        "c",
        "files__delete_directory",
        json!({"path":"x"}),
    )]);
    data.status = Some("waiting".into());
    let record = build(data, Policy::ALL);
    assert_eq!(record.status.as_deref(), Some("waiting"));
    assert_eq!(record.limit, None);
    assert_eq!(record.coverage[&Part::Limit], Coverage::Unavailable);
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Partial);
    assert_eq!(record.coverage[&Part::Messages], Coverage::Partial);
    assert_eq!(
        (record.steps[0].outcome, record.steps[0].executed),
        (Outcome::Unknown, None)
    );
}

#[test]
fn outcomes_lost_in_a_cancel_or_a_recovery_are_counted() {
    let record = build(
        turn(vec![
            started(2, "c", "shell__run", json!({"command":"rm -r build"})),
            entry(
                3,
                "turn_completed",
                json!({"status":"cancelled","outcome_unknown_count":1}),
            ),
        ]),
        Policy::ALL,
    );
    assert_eq!(record.steps[0].outcome, Outcome::Unknown);
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::ToolCalls]
        .iter()
        .any(|r| r.contains("1 tool outcome(s) are unknown")));
}

#[test]
fn a_tool_the_engine_runs_itself_is_added_from_the_recorded_steps_in_its_place() {
    let mut data = turn(vec![
        started(2, "call-0", "files__list_files", json!({})),
        ok(3, "call-0", "files__list_files", json!([])),
        started(6, "call-2", "files__move_file", json!({})),
        ok(7, "call-2", "files__move_file", json!({})),
        done(),
    ]);
    // create_sub_agent waits for the sub-agent: two spans with one fingerprint.
    let mut resumed = span("p-0", "create_sub_agent", "ok", 250);
    resumed.duration_us = Some(900_000);
    data.steps = Some(vec![
        span("call-0", "files__list_files", "ok", 100),
        span("p-0", "create_sub_agent", "unknown", 150),
        resumed,
        span("call-2", "files__move_file", "ok", 300),
    ]);
    let record = build(data, Policy::ALL);
    assert_eq!(
        record
            .steps
            .iter()
            .map(|s| s.tool.as_deref().unwrap())
            .collect::<Vec<_>>(),
        ["files__list_files", "create_sub_agent", "files__move_file"]
    );
    let own = &record.steps[1];
    assert_eq!(
        (
            own.call_id.as_deref(),
            own.entry_id,
            own.outcome,
            own.duration_ms
        ),
        (None, None, Outcome::Ok, Some(900))
    );
    assert!(own.id.starts_with("span:"));
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Partial);
}

#[test]
fn a_wait_that_came_back_is_a_call_that_ran() {
    // The lead of a team starts a worker and waits for it. The engine runs both tools
    // itself and closes the wait as "waiting"; the model call after it shows it came back.
    let model = |started_ms: u64| {
        let mut step = span("unused", "unused", "ok", started_ms);
        step.operation = "model.attempt".into();
        (step.action_hash, step.tool) = (None, None);
        step
    };
    let mut data = turn(vec![done()]);
    data.steps = Some(vec![
        span("s-0", "team_spawn", "ok", 100),
        span("w-0", "team_wait_agent", "waiting", 150),
        model(900),
    ]);
    let record = build(data, Policy::ALL);
    assert_eq!(
        record
            .steps
            .iter()
            .map(|s| (s.tool.as_deref().unwrap(), s.outcome, s.executed))
            .collect::<Vec<_>>(),
        [
            ("team_spawn", Outcome::Ok, Some(true)),
            ("team_wait_agent", Outcome::Ok, Some(true))
        ]
    );
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
    // A turn that is still parked on the wait: nothing follows, so it has not come back.
    let mut data = turn(vec![]);
    data.steps = Some(vec![
        span("s-0", "team_spawn", "ok", 100),
        span("w-0", "team_wait_agent", "waiting", 150),
    ]);
    let record = build(data, Policy::ALL);
    assert_eq!(record.steps[1].outcome, Outcome::Unknown);
    assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Partial);
}

#[test]
fn sub_agent_gaps_are_reported() {
    // Used a sub-agent tool, and the store could not list sub-agent runs.
    let mut data = turn(vec![done()]);
    data.steps = Some(vec![span("p-0", "create_sub_agent", "ok", 100)]);
    data.sub_runs = SubRuns::default();
    assert_eq!(
        build(data, Policy::ALL).coverage[&Part::SubAgents],
        Coverage::Unavailable
    );
    // A sub-agent that was started and has no recorded turn.
    let mut data = turn(vec![done()]);
    data.sub_runs.without_turn = vec!["cleaner".into()];
    let record = build(data, Policy::ALL);
    assert_eq!(record.coverage[&Part::SubAgents], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::SubAgents][0].contains("cleaner"));
    // A sub-agent's own record is carried, and its gaps show on the parent.
    let mut child = turn(vec![started(
        2,
        "d",
        "files__delete_directory",
        json!({"path":"photos"}),
    )]);
    child.agent_id = Some("cleaner".into());
    let child = build(child, Policy::ALL);
    let mut data = turn(vec![done()]);
    data.sub_runs.records = vec![child];
    let record = build(data, Policy::ALL);
    assert_eq!(
        record.sub_runs[0].steps[0].tool.as_deref(),
        Some("files__delete_directory")
    );
    assert_eq!(record.coverage[&Part::SubAgents], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::SubAgents][0].starts_with("Sub-agent cleaner:"));
    // With recording off, the call that started a sub-agent is not listed: say so.
    let mut data = turn(vec![done()]);
    data.steps = None;
    data.sub_runs.records = vec![build(turn(vec![done()]), Policy::ALL)];
    assert_eq!(
        build(data, Policy::ALL).coverage[&Part::ToolCalls],
        Coverage::Partial
    );
}

#[test]
fn recording_off_keeps_journal_tokens_and_tool_calls() {
    let mut data = turn(vec![
        request(1),
        used(2, 120, 30),
        started(3, "c", "files__list_files", json!({})),
        ok(4, "c", "files__list_files", json!([])),
        request(5),
        used(6, 200, 10),
        done(),
    ]);
    data.steps = None;
    data.summary = None;
    let record = build(data, Policy::ALL);
    // Tokens come from the journal, so they are complete without recording. Time is not.
    assert!(complete(&record), "{:?}", record.coverage_reasons);
    assert_eq!(
        (
            record.usage.agent.calls,
            record.usage.agent.input,
            record.usage.agent.output
        ),
        (2, Some(320), Some(40))
    );
    assert_eq!(record.wall_ms, None);
    assert_eq!(
        (
            record.steps[0].outcome,
            record.steps[0].span_id.clone(),
            record.steps[0].duration_ms
        ),
        (Outcome::Ok, None, None)
    );
}

#[test]
fn journal_tokens_win_over_recorded_steps_that_were_dropped() {
    // The recording lost two of three calls (a full queue, or expired steps): it says 1 call
    // and 10 tokens. The journal holds all three.
    let mut data = turn(vec![
        request(1),
        used(2, 100, 20),
        request(3),
        used(4, 100, 20),
        request(5),
        used(6, 100, 20),
        done(),
    ]);
    data.summary = Some(summary(vec![("main", 1, Some(usage(5, 5)))]));
    let record = build(data, Policy::ALL);
    assert_eq!(
        (
            record.usage.agent.calls,
            record.usage.agent.input,
            record.usage.agent.output
        ),
        (3, Some(300), Some(60))
    );
    assert_eq!(record.coverage[&Part::Usage], Coverage::Complete);
}

#[test]
fn a_call_without_reported_usage_makes_the_total_a_lower_bound() {
    let mut data = turn(vec![request(1), used(2, 100, 20), request(3), done()]);
    data.summary = None;
    let record = build(data, Policy::ALL);
    assert_eq!(
        (record.usage.agent.calls, record.usage.agent.input),
        (2, Some(100))
    );
    assert_eq!(record.coverage[&Part::Usage], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::Usage][0].contains("1 of the agent's model calls"));
}

#[test]
fn recorded_steps_fill_in_calls_the_journal_has_no_usage_for() {
    // A guardrail blocked the first reply and the engine asked again: two requests, one usage
    // entry. The recording holds both calls in full.
    let mut data = turn(vec![request(1), request(2), used(3, 100, 20), done()]);
    data.summary = Some(summary(vec![("main", 2, Some(usage(190, 45)))]));
    let record = build(data, Policy::ALL);
    assert_eq!(
        (
            record.usage.agent.calls,
            record.usage.agent.input,
            record.usage.agent.output
        ),
        (2, Some(190), Some(45))
    );
    assert_eq!(record.coverage[&Part::Usage], Coverage::Complete);
    // Recorded steps that lost a call do not replace the journal: it stays a lower bound.
    let mut data = turn(vec![request(1), request(2), used(3, 100, 20), done()]);
    data.summary = Some(summary(vec![("main", 1, Some(usage(100, 20)))]));
    let record = build(data, Policy::ALL);
    assert_eq!(record.usage.agent.input, Some(100));
    assert_eq!(record.coverage[&Part::Usage], Coverage::Partial);
}

#[test]
fn cached_and_reasoning_tokens_follow_the_engine_rules() {
    let data = turn(vec![
        request(1),
        entry(
            2,
            "model_usage",
            json!({"input_tokens":100,"output_tokens":50,"cached_input_tokens":80,"cache_read_input_tokens":60,"reasoning_output_tokens":20}),
        ),
        request(3),
        // A provider that reports more cached tokens than input: dropped, as the engine does.
        entry(
            4,
            "model_usage",
            json!({"input_tokens":10,"output_tokens":5,"cached_input_tokens":0,"cache_read_input_tokens":11,"reasoning_output_tokens":9}),
        ),
        // Compaction is another purpose and has no request entry.
        entry(
            5,
            "model_usage",
            json!({"input_tokens":7,"output_tokens":3,"cached_input_tokens":0,"purpose":"compaction","attempt_id":"compact-1"}),
        ),
        done(),
    ]);
    let record = build(data, Policy::ALL);
    assert_eq!(
        record.usage.agent,
        Tokens {
            calls: 2,
            input: Some(110),
            output: Some(55),
            cache_read: Some(60),
            reasoning: Some(20)
        }
    );
    assert_eq!(
        (
            record.usage.other.calls,
            record.usage.other.input,
            record.usage.other.output
        ),
        (1, Some(7), Some(3))
    );
}

#[test]
fn reviewer_calls_without_recording_are_counted_and_labelled() {
    let mut data = turn(vec![request(1), used(2, 10, 1), done()]);
    data.summary = None;
    data.steps = None;
    data.approvals = Some(vec![Approval {
        interaction_id: "i".into(),
        call_id: "c".into(),
        tool: "files__move_file".into(),
        origin: "reviewer".into(),
        verdict: "allow".into(),
        reason: None,
    }]);
    let record = build(data, Policy::ALL);
    assert_eq!(
        (record.usage.reviewer.calls, record.usage.reviewer.input),
        (1, None)
    );
    assert_eq!(record.coverage[&Part::Usage], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::Usage][0].contains("recording is off"));
}

#[test]
fn reviewer_tokens_are_kept_apart_and_missing_usage_is_a_lower_bound() {
    let mut data = turn(vec![
        request(1),
        used(2, 150, 50),
        request(3),
        used(4, 150, 50),
        done(),
    ]);
    data.summary = Some(summary(vec![
        ("main", 5, Some(usage(9, 9))),
        ("auto_approver", 4, Some(usage(800, 40))),
        ("title", 1, None),
    ]));
    let record = build(data, Policy::ALL);
    // The agent's calls come from the journal, whatever the recording says.
    assert_eq!(
        (record.usage.agent.calls, record.usage.agent.input),
        (2, Some(300))
    );
    assert_eq!(
        (
            record.usage.reviewer.calls,
            record.usage.reviewer.input,
            record.usage.reviewer.output
        ),
        (4, Some(800), Some(40))
    );
    assert_eq!(
        (record.usage.other.calls, record.usage.other.input),
        (1, None)
    );
    assert_eq!(record.coverage[&Part::Usage], Coverage::Partial);
}

#[test]
fn a_request_the_front_door_cannot_supply_is_explained() {
    let mut data = turn(vec![done()]);
    data.input = Input::Unavailable(
        "The store keeps the request text only for the session's latest turn.".into(),
    );
    let record = build(data, Policy::ALL);
    assert_eq!(record.input, None);
    assert_eq!(record.coverage[&Part::Messages], Coverage::Partial);
    assert!(record.coverage_reasons[&Part::Messages][0].contains("latest turn"));
}

#[test]
fn the_digest_names_exactly_this_record() {
    let entries = || {
        vec![
            started(2, "c", "files__list_files", json!({"b":1,"a":2})),
            ok(3, "c", "files__list_files", json!([])),
            reply(4, "Done."),
            done(),
        ]
    };
    let record = build(turn(entries()), Policy::ALL);
    assert_eq!(record.digest.len(), 64);
    assert_eq!(digest(&record), record.digest);
    // The same stored data gives the same digest.
    assert_eq!(build(turn(entries()), Policy::ALL).digest, record.digest);
    // Any change gives another one.
    let mut changed = record.clone();
    changed.steps[0].outcome = Outcome::Error;
    assert_ne!(digest(&changed), record.digest);
    // Key order does not matter: it is computed over sorted keys.
    let mut one = String::new();
    let mut two = String::new();
    canonical(
        &serde_json::from_str::<Value>(r#"{"b":[1,{"y":null,"x":"é"}],"a":true}"#).unwrap(),
        &mut one,
    );
    canonical(
        &serde_json::from_str::<Value>(r#"{"a":true,"b":[1,{"x":"é","y":null}]}"#).unwrap(),
        &mut two,
    );
    assert_eq!(one, two);
    assert_eq!(one, r#"{"a":true,"b":[1,{"x":"é","y":null}]}"#);
}

#[test]
fn a_record_survives_json_and_uses_snake_case_names() {
    let record = build(
        turn(vec![
            started(2, "c", "files__list_files", json!({})),
            ok(3, "c", "files__list_files", json!([])),
            reply(4, "Done."),
            done(),
        ]),
        Policy::ALL,
    );
    let json = serde_json::to_value(&record).unwrap();
    for key in [
        "schema_version",
        "session_id",
        "turn_id",
        "final_output",
        "sub_runs",
        "wall_ms",
        "coverage_reasons",
    ] {
        assert!(json.get(key).is_some(), "{key}");
    }
    assert_eq!(json["coverage"]["tool_calls"], "complete");
    assert_eq!(json["steps"][0]["outcome"], "ok");
    let back: RunRecord = serde_json::from_value(json).unwrap();
    assert_eq!(back, record);
    assert_eq!(digest(&back), record.digest);
}

#[test]
fn a_denied_call_gets_its_arguments_and_registered_name_from_the_approval_entry() {
    let entries = || {
        vec![
            entry(
                1,
                "interaction_resolved",
                json!({"kind":"approval","origin":"reviewer","response":"deny","interaction_id":"i_1",
                "call":{"arguments":"{\"path\":\"photos\"}","call_id":"call-2","name":"files__delete_directory","type":"function_call"},
                "remote_tool":"files.delete_directory","review":{"reason":"Fixture reviewer says deny.","verdict":"deny"}}),
            ),
            entry(
                2,
                "tool_finished",
                json!({"call_id":"call-2","name":"files__delete_directory","executed":false,"outputBlocked":false,
                "result":{"denied":true,"executed":false,"message":"Action denied.","reason":"Fixture reviewer says deny."}}),
            ),
            done(),
        ]
    };
    let record = build(turn(entries()), Policy::ALL);
    let step = &record.steps[0];
    assert_eq!(step.outcome, Outcome::Denied);
    assert_eq!(step.arguments, Some(json!({"path":"photos"})));
    assert_eq!(
        step.qualified_tool.as_deref(),
        Some("files.delete_directory")
    );
    assert_eq!(record.coverage[&Part::ToolContent], Coverage::Complete);
    // The policy still decides.
    let record = build(
        turn(entries()),
        Policy {
            tool_arguments: false,
            ..Policy::ALL
        },
    );
    assert_eq!(record.steps[0].arguments, None);
    assert_eq!(
        record.steps[0].qualified_tool.as_deref(),
        Some("files.delete_directory")
    );
}

#[test]
fn a_journal_that_was_not_read_to_the_end_is_partial() {
    let mut data = turn(vec![
        started(2, "c", "files__list_files", json!({})),
        ok(3, "c", "files__list_files", json!([])),
    ]);
    data.entries_truncated = true;
    let record = build(data, Policy::ALL);
    for part in [
        Part::Messages,
        Part::ToolCalls,
        Part::ToolContent,
        Part::Approvals,
    ] {
        assert_eq!(record.coverage[&part], Coverage::Partial, "{part:?}");
    }
}

#[test]
fn a_tool_output_is_taken_out_of_its_envelope_and_left_out_of_the_digest() {
    // structuredContent wins over the text.
    let both = json!({"content":[{"type":"text","text":"{\"a\":1}"}],"structuredContent":{"a":2},"isError":false});
    assert_eq!(output(&both), json!({"a":2}));
    // One text that is JSON: parsed. One text that is not: the text.
    let json_text = json!({"content":[{"type":"text","text":"{\"refund_id\":\"R-9\",\"amount\":12.5}"}],"isError":false});
    assert_eq!(output(&json_text), json!({"refund_id":"R-9","amount":12.5}));
    let plain = json!({"content":[{"type":"text","text":"Refund R-9 issued"}],"isError":false});
    assert_eq!(output(&plain), json!("Refund R-9 issued"));
    // A number or `true` written as text is JSON too: the tool returned that value.
    let number = json!({"content":[{"type":"text","text":"42"}]});
    assert_eq!(output(&number), json!(42));
    // Several items, an image among them: the list as it is.
    let many = json!({"content":[{"type":"text","text":"a"},{"type":"image","data":"…","mimeType":"image/png"}]});
    assert_eq!(output(&many), many["content"]);
    // A null structuredContent is no structured content.
    let null = json!({"content":[{"type":"text","text":"ok"}],"structuredContent":null});
    assert_eq!(output(&null), json!("ok"));
    // Something that is not the envelope is the value.
    assert_eq!(output(&json!("bare")), json!("bare"));
    // An error result has its output too: the tool's own error text.
    let error = json!({"content":[{"type":"text","text":"order not found"}],"isError":true});
    assert_eq!(output(&error), json!("order not found"));

    // The digest does not change with `output`: records made before it existed keep theirs.
    let data = turn(vec![
        entry(1, "turn_accepted", json!({"context_digest":"d"})),
        started(2, "call-0", "shop__refund", json!({"order":"A1"})),
        ok(3, "call-0", "shop__refund", json!({"refund_id":"R-9"})),
        reply(4, "Refunded."),
        done(),
    ]);
    let record = build(data, Policy::ALL);
    assert_eq!(record.steps[0].output, Some(json!({"refund_id":"R-9"})));
    let mut older = record.clone();
    for step in &mut older.steps {
        step.output = None;
    }
    assert_eq!(digest(&older), digest(&record));
    assert_eq!(record.digest, digest(&record));
    // Without tool results in the record, there is no output either.
    let data = turn(vec![
        entry(1, "turn_accepted", json!({"context_digest":"d"})),
        started(2, "call-0", "shop__refund", json!({"order":"A1"})),
        ok(3, "call-0", "shop__refund", json!({"refund_id":"R-9"})),
        done(),
    ]);
    let hidden = build(
        data,
        Policy {
            tool_results: false,
            ..Policy::ALL
        },
    );
    assert_eq!(
        (
            hidden.steps[0].result.clone(),
            hidden.steps[0].output.clone()
        ),
        (None, None)
    );
}

#[test]
fn guardrail_evidence_is_bounded_to_the_recorded_turn_and_has_no_content() {
    let old = build(turn(vec![]), Policy::NO_CONTENT);
    assert!(old.guardrails.is_none());
    let record = build(
        turn(vec![
            entry(
                1,
                "turn_started",
                json!({"guardrails":[["limit","1"],["consent","2"]]}),
            ),
            entry(
                2,
                "safety_evaluation",
                json!({"check":"limit","phase":"toolCall","version":"1","outcome":"allow","arguments":"private"}),
            ),
            entry(
                3,
                "safety_evaluation",
                json!({"check":"limit","phase":"toolCall","version":"1","outcome":"blocked","code":"private"}),
            ),
        ]),
        Policy::NO_CONTENT,
    );
    let g = record.guardrails.unwrap();
    assert_eq!(g.configured.len(), 2);
    assert_eq!(g.decisions[1].outcome, "blocked");
    assert!(!serde_json::to_string(&g).unwrap().contains("private"));
}
