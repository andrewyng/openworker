//! The runner: one call that runs every case of a dataset and reports the results.
//!
//! For every case, and for every trial of it, [`Observability::run_evals`]:
//! 1. makes a new, empty folder and puts the case's starting files in it;
//! 2. hands the folder and the case to your function, which runs your agent there and
//!    says which turn it was;
//! 3. reads that turn's run record and scores it with the case's checks;
//! 4. removes the folder.
//!
//! A trial that cannot be made (the folder cannot be written, your function fails, the
//! record cannot be read) is reported as an error of that trial. The other trials still run.
//!
//! The counting is in `openworker-observability` ([`report`]), the same for every SDK.
//!
//! ```ignore
//! let checks = Checks::new().with("invoices_in_finance", &[], |_record, files, context| {
//!     let folder = context.settings["folder"].as_str().unwrap_or("finance");
//!     // ... look at `files`, answer Answer::pass(..) or Answer::fail(..)
//! });
//! let loaded = dataset::load_with("evals/cases.jsonl", &checks)?;
//! let options = Options { experiment: "baseline".into(), trials: 3, checks, ..Options::default() };
//! let report = harness.observability().run_evals(&loaded, &options, |trial| async move {
//!     let session = agent.new_session(/* workspace: */ &trial.dir).await?;
//!     // Sends the case's input, or each of its messages in order for a conversation.
//!     trial.converse(&session).await
//! }).await?;
//! println!("{}", evals::summary(&report));
//! ```
use crate::{
    dataset::{Case, Loaded},
    scoring::{Answer, Scorer},
    Error, Result,
};
pub use openworker_observability::experiment::{
    comparison_text, could_be_chance, difference_words, evaluation_id, listed, records_line,
    report, results_line, summary, trial_outcome, CaseChange, CaseReport, Change, CheckTally,
    Checked, CheckedReport, Comparison, Difference, Input, Listed, Only, RanWith, Report, Setup,
    SetupCount, Side, Slow, Totals, Trial as TrialResult, TrialReport,
};

/// Compares two reports, an earlier one and a later one: first what was not the same in how
/// they ran (the dataset, the agent, the model, the tools, your labels, the trials), then
/// the cases that got worse or better. [`comparison_text`] gives it as text.
///
/// Fails with `InvalidInput` when a report is of another format version or lists a case
/// twice.
pub fn compare(before: &Report, after: &Report) -> Result<Comparison> {
    openworker_observability::experiment::compare(before, after)
        .map_err(|e| Error::InvalidInput(e.0))
}
pub use openworker_observability::benchmark::{
    text as benchmark_text, AgainstFirst, Benchmark, Price, Row as BenchmarkRow,
};

/// Sets variants' reports of the same cases side by side: pass rate, whether a change could
/// be chance, p50 and p95 time, tokens and, for models given a price, cost per trial.
/// [`benchmark_text`] gives it as a table. Prices are keyed by the model's name as the
/// report shows it (`report.setups`).
///
/// Fails with `InvalidInput` when there are not 2 to 20 variants, a name is used twice, or
/// the reports did not run the same cases of one dataset.
pub fn benchmark(
    variants: &[(&str, &Report)],
    prices: &BTreeMap<String, Price>,
) -> Result<Benchmark> {
    openworker_observability::benchmark::benchmark(openworker_observability::benchmark::Input {
        variants: variants
            .iter()
            .map(
                |(name, report)| openworker_observability::benchmark::Variant {
                    name: (*name).to_owned(),
                    report: (*report).clone(),
                },
            )
            .collect(),
        prices: prices.clone(),
    })
    .map_err(|e| Error::InvalidInput(e.0))
}

/// A variant of a benchmark: its name, and whatever your run function needs to run it (a
/// model, a prompt).
#[derive(Clone, Debug)]
pub struct Variant<V> {
    pub name: String,
    pub setup: V,
}
impl<V> Variant<V> {
    pub fn new(name: impl Into<String>, setup: V) -> Self {
        Self {
            name: name.into(),
            setup,
        }
    }
}
pub use openworker_observability::scorers::ScoreOutcome;
use openworker_observability::{
    file_scorers::{self, Files, SnapshotOptions},
    run_record::{Part, RunRecord},
};
use serde_json::{Map, Value};
use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

type Failure = Box<dyn std::error::Error + Send + Sync>;

/// What a check of your own is given besides the run: the settings written next to its
/// name in the dataset file, and the case it is checking.
#[derive(Clone, Debug)]
pub struct Context {
    pub settings: Map<String, Value>,
    pub case: Case,
}
type Code = dyn Fn(&RunRecord, Option<&Files>, &Context) -> std::result::Result<Answer, Failure>
    + Send
    + Sync;

/// Your own checks, each under the name a dataset file uses for it.
#[derive(Clone, Default)]
pub struct Checks(BTreeMap<String, (Vec<Part>, Arc<Code>)>);
impl Checks {
    pub fn new() -> Self {
        Self::default()
    }
    /// Registers a check written as code under `name`. A case of a dataset can then list
    /// `{"type": "<name>", ...}` among its checks; the other fields written there reach the
    /// code as `context.settings`.
    ///
    /// `needs` names the parts of the record the code reads, as for
    /// [`Scorer::custom`]. A name is written like a case ID and cannot be the name of a
    /// ready-made check; [`crate::dataset::load_with`] refuses one that is not.
    pub fn with<F, E>(mut self, name: impl Into<String>, needs: &[Part], code: F) -> Self
    where
        F: Fn(&RunRecord, Option<&Files>, &Context) -> std::result::Result<Answer, E>
            + Send
            + Sync
            + 'static,
        E: Into<Failure>,
    {
        self.0.insert(
            name.into(),
            (
                needs.to_vec(),
                Arc::new(move |record, files, context| {
                    code(record, files, context).map_err(Into::into)
                }),
            ),
        );
        self
    }
    /// The registered names, for reading a dataset.
    pub fn names(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }
}

impl Scorer {
    /// The checks of one dataset case, ready-made ones and your own, to put in the list for
    /// [`crate::recording::Observability::run_scorers`]. Fails with `InvalidInput` when the
    /// case names a check of your own that is not in `checks`.
    pub fn of_case_with(case: &Case, checks: &Checks) -> Result<Vec<Self>> {
        let mut ready = Self::of_case(case).into_iter();
        let mut list = Vec::with_capacity(case.checks.len());
        for item in &case.checks {
            let Some(custom) = &item.custom else {
                list.extend(ready.next());
                continue;
            };
            let Some((needs, code)) = checks.0.get(&custom.kind) else {
                return Err(Error::InvalidInput(format!(
                    "Case `{}` uses the check `{}`, which is written as code and was not registered. Registered: {}",
                    case.id,
                    custom.kind,
                    if checks.0.is_empty() { "none".to_owned() } else { checks.names().join(", ") }
                )));
            };
            let context = Context {
                settings: custom.settings.clone(),
                case: case.clone(),
            };
            let code = code.clone();
            let mut scorer = Self::custom(
                item.name.clone().unwrap_or_else(|| custom.kind.clone()),
                needs,
                move |record, files| code(record, files, &context),
            );
            if item.optional {
                scorer = scorer.optional();
            }
            list.push(scorer);
        }
        Ok(list)
    }
}

/// One trial, as your function is given it.
#[derive(Clone, Debug)]
pub struct Trial {
    pub case: Case,
    /// A new folder that holds the case's starting files. Run the agent here. The folder is
    /// removed when the trial has been scored.
    pub dir: PathBuf,
    /// Counted from 1.
    pub trial: u32,
}
impl Trial {
    /// Sends the case to the session and answers what the runner needs: its `input`, or
    /// each of its `messages` in order, each once the agent has answered the one before. A
    /// turn that does not complete ends the conversation there; it is scored as far as it
    /// went.
    pub async fn converse(&self, session: &crate::agents::Session) -> Result<Ran> {
        let one = [self.case.input.clone()];
        let messages: &[String] = if self.case.messages.is_empty() {
            &one
        } else {
            &self.case.messages
        };
        let (mut first, mut last) = (None, None);
        for message in messages {
            let result = session.send(message.as_str()).await?.result().await?;
            let turn = result.turn_id.clone().ok_or_else(|| {
                Error::Remote("The engine did not say which turn ran; update the engine".into())
            })?;
            first.get_or_insert_with(|| turn.clone());
            last = Some(turn);
            if !matches!(result.status, crate::agents::RunStatus::Completed) {
                break;
            }
        }
        let last = last.expect("a case has a message");
        Ok(Ran {
            session_id: session.id().to_owned(),
            from_turn_id: (messages.len() > 1).then(|| first.expect("a first turn")),
            turn_id: last,
        })
    }
}
/// What the runner says after every trial, when the options ask for it.
#[derive(Clone, Debug)]
pub struct Progress {
    pub case_id: String,
    pub trial: u32,
    /// From the trial's own checks, or `error`. The report can still count the trial as an
    /// error: when it answered with a turn an earlier trial already used.
    pub outcome: ScoreOutcome,
    /// Why the trial has no results, when it has none.
    pub error: Option<String>,
    /// Trials finished so far, those taken from a results file included, and all of them.
    pub done: usize,
    pub total: usize,
}

/// What your function answers: the turn that was the run.
#[derive(Clone, Debug)]
pub struct Ran {
    pub session_id: String,
    pub turn_id: String,
    /// For a conversation: its first turn; `turn_id` is its last. The turns between them are
    /// scored as one conversation.
    pub from_turn_id: Option<String>,
}

/// Called after every trial with the run's progress.
pub type OnTrial = Arc<dyn Fn(&Progress) + Send + Sync>;

#[derive(Clone)]
pub struct Options {
    /// The experiment's name, written like a case ID. It is part of every result's ID, so
    /// running the same experiment again gives the same IDs.
    pub experiment: String,
    /// How many times every case is run. An agent does not answer the same way each time.
    pub trials: u32,
    /// Your own checks, for the cases that name them.
    pub checks: Checks,
    /// Checks made on every case, after the case's own.
    pub scorers: Vec<Scorer>,
    /// How long one check written as code may take. 30 seconds when `None`.
    pub timeout: Option<Duration>,
    /// How the trial's folder is listed before and after the run, for the file checks.
    pub snapshot: SnapshotOptions,
    /// How long your function may take for one trial. 30 minutes when `None`. A trial that
    /// takes longer is reported as an error, and the next one starts. Your function is
    /// dropped; a turn the engine is still running is not stopped by this.
    pub trial_timeout: Option<Duration>,
    /// Your notes on what is being run, such as the model, the agent's version or the
    /// commit. The report keeps them, so two reports can be told apart.
    pub labels: std::collections::BTreeMap<String, String>,
    /// Run only some of the cases: by ID, by tag, or both (a case must then match both).
    /// An ID or tag that matches no case is refused, so a typo does not run nothing.
    pub only: Option<Only>,
    /// The share of trials, from 0 to 1, that must pass for the report to pass: 0.9 is
    /// 90%. Without it, every case must pass every trial.
    pub pass_mark: Option<f64>,
    /// A file the runner writes each trial to, one line each, as soon as it is scored.
    /// When the file already holds trials of this experiment, from a run that stopped part
    /// way, those trials are not run again; a trial that ended in an error is. A file of
    /// another experiment, another version of the dataset or other picked cases is
    /// refused. Use one file per experiment, and remove it to start again.
    pub results_file: Option<PathBuf>,
    /// Keep each trial's session open. By default the runner closes it once the trial is
    /// scored, so sessions do not pile up over a long run.
    pub keep_sessions: bool,
    /// Called after every trial.
    pub on_trial: Option<OnTrial>,
    /// Save every check result in the engine's recording store, as an evaluation of the
    /// trial's turn, under its `evaluation_id`. Evaluation exporters then send them on.
    /// Needs recording with evaluation storage on; the run is refused before the first
    /// trial when it is off. A score already saved under the same ID that differs stops the
    /// run: an experiment's name stands for one run.
    pub save_scores: bool,
    /// A file the runner writes each trial's run record to, one line each: what the agent
    /// was asked, its steps and tool calls, its replies, as the checks read them and as far
    /// as the evidence settings let the record hold them. A report and a results file name
    /// the trial's session and turn only; this file keeps what happened after the engine's
    /// state is gone (another machine, a CI job, a removed state folder). Lines are added
    /// to the end; when a trial is run again (a stopped run started again), the last line
    /// of a case and trial is the run that was scored. Read a line back with
    /// `serde_json::from_str::<RecordsLine>` to score it again with `run_scorers`.
    pub records_file: Option<PathBuf>,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            experiment: "experiment".into(),
            trials: 1,
            checks: Checks::new(),
            scorers: vec![],
            timeout: None,
            snapshot: SnapshotOptions::default(),
            trial_timeout: None,
            labels: Default::default(),
            only: None,
            pass_mark: None,
            results_file: None,
            keep_sessions: false,
            on_trial: None,
            save_scores: false,
            records_file: None,
        }
    }
}

/// Reads a results file, or nothing when it is not there yet. A last line cut short when
/// an earlier run stopped is cut off the file, so the lines written now start on a line of
/// their own.
fn read_results_file(path: &Path) -> Result<String> {
    let cannot = |e: &dyn std::fmt::Display| {
        Error::InvalidInput(format!(
            "The results file {} cannot be read: {e}",
            path.display()
        ))
    };
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(e) => return Err(cannot(&e)),
    };
    let mut text = String::from_utf8(bytes).map_err(|_| cannot(&"it is not UTF-8 text"))?;
    if !text.is_empty() && !text.ends_with('\n') {
        text.truncate(text.rfind('\n').map_or(0, |n| n + 1));
        std::fs::write(path, &text).map_err(|e| cannot(&e))?;
    }
    Ok(text)
}

/// Where a page of saved experiments ended: the next page starts after it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SavedAt {
    pub saved_ms: u64,
    pub experiment: String,
}
/// Which saved experiments to list.
#[derive(Clone, Debug, Default)]
pub struct ExperimentQuery {
    /// Only experiments saved at or after this time, in milliseconds since 1970.
    pub since_ms: u64,
    /// Go on after the last one of a page: its `next_before`.
    pub before: Option<SavedAt>,
    /// The most experiments in one page, 1 to 100. 25 when 0.
    pub limit: u16,
}
/// A page of saved experiments, newest first.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct ExperimentPage {
    pub experiments: Vec<Listed>,
    /// Set when there are more: pass it as `before` for the next page.
    pub next_before: Option<SavedAt>,
}

/// One line of a records file: a trial's run record and what it belongs to.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct RecordsLine {
    pub experiment: String,
    pub case_id: String,
    pub trial: u32,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    #[serde(default)]
    pub from_turn_id: Option<String>,
    pub record_digest: Option<String>,
    pub record: RunRecord,
}

/// Reads a records file written with `records_file`: one entry per line, in the order
/// written. When a trial was run twice, its last entry is the one that was scored. Fails with
/// `InvalidInput` naming the line that cannot be read.
pub fn read_records_file(path: &Path) -> Result<Vec<RecordsLine>> {
    let text = std::fs::read_to_string(path).map_err(|e| {
        Error::InvalidInput(format!(
            "The records file {} cannot be read: {e}",
            path.display()
        ))
    })?;
    text.lines()
        .enumerate()
        .filter(|(_, line)| !line.trim().is_empty())
        .map(|(n, line)| {
            serde_json::from_str(line).map_err(|e| {
                Error::InvalidInput(format!(
                    "Line {} of the records file {} is not a records line: {e}",
                    n + 1,
                    path.display()
                ))
            })
        })
        .collect()
}

/// The file of one variant of a benchmark: `results.haiku.jsonl` for `results.jsonl`.
fn per_variant(path: &Path, variant: &str) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = match path.extension() {
        Some(ext) => format!("{stem}.{variant}.{}", ext.to_string_lossy()),
        None => format!("{stem}.{variant}"),
    };
    path.with_file_name(name)
}
/// Opens a file the runner adds a line to after every trial.
fn open_lines(path: &Option<PathBuf>, what: &str) -> Result<Option<std::fs::File>> {
    let Some(path) = path else { return Ok(None) };
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map(Some)
        .map_err(|e| {
            Error::InvalidInput(format!(
                "The {what} file {} cannot be written: {e}",
                path.display()
            ))
        })
}

/// How long the app's function may take for one trial, when the options do not say.
const TRIAL_TIMEOUT: Duration = Duration::from_secs(30 * 60);
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
/// A new folder for one trial, under the system's folder for temporary files.
fn new_folder() -> std::io::Result<PathBuf> {
    static MADE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!(
        "openworker-eval-{}-{now:x}-{}",
        std::process::id(),
        MADE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    // Fails when the folder is already there: a trial never starts in someone else's files.
    // Only this user can read it: the system's folder for temporary files is shared.
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir)?;
    Ok(dir)
}
/// Copies the files and folders under `from` into `to`. Symbolic links are not followed
/// and not copied: a starting folder is plain files.
fn copy_folder(from: &Path, to: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            std::fs::create_dir(&target)?;
            copy_folder(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}
/// Makes the folder a trial starts in, with the case's starting files.
fn prepare(
    case: &Case,
    base: &Path,
    source: Option<&Path>,
) -> std::result::Result<PathBuf, String> {
    let dir = new_folder().map_err(|e| format!("The trial's folder could not be made: {e}"))?;
    let filled = (|| -> std::io::Result<()> {
        if let Some(source) = source {
            // Looked at again here, right before the copy: the folder can have changed
            // since the dataset was read.
            if let Some(link) = case
                .workspace
                .as_ref()
                .and_then(|w| w.dir.as_deref())
                .and_then(|dir| crate::dataset::link_in(base, dir))
            {
                return Err(std::io::Error::other(format!(
                    "`{link}` is a link to another place, and a starting folder is plain files and folders"
                )));
            }
            return copy_folder(source, &dir);
        }
        let files = case.workspace.as_ref().and_then(|w| w.files.as_ref());
        for file in files.into_iter().flatten() {
            let path = file
                .path
                .split('/')
                .fold(dir.clone(), |at, part| at.join(part));
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(path, &file.text)?;
        }
        Ok(())
    })();
    match filled {
        Ok(()) => Ok(dir),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(format!(
                "The case's starting files could not be put in the trial's folder: {error}"
            ))
        }
    }
}

impl crate::recording::Observability {
    /// Runs every case of a dataset `options.trials` times and returns the report.
    ///
    /// `run` is your code: it is given one [`Trial`] (the case, and a new folder that holds
    /// the case's starting files), runs your agent there on `trial.case.input`, and answers
    /// with the turn. Cases and trials run one after the other.
    ///
    /// A trial is scored from the run record of its turn, which comes from the working
    /// journal, so recording is not needed. `save_scores` and `max_duration` checks need it.
    ///
    /// Fails with `InvalidInput`, before anything is run, when the experiment's name or the
    /// number of trials cannot be used, or a case names a check of your own that is not in
    /// `options.checks`. After that nothing fails the call: what goes wrong in a trial is in
    /// the report, as that trial's `error`.
    /// Runs the same cases once per variant and sets the runs side by side. Each variant is
    /// an experiment of its own, named `<experiment>-<variant>`, with the label `variant`;
    /// with `results_file`, each writes its own file (`results.haiku.jsonl` for
    /// `results.jsonl`). `run` is given each trial and the variant's setup. Returns each
    /// variant's report, by name, and the benchmark.
    pub async fn run_benchmark<V, F, Fut, E>(
        &self,
        loaded: &Loaded,
        options: &Options,
        variants: &[Variant<V>],
        prices: &BTreeMap<String, Price>,
        mut run: F,
    ) -> Result<(Vec<(String, Report)>, Benchmark)>
    where
        V: Clone,
        F: FnMut(Trial, V) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        // Names are checked before the first variant runs, so a bad one costs nothing.
        openworker_observability::benchmark::check_variants(
            Some(&options.experiment),
            &variants.iter().map(|v| v.name.clone()).collect::<Vec<_>>(),
        )
        .map_err(|e| Error::InvalidInput(e.0))?;
        let mut reports = Vec::with_capacity(variants.len());
        for variant in variants {
            let mut own = options.clone();
            own.experiment = format!("{}-{}", options.experiment, variant.name);
            own.labels.insert("variant".into(), variant.name.clone());
            own.results_file = options
                .results_file
                .as_ref()
                .map(|path| per_variant(path, &variant.name));
            own.records_file = options
                .records_file
                .as_ref()
                .map(|path| per_variant(path, &variant.name));
            let setup = variant.setup.clone();
            let report = self
                .run_evals(loaded, &own, |trial| run(trial, setup.clone()))
                .await?;
            reports.push((variant.name.clone(), report));
        }
        let pairs: Vec<(&str, &Report)> = reports.iter().map(|(n, r)| (n.as_str(), r)).collect();
        let made = benchmark(&pairs, prices)?;
        Ok((reports, made))
    }

    pub async fn run_evals<F, Fut, E>(
        &self,
        loaded: &Loaded,
        options: &Options,
        mut run: F,
    ) -> Result<Report>
    where
        F: FnMut(Trial) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        let cases = &loaded.dataset.cases;
        let mut lists = Vec::with_capacity(cases.len());
        for case in cases {
            let mut list = Scorer::of_case_with(case, &options.checks)?;
            list.extend(options.scorers.iter().cloned());
            lists.push(list);
        }
        if options.records_file.is_some() && options.records_file == options.results_file {
            return Err(Error::InvalidInput(
                "records_file must be another file than results_file".into(),
            ));
        }
        let earlier = match &options.results_file {
            Some(path) => Some(read_results_file(path)?),
            None => None,
        };
        let started_ms = now_ms();
        let input = |results, finished_ms| Input {
            experiment: options.experiment.clone(),
            dataset_digest: loaded.dataset.digest.clone(),
            case_ids: cases.iter().map(|c| c.id.clone()).collect(),
            case_tags: cases.iter().map(|c| c.tags.clone()).collect(),
            case_checks: lists.iter().map(|l| l.len() as u32).collect(),
            only: options.only.clone(),
            pass_mark: options.pass_mark,
            trials: options.trials,
            results,
            results_file_text: earlier.clone(),
            started_ms: Some(started_ms),
            finished_ms,
            labels: options.labels.clone(),
        };
        // The same rules that make the report refuse what they cannot use (a name, a count,
        // a label, an experiment too large to count, a results file of another experiment)
        // say, before anything is run, which cases and trials are still to be run.
        let plan = report(input(vec![], None)).map_err(|e| Error::InvalidInput(e.0))?;
        let at: BTreeMap<&str, usize> = cases
            .iter()
            .enumerate()
            .map(|(n, c)| (c.id.as_str(), n))
            .collect();
        let todo: Vec<(usize, u32)> = plan
            .cases
            .iter()
            .flat_map(|c| {
                let n = at[c.id.as_str()];
                c.trials
                    .iter()
                    .filter(|t| !t.resumed)
                    .map(move |t| (n, t.trial))
            })
            .collect();
        let (total, mut done) = (plan.totals.trials, plan.totals.trials_resumed);
        if options.save_scores {
            self.save_scores(&options.experiment, None).await?;
            // Trials from the results file are saved again: the earlier run can have
            // stopped after writing a trial's line and before saving its scores. Scores
            // that are already there count as the same.
            for case in &plan.cases {
                for trial in case
                    .trials
                    .iter()
                    .filter(|t| t.resumed && t.error.is_none())
                {
                    let earlier = TrialResult {
                        case_id: case.id.clone(),
                        trial: trial.trial,
                        session_id: trial.session_id.clone(),
                        turn_id: trial.turn_id.clone(),
                        results: trial
                            .results
                            .iter()
                            .map(|r| Checked {
                                criterion: r.criterion.clone(),
                                outcome: r.outcome,
                                optional: r.optional,
                                judge: r.judge.clone(),
                                reason: r.reason.clone(),
                                value: r.value,
                                kind: r.kind.clone(),
                                version: r.version.clone(),
                            })
                            .collect(),
                        ..TrialResult::default()
                    };
                    self.save_scores(&options.experiment, Some(&earlier))
                        .await?;
                }
            }
        }
        let mut file = open_lines(&options.results_file, "results")?;
        let mut records = open_lines(&options.records_file, "records")?;

        let mut results = Vec::with_capacity(todo.len());
        for (n, number) in todo {
            let (case, scorers) = (&cases[n], &lists[n]);
            let started = Instant::now();
            let mut result = TrialResult {
                case_id: case.id.clone(),
                trial: number,
                ..TrialResult::default()
            };
            let record = match self
                .one_trial(loaded, case, scorers, options, &mut run, &mut result)
                .await
            {
                Ok(record) => Some(record),
                Err(error) => {
                    result.results.clear();
                    result.error = Some(error);
                    None
                }
            };
            result.duration_ms = Some(started.elapsed().as_millis() as u64);
            // Before the results line: a run that stops in between runs the trial again.
            if let (Some(out), Some(path), Some(record)) =
                (&mut records, &options.records_file, &record)
            {
                use std::io::Write;
                let record = serde_json::to_value(record).unwrap_or(Value::Null);
                let line = records_line(&options.experiment, &result, &record);
                out.write_all(format!("{line}\n").as_bytes())
                    .and_then(|()| out.flush())
                    .map_err(|e| {
                        Error::Remote(format!(
                            "The records file {} could not be written, so the run stopped. The trials written so far are kept; run again with the same files to go on: {e}",
                            path.display()
                        ))
                    })?;
            }
            // Written before the next trial starts: a run that stops loses at most the
            // trial it was in.
            if let (Some(file), Some(path)) = (&mut file, &options.results_file) {
                use std::io::Write;
                let line = results_line(&options.experiment, &loaded.dataset.digest, &result);
                file.write_all(format!("{line}\n").as_bytes())
                    .and_then(|()| file.flush())
                    .map_err(|e| {
                        Error::Remote(format!(
                            "The results file {} could not be written, so the run stopped. The trials written so far are kept; run again with the same file to go on: {e}",
                            path.display()
                        ))
                    })?;
            }
            // Saved after the line is written: a run that stops in between saves them when
            // it is started again with the same file.
            if options.save_scores && result.error.is_none() {
                self.save_scores(&options.experiment, Some(&result)).await?;
            }
            done += 1;
            if let Some(tell) = &options.on_trial {
                tell(&Progress {
                    case_id: result.case_id.clone(),
                    trial: number,
                    outcome: trial_outcome(&result),
                    error: result.error.clone(),
                    done,
                    total,
                });
            }
            results.push(result);
        }
        let made = report(input(results, Some(now_ms().max(started_ms))))
            .map_err(|e| Error::Remote(format!("The report could not be made: {}", e.0)))?;
        // With its scores, the report is saved too, so the run can be found by its name.
        if options.save_scores {
            self.save_report(&made).await.map_err(|e| {
                Error::Remote(format!(
                    "The report was made, and its scores saved, but the report itself could not be saved: {e}{}",
                    if options.results_file.is_some() { ". The results file has every trial: run again with it to make the report again without running any trial" } else { "" }
                ))
            })?;
        }
        Ok(made)
    }

    /// Saves a report in the engine's recording store under its experiment's name, in place
    /// of one saved before under that name. `run_evals` does this itself with `save_scores`;
    /// call it for a report read back from a file. Kept as long as scores are; deleting a
    /// session one of its trials ran in deletes it too, since it names the session and its
    /// reasons can quote it. Needs recording with evaluation storage on.
    pub async fn save_report(&self, report: &Report) -> Result<Listed> {
        let text = serde_json::to_string(report).map_err(|e| Error::InvalidInput(e.to_string()))?;
        let upload = self
            .send_pieces("observability/eval-experiment-put", "experiment", &text)
            .await?;
        let answer = self
            .client
            .request(
                "observability/eval-experiment-save",
                serde_json::json!({ "upload": upload }),
            )
            .await?;
        refused(&answer)?;
        serde_json::from_value(answer["listed"].clone())
            .map_err(|e| Error::Remote(format!("The engine returned a malformed answer: {e}")))
    }

    /// Saved experiments, newest first: each one's name, when it was saved, its totals, its
    /// labels, and the agents and models it ran with. Read one whole with
    /// [`experiment_report`](Self::experiment_report).
    pub async fn experiments(&self, query: &ExperimentQuery) -> Result<ExperimentPage> {
        let limit = if query.limit == 0 { 25 } else { query.limit };
        let answer = self
            .client
            .request(
                "observability/eval-experiments",
                serde_json::json!({ "since_ms": query.since_ms, "before": query.before, "limit": limit }),
            )
            .await?;
        refused(&answer)?;
        serde_json::from_value(answer)
            .map_err(|e| Error::Remote(format!("The engine returned a malformed answer: {e}")))
    }

    /// The report saved under an experiment's name, or `None` when there is none.
    pub async fn experiment_report(&self, experiment: &str) -> Result<Option<Report>> {
        static ASKED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let upload = format!(
            "saved-{}-{:x}-{}",
            std::process::id(),
            now_ms(),
            ASKED.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let answer = self
            .client
            .request(
                "observability/eval-experiment",
                serde_json::json!({ "experiment": experiment, "upload": upload }),
            )
            .await?;
        refused(&answer)?;
        if answer["found"] != Value::Bool(true) {
            return Ok(None);
        }
        let mut text = String::new();
        loop {
            let part = self
                .client
                .request(
                    "observability/eval-report",
                    serde_json::json!({ "upload": upload, "offset": text.len() }),
                )
                .await?;
            if let Some(message) = part["invalid"].as_str() {
                return Err(Error::Remote(message.to_owned()));
            }
            text.push_str(part["chunk"].as_str().ok_or_else(|| {
                Error::Remote("The engine returned a malformed report answer".into())
            })?);
            if part["next_offset"].is_null() {
                break;
            }
        }
        let whole: Value = serde_json::from_str(&text)
            .map_err(|e| Error::Remote(format!("The engine returned a malformed report: {e}")))?;
        serde_json::from_value(whole["report"].clone())
            .map(Some)
            .map_err(|e| Error::Remote(format!("The engine returned a malformed report: {e}")))
    }

    /// Compares two saved experiments by name, as [`compare`] compares two reports.
    /// Fails with `InvalidInput` naming an experiment that has no saved report.
    pub async fn compare_experiments(&self, before: &str, after: &str) -> Result<Comparison> {
        let before = self.saved(before).await?;
        let after = self.saved(after).await?;
        compare(&before, &after)
    }

    /// Sets saved experiments side by side by name, as [`benchmark`] does with reports: each
    /// experiment is a variant, named by the experiment.
    pub async fn benchmark_experiments(
        &self,
        experiments: &[&str],
        prices: &BTreeMap<String, Price>,
    ) -> Result<Benchmark> {
        let mut reports = Vec::with_capacity(experiments.len());
        for name in experiments {
            reports.push((*name, self.saved(name).await?));
        }
        let pairs: Vec<(&str, &Report)> = reports.iter().map(|(n, r)| (*n, r)).collect();
        benchmark(&pairs, prices)
    }

    /// Deletes the report saved under an experiment's name. Its scores stay. True when
    /// there was one.
    pub async fn delete_experiment(&self, experiment: &str) -> Result<bool> {
        let answer = self
            .client
            .request(
                "observability/eval-experiment-delete",
                serde_json::json!({ "experiment": experiment }),
            )
            .await?;
        refused(&answer)?;
        Ok(answer["deleted"] == Value::Bool(true))
    }

    async fn saved(&self, experiment: &str) -> Result<Report> {
        self.experiment_report(experiment).await?.ok_or_else(|| {
            Error::InvalidInput(format!(
                "There is no saved report of the experiment `{experiment}`. Reports are saved by runs with save_scores, or with save_report"
            ))
        })
    }

    /// Saves the scores of one trial in the recording store, or without a trial says
    /// whether they can be saved. What the engine refuses stops the run.
    async fn save_scores(&self, experiment: &str, trial: Option<&TrialResult>) -> Result<()> {
        let answer = self
            .client
            .request(
                "observability/eval-save",
                serde_json::json!({ "experiment": experiment, "trial": trial }),
            )
            .await?;
        match answer.get("invalid").and_then(Value::as_str) {
            Some(message) if trial.is_none() => Err(Error::InvalidInput(format!(
                "Scores cannot be saved: {message}"
            ))),
            Some(message) => Err(Error::Remote(format!(
                "The scores of a trial could not be saved, so the run stopped: {message}"
            ))),
            None => Ok(()),
        }
    }

    /// Runs and scores one trial into `result`. The error is the text the report shows.
    async fn one_trial<F, Fut, E>(
        &self,
        loaded: &Loaded,
        case: &Case,
        scorers: &[Scorer],
        options: &Options,
        run: &mut F,
        result: &mut TrialResult,
    ) -> std::result::Result<RunRecord, String>
    where
        F: FnMut(Trial) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        if scorers.is_empty() {
            return Err("The case has no checks, so there is nothing to score. Give the case `checks`, or give the runner `scorers`".into());
        }
        let (owned, base, source) = (case.clone(), loaded.dir.clone(), loaded.workspace_dir(case));
        let dir = blocking(move || prepare(&owned, &base, source.as_deref())).await?;
        // The engine is told the folder is a trial's, so checks on live turns leave the
        // trial's turns to the runner.
        if let Err(error) = self
            .client
            .request(
                "observability/evals-trial",
                serde_json::json!({ "dir": dir.display().to_string(), "open": true }),
            )
            .await
        {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!(
                "The trial's folder could not be named to the engine: {error}"
            ));
        }
        let made = self
            .in_folder(&dir, case, scorers, options, run, result)
            .await;
        // Closed before the folder is removed: a session can hold files in it open.
        if let (false, Some(id)) = (options.keep_sessions, &result.session_id) {
            // A session the app closed itself, or never had, is not the trial's problem.
            let _ = self
                .client
                .request("agent/close", serde_json::json!({ "session_id": id }))
                .await;
        }
        let gone = dir.clone();
        // A folder that cannot be removed is left behind and named in the report; the
        // trial's result stands.
        let removed =
            blocking(move || Ok(std::fs::remove_dir_all(&gone).is_ok() || !gone.exists())).await;
        if removed != Ok(true) {
            result.left_folder = Some(dir.display().to_string());
        }
        made
    }

    async fn in_folder<F, Fut, E>(
        &self,
        dir: &Path,
        case: &Case,
        scorers: &[Scorer],
        options: &Options,
        run: &mut F,
        result: &mut TrialResult,
    ) -> std::result::Result<RunRecord, String>
    where
        F: FnMut(Trial) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        let listed = |dir: PathBuf, options: SnapshotOptions| {
            blocking(move || {
                file_scorers::snapshot(&dir, &options)
                    .map_err(|e| format!("The trial's folder could not be listed: {}", e.0))
            })
        };
        let before = listed(dir.to_path_buf(), options.snapshot.clone()).await?;
        let limit = options.trial_timeout.unwrap_or(TRIAL_TIMEOUT);
        let ran = tokio::time::timeout(
            limit,
            run(Trial {
                case: case.clone(),
                dir: dir.to_path_buf(),
                trial: result.trial,
            }),
        )
        .await
        .map_err(|_| {
            format!(
                "The app's code did not answer within {} seconds, the time one trial may take",
                limit.as_secs_f64()
            )
        })?
        .map_err(|e| format!("The app's code failed: {e}"))?;
        // A conversation is scored from its first turn, so the runner must know it.
        if !case.messages.is_empty() && ran.from_turn_id.is_none() {
            return Err("The case is a conversation (`messages`), so it is scored from its first turn: answer with `from_turn_id` set, or with trial.converse(&session)".into());
        }
        let from = ran.from_turn_id.clone().filter(|f| *f != ran.turn_id);
        result.session_id = Some(ran.session_id.clone());
        result.turn_id = Some(ran.turn_id.clone());
        result.from_turn_id = from.clone();
        // Recorded steps are written in the background; the record is read after them.
        self.flush(5000)
            .await
            .map_err(|e| format!("The recording could not be flushed: {e}"))?;
        let record = match &from {
            None => {
                self.run_record(crate::recording::TraceQuery::turn(
                    ran.session_id,
                    ran.turn_id,
                ))
                .await
            }
            Some(from) => {
                self.conversation_record(&ran.session_id, from, &ran.turn_id)
                    .await
            }
        }
        .map_err(|e| format!("The run record could not be read: {e}"))?;
        result.record_digest = Some(record.digest.clone());
        result.usage = Some(record.usage.clone());
        result.setup = record.config.as_ref().map(Setup::from);
        let files = Files {
            before,
            after: listed(dir.to_path_buf(), options.snapshot.clone()).await?,
        };
        let verdict = self
            .run_scorers(&record, Some(&files), scorers, options.timeout)
            .await
            .map_err(|e| format!("The run could not be scored: {e}"))?;
        result.results = verdict
            .results
            .into_iter()
            .map(|r| Checked::of(&r))
            .collect();
        Ok(record)
    }
}

/// An answer of `invalid` as an error the caller can fix.
fn refused(answer: &Value) -> Result<()> {
    match answer["invalid"].as_str() {
        Some(message) => Err(Error::InvalidInput(message.to_owned())),
        None => Ok(()),
    }
}

/// Runs work that reads or writes the disk off the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> std::result::Result<T, String> + Send + 'static,
) -> std::result::Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|_| Err("Work on the trial's folder stopped unexpectedly".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Makes `link` point at the folder `target`. False where this machine does not let a
    /// test make links (Windows without the right, where a junction is tried too).
    fn link_folder(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, link).is_ok();
        #[cfg(windows)]
        return std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .is_ok_and(|o| o.status.success());
    }

    #[test]
    fn a_starting_folder_cannot_be_a_link_or_be_reached_through_one() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(outside.path().join("keys")).unwrap();
        std::fs::write(outside.path().join("keys").join("id"), "secret").unwrap();
        let fixtures = root.path().join("fixtures");
        std::fs::create_dir_all(fixtures.join("plain")).unwrap();
        std::fs::write(fixtures.join("plain").join("a.txt"), "a").unwrap();
        if !link_folder(outside.path(), &fixtures.join("away")) {
            eprintln!("skipped: this machine does not let the test make a link");
            return;
        }
        let path = root.path().join("cases.jsonl");
        let text = |dir: &str| format!(r#"{{"id":"c","input":"x","workspace":{{"dir":"{dir}"}}}}"#);

        // The folder is the link, or is behind it: refused when the file is read.
        for dir in ["fixtures/away", "fixtures/away/keys"] {
            std::fs::write(&path, text(dir)).unwrap();
            let Err(Error::InvalidInput(message)) = crate::dataset::load(&path) else {
                panic!("{dir}: a link must be refused")
            };
            assert_eq!(
                message,
                format!("The dataset has 1 problem:\n  case c: the workspace folder `{dir}` cannot be used: `fixtures/away` is a link to another place, and a starting folder is plain files and folders next to the dataset file")
            );
        }
        // A folder that became a link after the file was read is refused before the copy.
        std::fs::write(&path, text("fixtures/plain")).unwrap();
        let loaded = crate::dataset::load(&path).unwrap();
        let case = &loaded.dataset.cases[0];
        std::fs::remove_dir_all(fixtures.join("plain")).unwrap();
        assert!(link_folder(
            &outside.path().join("keys"),
            &fixtures.join("plain")
        ));
        let refused =
            prepare(case, &loaded.dir, loaded.workspace_dir(case).as_deref()).unwrap_err();
        assert!(
            refused.contains("`fixtures/plain` is a link to another place"),
            "{refused}"
        );
        // A link inside a plain starting folder is left out of the trial's folder.
        std::fs::remove_dir(fixtures.join("plain"))
            .or_else(|_| std::fs::remove_file(fixtures.join("plain")))
            .unwrap();
        std::fs::create_dir(fixtures.join("plain")).unwrap();
        std::fs::write(fixtures.join("plain").join("a.txt"), "a").unwrap();
        assert!(link_folder(
            &outside.path().join("keys"),
            &fixtures.join("plain").join("in")
        ));
        let dir = prepare(case, &loaded.dir, loaded.workspace_dir(case).as_deref()).unwrap();
        assert!(dir.join("a.txt").is_file());
        assert!(!dir.join("in").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_trial_folder_holds_the_cases_files_and_nothing_else() {
        let text = concat!(
            r#"{"id":"inline","input":"Sort.","workspace":{"files":[{"path":"a.txt","text":"one"},{"path":"deep/er/b.txt","text":"two"}]}}"#,
            "\n",
            r#"{"id":"folder","input":"Sort.","workspace":{"dir":"fixtures/messy"}}"#,
            "\n",
            r#"{"id":"empty","input":"Sort."}"#,
        );
        let root = tempfile::tempdir().unwrap();
        let messy = root.path().join("fixtures").join("messy");
        std::fs::create_dir_all(messy.join("sub")).unwrap();
        std::fs::write(messy.join("top.txt"), "top").unwrap();
        std::fs::write(messy.join("sub").join("in.txt"), "in").unwrap();
        let path = root.path().join("cases.jsonl");
        std::fs::write(&path, text).unwrap();
        let loaded = crate::dataset::load(&path).unwrap();
        let folder = |n: usize| {
            let case = &loaded.dataset.cases[n];
            prepare(case, &loaded.dir, loaded.workspace_dir(case).as_deref()).unwrap()
        };

        let inline = folder(0);
        assert_eq!(
            std::fs::read_to_string(inline.join("a.txt")).unwrap(),
            "one"
        );
        assert_eq!(
            std::fs::read_to_string(inline.join("deep").join("er").join("b.txt")).unwrap(),
            "two"
        );
        let copied = folder(1);
        assert_eq!(
            std::fs::read_to_string(copied.join("top.txt")).unwrap(),
            "top"
        );
        assert_eq!(
            std::fs::read_to_string(copied.join("sub").join("in.txt")).unwrap(),
            "in"
        );
        // A change in the trial's folder does not reach the case's own folder.
        std::fs::remove_file(copied.join("top.txt")).unwrap();
        assert!(messy.join("top.txt").is_file());
        let empty = folder(2);
        assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);
        // Every trial gets its own folder, and only this user can read it.
        let again = folder(0);
        assert_ne!(inline, again);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&again).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        for dir in [inline, copied, empty, again] {
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_case_gets_its_own_checks_by_name() {
        let checks = Checks::new().with("in_folder", &[], |_, _, context: &Context| {
            Ok::<_, std::convert::Infallible>(Answer::pass(format!(
                "{} / {}",
                context.case.id, context.settings["folder"]
            )))
        });
        assert_eq!(checks.names(), ["in_folder"]);
        let text = r#"{"id":"a","input":"Sort.","checks":[{"type":"finished"},{"type":"in_folder","folder":"finance","name":"filed","optional":true},{"type":"no_files_lost"}]}"#;
        let dataset = crate::dataset::parse_with(text, &checks.names()).unwrap();
        let list = Scorer::of_case_with(&dataset.cases[0], &checks).unwrap();
        assert_eq!(list.len(), 3);
        // Without the registration the case cannot be scored, and the message says why.
        let Err(Error::InvalidInput(message)) =
            Scorer::of_case_with(&dataset.cases[0], &Checks::new())
        else {
            panic!("an unregistered check must be refused")
        };
        assert!(message.contains("`in_folder`") && message.contains("Registered: none"));
    }
}
