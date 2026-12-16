//! Judge checks in a scoring call. The rules (the prompt, how an answer is read, the
//! fingerprint of a rule, the daily limit) are in `openworker_observability::judge`. Here the
//! host picks the model, calls it, keeps count of what judging spent, and turns each judge
//! into a result the verdict counts like any other.
//!
//! What leaves the machine: the judge's instructions, the rule, and the run's evidence as the
//! record holds it under the app's evidence switches (the user's message, the replies, and
//! tool calls when asked), sent to the judge model's provider.
use super::Host;
use anyhow::{Context, Result};
use openworker_observability::{
    judge::{self, Budget, Judge, Made, Spent},
    run_record::RunRecord,
    scorers::{Given, Item, ScoreOutcome},
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// What judging spent, and how judge checks went since the harness started.
#[derive(Default)]
pub(super) struct Judging {
    /// Today's count, as last read from or written to the state folder.
    spent: Option<Spent>,
    counts: Counts,
}
/// For `observability/health`: since the harness started.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Counts {
    /// Judge checks answered from a model's verdict.
    pub judged: u64,
    /// Model calls made, retries included.
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Judge checks answered `error`: the model failed, timed out, or answered in a way that
    /// could not be read, twice.
    pub errored: u64,
    /// Judge checks not asked because today's limit was used up.
    pub over_budget: u64,
    /// Judge checks that could not be asked: no message text, or a run too long for one call.
    pub unjudgeable: u64,
}

/// A judge call that failed or was not understood is made once more; then it is an error.
const ATTEMPTS: u32 = 2;
/// The day number, UTC.
fn today() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() / 86_400)
}

impl Host {
    fn spent_path(&self) -> PathBuf {
        self.config.state_dir.join("evals-judge-spent.json")
    }
    /// Takes one call from today's limit, or says why none is left. Checking and counting
    /// are one step, so judges scored at the same time cannot together go past the limit.
    fn take_call(&self, budget: &Budget) -> Result<(), String> {
        let mut judging = self.judging.lock().unwrap();
        let mut spent = self.spent_now(&mut judging);
        if let Some(stop) = spent.stop(budget) {
            return Err(stop);
        }
        spent.calls += 1;
        self.keep_spent(&mut judging, spent);
        judging.counts.calls += 1;
        Ok(())
    }
    /// Adds the tokens a call used to today's count.
    fn add_tokens(&self, tokens: u64) {
        let mut judging = self.judging.lock().unwrap();
        let mut spent = self.spent_now(&mut judging);
        spent.tokens += tokens;
        self.keep_spent(&mut judging, spent);
    }
    /// Today's spending, read from the state folder the first time. A file that cannot be
    /// read counts as nothing spent, and is written anew.
    fn spent_now(&self, judging: &mut Judging) -> Spent {
        judging
            .spent
            .get_or_insert_with(|| {
                std::fs::read(self.spent_path())
                    .ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .unwrap_or_default()
            })
            .on(today())
    }
    fn keep_spent(&self, judging: &mut Judging, spent: Spent) {
        // Written beside, then moved, so a crash never leaves half a file.
        let path = self.spent_path();
        let beside = path.with_extension("json.new");
        if std::fs::write(&beside, serde_json::to_vec(&spent).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&beside, &path);
        }
        judging.spent = Some(spent);
    }
    pub(super) fn judge_counts(&self) -> Counts {
        self.judging.lock().unwrap().counts.clone()
    }

    /// Answers every judge entry of a scoring call, in order, and gives back the entries with
    /// each judge replaced by its result. An entry that is not a judge is kept as it is.
    pub(super) async fn answer_judges(
        &self,
        record: &RunRecord,
        items: Vec<Item>,
    ) -> Result<Vec<Item>, String> {
        if items.iter().all(|i| i.judge.is_none()) {
            return Ok(items);
        }
        let settings = self
            .config
            .evals
            .as_ref()
            .and_then(|e| e.judge.clone())
            .unwrap_or_default();
        let budget = Budget {
            calls_per_day: settings.calls_per_day,
            tokens_per_day: settings.tokens_per_day,
        };
        let max_input = settings
            .max_input_bytes
            .unwrap_or(judge::DEFAULT_MAX_INPUT_BYTES);
        let max_output = settings
            .max_output_tokens
            .unwrap_or(judge::DEFAULT_MAX_OUTPUT_TOKENS);
        let runtime = self
            .runtime_for_record(record)
            .map_err(|e| format!("no agent runtime can call the judge model: {e}"))?;
        let mut answered = Vec::with_capacity(items.len());
        for item in items {
            let Some(written) = item.judge.clone() else {
                answered.push(item);
                continue;
            };
            if item.check.is_some()
                || item.file_check.is_some()
                || item.result.is_some()
                || item.custom.is_some()
            {
                return Err("an entry is one check: a judge cannot share it with another".into());
            }
            judge::validate(&written).map_err(|e| e.0)?;
            let model = match written.model.clone().or_else(|| {
                settings.model.clone().map(|m| judge::Model {
                    connection: m.connection,
                    model: m.model,
                })
            }) {
                Some(model) => model,
                None => {
                    return Err(
                        "a judge check needs a model: name one in the check (`model`), or give the harness a judge model (evals.judge.model)".into(),
                    )
                }
            };
            let name = item.name.clone().unwrap_or_else(|| "judge".into());
            let given = self
                .judge_one(
                    &runtime, record, &name, &written, &model, &budget, max_input, max_output,
                )
                .await;
            answered.push(Item {
                result: Some(given),
                optional: item.optional,
                ..Item::default()
            });
        }
        Ok(answered)
    }

    #[allow(clippy::too_many_arguments)]
    async fn judge_one(
        &self,
        runtime: &openworker_runtime::runtime::Runtime,
        record: &RunRecord,
        name: &str,
        written: &Judge,
        model: &judge::Model,
        budget: &Budget,
        max_input: usize,
        max_output: usize,
    ) -> Given {
        let mut made = Made {
            model: model.label(),
            rule_digest: judge::rule_digest(written),
            version: judge::VERSION.into(),
            ..Made::default()
        };
        let prompt = match judge::prompt(record, written, max_input) {
            Ok(prompt) => prompt,
            Err(judge::Unjudgeable(reason)) => {
                self.judging.lock().unwrap().counts.unjudgeable += 1;
                return judge::result(
                    name,
                    written,
                    ScoreOutcome::InsufficientEvidence,
                    reason,
                    None,
                    vec![],
                    &made,
                );
            }
        };
        match self
            .ask_judge_trials(
                runtime, &prompt, written, model, budget, max_output, &mut made,
            )
            .await
        {
            Ok(reading) => judge::result(
                name,
                written,
                reading.outcome,
                reading.reason,
                reading.grade,
                prompt.needs.clone(),
                &made,
            ),
            Err(reason) => judge::result(
                name,
                written,
                ScoreOutcome::Error,
                reason,
                None,
                vec![],
                &made,
            ),
        }
    }

    /// Asks the judge model as many times as the judge's `trials` says and keeps the
    /// majority; `made` gains the agreement when it asked more than once.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn ask_judge_trials(
        &self,
        runtime: &openworker_runtime::runtime::Runtime,
        prompt: &judge::Prompt,
        written: &Judge,
        model: &judge::Model,
        budget: &Budget,
        max_output: usize,
        made: &mut Made,
    ) -> Result<judge::Reading, String> {
        let trials = written.trials.unwrap_or(1).clamp(1, judge::MAX_TRIALS);
        if trials == 1 {
            return self
                .ask_judge(runtime, prompt, written, model, budget, max_output, made)
                .await;
        }
        let mut answers = Vec::with_capacity(trials as usize);
        for _ in 0..trials {
            answers.push(
                self.ask_judge(runtime, prompt, written, model, budget, max_output, made)
                    .await,
            );
        }
        let (reading, agreement) = judge::majority(answers);
        made.agreement = Some(agreement);
        reading
    }

    /// Asks the judge model once (once more when the call fails or its answer cannot be
    /// read), within the daily limits. `made` gains the calls and tokens. An error is why
    /// there is no answer.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn ask_judge(
        &self,
        runtime: &openworker_runtime::runtime::Runtime,
        prompt: &judge::Prompt,
        written: &Judge,
        model: &judge::Model,
        budget: &Budget,
        max_output: usize,
        made: &mut Made,
    ) -> Result<judge::Reading, String> {
        let called = match runtime.connection_model(&openworker_runtime::connections::Choice::new(
            &model.connection,
            &model.model,
        )) {
            Ok(called) => called,
            Err(error) => {
                self.judging.lock().unwrap().counts.errored += 1;
                return Err(format!(
                    "The judge model {} cannot be used: {error}",
                    model.label()
                ));
            }
        };
        let mut last_problem = String::new();
        let mut calls = 0;
        for _ in 0..ATTEMPTS {
            if let Err(stop) = self.take_call(budget) {
                let mut judging = self.judging.lock().unwrap();
                if calls == 0 {
                    judging.counts.over_budget += 1;
                } else {
                    judging.counts.errored += 1;
                }
                return Err(stop);
            }
            calls += 1;
            made.calls += 1;
            let answer = called
                .judge_text(
                    &prompt.instructions,
                    &prompt.input,
                    max_output,
                    Some(prompt.format.clone()),
                )
                .await;
            let (text, usage) = match answer {
                Ok(answer) => answer,
                Err(error) => {
                    last_problem = format!(
                        "The judge model could not be reached or failed: {}",
                        openworker_telemetry::redact(&error.to_string())
                    );
                    continue;
                }
            };
            let (input, output) = usage.as_ref().map_or((None, None), |u| {
                (Some(u.input_tokens), Some(u.output_tokens))
            });
            made.input_tokens = add(made.input_tokens, input);
            made.output_tokens = add(made.output_tokens, output);
            self.add_tokens(input.unwrap_or(0) + output.unwrap_or(0));
            {
                let mut judging = self.judging.lock().unwrap();
                judging.counts.input_tokens += input.unwrap_or(0);
                judging.counts.output_tokens += output.unwrap_or(0);
            }
            match judge::read(&text, written) {
                Ok(reading) => {
                    self.judging.lock().unwrap().counts.judged += 1;
                    return Ok(reading);
                }
                Err(problem) => last_problem = problem,
            }
        }
        self.judging.lock().unwrap().counts.errored += 1;
        Err(format!("{last_problem} (asked {calls} times)"))
    }

    /// A judge that could not read what it was given, counted.
    pub(super) fn judge_unjudgeable(&self) {
        self.judging.lock().unwrap().counts.unjudgeable += 1;
    }

    /// What judging needs from the harness's settings: the model calls go through an agent
    /// runtime, within the daily limits and the size limits.
    pub(super) fn judge_setup(&self, record: &RunRecord) -> Result<Setup, String> {
        let settings = self
            .config
            .evals
            .as_ref()
            .and_then(|e| e.judge.clone())
            .unwrap_or_default();
        let runtime = self
            .runtime_for_record(record)
            .map_err(|e| format!("no agent runtime can call the judge model: {e}"))?;
        Ok(Setup {
            runtime,
            budget: Budget {
                calls_per_day: settings.calls_per_day,
                tokens_per_day: settings.tokens_per_day,
            },
            max_input: settings
                .max_input_bytes
                .unwrap_or(judge::DEFAULT_MAX_INPUT_BYTES),
            max_output: settings
                .max_output_tokens
                .unwrap_or(judge::DEFAULT_MAX_OUTPUT_TOKENS),
            model: settings.model.map(|m| judge::Model {
                connection: m.connection,
                model: m.model,
            }),
        })
    }

    /// The runtime of the agent that ran the turn, or any runtime: a judge model is a
    /// connection, which every runtime of this harness shares.
    fn runtime_for_record(
        &self,
        record: &RunRecord,
    ) -> Result<std::sync::Arc<openworker_runtime::runtime::Runtime>> {
        if let Some(agent) = record.config.as_ref().map(|c| c.agent.as_str()) {
            if let Ok(runtime) = self.runtime(agent) {
                return Ok(runtime);
            }
        }
        self.runtimes()
            .into_iter()
            .next()
            .context("the harness has no agents")
    }
}

/// What judging needs from the harness: see [`Host::judge_setup`].
pub(super) struct Setup {
    pub runtime: std::sync::Arc<openworker_runtime::runtime::Runtime>,
    pub budget: Budget,
    pub max_input: usize,
    pub max_output: usize,
    /// The harness's judge model, for checks that name none.
    pub model: Option<judge::Model>,
}

fn add(current: Option<u64>, more: Option<u64>) -> Option<u64> {
    match (current, more) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0) + b.unwrap_or(0)),
    }
}
