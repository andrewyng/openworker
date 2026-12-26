use anyhow::{bail, ensure, Context, Result};
use rusqlite::{backup::Backup, Connection, OpenFlags};
use std::{
    env,
    path::{Path, PathBuf},
    time::Duration,
};

const HELP: &str = "openworker-server [--monitor | --serve | --only-serve] [--headless]
    [--runtime-port 8090] [--telemetry-port 8091] [--ui-port 8092]
    [--state-dir PRIVATE_DIR] [--project DIRECTORY] [--capture-content]
openworker-server validate ./openworker
openworker-server quality help
openworker-server migrate SOURCE.sqlite NEW.sqlite
Test (default) and Monitor accept OTLP only. Serve runs registered agents and Monitor.
Serve-only runs agents without local telemetry. Headless disables the UI and operator API.
Ports are loopback-only. Use 0 for an ephemeral listener. Protect all startup credentials.
Set OW_MODEL_URL to a Chat Completions base URL for serving.";

async fn bind(role: &str, port: u16) -> Result<tokio::net::TcpListener> {
    tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("Cannot bind {role} port {port}"))
}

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
                r#"{{"api":"v1","modes":["test","monitor","serve","only-serve"],"default":"test","executionModes":["serve","only-serve"],"ports":{{"runtime":8090,"telemetry":8091,"ui":8092}}}}"#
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
    let (mut project, mut state, mut file, mut mode) = (None, None, None, None);
    let (mut runtime_port, mut telemetry_port, mut ui_port, mut legacy) = (None, None, None, None);
    let (mut headless, mut dashboard, mut capture, mut recorded_only) =
        (false, false, false, false);
    let mut iter = args.into_iter();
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
            "--monitor" | "--serve" | "--only-serve" if mode.is_none() => {
                mode = Some(flag[2..].into())
            }
            "--runtime-port" if runtime_port.is_none() => {
                runtime_port = Some(value()?.parse::<u16>()?)
            }
            "--telemetry-port" if telemetry_port.is_none() => {
                telemetry_port = Some(value()?.parse::<u16>()?)
            }
            "--ui-port" if ui_port.is_none() => ui_port = Some(value()?.parse::<u16>()?),
            "--port" if legacy.is_none() => legacy = Some(value()?.parse::<u16>()?),
            "--dashboard" if !dashboard => dashboard = true,
            "--headless" if !headless => headless = true,
            "--capture-content" if !capture => capture = true,
            "--recorded-only" if !recorded_only => recorded_only = true,
            _ => bail!("Unknown, repeated or conflicting option {flag}. See --help"),
        }
    }
    let mode = match mode.as_deref().unwrap_or("test") {
        "test" | "dev" => "test",
        "monitor" | "prod" => "monitor",
        "only-serve" => "only-serve",
        "serve" => "serve",
        _ => bail!("Use test, monitor, serve or only-serve"),
    };
    let execution = matches!(mode, "serve" | "only-serve");
    ensure!(
        !execution || !recorded_only,
        "Recorded-only mode cannot execute agents"
    );
    let combined = mode == "serve";
    let collect = mode != "only-serve";
    ensure!(
        file.is_none() || (!execution && state.is_none()),
        "--db requires Test or Monitor without --state-dir"
    );
    ensure!(
        collect || (project.is_none() && telemetry_port.is_none()),
        "--only-serve has no local telemetry or policy project"
    );
    ensure!(
        execution || runtime_port.is_none(),
        "Runtime port requires Serve"
    );
    ensure!(
        !combined || env::var_os("OW_SERVE_OTLP_URL").is_none(),
        "Use --only-serve for an external collector"
    );
    if let Some(port) = legacy {
        let target = if execution {
            &mut runtime_port
        } else {
            &mut ui_port
        };
        ensure!(target.replace(port).is_none(), "Conflicting --port");
    }
    ensure!(
        !headless || (!dashboard && ui_port.is_none()),
        "--headless disables the UI"
    );
    let runtime = if execution {
        Some(bind("runtime", runtime_port.unwrap_or(8090)).await?)
    } else {
        None
    };
    let ui = if headless {
        None
    } else {
        Some(bind("UI", ui_port.unwrap_or(8092)).await?)
    };
    let viewer = if execution && env::var_os("OW_SERVE_VIEW_TOKEN").is_some() {
        crate::secret("OW_SERVE_VIEW_TOKEN")?
    } else {
        env::var("OW_OBSERVE_TOKEN").unwrap_or_else(|_| crate::id())
    };
    let ui_address = ui
        .as_ref()
        .map(|l| l.local_addr())
        .transpose()?
        .map(|a| a.to_string())
        .unwrap_or_default();
    if !collect {
        let listener = runtime.context("Missing runtime listener")?;
        let server = crate::runtime(
            state,
            listener.local_addr()?.to_string(),
            ui_address,
            viewer,
            capture,
            None,
        )?;
        if ui.is_some() {
            println!(
                "Serve http://{}/#{}",
                server.observe.ui, server.observe.viewer
            );
        }
        return crate::run_runtime(server, listener, ui).await;
    }
    let telemetry = bind("telemetry", telemetry_port.unwrap_or(8091)).await?;
    let ingest = env::var("OW_OBSERVE_INGEST_TOKEN").unwrap_or_else(|_| crate::id());
    let destination =
        reqwest::Url::parse(&format!("http://{}/v1/traces", telemetry.local_addr()?))?;
    let listeners = openworker_observe::Listeners {
        ui,
        telemetry,
        combined,
        viewer: viewer.clone(),
        ingest: ingest.clone(),
    };
    let mut flags = vec!["--recorded-only".into()];
    if capture {
        flags.push("--capture-content".into());
    }
    if mode == "test"
        && project.is_none()
        && Path::new("openworker/quality/online-evaluations").is_dir()
    {
        project = Some("openworker".into());
    }
    if let Some(folder) = project {
        flags.extend(["--project".into(), folder]);
    }
    let observe_state = if combined {
        Some(crate::serve_root(state.clone())?.join("monitor"))
    } else {
        state.clone()
    };
    let db = match file {
        Some(p) => p,
        None => directory(observe_state, mode != "test")?,
    };
    flags.extend([
        "--mode".into(),
        if mode == "test" { "dev" } else { "prod" }.into(),
        "--db".into(),
        db.to_str().context("Use a UTF-8 path")?.into(),
    ]);
    let Some(listener) = runtime else {
        return openworker_observe::serve_with_listeners(flags, Some(listeners), |_| {
            Ok(axum::Router::new())
        })
        .await;
    };
    // Only publish the runtime once Monitor has validated its project and locked its own store.
    let (ready, start) = tokio::sync::oneshot::channel();
    let monitor =
        openworker_observe::serve_with_listeners(flags, Some(listeners), move |recorder| {
            let project = recorder.project().unwrap_or("serve").to_owned();
            let server = crate::runtime(
                state,
                listener.local_addr()?.to_string(),
                ui_address,
                viewer,
                capture,
                Some((destination, ingest, project)),
            )?;
            let extra = crate::inspection::combined_routes(server.clone());
            ready
                .send((server, listener))
                .map_err(|_| anyhow::anyhow!("Runtime startup cancelled"))?;
            Ok(extra)
        });
    tokio::select! {
        result=monitor=>result,
        result=async {
            let (server,listener)=start.await?;
            crate::run_runtime(server,listener,None).await
        }=>result,
    }
}
