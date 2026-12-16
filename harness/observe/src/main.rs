//! A single-user, loopback-only Observe process. The application owns agent execution.
mod api;
mod ci;
mod db;
mod eval;
mod ingest;
mod jobs;
use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{header, Request, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env,
    path::PathBuf,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
#[derive(Clone)]
struct App(Arc<Config>);
struct Config {
    path: PathBuf,
    builtin: bool,
    capture: bool,
    deployment: Option<String>,
    token: String,
    otlp: String,
    address: String,
    judge: Option<String>,
    model: String,
    executors: Vec<String>,
    client: reqwest::Client,
    work: tokio::sync::Semaphore,
    // Optional evidence from the local SDK. Never append content to the metadata recorder.
    evidence: std::sync::Mutex<std::collections::VecDeque<Value>>,
}
impl std::ops::Deref for App {
    type Target = Config;
    fn deref(&self) -> &Config {
        &self.0
    }
}
#[derive(Debug)]
struct Problem(StatusCode, String);
impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for Problem {
    fn from(err: anyhow::Error) -> Self {
        if err.downcast_ref::<rusqlite::Error>().is_some() {
            return Self(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Storage operation failed".into(),
            );
        }
        Self(StatusCode::BAD_REQUEST, err.to_string())
    }
}
type Reply = std::result::Result<Json<Value>, Problem>;

async fn gate(State(app): State<App>, req: Request<Body>, next: Next) -> Response {
    let headers = req.headers();
    let header = |k: &str| headers.get(k).and_then(|s| s.to_str().ok()).unwrap_or("");
    if header("host") != app.address
        || (!header("origin").is_empty() && header("origin") != format!("http://{}", app.address))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = req.uri().path();
    if path.starts_with("/api/") || path == "/v1/traces" {
        let token = if path == "/v1/traces" {
            &app.otlp
        } else {
            &app.token
        };
        if header("authorization").strip_prefix("Bearer ") != Some(token.as_str()) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'".parse().unwrap());
    res
}
async fn asset(axum::extract::Path(path): axum::extract::Path<String>) -> Response {
    let (mime, data): (&str, &[u8]) = match path.as_str() {
        "Inter-OFL.txt" => ("text/plain", include_bytes!("../ui/Inter-OFL.txt")),
        "ui.css" => ("text/css", include_bytes!("../ui/ui.css")),
        "app.js" => ("text/javascript", include_bytes!("../ui/app.js")),
        "quality.js" => ("text/javascript", include_bytes!("../ui/quality.js")),
        "inter-400.woff2" => (
            "font/woff2",
            include_bytes!("../../../surfaces/gui/src/fonts/inter-400.woff2"),
        ),
        "inter-500.woff2" => (
            "font/woff2",
            include_bytes!("../../../surfaces/gui/src/fonts/inter-500.woff2"),
        ),
        "inter-600.woff2" => (
            "font/woff2",
            include_bytes!("../../../surfaces/gui/src/fonts/inter-600.woff2"),
        ),
        "inter-700.woff2" => (
            "font/woff2",
            include_bytes!("../../../surfaces/gui/src/fonts/inter-700.woff2"),
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, mime)], data).into_response()
}
fn router(app: App) -> Router {
    let mut api = Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../ui/index.html")) }),
        )
        .route("/assets/:file", get(asset))
        .route("/api/sessions", get(api::sessions))
        .route("/api/session", get(api::session));
    if !app.builtin {
        api = api
            .route("/v1/traces", post(ingest::receive))
            .route("/api/library", get(api::library))
            .route("/api/save", post(api::save))
            .route("/api/preview", post(eval::preview))
            .route("/api/experiment", post(jobs::experiment))
            .route("/api/run/:id", get(jobs::result))
            .route("/api/scan", post(jobs::scan))
            .route("/api/metrics", get(api::metrics));
    }
    api.layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(app.clone(), gate))
        .with_state(app)
}
fn setting(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.trim().is_empty())
}
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let mut args = env::args().skip(1).peekable();
    if args.peek().is_some_and(|s| s == "experiment") {
        args.next();
        match ci::experiment(args.collect()).await {
            Ok(true) => return Ok(()),
            Ok(false) => std::process::exit(1),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2)
            }
        }
    }
    let (mut builtin, mut capture, mut deployment, mut path, mut port, mut child) =
        (false, false, None, None, 0u16, false);
    while let Some(arg) = args.next() {
        let mut value = || args.next().context("Missing option value");
        match arg.as_str() {
            "--recording" => {
                ensure!(path.is_none(), "Choose one database");
                builtin = true;
                path = Some(PathBuf::from(value()?))
            }
            "--db" => {
                ensure!(path.is_none(), "Choose one database");
                path = Some(PathBuf::from(value()?))
            }
            "--deployment" => deployment = Some(value()?),
            "--port" => port = value()?.parse()?,
            "--capture-content" => capture = true,
            "--sdk" => child = true,
            "--version" => {
                println!("openworker-observe {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" | "-h" => {
                println!("openworker-observe [--db observe.sqlite | --recording sdk.sqlite --deployment NAME] [--port PORT] [--capture-content]\nopenworker-observe experiment URL FILE [--allow-execution]\nLoopback only. UI and OTLP credentials are printed once on startup.");
                return Ok(());
            }
            _ => bail!("Unknown option. See --help"),
        }
    }
    ensure!(
        !builtin || !capture,
        "Recording mode uses the SDK evidence policy"
    );
    ensure!(
        builtin || (!child && deployment.is_none()),
        "SDK options require --recording"
    );
    let path = path.unwrap_or_else(|| PathBuf::from("observe.sqlite"));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let address = listener.local_addr()?.to_string();
    let token = setting("OW_OBSERVE_TOKEN")
        .filter(|_| !builtin)
        .unwrap_or_else(id);
    let otlp = setting("OW_OBSERVE_INGEST_TOKEN").unwrap_or_else(id);
    ensure!(
        token.len() >= 24
            && otlp.len() >= 24
            && token != otlp
            && [&token, &otlp].iter().all(|v| v
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))),
        "Set distinct URL-safe tokens of at least 24 characters"
    );
    if !builtin {
        for key in ["OW_OBSERVE_JUDGE_URL", "OW_OBSERVE_EXECUTOR_URL"] {
            if let Some(url) = setting(key) {
                ci::endpoint(&url)?;
            }
        }
    }
    let app = App(Arc::new(Config {
        path,
        builtin,
        capture,
        deployment,
        token,
        otlp,
        address,
        judge: setting("OW_OBSERVE_JUDGE_URL"),
        model: setting("OW_OBSERVE_JUDGE_MODEL").unwrap_or_default(),
        executors: setting("OW_OBSERVE_VERSIONS")
            .map(|s| {
                s.split(',')
                    .map(|n| n.trim().to_string())
                    .filter(|n| !n.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        client: reqwest::Client::builder()
            .timeout(Duration::from_secs(90))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
        evidence: Default::default(),
        work: tokio::sync::Semaphore::new(2),
    }));
    app.initialize()?;
    let _lock = if !builtin {
        let mut lock = app.path.canonicalize()?.into_os_string();
        lock.push(".observe.lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        fs2::FileExt::try_lock_exclusive(&file)
            .context("Observe is already running on this file")?;
        let conn = app.db()?;
        conn.execute_batch("UPDATE runs SET state='interrupted' WHERE state='running'; UPDATE online SET status='interrupted' WHERE status='running';")?;
        Some(file)
    } else {
        None
    };
    let url = format!("http://{}/#{}", app.address, app.token);
    if child {
        println!("{}", json!({"url":url}));
        api::sdk_channel(app.clone());
    } else {
        println!("Observe {url}");
        if !builtin {
            println!(
                "OTLP http://{}/v1/traces\nIngest bearer {}",
                app.address, app.otlp
            );
        }
    }
    if !builtin {
        tokio::spawn(jobs::worker(app.clone()));
    }
    axum::serve(listener, router(app))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
