//! `openworker-harness eval run`: runs a dataset file against an agent described in a config
//! file, prints the report, and exits non-zero when it did not pass or got worse than a saved
//! report. Made for CI: the exit code is the answer.
//!
//! The command starts its own engine (this same program) and an agent from the config. An
//! agent that needs tools written in code cannot be described in a file: give your own
//! program an `eval` command with [`run_with`], which takes the same options and starts the
//! harness your way, with your tools, providers and checks written as code.
use crate::{
    agents::{Agent, Approvals, Harness},
    evals::{self, Only, Options, Report},
    Credentials, EvalsConfig, ModelApi, ModelChoice, ModelProvider, Sandbox,
};
use serde::Deserialize;
use std::path::{Path, PathBuf};

/// The command's exit codes.
pub const PASSED: i32 = 0;
/// The report did not pass, or more cases got worse than the baseline than allowed.
pub const FAILED: i32 = 1;
/// The command, the config or the dataset is written wrongly.
pub const USAGE: i32 = 2;
/// The engine could not be started, the run stopped, or no trial could be made.
pub const BROKEN: i32 = 3;

const USAGE_TEXT: &str = "\
Usage: openworker-harness eval run <cases.jsonl> --config <eval.json> [options]
       openworker-harness eval compare <before> <after> [--config <eval.json>] [--allow-worse N]

Runs every case of the dataset file against the agent the config describes, prints the
report, and exits with 0 when it passed, 1 when it did not (or got worse than --baseline),
2 for a mistake in the command, the config or the dataset, and 3 when the run could not be
made (the engine did not start, or every trial ended in an error).

Options:
  --config FILE         The agent, its model provider and the engine settings (JSON).
  --experiment NAME     The run's name (default: the dataset file's name).
  --trials N            Runs per case (default: the config's, else 1).
  --pass-mark X         Share of trials, 0 to 1, that must pass (default: every trial).
  --case ID             Run only this case; may be given more than once.
  --tag TAG             Run only cases with this tag; may be given more than once.
  --results FILE        Write each trial as it ends; a stopped run resumes from it.
  --records FILE        Keep each trial's run record (its messages, steps and replies, as far
                        as the evidence settings allow), one line each.
  --save-report FILE    Save the report as JSON, to compare a later run with.
  --baseline FILE       A saved report: fail when more cases got worse than --allow-worse.
  --allow-worse N       Cases that may get worse than the baseline (default: 0).
  --label KEY=VALUE     A note kept in the report, such as the commit; may repeat.
  --save                Save the scores and the report in the recording store, under the
                        experiment's name, to find and compare later (`eval compare`). The
                        store is the config's `recording`, else recording.sqlite in the
                        state folder.

`eval compare` compares two runs and prints what got worse or better. Each of <before> and
<after> is a report file (from --save-report) or the name of a run saved with --save; names
need --config, for the state folder. Exits 0 when no more cases got worse than
--allow-worse (default 0), 1 when more did, 2 for a mistake (a name with no saved run, say),
and 3 when the engine could not start.
";

/// The config file. Paths in it are read from the config file's folder.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    agent: AgentConfig,
    provider: ProviderConfig,
    /// `openshell` (the default) runs the agent's tools in a sandbox; `off` runs them on this
    /// machine, for trusted work only.
    #[serde(default)]
    sandbox: Sandbox,
    /// Where the engine keeps its state. Default: `.openworker-eval` next to the config.
    #[serde(default)]
    state_dir: Option<PathBuf>,
    /// What run records may include, and the judge's model: as `EvalsConfig`.
    #[serde(default)]
    evals: Option<EvalsConfig>,
    #[serde(default)]
    trials: Option<u32>,
    #[serde(default)]
    pass_mark: Option<f64>,
    /// Where `--save` keeps scores and reports, and where they are sent on (Langfuse), as
    /// `RecordingConfig`. Default with `--save`: SQLite in the state folder.
    #[serde(default)]
    recording: Option<crate::RecordingConfig>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentConfig {
    name: String,
    #[serde(default)]
    instructions: Option<String>,
    /// A file holding the instructions, instead of `instructions`.
    #[serde(default)]
    instructions_file: Option<PathBuf>,
    /// The engine's own tools, by name. Tools written in code cannot be named here.
    #[serde(default)]
    tools: Vec<String>,
    model: ModelConfig,
    /// `never` (no approvals) or `reviewer` (the engine's reviewer model decides). Nobody is
    /// there to answer during a run, so it must be one of the two, and said.
    approvals: String,
    #[serde(default)]
    planning: bool,
    #[serde(default)]
    memory: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelConfig {
    provider: String,
    name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProviderConfig {
    name: String,
    api: ModelApi,
    #[serde(default)]
    base_url: Option<String>,
    /// The environment variable that holds the API key. The key itself is never in the file.
    api_key_env: String,
}

/// What your own eval program gives [`run_with`]: the harness it started (with its tools,
/// providers and agents), the agent the cases go to, and what the dataset and `eval check`
/// may name.
pub struct Setup {
    pub harness: Harness,
    /// The agent each case is sent to, and whose past turns `eval check` reads.
    pub agent: String,
    /// Checks written as code, for the cases that name them.
    pub checks: evals::Checks,
    /// Live rules, for `eval check --rule NAME`.
    pub rules: Vec<crate::evaluate::EvalRule>,
}
impl Setup {
    pub fn new(harness: Harness, agent: impl Into<String>) -> Self {
        Self {
            harness,
            agent: agent.into(),
            checks: evals::Checks::new(),
            rules: vec![],
        }
    }
    pub fn checks(mut self, checks: evals::Checks) -> Self {
        self.checks = checks;
        self
    }
    pub fn rule(mut self, rule: crate::evaluate::EvalRule) -> Self {
        self.rules.push(rule);
        self
    }
}

const USAGE_WITH: &str = "\
Usage: <program> eval run <cases.jsonl> [options]
       <program> eval check --rule NAME [--since 7d] [--sample 20%] [--limit N] [--save]
       <program> eval compare <before> <after> [--allow-worse N]

`eval run` takes the options of openworker-harness eval run, without --config: this
program starts its own harness and agent. `--save` needs the program's harness to record
with evaluations on.

`eval compare` compares two runs, each a report file or the name of a run saved with
--save, and exits 1 when more cases got worse than --allow-worse (default 0).

`eval check` checks the agent's past turns with one of the program's live rules and
prints what passed and failed. Exits 0 when every turn passed, 1 when one did not, 2 for a
mistake in the command, 3 when it could not run (such as another program using the state
folder: close the app first).
  --rule NAME          The live rule whose turn checks are made.
  --since TIME         Turns that started in the last 7d, 24h, 30m, or since a time in
                       milliseconds since 1970 (default: 7d).
  --sample SHARE       Check this share of the conversations found: 20% or 0.2.
  --limit N            The most turns checked, newest first: 1 to 1000 (default: 100).
  --label KEY=VALUE    Only turns with this label; may repeat.
  --tool NAME          Only turns in which this tool was called.
  --save               Save the scores as the rule's live scores (same IDs: never twice).
";

/// Options of `eval check`.
#[derive(Default)]
struct CheckArgs {
    rule: String,
    since_ms: Option<i64>,
    sample: Option<f64>,
    limit: Option<usize>,
    labels: std::collections::BTreeMap<String, String>,
    tool: Option<String>,
    save: bool,
}

#[derive(Default)]
struct Args {
    dataset: PathBuf,
    config: PathBuf,
    experiment: Option<String>,
    trials: Option<u32>,
    pass_mark: Option<f64>,
    cases: Vec<String>,
    tags: Vec<String>,
    results: Option<PathBuf>,
    records: Option<PathBuf>,
    save_report: Option<PathBuf>,
    baseline: Option<PathBuf>,
    allow_worse: usize,
    labels: std::collections::BTreeMap<String, String>,
    save: bool,
}

/// Options of `eval compare`.
#[derive(Default)]
struct CompareArgs {
    before: String,
    after: String,
    config: Option<PathBuf>,
    allow_worse: usize,
}

/// Runs `eval ...` (the arguments after `eval`) and answers the exit code.
pub fn main(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("compare") {
        return compare_main(args);
    }
    let args = match parse(args) {
        Ok(Some(args)) => args,
        Ok(None) => {
            print!("{USAGE_TEXT}");
            return PASSED;
        }
        Err(message) => {
            eprintln!("{message}\n\n{USAGE_TEXT}");
            return USAGE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("The command could not start: {error}");
            return BROKEN;
        }
    };
    match runtime.block_on(run(args)) {
        Ok(code) => code,
        Err((code, message)) => {
            eprintln!("{message}");
            code
        }
    }
}

/// `eval compare`: needs the engine only when a side names a saved run.
fn compare_main(args: &[String]) -> i32 {
    let args = match parse_compare(args, false) {
        Ok(Some(args)) => args,
        Ok(None) => {
            print!("{USAGE_TEXT}");
            return PASSED;
        }
        Err(message) => {
            eprintln!("{message}\n\n{USAGE_TEXT}");
            return USAGE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("The command could not start: {error}");
            return BROKEN;
        }
    };
    match runtime.block_on(compare(args)) {
        Ok(code) => code,
        Err((code, message)) => {
            eprintln!("{message}");
            code
        }
    }
}

/// `eval compare` options; `own` for a program with its own setup, which takes no `--config`.
fn parse_compare(args: &[String], own: bool) -> Result<Option<CompareArgs>, String> {
    let mut out = CompareArgs::default();
    let mut sides = vec![];
    let mut rest = args[1..].iter();
    while let Some(arg) = rest.next() {
        if matches!(arg.as_str(), "-h" | "--help") {
            return Ok(None);
        }
        if !arg.starts_with("--") {
            sides.push(arg.clone());
            continue;
        }
        match arg.as_str() {
            "--config" if own => {
                return Err("This program starts its own harness: it takes no --config".into())
            }
            "--config" | "--allow-worse" => {}
            _ => return Err(format!("{arg} is not an option of compare")),
        }
        let value = rest
            .next()
            .ok_or_else(|| format!("{arg} needs a value"))?
            .clone();
        match arg.as_str() {
            "--config" => out.config = Some(PathBuf::from(value)),
            "--allow-worse" => {
                out.allow_worse = value
                    .parse()
                    .map_err(|_| format!("--allow-worse takes a whole number, not `{value}`"))?
            }
            _ => return Err(format!("{arg} is not an option of compare")),
        }
    }
    let [before, after]: [String; 2] = sides.try_into().map_err(|_| {
        "Give two runs to compare, before and after: report files or saved names".to_owned()
    })?;
    (out.before, out.after) = (before, after);
    Ok(Some(out))
}

async fn compare(args: CompareArgs) -> Result<i32, Failure> {
    let is_file = |side: &str| Path::new(side).is_file();
    if is_file(&args.before) && is_file(&args.after) {
        return compare_in(None, &args).await;
    }
    let Some(file) = &args.config else {
        let name = if is_file(&args.before) {
            &args.after
        } else {
            &args.before
        };
        return Err(usage(format!(
            "`{name}` is not a file. To compare runs saved with --save by name, give --config, for the state folder they were saved in"
        )));
    };
    let config = config(file)?;
    let base = base(file)?;
    let state_dir = state_dir(&config, &base);
    let default_store = state_dir.join("recording.sqlite");
    if config.recording.is_none() && !default_store.is_file() {
        return Err(usage(format!(
            "No run is saved in {} yet: save runs with `eval run --save`",
            state_dir.display()
        )));
    }
    let recording = recording(config.recording, &base, &state_dir, true)?;
    // Saved runs are read from the recording alone. The engine starts on a state folder of
    // its own: the runs' folder holds chats of an agent this command does not set up, which
    // the engine would refuse, and the folder may be in use. No agent runs, and no model.
    let scratch = std::env::temp_dir().join(format!(
        "openworker-eval-compare-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    let started = engine(&scratch)?
        .sandbox(Sandbox::Off)
        .recording(recording.expect("asked for"))
        .start()
        .await
        .map_err(|e| (BROKEN, format!("The engine could not start: {e}")));
    let result = match &started {
        Ok(harness) => compare_in(Some(harness), &args).await,
        Err(e) => Err(e.clone()),
    };
    if let Ok(harness) = started {
        let _ = harness.shutdown().await;
    }
    let _ = std::fs::remove_dir_all(&scratch);
    result
}

/// Prints the comparison of two runs, each a report file or a saved run's name.
async fn compare_in(harness: Option<&Harness>, args: &CompareArgs) -> Result<i32, Failure> {
    let before = report_of(harness, &args.before).await?;
    let after = report_of(harness, &args.after).await?;
    let comparison = evals::compare(&before, &after).map_err(|e| usage(e.to_string()))?;
    println!("{}", evals::comparison_text(&comparison));
    if comparison.worse > args.allow_worse {
        println!(
            "\n{} case(s) got worse; {} may.",
            comparison.worse, args.allow_worse
        );
        return Ok(FAILED);
    }
    Ok(PASSED)
}

/// A report file, else the report saved under that name.
async fn report_of(harness: Option<&Harness>, side: &str) -> Result<Report, Failure> {
    let path = Path::new(side);
    if path.is_file() {
        return serde_json::from_str(&read(path, "report")?).map_err(|e| {
            usage(format!(
                "The file {} is not a saved report: {e}",
                path.display()
            ))
        });
    }
    let Some(harness) = harness else {
        return Err(usage(format!(
            "`{side}` is not a file. To compare runs saved with --save by name, give --config, for the state folder they were saved in"
        )));
    };
    match harness.observability().experiment_report(side).await {
        Ok(Some(report)) => Ok(report),
        Ok(None) => {
            let query = evals::ExperimentQuery {
                limit: 10,
                ..Default::default()
            };
            let names: Vec<String> = harness
                .observability()
                .experiments(&query)
                .await
                .map(|page| page.experiments.into_iter().map(|l| l.experiment).collect())
                .unwrap_or_default();
            Err(usage(if names.is_empty() {
                format!("There is no saved run `{side}`, and none is saved here yet: save runs with `eval run --save`")
            } else {
                format!(
                    "There is no saved run `{side}`. The newest saved runs: {}",
                    names.join(", ")
                )
            }))
        }
        Err(crate::Error::InvalidInput(message)) => Err(usage(message)),
        Err(other) => Err((
            BROKEN,
            format!("The saved run `{side}` could not be read: {other}"),
        )),
    }
}

fn parse(args: &[String]) -> Result<Option<Args>, String> {
    parse_run(args, false)
}

/// `eval run` options; `own` for a program with its own setup, which takes no `--config`.
fn parse_run(args: &[String], own: bool) -> Result<Option<Args>, String> {
    match args.first().map(String::as_str) {
        None | Some("-h" | "--help" | "help") => return Ok(None),
        Some("run") => {}
        Some(other) => {
            return Err(format!(
                "`eval {other}` is not a command; the commands are `eval run`, `eval compare`{}",
                if own { " and `eval check`" } else { "" }
            ))
        }
    }
    let mut out = Args::default();
    let mut dataset = None;
    let mut config = None;
    let mut rest = args[1..].iter();
    while let Some(arg) = rest.next() {
        if matches!(arg.as_str(), "-h" | "--help") {
            return Ok(None);
        }
        if arg == "--save" {
            out.save = true;
            continue;
        }
        if !arg.starts_with("--") {
            if dataset.replace(PathBuf::from(arg)).is_some() {
                return Err("Give one dataset file".into());
            }
            continue;
        }
        let value = rest
            .next()
            .ok_or_else(|| format!("{arg} needs a value"))?
            .clone();
        let number = |what: &str| format!("{arg} takes {what}, not `{value}`");
        match arg.as_str() {
            "--config" if own => {
                return Err(
                    "This program starts its own harness and agent: it takes no --config".into(),
                )
            }
            "--config" => config = Some(PathBuf::from(value)),
            "--experiment" => out.experiment = Some(value),
            "--trials" => out.trials = Some(value.parse().map_err(|_| number("a whole number"))?),
            "--pass-mark" => {
                out.pass_mark = Some(value.parse().map_err(|_| number("a number from 0 to 1"))?)
            }
            "--case" => out.cases.push(value),
            "--tag" => out.tags.push(value),
            "--results" => out.results = Some(PathBuf::from(value)),
            "--records" => out.records = Some(PathBuf::from(value)),
            "--save-report" => out.save_report = Some(PathBuf::from(value)),
            "--baseline" => out.baseline = Some(PathBuf::from(value)),
            "--allow-worse" => {
                out.allow_worse = value.parse().map_err(|_| number("a whole number"))?
            }
            "--label" => {
                let (key, text) = value
                    .split_once('=')
                    .ok_or_else(|| format!("--label takes KEY=VALUE, not `{value}`"))?;
                out.labels.insert(key.to_owned(), text.to_owned());
            }
            _ => return Err(format!("{arg} is not an option")),
        }
    }
    out.dataset = dataset.ok_or("Give the dataset file to run")?;
    if !own {
        out.config = config.ok_or("Give the config file with --config")?;
    }
    Ok(Some(out))
}

fn parse_check(args: &[String], now_ms: i64) -> Result<Option<CheckArgs>, String> {
    let mut out = CheckArgs {
        since_ms: Some(now_ms - 7 * 86_400_000),
        ..CheckArgs::default()
    };
    let mut rule = None;
    let mut rest = args[1..].iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(None),
            "--save" => {
                out.save = true;
                continue;
            }
            _ if !arg.starts_with("--") => return Err(format!("`{arg}` is not an option")),
            _ => {}
        }
        let value = rest
            .next()
            .ok_or_else(|| format!("{arg} needs a value"))?
            .clone();
        match arg.as_str() {
            "--rule" => rule = Some(value),
            "--since" => out.since_ms = Some(since(&value, now_ms)?),
            "--sample" => out.sample = Some(share(&value)?),
            "--limit" => {
                out.limit = Some(
                    value
                        .parse()
                        .map_err(|_| format!("--limit takes a whole number, not `{value}`"))?,
                )
            }
            "--label" => {
                let (key, text) = value
                    .split_once('=')
                    .ok_or_else(|| format!("--label takes KEY=VALUE, not `{value}`"))?;
                out.labels.insert(key.to_owned(), text.to_owned());
            }
            "--tool" => out.tool = Some(value),
            _ => return Err(format!("{arg} is not an option")),
        }
    }
    out.rule = rule.ok_or("Give the rule to check with --rule NAME")?;
    Ok(Some(out))
}

/// `7d`, `24h`, `30m` before now, or milliseconds since 1970.
fn since(value: &str, now_ms: i64) -> Result<i64, String> {
    let wrong = || format!("--since takes 7d, 24h, 30m or milliseconds since 1970, not `{value}`");
    // Split before the last character, not the last byte: `7é` is a mistake, not a panic.
    let at = value.char_indices().last().map_or(0, |(at, _)| at);
    let (number, unit) = value.split_at(at);
    let per = match unit {
        "d" => 86_400_000,
        "h" => 3_600_000,
        "m" => 60_000,
        _ => {
            return value
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0)
                .ok_or_else(wrong)
        }
    };
    let n: i64 = number
        .parse()
        .ok()
        .filter(|n| (1..=3650).contains(n))
        .ok_or_else(wrong)?;
    Ok(now_ms - n * per)
}

/// `20%` or `0.2`: more than 0, at most 1.
fn share(value: &str) -> Result<f64, String> {
    let parsed = match value.strip_suffix('%') {
        Some(percent) => percent.parse::<f64>().map(|p| p / 100.0),
        None => value.parse::<f64>(),
    };
    parsed
        .ok()
        .filter(|s| *s > 0.0 && *s <= 1.0)
        .ok_or_else(|| format!("--sample takes a share such as 20% or 0.2, not `{value}`"))
}

/// Gives your own program the `eval` command, with the harness started your way: `setup`
/// starts it (your tools, model providers and agents) and names the agent the cases go to.
/// Takes the arguments after `eval` and answers the exit code, as
/// `openworker-harness eval` does:
///
/// ```no_run
/// # use openworker_sdk::{eval_cli, Harness};
/// fn main() {
///     let args: Vec<String> = std::env::args().skip(2).collect(); // after `my-app eval`
///     std::process::exit(eval_cli::run_with(&args, || async {
///         let harness = Harness::builder() /* your tools and providers */ .start().await?;
///         Ok(eval_cli::Setup::new(harness, "support"))
///     }));
/// }
/// ```
///
/// `setup` is not called for `--help` or a mistake in the command.
pub fn run_with<F, Fut>(args: &[String], setup: F) -> i32
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = crate::Result<Setup>>,
{
    enum Mode {
        Run(Args),
        Check(CheckArgs),
        Compare(CompareArgs),
    }
    let now = openworker_runtime::store::now_ms() as i64;
    let mode = match args.first().map(String::as_str) {
        Some("check") => parse_check(args, now).map(|a| a.map(Mode::Check)),
        Some("compare") => parse_compare(args, true).map(|a| a.map(Mode::Compare)),
        _ => parse_run(args, true).map(|a| a.map(Mode::Run)),
    };
    let mode = match mode {
        Ok(Some(mode)) => mode,
        Ok(None) => {
            print!("{USAGE_WITH}");
            return PASSED;
        }
        Err(message) => {
            eprintln!("{message}\n\n{USAGE_WITH}");
            return USAGE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("The command could not start: {error}");
            return BROKEN;
        }
    };
    let outcome = runtime.block_on(async move {
        let setup = setup().await.map_err(|e| {
            let code = if matches!(e, crate::Error::InvalidInput(_)) {
                USAGE
            } else {
                BROKEN
            };
            (code, format!("The program's setup failed: {e}"))
        })?;
        let harness = setup.harness.clone();
        let result = match mode {
            Mode::Run(args) => run_own(args, &setup).await,
            Mode::Check(args) => check_own(args, &setup).await,
            Mode::Compare(args) => compare_in(Some(&setup.harness), &args).await,
        };
        let _ = harness.shutdown().await;
        result
    });
    match outcome {
        Ok(code) => code,
        Err((code, message)) => {
            eprintln!("{message}");
            code
        }
    }
}

async fn run_own(args: Args, setup: &Setup) -> Result<i32, Failure> {
    let loaded = crate::dataset::load_with(&args.dataset, &setup.checks)
        .map_err(|e| usage(e.to_string()))?;
    let baseline = baseline(&args)?;
    let mut options = options(&args, None, None);
    options.checks = setup.checks.clone();
    options.save_scores = args.save;
    let (harness, name) = (&setup.harness, setup.agent.clone());
    let report = harness
        .evals()
        .run(&loaded, &options, |trial| {
            let name = name.clone();
            async move {
                let session = harness.session(&name, &trial.dir).await?;
                trial.converse(&session).await
            }
        })
        .await;
    finish(report, &args, baseline)
}

async fn check_own(args: CheckArgs, setup: &Setup) -> Result<i32, Failure> {
    let Some(rule) = setup.rules.iter().find(|r| r.name() == args.rule) else {
        let names: Vec<&str> = setup.rules.iter().map(|r| r.name()).collect();
        return Err(usage(format!(
            "There is no rule `{}`; this program has {}",
            args.rule,
            if names.is_empty() {
                "none".to_owned()
            } else {
                names.join(", ")
            }
        )));
    };
    let options = crate::look_back::PastOptions {
        filter: crate::recording::RunFilter {
            since_ms: args.since_ms,
            labels: args.labels,
            tool_called: args.tool,
            ..Default::default()
        },
        limit: args.limit,
        save: args.save,
        sample: args.sample,
    };
    let report = setup
        .harness
        .observability()
        .check_past(&setup.agent, rule, &options)
        .await
        .map_err(|e| match e {
            crate::Error::InvalidInput(message) => usage(message),
            other => (BROKEN, format!("The check stopped: {other}")),
        })?;
    print!("{}", report.text());
    Ok(if report.passed_all() { PASSED } else { FAILED })
}

type Failure = (i32, String);
fn usage(message: impl Into<String>) -> Failure {
    (USAGE, message.into())
}

fn config(file: &Path) -> Result<Config, Failure> {
    let text = read(file, "config")?;
    serde_json::from_str(&text)
        .map_err(|e| usage(format!("The config file {}: {e}", file.display())))
}

/// The config's folder. The engine takes absolute paths only; a path in the config is read
/// from its folder.
fn base(file: &Path) -> Result<PathBuf, Failure> {
    Ok(std::path::absolute(file)
        .map_err(|e| usage(format!("The config file's path {}: {e}", file.display())))?
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default())
}

fn state_dir(config: &Config, base: &Path) -> PathBuf {
    config
        .state_dir
        .as_ref()
        .map(|d| base.join(d))
        .unwrap_or_else(|| base.join(".openworker-eval"))
}

/// The config's recording, its paths read from the config's folder; else, when scores are
/// to be saved, SQLite in the state folder with evaluations on.
fn recording(
    given: Option<crate::RecordingConfig>,
    base: &Path,
    state_dir: &Path,
    needed: bool,
) -> Result<Option<crate::RecordingConfig>, Failure> {
    let Some(mut recording) = given else {
        if !needed {
            return Ok(None);
        }
        std::fs::create_dir_all(state_dir).map_err(|e| {
            (
                BROKEN,
                format!(
                    "The state folder {} could not be made: {e}",
                    state_dir.display()
                ),
            )
        })?;
        let mut recording = crate::RecordingConfig::sqlite(state_dir.join("recording.sqlite"));
        recording.evaluations = true;
        return Ok(Some(recording));
    };
    match &mut recording.database {
        crate::RecordingDatabase::Sqlite { path } => *path = base.join(&*path),
        crate::RecordingDatabase::Postgres {
            ca_file: Some(file),
            ..
        } => *file = base.join(&*file),
        crate::RecordingDatabase::Postgres { .. } => {}
    }
    // Saved runs are kept with the evaluations, so `--save` and `compare` turn them on.
    recording.evaluations |= needed;
    Ok(Some(recording))
}

/// An engine of this same program, on the state folder.
fn engine(state_dir: &Path) -> Result<crate::agents::HarnessBuilder, Failure> {
    let executable = std::env::current_exe()
        .map_err(|e| (BROKEN, format!("This program's path is not known: {e}")))?;
    Ok(Harness::builder()
        .executable(executable)
        .state_dir(state_dir.to_path_buf()))
}

async fn run(args: Args) -> Result<i32, Failure> {
    let config = config(&args.config)?;
    let base = base(&args.config)?;
    // Read before the engine starts: a mistake in a file costs nothing.
    let loaded = crate::dataset::load(&args.dataset).map_err(|e| usage(e.to_string()))?;
    let baseline = baseline(&args)?;
    let agent = agent(&config.agent, &base)?;
    let key = config.provider.api_key_env.clone();
    if std::env::var(&key).map_or(true, |v| v.is_empty()) {
        return Err(usage(format!(
            "The environment variable {key} holds no API key; the config names it in provider.api_key_env"
        )));
    }
    let mut provider = ModelProvider::new(&config.provider.name, config.provider.api)
        .credentials(Credentials::from_env(key).memory_only());
    if let Some(url) = &config.provider.base_url {
        provider = provider.base_url(url);
    }
    let mut options = options(&args, config.trials, config.pass_mark);
    options.save_scores = args.save;
    let state_dir = state_dir(&config, &base);
    let recording = recording(config.recording, &base, &state_dir, args.save)?;
    let mut builder = engine(&state_dir)?
        .sandbox(config.sandbox)
        .model_provider(provider)
        .agent(agent);
    if let Some(evals) = config.evals {
        builder = builder.evals(evals);
    }
    if let Some(recording) = recording {
        builder = builder.recording(recording);
    }
    let harness = builder
        .start()
        .await
        .map_err(|e| (BROKEN, format!("The engine could not start: {e}")))?;
    let name = config.agent.name.clone();
    let report = harness
        .evals()
        .run(&loaded, &options, |trial| {
            let (harness, name) = (&harness, name.clone());
            async move {
                let session = harness.session(&name, &trial.dir).await?;
                trial.converse(&session).await
            }
        })
        .await;
    let _ = harness.shutdown().await;
    finish(report, &args, baseline)
}

fn baseline(args: &Args) -> Result<Option<Report>, Failure> {
    match &args.baseline {
        None => Ok(None),
        Some(file) => Ok(Some(
            serde_json::from_str(&read(file, "baseline")?).map_err(|e| {
                usage(format!(
                    "The baseline {} is not a saved report: {e}",
                    file.display()
                ))
            })?,
        )),
    }
}

/// The run's options from the command; trials and pass mark fall back to a config's.
fn options(args: &Args, trials: Option<u32>, pass_mark: Option<f64>) -> Options {
    let experiment = match &args.experiment {
        Some(name) => name.clone(),
        None => args
            .dataset
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "eval".into()),
    };
    let only = (!args.cases.is_empty() || !args.tags.is_empty()).then(|| Only {
        ids: args.cases.clone(),
        tags: args.tags.clone(),
    });
    Options {
        experiment,
        trials: args.trials.or(trials).unwrap_or(1),
        pass_mark: args.pass_mark.or(pass_mark),
        only,
        results_file: args.results.clone(),
        records_file: args.records.clone(),
        labels: args.labels.clone(),
        on_trial: Some(std::sync::Arc::new(|p: &evals::Progress| {
            eprintln!(
                "[{}/{}] {} trial {}: {}{}",
                p.done,
                p.total,
                p.case_id,
                p.trial,
                serde_json::to_value(p.outcome)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default(),
                p.error
                    .as_deref()
                    .map(|e| format!(" ({e})"))
                    .unwrap_or_default()
            )
        })),
        ..Options::default()
    }
}

/// Prints the report, saves it, compares it with the baseline, and answers the exit code.
fn finish(
    report: crate::Result<Report>,
    args: &Args,
    baseline: Option<Report>,
) -> Result<i32, Failure> {
    let report = report.map_err(|e| match e {
        crate::Error::InvalidInput(message) => usage(message),
        other => (BROKEN, format!("The run stopped: {other}")),
    })?;
    println!("{}", evals::summary(&report));
    if let Some(file) = &args.save_report {
        let text = serde_json::to_string_pretty(&report).expect("a report is JSON");
        std::fs::write(file, text).map_err(|e| {
            (
                BROKEN,
                format!("The report could not be saved to {}: {e}", file.display()),
            )
        })?;
    }
    // Not one trial could be made (the model provider was down, say): that is not the agent
    // doing worse, and CI should tell the two apart.
    let t = &report.totals;
    if t.trials > 0 && t.trials_errored == t.trials {
        eprintln!("No trial could be made: every one ended in an error. See the report above.");
        return Ok(BROKEN);
    }
    let mut code = if report.passed { PASSED } else { FAILED };
    if let Some(baseline) = &baseline {
        let comparison = evals::compare(baseline, &report).map_err(|e| usage(e.to_string()))?;
        println!("\n{}", evals::comparison_text(&comparison));
        if comparison.worse > args.allow_worse {
            println!(
                "\n{} case(s) got worse than the baseline; {} may.",
                comparison.worse, args.allow_worse
            );
            code = FAILED;
        }
    }
    Ok(code)
}

fn read(file: &Path, what: &str) -> Result<String, Failure> {
    std::fs::read_to_string(file).map_err(|e| {
        usage(format!(
            "The {what} file {} could not be read: {e}",
            file.display()
        ))
    })
}

fn agent(config: &AgentConfig, base: &Path) -> Result<Agent, Failure> {
    let instructions = match (&config.instructions, &config.instructions_file) {
        (Some(text), None) => text.clone(),
        (None, Some(file)) => read(&base.join(file), "instructions")?,
        _ => {
            return Err(usage(
                "The agent needs `instructions` or `instructions_file`, and not both",
            ))
        }
    };
    let approvals = match config.approvals.as_str() {
        "never" => Approvals::Never,
        "reviewer" => Approvals::Reviewer,
        other => {
            return Err(usage(format!(
                "agent.approvals is `never` or `reviewer`, not `{other}`: nobody is there to approve during a run"
            )))
        }
    };
    Ok(Agent::new(&config.name)
        .instructions(instructions)
        .tools(config.tools.clone())
        .default_model(ModelChoice::new(&config.model.provider, &config.model.name))
        .approvals(approvals)
        .planning(config.planning)
        .memory(config.memory)
        .scheduling(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn since_and_share_take_what_the_help_says_and_refuse_the_rest_in_words() {
        let now = 10 * 86_400_000;
        assert_eq!(since("7d", now), Ok(3 * 86_400_000));
        assert_eq!(since("24h", now), Ok(now - 86_400_000));
        assert_eq!(since("30m", now), Ok(now - 1_800_000));
        assert_eq!(since("1234", now), Ok(1234));
        for wrong in ["", "d", "0d", "7é", "é", "7 d", "-5", "99999d"] {
            assert!(since(wrong, now).is_err(), "{wrong}");
        }
        assert_eq!(share("20%"), Ok(0.2));
        assert_eq!(share("1"), Ok(1.0));
        for wrong in ["0", "0%", "150%", "abc", "", "-0.5"] {
            assert!(share(wrong).is_err(), "{wrong}");
        }
    }
}
