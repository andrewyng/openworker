//! The report of a rule checked over past turns: how many passed and failed, per check, the
//! failures with their reason and the start of the user's message, and the report in words.
//! Both SDKs build it here, from the verdicts they made, so it reads the same in each.

use crate::scorers::{ScoreOutcome, Verdict};
use serde::{Deserialize, Serialize};
use std::fmt::Write;

/// The most failures a report lists, and the most turns it says could not be checked.
pub const MAX_FAILURES: usize = 200;
pub const MAX_ERRORS: usize = 50;
/// The most characters of a failure's reason the report keeps, so a report stays small
/// enough to send whole whatever the checks said.
pub const MAX_REASON: usize = 500;

fn clipped(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}...", &text[..at]),
        None => text.to_owned(),
    }
}

/// How one check did over the turns checked.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PastCheck {
    pub name: String,
    pub passed: usize,
    pub failed: usize,
    pub undecided: usize,
    pub errored: usize,
}

/// One check that did not pass on one past turn.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PastFailure {
    pub session_id: String,
    pub turn_id: String,
    pub check: String,
    pub outcome: ScoreOutcome,
    pub reason: String,
    /// The start of the user's message, as far as checks may read it, to tell turns apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked: Option<String>,
}

/// A turn that could not be checked, and why.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NotChecked {
    pub session_id: String,
    pub turn_id: String,
    pub why: String,
}

/// What checking past turns with a rule found.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PastReport {
    pub rule: String,
    /// Turns checked, and how their verdicts came out (`errored`: a check could not decide
    /// because something failed, such as the judge model).
    pub turns: usize,
    pub passed: usize,
    pub failed: usize,
    pub undecided: usize,
    pub errored: usize,
    /// Turns that could not be checked at all, such as a turn whose journal was deleted.
    pub not_checked: usize,
    /// Turns the engine looked at, and of them how many `sample` left out.
    pub turns_read: usize,
    pub not_sampled: usize,
    /// True when every turn that matched was checked; false when the limit stopped it.
    pub complete: bool,
    pub checks: Vec<PastCheck>,
    /// Checks that did not pass, newest turn first; at most [`MAX_FAILURES`].
    pub failures: Vec<PastFailure>,
    /// Turns that could not be checked; at most [`MAX_ERRORS`].
    pub errors: Vec<NotChecked>,
    /// With saving: scores saved now, already saved the same, and already saved with
    /// another result (kept as they were) or not saved after such a one.
    pub saved: usize,
    pub already_saved: usize,
    pub saved_differently: usize,
}

impl PastReport {
    pub fn new(rule: &str) -> Self {
        Self {
            rule: rule.to_owned(),
            complete: true,
            ..Self::default()
        }
    }

    /// Counts one turn's verdict. `asked` is the start of the user's message.
    pub fn add(&mut self, verdict: &Verdict, asked: Option<String>) {
        self.turns += 1;
        bump(
            verdict.outcome,
            [
                &mut self.passed,
                &mut self.failed,
                &mut self.undecided,
                &mut self.errored,
            ],
        );
        for result in &verdict.results {
            let at = match self.checks.iter().position(|c| c.name == result.criterion) {
                Some(at) => at,
                None => {
                    self.checks.push(PastCheck {
                        name: result.criterion.clone(),
                        ..PastCheck::default()
                    });
                    self.checks.len() - 1
                }
            };
            let check = &mut self.checks[at];
            bump(
                result.outcome,
                [
                    &mut check.passed,
                    &mut check.failed,
                    &mut check.undecided,
                    &mut check.errored,
                ],
            );
            if result.outcome != ScoreOutcome::Pass && self.failures.len() < MAX_FAILURES {
                self.failures.push(PastFailure {
                    session_id: verdict.session_id.clone(),
                    turn_id: verdict.turn_id.clone(),
                    check: result.criterion.clone(),
                    outcome: result.outcome,
                    reason: clipped(&result.reason, MAX_REASON),
                    asked: asked.clone(),
                });
            }
        }
    }

    /// Counts a turn that could not be checked.
    pub fn not_checked(&mut self, session_id: &str, turn_id: &str, why: &str) {
        self.not_checked += 1;
        if self.errors.len() < MAX_ERRORS {
            self.errors.push(NotChecked {
                session_id: session_id.to_owned(),
                turn_id: turn_id.to_owned(),
                why: clipped(&openworker_telemetry::redact(why), MAX_REASON),
            });
        }
    }

    /// Whether every turn checked passed every check that counts, and none was left out.
    pub fn passed_all(&self) -> bool {
        self.failed + self.undecided + self.errored + self.not_checked == 0
    }

    /// The report in words, to print.
    pub fn text(&self) -> String {
        let mut out = format!(
            "Rule {}: {} turns checked: {} passed, {} failed, {} undecided, {} errored\n",
            self.rule, self.turns, self.passed, self.failed, self.undecided, self.errored
        );
        if self.not_checked > 0 {
            let _ = writeln!(out, "  {} turns could not be checked", self.not_checked);
        }
        if !self.complete {
            out.push_str("  (stopped at the limit: older turns were not checked)\n");
        }
        if self.not_sampled > 0 {
            let _ = writeln!(out, "  {} turns left out by the sample", self.not_sampled);
        }
        // A pass over nothing is worth a second look; say why there was nothing.
        if self.turns + self.not_checked == 0 {
            if self.not_sampled > 0 {
                out.push_str("Nothing was checked: the sample left out every turn found (it picks whole conversations); use a larger sample.\n");
            } else {
                out.push_str("Nothing was checked: no turn matched the rule's `when` and the options (time, labels, tool, text).\n");
            }
        }
        for check in &self.checks {
            let _ = writeln!(
                out,
                "  {}: passed {} of {}",
                check.name,
                check.passed,
                check.passed + check.failed + check.undecided + check.errored
            );
        }
        if !self.failures.is_empty() {
            out.push_str("Did not pass:\n");
            for f in &self.failures {
                let asked = f
                    .asked
                    .as_deref()
                    .map(|a| format!(" \"{a}\""))
                    .unwrap_or_default();
                let _ = writeln!(
                    out,
                    "  {} ({}) session {} turn {}{asked}: {}",
                    f.check,
                    outcome_word(f.outcome),
                    f.session_id,
                    f.turn_id,
                    f.reason
                );
            }
        }
        for e in &self.errors {
            let _ = writeln!(
                out,
                "  could not check session {} turn {}: {}",
                e.session_id, e.turn_id, e.why
            );
        }
        if self.saved + self.already_saved + self.saved_differently > 0 {
            let _ = writeln!(
                out,
                "Saved {} scores ({} were already saved, {} already saved with another result and kept)",
                self.saved, self.already_saved, self.saved_differently
            );
        }
        out
    }
}

fn bump(outcome: ScoreOutcome, [pass, fail, undecided, error]: [&mut usize; 4]) {
    match outcome {
        ScoreOutcome::Pass => *pass += 1,
        ScoreOutcome::Fail => *fail += 1,
        ScoreOutcome::InsufficientEvidence => *undecided += 1,
        ScoreOutcome::Error => *error += 1,
    }
}

fn outcome_word(outcome: ScoreOutcome) -> &'static str {
    match outcome {
        ScoreOutcome::Pass => "pass",
        ScoreOutcome::Fail => "fail",
        ScoreOutcome::InsufficientEvidence => "undecided",
        ScoreOutcome::Error => "error",
    }
}

/// What an SDK sends to have a report made: each turn it checked, with its verdict or why
/// it could not be checked, and what the turn list and saving said.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checked {
    pub rule: String,
    pub turns: Vec<CheckedTurn>,
    #[serde(default)]
    pub turns_read: usize,
    #[serde(default)]
    pub not_sampled: usize,
    #[serde(default = "yes")]
    pub complete: bool,
    #[serde(default)]
    pub saved: usize,
    #[serde(default)]
    pub already_saved: usize,
    #[serde(default)]
    pub saved_differently: usize,
    /// The report so far, as an earlier call answered it: an SDK that checked many turns
    /// sends them in parts, each with the report of the parts before. The counts of the
    /// turn list and of saving are then the totals so far.
    #[serde(default)]
    pub so_far: Option<PastReport>,
}
fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckedTurn {
    pub session_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub asked: Option<String>,
    #[serde(default)]
    pub verdict: Option<Verdict>,
    #[serde(default)]
    pub error: Option<String>,
}

/// The most turns one report covers.
pub const MAX_TURNS: usize = 1_000;

/// Makes the report of what an SDK checked.
pub fn report(checked: Checked) -> Result<PastReport, String> {
    if checked.rule.is_empty() || checked.rule.len() > 64 {
        return Err("A report needs the rule's name".into());
    }
    let mut report = match checked.so_far {
        Some(so_far) if so_far.rule != checked.rule => {
            return Err("The report so far is another rule's".into())
        }
        Some(so_far) => so_far,
        None => PastReport::new(&checked.rule),
    };
    if report.turns + report.not_checked + checked.turns.len() > MAX_TURNS {
        return Err(format!("A report covers at most {MAX_TURNS} turns"));
    }
    for turn in checked.turns {
        match (turn.verdict, turn.error) {
            (Some(verdict), None) => report.add(&verdict, turn.asked),
            (None, Some(why)) => report.not_checked(&turn.session_id, &turn.turn_id, &why),
            _ => return Err("Each turn has a verdict or an error, not both".into()),
        }
    }
    report.turns_read = checked.turns_read;
    report.not_sampled = checked.not_sampled;
    report.complete = checked.complete;
    report.saved = checked.saved;
    report.already_saved = checked.already_saved;
    report.saved_differently = checked.saved_differently;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scorers::ScoreResult;

    fn verdict(turn: &str, results: &[(&str, ScoreOutcome)]) -> Verdict {
        let results: Vec<ScoreResult> = results
            .iter()
            .map(|(name, outcome)| ScoreResult {
                criterion: (*name).into(),
                outcome: *outcome,
                reason: format!("{name} said so"),
                ..serde_json::from_value(serde_json::json!({
                    "criterion": name, "scored_by": "rule", "outcome": "pass", "reason": "",
                    "evidence_ids": []
                }))
                .unwrap()
            })
            .collect();
        let outcome = if results.iter().any(|r| r.outcome == ScoreOutcome::Fail) {
            ScoreOutcome::Fail
        } else {
            ScoreOutcome::Pass
        };
        Verdict {
            schema_version: 1,
            record_digest: "d".into(),
            files_digest: None,
            session_id: "s".into(),
            turn_id: turn.into(),
            created_ms: 1,
            outcome,
            results,
        }
    }

    #[test]
    fn a_report_counts_turns_and_checks_and_lists_what_did_not_pass() {
        use ScoreOutcome::*;
        let report = report(Checked {
            rule: "refunds".into(),
            turns: vec![
                CheckedTurn {
                    session_id: "s".into(),
                    turn_id: "t1".into(),
                    asked: Some("Refund order 42".into()),
                    verdict: Some(verdict("t1", &[("lookup", Pass), ("order_id", Fail)])),
                    error: None,
                },
                CheckedTurn {
                    session_id: "s".into(),
                    turn_id: "t2".into(),
                    asked: None,
                    verdict: Some(verdict("t2", &[("lookup", Pass), ("order_id", Pass)])),
                    error: None,
                },
                CheckedTurn {
                    session_id: "s".into(),
                    turn_id: "t3".into(),
                    asked: None,
                    verdict: None,
                    error: Some("journal gone; key sk-a1B2c3D4a1B2c3D4a1B2c3D4".into()),
                },
            ],
            turns_read: 10,
            not_sampled: 4,
            complete: false,
            saved: 2,
            ..Checked::default()
        })
        .unwrap();
        assert_eq!(
            (
                report.turns,
                report.passed,
                report.failed,
                report.not_checked
            ),
            (2, 1, 1, 1)
        );
        assert_eq!(
            report.checks[1],
            PastCheck {
                name: "order_id".into(),
                passed: 1,
                failed: 1,
                ..PastCheck::default()
            }
        );
        assert_eq!(report.failures.len(), 1);
        assert_eq!(report.failures[0].asked.as_deref(), Some("Refund order 42"));
        assert!(!report.errors[0].why.contains("sk-a1B2c3D4a1B2"));
        assert!(!report.passed_all());
        let text = report.text();
        for said in [
            "Rule refunds: 2 turns checked: 1 passed, 1 failed",
            "1 turns could not be checked",
            "stopped at the limit",
            "4 turns left out by the sample",
            "order_id: passed 1 of 2",
            "order_id (fail) session s turn t1 \"Refund order 42\": order_id said so",
            "Saved 2 scores",
        ] {
            assert!(text.contains(said), "`{said}` missing:\n{text}");
        }
    }

    #[test]
    fn a_report_refuses_what_it_cannot_count() {
        let both = CheckedTurn {
            session_id: "s".into(),
            turn_id: "t".into(),
            asked: None,
            verdict: Some(verdict("t", &[])),
            error: Some("x".into()),
        };
        assert!(report(Checked {
            rule: "r".into(),
            turns: vec![both],
            ..Checked::default()
        })
        .is_err());
        assert!(report(Checked {
            rule: String::new(),
            ..Checked::default()
        })
        .is_err());
    }

    #[test]
    fn a_report_over_nothing_says_why_nothing_was_checked() {
        let empty = report(Checked {
            rule: "r".into(),
            ..Checked::default()
        })
        .unwrap();
        assert!(empty.passed_all());
        assert!(empty.text().contains("no turn matched"), "{}", empty.text());
        let sampled = report(Checked {
            rule: "r".into(),
            turns_read: 45,
            not_sampled: 45,
            ..Checked::default()
        })
        .unwrap();
        let text = sampled.text();
        assert!(text.contains("45 turns left out by the sample"), "{text}");
        assert!(
            text.contains("the sample left out every turn found"),
            "{text}"
        );
        // With something checked, no such line.
        let checked = report(Checked {
            rule: "r".into(),
            turns: vec![CheckedTurn {
                session_id: "s".into(),
                turn_id: "t".into(),
                asked: None,
                verdict: Some(verdict("t", &[("finished", ScoreOutcome::Pass)])),
                error: None,
            }],
            not_sampled: 3,
            ..Checked::default()
        })
        .unwrap();
        assert!(
            !checked.text().contains("Nothing was checked"),
            "{}",
            checked.text()
        );
    }

    #[test]
    fn a_report_made_in_parts_is_the_report_made_at_once_and_reasons_are_clipped() {
        let turn = |id: &str, outcome| CheckedTurn {
            session_id: format!("s-{id}"),
            turn_id: id.into(),
            asked: Some("hello".into()),
            verdict: Some(verdict(id, &[("a", outcome)])),
            error: None,
        };
        let all = || {
            vec![
                turn("1", ScoreOutcome::Pass),
                turn("2", ScoreOutcome::Fail),
                turn("3", ScoreOutcome::Pass),
            ]
        };
        let whole = report(Checked {
            rule: "r".into(),
            turns: all(),
            saved: 3,
            ..Checked::default()
        })
        .unwrap();
        let mut turns = all();
        let last = turns.split_off(2);
        let first = report(Checked {
            rule: "r".into(),
            turns,
            ..Checked::default()
        })
        .unwrap();
        let joined = report(Checked {
            rule: "r".into(),
            turns: last,
            saved: 3,
            so_far: Some(first.clone()),
            ..Checked::default()
        })
        .unwrap();
        assert_eq!(joined, whole);
        assert!(report(Checked {
            rule: "other".into(),
            so_far: Some(first),
            ..Checked::default()
        })
        .is_err());

        let mut long = verdict("4", &[("a", ScoreOutcome::Fail)]);
        long.results[0].reason = "é".repeat(MAX_REASON + 50);
        let mut one = PastReport::new("r");
        one.add(&long, None);
        assert_eq!(one.failures[0].reason.chars().count(), MAX_REASON + 3);
    }
}
