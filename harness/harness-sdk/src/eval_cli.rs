//! `openworker-harness eval run`: runs a dataset file against an agent described in a config
//! file, prints the report, and exits non-zero when it did not pass or got worse than a saved
//! report. Made for CI: the exit code is the answer.
//!
//! The command starts its own engine (this same program) and an agent from the config. An
//! agent that needs tools written in code cannot be described in a file: run those from your
//! own program with `harness.evals().run(..)` instead.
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
  --save-report FILE    Save the report as JSON, to compare a later run with.
  --baseline FILE       A saved report: fail when more cases got worse than --allow-worse.
  --allow-worse N       Cases that may get worse than the baseline (default: 0).
  --label KEY=VALUE     A note kept in the report, such as the commit; may repeat.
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
    save_report: Option<PathBuf>,
    baseline: Option<PathBuf>,
    allow_worse: usize,
    labels: std::collections::BTreeMap<String, String>,
}

/// Runs `eval ...` (the arguments after `eval`) and answers the exit code.
pub fn main(args: &[String]) -> i32 {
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

fn parse(args: &[String]) -> Result<Option<Args>, String> {
    match args.first().map(String::as_str) {
        None | Some("-h" | "--help" | "help") => return Ok(None),
        Some("run") => {}
        Some(other) => {
            return Err(format!(
                "`eval {other}` is not a command; the command is `eval run`"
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
            "--config" => config = Some(PathBuf::from(value)),
            "--experiment" => out.experiment = Some(value),
            "--trials" => out.trials = Some(value.parse().map_err(|_| number("a whole number"))?),
            "--pass-mark" => {
                out.pass_mark = Some(value.parse().map_err(|_| number("a number from 0 to 1"))?)
            }
            "--case" => out.cases.push(value),
            "--tag" => out.tags.push(value),
            "--results" => out.results = Some(PathBuf::from(value)),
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
    out.config = config.ok_or("Give the config file with --config")?;
    Ok(Some(out))
}

type Failure = (i32, String);
fn usage(message: impl Into<String>) -> Failure {
    (USAGE, message.into())
}

async fn run(args: Args) -> Result<i32, Failure> {
    let text = read(&args.config, "config")?;
    let config: Config = serde_json::from_str(&text)
        .map_err(|e| usage(format!("The config file {}: {e}", args.config.display())))?;
    // The engine takes absolute paths only; a path in the config is read from its folder.
    let base = std::path::absolute(&args.config)
        .map_err(|e| {
            usage(format!(
                "The config file's path {}: {e}",
                args.config.display()
            ))
        })?
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    // Read before the engine starts: a mistake in a file costs nothing.
    let loaded = crate::dataset::load(&args.dataset).map_err(|e| usage(e.to_string()))?;
    let baseline: Option<Report> = match &args.baseline {
        None => None,
        Some(file) => Some(serde_json::from_str(&read(file, "baseline")?).map_err(|e| {
            usage(format!(
                "The baseline {} is not a saved report: {e}",
                file.display()
            ))
        })?),
    };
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
    let options = Options {
        experiment,
        trials: args.trials.or(config.trials).unwrap_or(1),
        pass_mark: args.pass_mark.or(config.pass_mark),
        only,
        results_file: args.results.clone(),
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
    };
    let executable = std::env::current_exe()
        .map_err(|e| (BROKEN, format!("This program's path is not known: {e}")))?;
    let mut builder = Harness::builder()
        .executable(executable)
        .state_dir(
            config
                .state_dir
                .map(|d| base.join(d))
                .unwrap_or_else(|| base.join(".openworker-eval")),
        )
        .sandbox(config.sandbox)
        .model_provider(provider)
        .agent(agent);
    if let Some(evals) = config.evals {
        builder = builder.evals(evals);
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
