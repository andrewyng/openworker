//! Checks on live turns: rules an app registers once on an agent. When a turn of that agent
//! ends, the engine picks the rules that cover it, scores the turn, and saves the scores.
//!
//! Plain functions, like the rest of this crate: what a rule may hold, which turns a rule
//! samples, and how a live score is saved. The front door (the SDK host) watches the turns,
//! keeps the queue and the counts, and calls these.
use crate::{
    evaluations::{Input as Saved, Score, Status},
    scorers::{clean, need, Invalid, Item, ScoreOutcome, ScoredBy, Verdict, MAX_ITEMS},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

/// Rules on one agent.
pub const MAX_RULES: usize = 16;
const MAX_NAME: usize = 64;

/// One rule: the checks made on each turn it covers, and what happens with the result.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    /// Names the rule in counts and in saved scores. Letters, digits, `.`, `_` or `-`.
    pub name: String,
    /// The checks made on each turn: ready-made checks and judges. File checks are not
    /// taken: a live turn has no folder listings from before it.
    #[serde(default)]
    pub turn: Vec<Item>,
    /// Names of checks written as code, which the app runs itself when the engine tells it
    /// a turn needs them. The engine then leaves the whole rule to the app.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub code: Vec<String>,
    /// Which turns (or conversations) the rule covers; all, without it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<When>,
    /// Checks on whole conversations of a session, and where a conversation ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<crate::conversation::Settings>,
    /// The share of sessions whose turns are scored, from more than 0 to 1. Chosen from the
    /// session ID, so every turn of a chosen session is scored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<f64>,
    /// Save each score in the recording's evaluation store.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub save: bool,
    /// Tell the app the verdict of a turn that failed: it has an `onFail`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub notify: bool,
}

/// Which turns a rule covers. Every part given must hold. A conversation is covered when
/// one of its turns carries the labels, and when the tool was called in it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct When {
    /// Labels the turn carries, with these values.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub labels: std::collections::BTreeMap<String, String>,
    /// A tool the agent called in the turn (or a sub-agent it started), by the name the
    /// model called (`files__move_file`) or the registered name (`files.move_file`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_called: Option<String>,
}
impl When {
    /// Whether a run, or a helper it started, called the tool. The tool is matched as the
    /// checks match it: `coding.read_file` also finds the engine's own `read_file`.
    pub fn calls(record: &crate::run_record::RunRecord, tool: &str) -> bool {
        record.steps.iter().any(|s| crate::scorers::named(s, tool))
            || record.sub_runs.iter().any(|r| Self::calls(r, tool))
    }
    /// Whether labels hold every label asked for.
    pub fn labelled(&self, labels: &std::collections::BTreeMap<String, String>) -> bool {
        self.labels.iter().all(|(k, v)| labels.get(k) == Some(v))
    }
}

fn name_ok(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// Refuses rules written wrongly, before any turn is watched.
pub fn validate(rules: &[Rule]) -> Result<(), Invalid> {
    need(rules.len() <= MAX_RULES, || {
        format!("an agent takes at most {MAX_RULES} rules")
    })?;
    let mut names = std::collections::BTreeSet::new();
    for rule in rules {
        let shown = clean(&rule.name, 80);
        need(name_ok(&rule.name), || {
            format!("`{shown}` cannot name a rule: 1 to {MAX_NAME} letters, digits, `.`, `_` or `-`, starting with a letter or a digit")
        })?;
        need(names.insert(rule.name.as_str()), || {
            format!("two rules are named `{shown}`")
        })?;
        need(
            !rule.turn.is_empty() || !rule.code.is_empty() || rule.conversation.is_some(),
            || format!("rule `{shown}` has no checks"),
        )?;
        need(rule.turn.len() + rule.code.len() <= MAX_ITEMS, || {
            format!("rule `{shown}` has more than {MAX_ITEMS} checks")
        })?;
        if let Some(when) = &rule.when {
            need(
                !when.labels.is_empty() || when.tool_called.is_some(),
                || format!("rule `{shown}`: `when` gives labels or a tool"),
            )?;
            need(when.labels.len() <= 16, || {
                format!("rule `{shown}`: `when` takes at most 16 labels")
            })?;
            need(
                when.tool_called
                    .as_ref()
                    .is_none_or(|t| (1..=128).contains(&t.len())),
                || format!("rule `{shown}`: `when.tool_called` names a tool"),
            )?;
        }
        if let Some(share) = rule.sample {
            need(share.is_finite() && share > 0.0 && share <= 1.0, || {
                format!("rule `{shown}`: `sample` is more than 0 and at most 1")
            })?;
        }
        let mut checks = std::collections::BTreeSet::new();
        for item in &rule.turn {
            need(item.file_check.is_none(), || {
                format!("rule `{shown}`: file checks need folder listings from before the turn, which a live turn does not have")
            })?;
            need(item.result.is_none() && item.custom.is_none(), || {
                format!(
                    "rule `{shown}`: a check written as code is named in `code` and run by the app"
                )
            })?;
            need(item.check.is_some() != item.judge.is_some(), || {
                format!("rule `{shown}`: every check is a ready-made check or a judge")
            })?;
            if let Some(judge) = &item.judge {
                crate::judge::validate(judge)?;
                need(judge.about.is_none(), || {
                    format!("rule `{shown}`: `about` is for a conversation's judge; a turn's judge reads the whole turn")
                })?;
            }
            if let Some(check) = &item.check {
                crate::scorers::validate(check)
                    .map_err(|e| Invalid(format!("rule `{shown}`: {}", e.0)))?;
            }
            let name = match (&item.name, &item.check) {
                (Some(name), _) => name.clone(),
                (None, Some(check)) => crate::scorers::criterion(check),
                (None, None) => "judge".into(),
            };
            need(checks.insert(name.clone()), || {
                format!(
                    "rule `{shown}`: two checks are named `{}`; give one another name",
                    clean(&name, 80)
                )
            })?;
        }
        if let Some(conversation) = &rule.conversation {
            let mut taken = checks.clone();
            taken.extend(rule.code.iter().cloned());
            crate::conversation::validate(conversation, &taken)
                .map_err(|e| Invalid(format!("rule `{shown}`: {}", e.0)))?;
        }
        let mut code = std::collections::BTreeSet::new();
        for name in &rule.code {
            need(!name.is_empty() && name.len() <= 128, || {
                format!("rule `{shown}`: a check written as code needs a name")
            })?;
            need(code.insert(name.as_str()) && !checks.contains(name), || {
                format!(
                    "rule `{shown}`: the check `{}` is named twice",
                    clean(name, 80)
                )
            })?;
        }
    }
    Ok(())
}

/// Whether the rule covers turns of this session. The same answer every time for one
/// session and rule, so a conversation is scored whole or not at all.
pub fn sampled(rule: &Rule, session_id: &str) -> bool {
    let Some(share) = rule.sample.filter(|s| *s < 1.0) else {
        return true;
    };
    let hash = Sha256::digest(format!("{}\n{}", rule.name, session_id).as_bytes());
    let draw = u64::from_be_bytes(hash[..8].try_into().unwrap()) as f64 / u64::MAX as f64;
    draw < share
}

/// The ID a live score is saved under: the same for the same agent, rule, turn and check,
/// so a turn scored twice (after a restart, say) is saved once.
pub fn evaluation_id(
    agent: &str,
    rule: &str,
    session_id: &str,
    turn_id: &str,
    criterion: &str,
) -> String {
    let mut text = String::new();
    crate::run_record::canonical(
        &json!(["live", agent, rule, session_id, turn_id, criterion]),
        &mut text,
    );
    let hash: String = Sha256::digest(text.as_bytes())
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("live-{hash}")
}

/// The scores of one verdict, to save: one per check. `pass` and `fail` are a yes or no,
/// `insufficient_evidence` is skipped, `error` is an error. A judge's score names the judge
/// model and the tokens it used. The check's reason is kept as the explanation, in the local
/// store only: it can quote the conversation, so an outside tool gets it only when the
/// developer asks (`includeExplanation` on a sink, `includeReasons` on a scores file), and
/// deleting the session deletes it.
pub fn evaluations_of(agent: &str, rule: &str, verdict: &Verdict) -> Vec<Saved> {
    verdict
        .results
        .iter()
        .filter(|r| crate::label(&r.criterion))
        .map(|result| {
            let (status, score) = match result.outcome {
                ScoreOutcome::Pass => (Status::Completed, Some(Score::Boolean(true))),
                ScoreOutcome::Fail => (Status::Completed, Some(Score::Boolean(false))),
                ScoreOutcome::InsufficientEvidence => (Status::Skipped, None),
                ScoreOutcome::Error => (Status::Error, None),
            };
            let explanation = explanation(result.outcome, &result.reason);
            let made = made_by(result);
            Saved {
                id: evaluation_id(
                    agent,
                    rule,
                    &verdict.session_id,
                    &verdict.turn_id,
                    &result.criterion,
                ),
                name: result.criterion.clone(),
                evaluator: crate::judge::evaluator(
                    &result.criterion,
                    made.as_ref(),
                    result.kind.as_deref(),
                    result.version.as_deref(),
                ),
                status,
                score,
                created_ms: verdict.created_ms,
                explanation,
                dataset_case: None,
                experiment: None,
                supersedes: None,
            }
        })
        .collect()
}

/// The explanation a saved score keeps: the check's own reason, or a plain sentence when it
/// gave none.
pub fn explanation(outcome: ScoreOutcome, reason: &str) -> Option<String> {
    let reason = openworker_telemetry::redact(&clean(reason.trim(), 2000));
    Some(if !reason.is_empty() {
        reason
    } else {
        match outcome {
            ScoreOutcome::Pass => "The check passed.",
            ScoreOutcome::Fail => "The check did not pass.",
            ScoreOutcome::InsufficientEvidence => {
                "The run record did not hold what the check needs."
            }
            ScoreOutcome::Error => "The check could not be made.",
        }
        .to_owned()
    })
}

/// What a judge's result says about the judge, or `None` for a check made by code.
pub fn made_by(result: &crate::scorers::ScoreResult) -> Option<crate::judge::Made> {
    if result.scored_by != ScoredBy::Model {
        return None;
    }
    serde_json::from_value(result.settings.as_ref()?.get("judge")?.clone()).ok()
}

#[cfg(test)]
#[path = "watch_tests.rs"]
mod tests;
