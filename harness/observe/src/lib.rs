//! A single-user, loopback-only Observe process. The application owns agent execution.
mod api;
mod ci;
mod db;
mod eval;
pub use eval::validate as validate_rubric;
mod ingest;
mod jobs;
mod links;
mod monitor;
mod online;
mod overview;
pub use online::validate_project;
mod recorded;
mod recovery;
mod schedules;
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
pub use ci::quality;
pub use recorded::correlation_key;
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

impl App {
    fn choices(&self, service: &str) -> Result<Vec<(String, String)>> {
        if let Some(ws) = self.workspace.get() {
            return ws.versions(service);
        }
        Ok(if self.can_execute(service) {
            self.executors
                .iter()
                .map(|x| (x.clone(), x.clone()))
                .collect()
        } else {
            vec![]
        })
    }
    // Telemetry can describe a service, but cannot authorize executing it.
    fn can_execute(&self, service: &str) -> bool {
        !self.builtin
            && !self.perspectives
            && setting("OW_OBSERVE_EXECUTOR_URL").is_some()
            && setting("OW_OBSERVE_EXECUTOR_APP").as_deref() == Some(service)
    }
}
/// Optional local execution backend. Never discovered from span attributes.
pub trait Workspace: Send + Sync {
    fn versions(&self, service: &str) -> Result<Vec<(String, String)>>;
    fn execute(
        &self,
        service: String,
        pin: String,
        inputs: Vec<String>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send>>;
}
struct Config {
    workspace: std::sync::OnceLock<Arc<dyn Workspace>>,
    reserved_service: std::sync::OnceLock<String>,
    path: PathBuf,
    builtin: bool,
    capture: bool,
    perspectives: bool,
    project: Option<String>,
    directory: Option<online::definitions::Source>,
    production: bool,
    monitoring: bool,
    dashboard: bool,
    deployment: Option<String>,
    token: String,
    otlp: String,
    address: String,
    telemetry_address: String,
    combined: bool,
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
    let address = if req.uri().path() == "/v1/traces" {
        &app.telemetry_address
    } else {
        &app.address
    };
    if header("host") != address
        || (!header("origin").is_empty() && header("origin") != format!("http://{address}"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = req.uri().path();
    if !app.dashboard && (path == "/" || path.starts_with("/assets/")) {
        return StatusCode::NOT_FOUND.into_response();
    }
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
pub async fn asset(axum::extract::Path(path): axum::extract::Path<String>) -> Response {
    let (mime, data): (&str, &[u8]) = match path.as_str() {
        "Inter-OFL.txt" => ("text/plain", include_bytes!("../ui/Inter-OFL.txt")),
        "ui.css" => ("text/css", include_bytes!("../ui/ui.css")),
        "app.js" => ("text/javascript", include_bytes!("../ui/app.js")),
        "perspectives.css" => ("text/css", include_bytes!("../ui/perspectives.css")),
        "perspectives.js" => ("text/javascript", include_bytes!("../ui/perspectives.js")),
        "testing.css" => ("text/css", include_bytes!("../ui/testing.css")),
        "monitor.js" => ("text/javascript", include_bytes!("../ui/monitor.js")),
        "testing.js" => ("text/javascript", include_bytes!("../ui/testing.js")),
        "reports.js" => ("text/javascript", include_bytes!("../ui/reports.js")),
        "handoff.js" => ("text/javascript", include_bytes!("../ui/handoff.js")),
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
fn guarded(api: Router<App>, app: App) -> Router {
    api.layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(app.clone(), gate))
        .with_state(app)
}
fn traces() -> Router<App> {
    Router::new().route("/v1/traces", post(ingest::receive))
}
async fn index(State(app): State<App>) -> Html<String> {
    let mut html = include_str!("../ui/index.html").to_owned();
    let quality = r#"<script src="/assets/quality.js"></script>"#;
    if app.workspace.get().is_some() {
        html = html.replace("</head>",r#"<link rel="stylesheet" href="/workspace.css"></head>"#)
            .replace(quality,r#"<script src="/assets/quality.js" data-workspace="true"></script><script src="/workspace.js"></script>"#);
    } else if app.perspectives {
        let mut scripts =
            String::from(r#"<script src="/assets/quality.js" data-perspectives="true"></script>"#);
        for name in ["handoff", "perspectives", "testing", "monitor"] {
            scripts.push_str(&format!(r#"<script src="/assets/{name}.js"></script>"#));
        }
        if app.combined {
            html = html
                .replace("<body>", r#"<body data-runtime="true">"#)
                .replace("OpenWorker Observe</title>", "OpenWorker Serve</title>")
                .replace(
                    "</head>",
                    r#"<link rel="stylesheet" href="/runtime.css"></head>"#,
                );
            scripts.push_str(
                r#"<script src="/registration.js"></script><script src="/runtime.js"></script>"#,
            );
        }
        // reports starts the initial navigation after the optional adapters are installed.
        scripts.push_str(r#"<script src="/assets/reports.js"></script>"#);
        html = html.replace("</head>",r#"<link rel="stylesheet" href="/assets/perspectives.css"><link rel="stylesheet" href="/assets/testing.css"></head>"#)
            .replace(quality,&scripts);
    }
    Html(html)
}
fn router(app: App, split: bool) -> Router {
    let mut api = Router::new()
        .route("/", get(index))
        .route("/assets/:file", get(asset))
        .route("/api/sessions", get(api::sessions))
        .route("/api/session", get(api::session));
    if app.perspectives {
        api = api
            .route("/api/v1/archive", post(recovery::acknowledge))
            .route("/api/v1/overview", get(overview::index))
            .route("/api/v1/evidence", post(recorded::evidence));
        if app.monitoring {
            api = api
                .route("/api/v1/policy", post(online::pause))
                .route("/api/v1/monitor/:op", post(monitor::handle));
        }
        if !app.production {
            api = api.route("/api/v1/import", post(ingest::import)).route(
                "/api/v1/definitions/refresh",
                post(online::definitions::refresh),
            );
        }
    }
    if !app.builtin {
        if !split {
            api = api.merge(traces());
        }
        api = api
            .route("/api/v1/quality/:operation", post(recorded::handle))
            .route("/api/library", get(api::library))
            .route("/api/save", post(api::save))
            .route("/api/preview", post(eval::preview))
            .route("/api/experiment", post(jobs::experiment))
            .route("/api/run/:id", get(jobs::result))
            .route("/api/metrics", get(api::metrics));
        if !app.perspectives || app.production {
            api = api.route("/api/schedule", post(schedules::manage));
        }
        if !app.perspectives || app.monitoring {
            api = api.route("/api/scan", post(jobs::scan));
        }
    }
    guarded(api, app)
}
fn setting(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.trim().is_empty())
}
#[derive(Clone)]
pub struct Recorder(App);
impl Recorder {
    /// Reserve a service namespace against collisions with external OTLP producers.
    pub fn install(&self, ws: Arc<dyn Workspace>) -> Result<()> {
        self.0
            .workspace
            .set(ws)
            .map_err(|_| anyhow::anyhow!("Workspace already installed"))
    }
    pub fn reserve_service(&self, name: &str) -> Result<()> {
        self.0
            .reserved_service
            .set(name.to_owned())
            .map_err(|_| anyhow::anyhow!("Service already reserved"))
    }
    pub fn project(&self) -> Option<&str> {
        self.0.project.as_deref()
    }
    pub fn address(&self) -> &str {
        &self.0.address
    }
    pub fn captures_content(&self) -> bool {
        self.0.capture
    }
    pub fn operator(&self, v: &str) -> bool {
        self.0.token == v
    }
    pub fn credential_in_use(&self, value: &str) -> bool {
        value == self.0.token || value == self.0.otlp
    }
    pub async fn record(&self, batch: Value) -> Result<()> {
        ensure!(!self.0.builtin, "Read-only recording");
        self.0
            .query(move |c, a| ingest::ingest(c, serde_json::from_value(batch)?, a.capture, None))
            .await
    }
}

/// The standalone server pre-binds all requested sockets before opening any APIs.
/// Embedded SDK viewers keep the original single-listener entry point.
pub struct Listeners {
    pub ui: Option<tokio::net::TcpListener>,
    pub telemetry: tokio::net::TcpListener,
    pub combined: bool,
    pub viewer: String,
    pub ingest: String,
}

pub async fn serve(
    args: Vec<String>,
    extension: impl FnOnce(Recorder) -> Result<Router>,
) -> Result<()> {
    serve_with_listeners(args, None, extension).await
}

pub async fn serve_with_listeners(
    args: Vec<String>,
    listeners: Option<Listeners>,
    extension: impl FnOnce(Recorder) -> Result<Router>,
) -> Result<()> {
    let mut args = args.into_iter().peekable();
    if args.peek().is_some_and(|s| s == "quality") {
        return quality(args.skip(1).collect()).await;
    }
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
    let mut recorded_only = false;
    let mut dashboard = false;
    let mut monitor = false;
    let mut project = None;
    let mut mode = None;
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
            "--recorded-only" => recorded_only = true,
            "--dashboard" => dashboard = true,
            "--monitor" => monitor = true,
            "--project" if project.is_none() => {
                project = Some(online::load(std::path::Path::new(&value()?))?)
            }
            "--mode" => {
                ensure!(mode.is_none(), "Supply --mode once");
                let v = value()?;
                ensure!(
                    matches!(v.as_str(), "dev" | "prod"),
                    "Use --mode dev or prod"
                );
                recorded_only = true;
                mode = Some(v);
            }
            "--sdk" => child = true,
            "--version" => {
                println!("openworker-observe {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" | "-h" => {
                println!("openworker-observe [--db observe.sqlite | --recording sdk.sqlite --deployment NAME] [--port PORT] [--capture-content] [--recorded-only] [--mode dev|prod] [--project DIRECTORY] [--dashboard] [--monitor]\nopenworker-observe quality help\nopenworker-observe experiment URL FILE [--allow-execution]\nLoopback only. UI and OTLP credentials are printed once on startup.");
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
    ensure!(
        project.is_none() || recorded_only,
        "Project policies require recorded-only mode"
    );
    if recorded_only {
        ensure!(
            !builtin && setting("OW_OBSERVE_EXECUTOR_URL").is_none(),
            "Recorded-only mode cannot use a recording viewer or executor URL"
        );
    }
    ensure!(
        !monitor || recorded_only && project.is_some(),
        "--monitor requires --mode dev and an explicit project"
    );
    let path = path.unwrap_or_else(|| PathBuf::from("observe.sqlite"));
    let (listener, telemetry, combined, token, otlp) = match listeners {
        Some(l) => (l.ui, Some(l.telemetry), l.combined, l.viewer, l.ingest),
        None => (
            Some(tokio::net::TcpListener::bind(("127.0.0.1", port)).await?),
            None,
            false,
            setting("OW_OBSERVE_TOKEN")
                .filter(|_| !builtin)
                .unwrap_or_else(id),
            setting("OW_OBSERVE_INGEST_TOKEN").unwrap_or_else(id),
        ),
    };
    let address = listener
        .as_ref()
        .map(|l| l.local_addr())
        .transpose()?
        .map(|a| a.to_string())
        .unwrap_or_default();
    let telemetry_address = telemetry
        .as_ref()
        .map(|l| l.local_addr())
        .transpose()?
        .map(|a| a.to_string())
        .unwrap_or_else(|| address.clone());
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
        workspace: Default::default(),
        reserved_service: Default::default(),
        path,
        builtin,
        capture,
        perspectives: recorded_only,
        project: project.as_ref().map(|p| p.project.clone()),
        directory: match &project {
            Some(plan) if mode.as_deref() != Some("prod") => Some(plan.source()?),
            _ => None,
        },
        production: mode.as_deref() == Some("prod"),
        monitoring: monitor || mode.as_deref() == Some("prod"),
        dashboard: listener.is_some()
            && (telemetry.is_some() || mode.as_deref() != Some("prod") || dashboard),
        deployment,
        token,
        otlp,
        address,
        telemetry_address,
        combined,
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
        if recorded_only {
            // Explicit --db paths must not silently mix rehearsal and development traffic.
            let c = app.db()?;
            c.execute_batch("CREATE TABLE IF NOT EXISTS observe_mode(singleton INTEGER PRIMARY KEY CHECK(singleton=1), production INTEGER NOT NULL)")?;
            c.execute(
                "INSERT OR IGNORE INTO observe_mode VALUES(1,?)",
                [app.production],
            )?;
            let prod: bool = c.query_row(
                "SELECT production FROM observe_mode WHERE singleton=1",
                [],
                |r| r.get(0),
            )?;
            ensure!(prod==app.production,"This database belongs to the other Observe mode. Use a separate state directory or database.");
        }
        if let Some(plan) = project {
            online::install(&mut app.db()?, &app, plan)?;
        }
        recovery::recover(&mut app.db()?, recorded_only)?;
        Some(file)
    } else {
        None
    };
    let extra = extension(Recorder(app.clone()))?;
    if recorded_only {
        ensure!(
            app.workspace.get().is_none(),
            "Recorded-only mode cannot host an agent workspace"
        );
    }
    let url = format!("http://{}/#{}", app.address, app.token);
    if child {
        println!("{}", json!({"url":url}));
        api::sdk_channel(app.clone());
    } else {
        if app.dashboard {
            let name = if combined { "Serve" } else { "Observe" };
            println!("{name} {url}");
        } else if listener.is_some() {
            println!(
                "Observe API http://{}\nOperator bearer {}",
                app.address, app.token
            );
        }
        if !builtin {
            println!(
                "OTLP http://{}/v1/traces\nIngest bearer {}",
                app.telemetry_address, app.otlp
            );
        }
    }
    if !builtin {
        tokio::spawn(jobs::worker(app.clone()));
    }
    if let Some(collector) = telemetry {
        let ingest = guarded(traces(), app.clone());
        let ui = async move {
            match listener {
                Some(socket) => axum::serve(socket, router(app, true).merge(extra)).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            result = ui => result?,
            result = axum::serve(collector, ingest) => result?,
            _ = tokio::signal::ctrl_c() => (),
        }
    } else {
        axum::serve(
            listener.context("Missing listener")?,
            router(app, false).merge(extra),
        )
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    }
    Ok(())
}
