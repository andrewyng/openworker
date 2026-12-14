//! Looking back at past turns: save one as a dataset case, score many with new checks, and
//! delete a session's journal.

use crate::recording::{Observability, RunFilter};
use crate::scoring::Scorer;
use crate::TraceQuery;
use openworker_observability::scorers::Verdict;
use serde_json::{json, Value};
use std::path::Path;

fn refused_in_words(answer: Value) -> crate::Result<Value> {
    match answer["invalid"].as_str() {
        Some(message) => Err(crate::Error::InvalidInput(message.to_owned())),
        None => Ok(answer),
    }
}

/// How a saved case is written. Every field is optional.
#[derive(Clone, Default)]
pub struct CaseOptions {
    /// The case's ID in the file. Default `turn-` and 12 characters of the turn's fingerprint.
    pub id: Option<String>,
    /// The case's checks. Default `finished`. Checks written as code have no form in a file.
    pub checks: Vec<Scorer>,
    pub tags: Vec<String>,
    /// A reference answer, for a check of your own or a judge.
    pub expected: Option<String>,
    /// Save the turn's request alone. By default a turn later in a conversation is saved
    /// with the user's messages before it (`messages`), so a replay gives the agent what
    /// the user said earlier; the case's checks then score the whole conversation.
    pub only_this_turn: bool,
}

/// One turn scored by [`Observability::score_turns`].
#[derive(Debug)]
pub struct TurnScore {
    pub session_id: String,
    pub turn_id: String,
    /// The verdict, or why the turn could not be scored.
    pub verdict: Result<Verdict, String>,
}

/// The most turns one `score_turns` call scores.
pub const MAX_SCORED_TURNS: usize = 1_000;

/// Which past turns [`Observability::check_past`] checks, and what it does with the scores.
#[derive(Clone, Debug, Default)]
pub struct PastOptions {
    /// Narrows the turns, on top of the rule's own `when` and `sample`. Its `agent` is
    /// the rule's agent.
    pub filter: RunFilter,
    /// The most turns checked, newest first: 1 to 1000. Default 100.
    pub limit: Option<usize>,
    /// Check only this share of the sessions found, more than 0 to 1: a draw seeded by the
    /// rule's name and each session's ID, so the same call checks the same sessions, and
    /// a conversation is checked whole or not at all. The rule's own live `sample` is not
    /// used here: looking back, you say how much to check.
    pub sample: Option<f64>,
    /// Save the scores, as the rule's live scores are saved: under the same IDs, so a turn
    /// already scored live is not saved twice.
    pub save: bool,
}

/// How one check did over the turns [`Observability::check_past`] checked.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PastCheck {
    pub name: String,
    pub passed: usize,
    pub failed: usize,
    pub undecided: usize,
    pub errored: usize,
}

/// One check that did not pass on one past turn.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PastFailure {
    pub session_id: String,
    pub turn_id: String,
    pub check: String,
    pub outcome: openworker_observability::scorers::ScoreOutcome,
    pub reason: String,
    /// The start of the user's message, as far as checks may read it, to tell turns apart.
    pub asked: Option<String>,
}

/// What [`Observability::check_past`] found.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PastReport {
    pub rule: String,
    /// Turns checked, and how their verdicts came out (`errored`: a check could not
    /// decide because something failed, such as the judge model).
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
    /// True when every turn that matched was checked; false when `limit` stopped it.
    pub complete: bool,
    pub checks: Vec<PastCheck>,
    /// Checks that did not pass, newest turn first; at most 200.
    pub failures: Vec<PastFailure>,
    /// Turns that could not be checked, and why; at most 50.
    pub errors: Vec<(String, String, String)>,
    /// With `save`: scores saved now, already saved the same, and already saved with
    /// another result (kept as they were).
    pub saved: usize,
    pub already_saved: usize,
    pub saved_differently: usize,
}

const MAX_PAST_FAILURES: usize = 200;
const MAX_PAST_ERRORS: usize = 50;

impl Observability {
    /// Checks past turns with a live rule's turn checks, as if they had just ended: the
    /// turns of `agent` that the rule's `when` and `sample` cover, narrowed by `options`,
    /// newest first. Gives a report; with `save`, saves the scores as live checks would.
    ///
    /// Each judge check is a model call per turn. Conversation checks are not made here:
    /// [`Observability::score_conversation`] makes them on one conversation.
    pub async fn check_past(
        &self,
        agent: &str,
        rule: &crate::evaluate::EvalRule,
        options: &PastOptions,
    ) -> crate::Result<PastReport> {
        let wrong = |m: &str| Err(crate::Error::InvalidInput(m.into()));
        let checks = rule.turn_checks();
        if checks.is_empty() {
            return wrong("the rule has no turn checks to make on past turns");
        }
        if checks.iter().any(Scorer::is_file_check) {
            return wrong("a file check needs folder listings from before the turn, which a past turn does not have");
        }
        let limit = options.limit.unwrap_or(100);
        if !(1..=MAX_SCORED_TURNS).contains(&limit) {
            return wrong("`limit` is 1 to 1000 turns");
        }
        let mut filter = options.filter.clone();
        match &filter.agent {
            Some(other) if other != agent => {
                return wrong("the filter names another agent than the rule's")
            }
            _ => filter.agent = Some(agent.to_owned()),
        }
        let (labels, tool) = rule.when();
        for (k, v) in labels {
            match filter.labels.get(k) {
                Some(given) if given != v => {
                    return wrong("the filter asks for a label the rule's `when` does not")
                }
                _ => {
                    filter.labels.insert(k.clone(), v.clone());
                }
            }
        }
        if let Some(tool) = tool {
            if filter.tool_called.as_deref().is_some_and(|t| t != tool) {
                return wrong("the filter asks for another tool than the rule's `when`");
            }
            // A live rule's `when` counts a call however it went.
            filter.tool_called = Some(tool.to_owned());
            filter.tool_outcome.get_or_insert_with(|| "attempted".into());
        }
        if let Some(share) = options.sample {
            filter.sample = Some(crate::recording::RunSample {
                rule: rule.name().to_owned(),
                share,
            });
        }
        filter.preview = true;
        let mut report = PastReport {
            rule: rule.name().to_owned(),
            complete: true,
            ..PastReport::default()
        };
        let mut turns = vec![];
        let mut before = None;
        loop {
            let page = self.runs(&filter, before, 500).await?;
            report.turns_read += page.turns_read;
            report.not_sampled += page.not_sampled;
            for run in page.runs.iter().filter(|r| r.status != "running") {
                if turns.len() == limit {
                    report.complete = false;
                    break;
                }
                turns.push((
                    TraceQuery::turn(&run.session_id, &run.turn_id),
                    run.preview.as_ref().and_then(|p| p.input.clone()),
                ));
            }
            match page.next_before {
                Some(next) if report.complete => before = Some(next),
                _ => break,
            }
        }
        for (turn, asked) in turns {
            let verdict = match self.run_record(turn.clone()).await {
                Ok(record) => self.run_scorers(&record, None, checks, None).await,
                Err(e) => Err(e),
            };
            let verdict = match verdict {
                Ok(v) => v,
                Err(e) => {
                    report.not_checked += 1;
                    if report.errors.len() < MAX_PAST_ERRORS {
                        report.errors.push((turn.session_id, turn.turn_id, e.to_string()));
                    }
                    continue;
                }
            };
            report.tally(&verdict, asked);
            if options.save {
                let answer = self
                    .client
                    .request(
                        "observability/rule-save",
                        json!({"agent":agent,"rule":rule.name(),"verdict":verdict}),
                    )
                    .await?;
                let answer = refused_in_words(answer)?;
                let n = |k: &str| answer[k].as_u64().unwrap_or(0) as usize;
                report.saved += n("saved");
                report.already_saved += n("already_saved");
                report.saved_differently += n("saved_differently") + n("not_saved");
            }
        }
        Ok(report)
    }

    /// Deletes one session's journal: its messages, replies, tool results and attachments.
    /// Returns how many journal entries went. A session that is running, in an agent team
    /// or under compliance capture is kept, and the error says why. Not undone.
    pub async fn delete_session(&self, session_id: &str) -> crate::Result<u64> {
        let answer = self
            .client
            .request(
                "observability/journal-delete",
                json!({"session_id":session_id}),
            )
            .await?;
        Ok(refused_in_words(answer)?["entries"].as_u64().unwrap_or(0))
    }

    /// Adds an ended turn to a dataset file as a case: its request as `input`, the checks,
    /// and `source` naming the turn. Creates the file when there is none. Returns the case's
    /// ID. The starting folder is not saved: add `workspace` to the line yourself when the
    /// turn depended on files.
    pub async fn save_case(
        &self,
        turn: &TraceQuery,
        file: &Path,
        options: CaseOptions,
    ) -> crate::Result<String> {
        let checks = options
            .checks
            .iter()
            .map(Scorer::dataset_value)
            .collect::<crate::Result<Vec<_>>>()?;
        let mut wire =
            json!({"session_id":turn.session_id,"turn_id":turn.turn_id,"tags":options.tags});
        if !checks.is_empty() {
            wire["checks"] = json!(checks);
        }
        if let Some(id) = &options.id {
            wire["id"] = id.clone().into();
        }
        if let Some(expected) = &options.expected {
            wire["expected"] = expected.clone().into();
        }
        if options.only_this_turn {
            wire["only_this_turn"] = true.into();
        }
        let answer = refused_in_words(
            self.client
                .request("observability/case-from-turn", wire)
                .await?,
        )?;
        let line = answer["line"]
            .as_str()
            .ok_or_else(|| crate::Error::Remote("Malformed case answer".into()))?;
        let id = serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|v| v["id"].as_str().map(str::to_owned))
            .ok_or_else(|| crate::Error::Remote("Malformed case answer".into()))?;
        append_case(file, &id, line)?;
        Ok(id)
    }

    /// Scores past turns with these checks, one after another, and returns a verdict for
    /// each. Nothing is saved. Turns come from a list or a filter (newest first, at most
    /// `limit`, up to 1,000). File checks need folder listings from before a turn, which a
    /// past turn does not have, so they are refused.
    pub async fn score_turns(
        &self,
        turns: Turns<'_>,
        scorers: &[Scorer],
    ) -> crate::Result<Vec<TurnScore>> {
        if scorers.is_empty() {
            return Err(crate::Error::InvalidInput("Give at least one check".into()));
        }
        for scorer in scorers {
            if scorer.is_file_check() {
                return Err(crate::Error::InvalidInput(
                    "a file check needs folder listings from before the turn, which a past turn does not have".into(),
                ));
            }
        }
        let list: Vec<TraceQuery> = match turns {
            Turns::List(list) => list.to_vec(),
            Turns::Filter(filter, limit) => {
                let mut found = vec![];
                let mut before = None;
                while found.len() < limit.min(MAX_SCORED_TURNS) {
                    let page = self.runs(filter, before, 500).await?;
                    found.extend(
                        page.runs
                            .iter()
                            .filter(|r| r.status != "running")
                            .map(|r| TraceQuery::turn(&r.session_id, &r.turn_id)),
                    );
                    match page.next_before {
                        Some(next) => before = Some(next),
                        None => break,
                    }
                }
                found.truncate(limit.min(MAX_SCORED_TURNS));
                found
            }
        };
        if list.len() > MAX_SCORED_TURNS {
            return Err(crate::Error::InvalidInput(format!(
                "At most {MAX_SCORED_TURNS} turns at once"
            )));
        }
        let mut out = Vec::with_capacity(list.len());
        for turn in list {
            let verdict = match self.run_record(turn.clone()).await {
                Ok(record) => self
                    .run_scorers(&record, None, scorers, None)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            };
            out.push(TurnScore {
                session_id: turn.session_id,
                turn_id: turn.turn_id,
                verdict,
            });
        }
        Ok(out)
    }
}

impl Observability {
    /// Scores a stretch of a session's ended turns as one conversation (default: all of
    /// them, at most 200; `from` and `to` are turn IDs), with ready-made checks and judges
    /// as conversation checks run them. Nothing is saved. Returns the verdict and the turns.
    pub async fn score_conversation(
        &self,
        session_id: &str,
        scorers: &[Scorer],
        from: Option<&str>,
        to: Option<&str>,
    ) -> crate::Result<(Verdict, Vec<String>)> {
        if scorers.is_empty() {
            return Err(crate::Error::InvalidInput("Give at least one check".into()));
        }
        let mut items = Vec::with_capacity(scorers.len());
        for scorer in scorers {
            match scorer.live_item()? {
                Some(item) => items.push(item),
                None => {
                    return Err(crate::Error::InvalidInput(
                        "a check written as code cannot be run on a conversation; use ready-made checks and judges".into(),
                    ))
                }
            }
        }
        let mut wire = json!({"session_id": session_id, "items": items});
        if let Some(from) = from {
            wire["from_turn_id"] = from.into();
        }
        if let Some(to) = to {
            wire["to_turn_id"] = to.into();
        }
        let answer = refused_in_words(
            self.client
                .request("observability/score-conversation", wire)
                .await?,
        )?;
        let verdict = serde_json::from_value(answer["verdict"].clone())
            .map_err(|e| crate::Error::Remote(format!("Malformed verdict: {e}")))?;
        let turns = serde_json::from_value(answer["turns"].clone()).unwrap_or_default();
        Ok((verdict, turns))
    }

    /// How a session is cut into conversations: by the app's ends, idle time (default 30
    /// minutes) and a turn cap (default 50). The last one has no `ended_by` while it goes on.
    pub async fn conversations(
        &self,
        session_id: &str,
        idle_minutes: Option<u32>,
        max_turns: Option<u32>,
    ) -> crate::Result<Vec<openworker_observability::conversation::Stretch>> {
        let mut wire = json!({"session_id": session_id});
        if let Some(idle) = idle_minutes {
            wire["idle_minutes"] = idle.into();
        }
        if let Some(max) = max_turns {
            wire["max_turns"] = max.into();
        }
        let answer = refused_in_words(
            self.client
                .request("observability/conversations", wire)
                .await?,
        )?;
        serde_json::from_value(answer["conversations"].clone())
            .map_err(|e| crate::Error::Remote(format!("Malformed conversations: {e}")))
    }
}

impl Observability {
    /// Adds labels to a past turn (a name given again gets the new value) and returns all
    /// its labels. Rules that already scored the turn are not run again.
    pub async fn label_turn(
        &self,
        turn: &TraceQuery,
        labels: impl IntoIterator<Item = (impl Into<String>, impl Into<String>)>,
    ) -> crate::Result<std::collections::BTreeMap<String, String>> {
        let labels: std::collections::BTreeMap<String, String> = labels
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let answer = refused_in_words(
            self.client
                .request(
                    "observability/label-turn",
                    json!({"session_id": turn.session_id, "turn_id": turn.turn_id, "labels": labels}),
                )
                .await?,
        )?;
        Ok(serde_json::from_value(answer["labels"].clone()).unwrap_or_default())
    }
    /// The labels a turn carries.
    pub async fn turn_labels(
        &self,
        turn: &TraceQuery,
    ) -> crate::Result<std::collections::BTreeMap<String, String>> {
        let answer = refused_in_words(
            self.client
                .request(
                    "observability/label-turn",
                    json!({"session_id": turn.session_id, "turn_id": turn.turn_id}),
                )
                .await?,
        )?;
        Ok(serde_json::from_value(answer["labels"].clone()).unwrap_or_default())
    }
}

/// Which turns [`Observability::score_turns`] scores.
pub enum Turns<'a> {
    List(&'a [TraceQuery]),
    /// Ended turns the filter finds, newest first, at most this many.
    Filter(&'a RunFilter, usize),
}

/// Appends one case line to a dataset file, refusing an ID the file already has.
fn append_case(file: &Path, id: &str, line: &str) -> crate::Result<()> {
    use std::io::Write;
    let io = |e: std::io::Error| crate::Error::InvalidInput(format!("{}: {e}", file.display()));
    let existing = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(io(e)),
    };
    for (n, text) in existing.lines().enumerate() {
        if text.trim().is_empty() {
            continue;
        }
        let Ok(case) = serde_json::from_str::<Value>(text) else {
            return Err(crate::Error::InvalidInput(format!(
                "{}: line {} is not a case, so the file was left as it is",
                file.display(),
                n + 1
            )));
        };
        if case["id"] == id {
            return Err(crate::Error::InvalidInput(format!(
                "{} already has a case `{id}`; give another `id`",
                file.display()
            )));
        }
    }
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(io)?;
    let start = if existing.is_empty() || existing.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    out.write_all(format!("{start}{line}\n").as_bytes())
        .map_err(io)
}

impl PastReport {
    /// The report in words, to print.
    pub fn text(&self) -> String {
        use std::fmt::Write;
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
                let asked = f.asked.as_deref().map(|a| format!(" \"{a}\"")).unwrap_or_default();
                let _ = writeln!(
                    out,
                    "  {} ({:?}) session {} turn {}{asked}: {}",
                    f.check, f.outcome, f.session_id, f.turn_id, f.reason
                );
            }
        }
        for (session, turn, why) in &self.errors {
            let _ = writeln!(out, "  could not check session {session} turn {turn}: {why}");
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

    /// Counts one turn's verdict.
    fn tally(&mut self, verdict: &Verdict, asked: Option<String>) {
        use openworker_observability::scorers::ScoreOutcome::*;
        self.turns += 1;
        match verdict.outcome {
            Pass => self.passed += 1,
            Fail => self.failed += 1,
            InsufficientEvidence => self.undecided += 1,
            Error => self.errored += 1,
        }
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
            match result.outcome {
                Pass => check.passed += 1,
                Fail => check.failed += 1,
                InsufficientEvidence => check.undecided += 1,
                Error => check.errored += 1,
            }
            if result.outcome != Pass && self.failures.len() < MAX_PAST_FAILURES {
                self.failures.push(PastFailure {
                    session_id: verdict.session_id.clone(),
                    turn_id: verdict.turn_id.clone(),
                    check: result.criterion.clone(),
                    outcome: result.outcome,
                    reason: result.reason.clone(),
                    asked: asked.clone(),
                });
            }
        }
    }
}
