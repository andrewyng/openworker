use anyhow::{bail, ensure, Context, Result};
use rusqlite::{backup::Backup, Connection, OpenFlags};
use std::{
    env,
    path::{Path, PathBuf},
    time::Duration,
};

const HELP: &str = "openworker-server [--mode test|monitor] [--dashboard] [--monitor] [--port PORT]
                  [--state-dir PRIVATE_DIR | --db FILE] [--capture-content]
openworker-server --mode serve [--state-dir PRIVATE_DIR] [--port PORT] [--capture-content]
openworker-server validate ./openworker
openworker-server --project ./openworker [--mode test|monitor]
openworker-server quality help
openworker-server migrate SOURCE.sqlite NEW.sqlite
Test is the default. Monitor is headless unless --dashboard is set. dev and prod are aliases.
Local connections only. Protect the operator URL and separate OTLP bearer.
Only Serve executes SDK-registered agents. Set OW_MODEL_URL to a Chat Completions base URL.";

fn directory(path: Option<PathBuf>, production: bool) -> Result<PathBuf> {
    let path = match path {
        Some(p) => p,
        None => env::home_dir()
            .context("Use --state-dir to select a private directory")?
            .join(".openworker/server"),
    };
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            path.metadata()?.permissions().mode() & 0o077 == 0,
            "Use a private --state-dir (mode 700)"
        );
    }
    // Do not open the combined service's observe.sqlite implicitly.
    Ok(path.join(if production {
        "production.sqlite"
    } else {
        "development.sqlite"
    }))
}

// Copy only Observe. The legacy service's drafts, credentials, and workspace stay in place.
fn migrate(from: &Path, to: &Path) -> Result<()> {
    ensure!(!to.exists(), "Choose a new destination");
    let parent = to
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let source = Connection::open_with_flags(from, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.execute_batch("PRAGMA trusted_schema=OFF; BEGIN;")?;
    let id: i64 = source.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    let version: i64 = source.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    ensure!(
        id == 0x4f574f42 && version == 1,
        "Expected an Observe v1 database"
    );
    let tmp = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut dest = Connection::open(tmp.path())?;
        dest.execute_batch("PRAGMA trusted_schema=OFF;")?;
        Backup::new(&source, &mut dest)?.run_to_completion(256, Duration::from_millis(5), None)?;
        dest.execute_batch("PRAGMA journal_mode=DELETE;")?;
        let check: String = dest.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        ensure!(check == "ok", "Migration integrity check failed");
    }
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(to)?;
    println!(
        "Snapshot ready. Start with --db {} to reconcile pending work before monitoring.",
        to.display()
    );
    Ok(())
}

pub async fn run(mut args: Vec<String>) -> Result<()> {
    if args.first().is_some_and(|a| a == "observe") {
        args.remove(0);
    }
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!("openworker-server {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        Some("--help" | "-h") => {
            println!("{HELP}");
            return Ok(());
        }
        Some("--capabilities") => {
            println!(
                r#"{{"api":"v1","modes":["test","monitor","serve"],"default":"test","executionMode":"serve"}}"#
            );
            return Ok(());
        }
        Some("validate") => {
            ensure!(
                args.len() == 2,
                "Usage: openworker-server validate ./openworker"
            );
            println!(
                "{}",
                openworker_observe::validate_project(Path::new(&args[1]))?
            );
            return Ok(());
        }
        Some("quality") => {
            return openworker_observe::quality(args.into_iter().skip(1).collect()).await
        }
        Some("migrate") => {
            ensure!(
                args.len() == 3,
                "Usage: openworker-server migrate SOURCE.sqlite NEW.sqlite"
            );
            return migrate(Path::new(&args[1]), Path::new(&args[2]));
        }
        _ => {}
    }
    let mut project = None;
    let mut port = None;
    let mut iter = args.into_iter();
    let mut flags = vec!["--recorded-only".to_owned()];
    let (mut state, mut file, mut mode) = (None, None, None);
    while let Some(flag) = iter.next() {
        let mut value = || {
            iter.next()
                .with_context(|| format!("Missing value for {flag}"))
        };
        match flag.as_str() {
            "--project" if project.is_none() => project = Some(value()?),
            "--state-dir" if state.is_none() => state = Some(PathBuf::from(value()?)),
            "--db" if file.is_none() => file = Some(PathBuf::from(value()?)),
            "--mode" if mode.is_none() => mode = Some(value()?),
            "--port" if port.is_none() => port = Some(value()?.parse::<u16>()?),
            "--monitor" | "--dashboard" | "--capture-content" | "--recorded-only" => {
                flags.push(flag)
            }
            _ => bail!("Unknown or repeated option. See openworker-server --help"),
        }
    }
    ensure!(
        state.is_none() || file.is_none(),
        "Choose --db or --state-dir"
    );
    let mode = match mode.as_deref().unwrap_or("test") {
        "dev" | "test" => "dev",
        "prod" | "monitor" => "prod",
        "serve" => {
            ensure!(
                file.is_none()
                    && project.is_none()
                    && flags.iter().skip(1).all(|f| f == "--capture-content"),
                "Serve only accepts --port, --state-dir and --capture-content"
            );
            return crate::serve(state, port.unwrap_or(0), flags.len() > 1).await;
        }
        _ => bail!("Use --mode test, monitor or serve"),
    }
    .to_owned();
    if let Some(port) = port {
        flags.extend(["--port".into(), port.to_string()]);
    }
    if mode == "dev"
        && project.is_none()
        && Path::new("openworker/quality/online-evaluations").is_dir()
    {
        project = Some("openworker".to_owned());
    }
    if let Some(folder) = project {
        flags.extend(["--project".to_owned(), folder]);
    }
    let db = match file {
        Some(p) => p,
        None => directory(state, mode == "prod")?,
    };
    flags.extend([
        "--mode".into(),
        mode,
        "--db".into(),
        db.to_str().context("Use a UTF-8 path")?.into(),
    ]);
    openworker_observe::serve(flags, |_| Ok(axum::Router::new())).await
}
