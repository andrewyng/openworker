use super::*;
use serde_json::json;

fn entry(kind: &str, data: Value, at_ms: Option<i64>) -> Entry {
    Entry {
        kind: kind.into(),
        data,
        at_ms,
    }
}

fn turn(agent: &str, status: Option<&str>, times: (i64, i64), entries: Vec<Entry>) -> Turn {
    Turn {
        agent: agent.into(),
        model: Some("conn/m1".into()),
        kind: Kind::Real,
        status: status.map(str::to_owned),
        started_ms: Some(times.0),
        ended_ms: status.map(|_| times.1),
        entries,
    }
}

fn tool(name: &str, id: &str, start: i64, end: i64, result: Value) -> [Entry; 2] {
    [
        entry(
            "tool_started",
            json!({"call_id":id,"name":name}),
            Some(start),
        ),
        entry(
            "tool_finished",
            json!({"call_id":id,"name":name,"result":result}),
            Some(end),
        ),
    ]
}

#[test]
fn turns_add_up_by_agent_model_and_tool() {
    let mut first = vec![
        entry("model_request", json!({}), Some(1)),
        entry(
            "model_usage",
            json!({"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":40}),
            Some(2),
        ),
        entry(
            "model_usage",
            json!({"purpose":"compaction","input_tokens":7,"output_tokens":3}),
            Some(3),
        ),
    ];
    first.extend(tool("read_file", "c1", 10, 40, json!({"ok":true})));
    first.extend(tool(
        "shell",
        "c2",
        50,
        150,
        json!({"isError":true,"content":[{"type":"text","text":"exit 1"}]}),
    ));
    let mut second = vec![
        entry("model_request", json!({}), Some(1)),
        entry("model_request", json!({}), Some(2)),
        entry(
            "model_usage",
            json!({"input_tokens":50,"output_tokens":5}),
            Some(3),
        ),
    ];
    second.extend(tool("read_file", "c3", 10, 20, json!({"denied":true})));
    let turns = vec![
        turn("guide", Some("completed"), (1000, 2000), first),
        turn("guide", Some("failed"), (3000, 3500), second),
        turn("writer", None, (4000, 0), vec![]),
    ];
    let s = summarize(&turns, false, false);
    assert_eq!(s.all.runs, 3);
    assert_eq!(s.all.running, 1);
    assert_eq!(s.all.by_status["completed"], 1);
    assert_eq!(s.all.by_status["failed"], 1);
    assert_eq!(s.all.not_completed, 1);
    // A running turn has no duration yet.
    assert_eq!(s.all.duration.measured, 2);
    assert_eq!(s.all.duration.total_ms, 1500);
    assert_eq!(s.all.duration.p50_ms, Some(500));
    assert_eq!(s.all.duration.max_ms, Some(1000));
    // The second turn asked twice and one answer reported usage: two calls.
    assert_eq!(s.all.model_calls, 3);
    assert_eq!(s.all.tokens.input, Some(150));
    assert_eq!(s.all.tokens.output, Some(25));
    assert_eq!(s.all.tokens.cache_read, Some(40));
    assert_eq!(s.all.tokens.reasoning, None);
    assert_eq!(s.all.other_model_calls, 1);
    assert_eq!(s.all.other_tokens.input, Some(7));
    assert_eq!(s.all.tool_calls, 3);
    assert_eq!(s.all.tools_denied, 1);
    assert_eq!(s.agents["guide"].runs, 2);
    assert_eq!(s.agents["writer"].running, 1);
    assert_eq!(s.models["conn/m1"].runs, 3);
    let read = &s.tools["read_file"];
    assert_eq!((read.calls, read.errors, read.denied), (2, 0, 1));
    assert_eq!(read.duration.measured, 2);
    assert_eq!(read.duration.max_ms, Some(30));
    assert_eq!(s.tools["shell"].duration.p50_ms, Some(100));
    assert_eq!(s.tools["shell"].errors, 1);
    assert_eq!(s.all.tool_errors, 1);
    assert_eq!(s.agents["guide"].tool_errors, 1);
}

#[test]
fn trials_and_sub_runs_are_counted_apart_unless_asked_for() {
    let mut trial = turn("guide", Some("completed"), (0, 10), vec![]);
    trial.kind = Kind::Trial;
    let mut sub = turn("helper", Some("completed"), (0, 10), vec![]);
    sub.kind = Kind::SubRun;
    let real = turn("guide", Some("completed"), (0, 10), vec![]);
    let turns = vec![trial, sub, real];
    let apart = summarize(&turns, false, false);
    assert_eq!((apart.all.runs, apart.trials, apart.sub_runs), (1, 1, 1));
    assert!(!apart.agents.contains_key("helper"));
    let together = summarize(&turns, true, true);
    assert_eq!(
        (together.all.runs, together.trials, together.sub_runs),
        (3, 1, 1)
    );
    assert_eq!(together.agents["helper"].runs, 1);
}

#[test]
fn turns_with_no_times_count_but_have_no_duration() {
    let mut old = turn("guide", Some("completed"), (0, 0), vec![]);
    old.started_ms = None;
    old.ended_ms = None;
    // A tool call with no times has no duration either, but counts.
    let mut entries = tool("shell", "c1", 0, 0, json!({}))
        .into_iter()
        .map(|mut e| {
            e.at_ms = None;
            e
        })
        .collect::<Vec<_>>();
    // A finish with no start still counts, by the name it carries.
    entries.push(entry(
        "tool_finished",
        json!({"call_id":"lost","name":"web","result":{}}),
        Some(5),
    ));
    old.entries = entries;
    let s = summarize(&[old], false, false);
    assert_eq!(s.all.runs, 1);
    assert_eq!(s.all.duration, Durations::default());
    assert_eq!(s.tools["shell"].calls, 1);
    assert_eq!(s.tools["shell"].duration.measured, 0);
    assert_eq!(s.tools["web"].calls, 1);
    // Clocks that went backwards are not durations.
    let mut back = turn("guide", Some("completed"), (100, 50), vec![]);
    back.entries = tool("shell", "c", 10, 5, json!({})).to_vec();
    let s = summarize(&[back], false, false);
    assert_eq!(s.all.duration.measured, 0);
    assert_eq!(s.tools["shell"].duration.measured, 0);
}

#[test]
fn percentiles_use_the_nearest_rank() {
    let d = durations((1..=20).collect());
    assert_eq!(
        (d.p50_ms, d.p95_ms, d.max_ms),
        (Some(10), Some(19), Some(20))
    );
    let one = durations(vec![7]);
    assert_eq!((one.p50_ms, one.p95_ms), (Some(7), Some(7)));
    assert_eq!(durations(vec![]).p50_ms, None);
}
