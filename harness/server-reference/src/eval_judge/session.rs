use openworker_store_postgres::eval_judge::{CriterionOutcome, CriterionScore, ReceiptCheck};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Checked {
    number: usize,
    outcome: CriterionOutcome,
    reason: String,
    evidence: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Verdict {
    checks: Vec<Checked>,
}

pub(super) fn labels(rubric: &str) -> impl Iterator<Item = &str> {
    rubric
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
}

pub(super) fn evidence(snapshot: &Value) -> BTreeMap<String, Value> {
    let mut evidence = BTreeMap::new();
    for (index, turn) in snapshot["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let number = index + 1;
        for field in ["request", "reply"] {
            if let Some(text) = turn[field].as_str().filter(|text| !text.is_empty()) {
                evidence.insert(format!("t{number}.{field}"), json!({"text":text}));
            }
        }
        for (index, event) in turn["tool_events"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            evidence.insert(format!("t{number}.tool.{}", index + 1), event.clone());
        }
    }
    evidence
}

pub(super) fn verdict(
    text: &str,
    rubric: &str,
    evidence: &BTreeMap<String, Value>,
) -> Option<Vec<CriterionScore>> {
    let labels: Vec<_> = labels(rubric).collect();
    let text = text.trim();
    let json = text
        .strip_prefix("```json\n")
        .and_then(|body| body.strip_suffix("\n```"))
        .unwrap_or(text);
    let scored: Verdict = serde_json::from_str(json).ok()?;
    if labels.is_empty() || scored.checks.len() != labels.len() {
        return None;
    }
    let mut result = Vec::new();
    for (index, score) in scored.checks.into_iter().enumerate() {
        if score.number != index + 1 || score.reason.trim().is_empty() || score.reason.len() > 1200
        {
            return None;
        }
        let mut seen = BTreeSet::new();
        let references = score
            .evidence
            .into_iter()
            .filter(|key| evidence.contains_key(key) && seen.insert(key.clone()))
            .take(3)
            .collect::<Vec<_>>();
        let (outcome, reason) =
            if references.is_empty() && score.outcome != CriterionOutcome::InsufficientEvidence {
                (
                    CriterionOutcome::InsufficientEvidence,
                    "The judge cited no item in the saved session.".into(),
                )
            } else {
                (
                    score.outcome,
                    openworker_runtime::telemetry::redact(&score.reason),
                )
            };
        result.push(CriterionScore {
            criterion: labels[index].to_owned(),
            outcome,
            reason,
            evidence: references,
            required_receipt: false,
        });
    }
    Some(result)
}

/// Inspect the latest matching invocation. An older success cannot override a
/// later failure, denial, or incomplete retry. IDs in assistant prose never
/// participate because the check only reads recorded tool events.
pub(super) fn receipt(check: &ReceiptCheck, snapshot: &Value) -> CriterionScore {
    let mut matched = None;
    for (turn_index, turn) in snapshot["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let mut call_index = None;
        for (index, event) in turn["tool_events"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let data = &event["receipt"];
            if data["name"] != check.tool {
                continue;
            }
            let Some(call_id) = data["call_id"].as_str() else {
                continue;
            };
            if event["event"] == "tool_started" && arguments_match(check, &data["arguments"]) {
                call_index = Some(call_id);
                matched = Some((turn_index, index, None));
            } else if event["event"] == "tool_finished" && call_index == Some(call_id) {
                matched = Some((turn_index, index, Some(data)));
            }
        }
    }

    let (outcome, reason) = match matched {
        Some((_, _, Some(data))) if available(data) => {
            if data["result"]["isError"] == true {
                (
                    CriterionOutcome::Fail,
                    "The matching tool returned an error.".into(),
                )
            } else if let Some(actual) = result_at(&data["result"], &check.pointer) {
                if actual == check.equals {
                    (
                        CriterionOutcome::Pass,
                        format!(
                            "The recorded {} result matched {}.",
                            check.tool, check.pointer
                        ),
                    )
                } else {
                    (
                        CriterionOutcome::Fail,
                        format!(
                            "The recorded {} result at {} differed from the required value.",
                            check.tool, check.pointer
                        ),
                    )
                }
            } else {
                (
                    CriterionOutcome::InsufficientEvidence,
                    format!("The recorded result omitted {}.", check.pointer),
                )
            }
        }
        Some(_) => (
            CriterionOutcome::InsufficientEvidence,
            "The matching call has no available completion result.".into(),
        ),
        None => (
            CriterionOutcome::InsufficientEvidence,
            format!("The saved session has no matching {} call.", check.tool),
        ),
    };
    CriterionScore {
        criterion: check.label.clone(),
        outcome,
        reason,
        evidence: matched
            .map(|(turn, event, _)| format!("t{}.tool.{}", turn + 1, event + 1))
            .into_iter()
            .collect(),
        required_receipt: true,
    }
}

fn arguments_match(check: &ReceiptCheck, args: &Value) -> bool {
    if check.arguments.is_empty() {
        return true;
    }
    let decoded = args
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let args = decoded.as_ref().unwrap_or(args);
    check
        .arguments
        .iter()
        .all(|(key, value)| args.get(key) == Some(value))
}

fn available(data: &Value) -> bool {
    data["executed"] != false
        && data["outputBlocked"] != true
        && data["result"]["executed"] != false
        && data["result"]["outputBlocked"] != true
        && !data["result"].is_null()
}

fn result_at(result: &Value, pointer: &str) -> Option<Value> {
    if let Some(value) = result
        .get("structuredContent")
        .and_then(|value| value.pointer(pointer))
    {
        return Some(value.clone());
    }
    if let Some(content) = result["content"]
        .as_array()
        .filter(|content| content.len() == 1)
    {
        if content[0]["type"] == "text" {
            let payload = serde_json::from_str::<Value>(content[0]["text"].as_str()?).ok()?;
            return payload.pointer(pointer).cloned();
        }
    }
    result.pointer(pointer).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn judge_must_cite_recorded_evidence() {
        let rubric = "Owner identified\nRollback supported";
        let evidence = evidence(&json!({"turns":[{"reply":"The owner is Priya."}]}));
        let text = r#"{"checks":[{"number":1,"outcome":"pass","reason":"The reply named Priya.","evidence":["t1.reply"]},{"number":2,"outcome":"pass","reason":"Rollback done.","evidence":["t1.tool.99"]}]}"#;
        let scores = verdict(&format!("```json\n{text}\n```"), rubric, &evidence).unwrap();
        assert!(scores[0].outcome == CriterionOutcome::Pass);
        assert!(scores[1].outcome == CriterionOutcome::InsufficientEvidence);
        assert!(scores[1].evidence.is_empty());
        assert!(verdict(&text.replace("2,", "1,"), rubric, &evidence).is_none());
    }

    #[test]
    fn receipt_uses_the_recorded_call_and_typed_output() {
        let rule: ReceiptCheck =
            serde_json::from_value(json!({"label":"Drill completed","tool":"verify",
            "arguments":{"release":"2.4"},"pointer":"/completed","equals":true}))
            .unwrap();
        let start = json!({"event":"tool_started","receipt":{"name":"verify","call_id":"c1","arguments":{"release":"2.4"}}});
        let snapshot = |events| json!({"turns":[{"reply":"Drill completed","tool_events":events}]});
        let result = |call, data| json!({"event":"tool_finished","receipt":{"name":"verify","call_id":call,"executed":true,"result":data}});
        let score = |events| receipt(&rule, &snapshot(events));
        let success = result(
            "c1",
            json!({"isError":false,"content":[{"type":"text","text":"{\"completed\":true}"}]}),
        );
        assert!(score(vec![start.clone(), success.clone()]).outcome == CriterionOutcome::Pass);
        assert_eq!(
            score(vec![start.clone(), success.clone()]).evidence,
            ["t1.tool.2"]
        );
        assert!(
            score(vec![start.clone(), result("c2", json!({"completed":true}))]).outcome
                == CriterionOutcome::InsufficientEvidence
        );
        assert!(
            score(vec![
                start.clone(),
                result("c1", json!({"completed":"true"}))
            ])
            .outcome
                == CriterionOutcome::Fail
        );
        assert!(
            score(vec![
                start.clone(),
                result("c1", json!({"isError":true,"completed":true}))
            ])
            .outcome
                == CriterionOutcome::Fail
        );
        assert!(
            score(vec![
                start.clone(),
                result("c1", json!({"outputBlocked":true,"completed":true}))
            ])
            .outcome
                == CriterionOutcome::InsufficientEvidence
        );
        assert!(
            score(vec![start.clone(), success, start]).outcome
                == CriterionOutcome::InsufficientEvidence
        );
        assert!(score(vec![]).outcome == CriterionOutcome::InsufficientEvidence);
    }
}
