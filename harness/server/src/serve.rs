// The execution router and the read-only inspector have separate listeners and credentials.
mod callbacks;
mod workflow;
#[path = "registrations.rs"]
mod catalog;
mod inspection;

struct Server {
    root: PathBuf,
    services: openworker_sdk::services::HostServices,
    service_exports: Arc<tokio::sync::Semaphore>,
    service: String,
    token: String,
    observe: Delivery,
    active: Definition,
    connections: callbacks::Connections,
    slots: Arc<tokio::sync::Semaphore>,
    updates: tokio::sync::watch::Sender<u64>,
    _lock: std::fs::File,
}
type Shared = Arc<Server>;

struct Delivery {
    address: String,
    ui: String,
    viewer: String,
    project: Option<String>,
    capture: bool,
    destination: Option<(reqwest::Url, String)>,
    client: reqwest::Client,
}

impl Delivery {
    // A local collector belongs to this locked Serve store, even if the port
    // changes. Never drain a local queue into an external destination.
    fn destination_key(&self) -> Option<String> {
        self.destination
            .as_ref()
            .map(|(url, _)| match &self.project {
                Some(project) => digest(&format!("local-monitor:{project}")),
                None => digest(url.as_str()),
            })
    }
    fn address(&self) -> &str {
        &self.address
    }
    fn captures_content(&self) -> bool {
        self.capture
    }
    async fn record(&self, batch: Value) -> Result<()> {
        let (url, token) = self.destination.as_ref().context("Export disabled")?;
        let r = self
            .client
            .post(url.clone())
            .bearer_auth(token)
            .json(&batch)
            .send()
            .await?;
        ensure!(r.status().is_success(), "OTLP returned {}", r.status());
        Ok(())
    }
}

fn secret(name: &str) -> Result<String> {
    let value = env::var(name).unwrap_or_else(|_| format!("{}{}", id(), id()));
    ensure!(
        (32..=4096).contains(&value.len())
            && value.bytes().all(|b| b.is_ascii_graphic())
            && (name != "OW_SERVE_VIEW_TOKEN"
                || value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))),
        "Invalid {name}"
    );
    Ok(value)
}

fn serve_root(state: Option<PathBuf>) -> Result<PathBuf> {
    let root = match state {
        Some(p) => p,
        None => env::home_dir()
            .context("Use --state-dir")?
            .join(".openworker/server/serve"),
    };
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&root)?;
    let root = root.canonicalize()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            root.metadata()?.permissions().mode() & 0o077 == 0,
            "Select a private --state-dir (0700)"
        );
    }
    ensure!(
        !["observe.sqlite", "development.sqlite", "production.sqlite"]
            .iter()
            .any(|p| root.join(p).exists()),
        "Use a separate Serve state directory"
    );
    Ok(root)
}

fn runtime(
    state: Option<PathBuf>,
    address: String,
    ui: String,
    viewer: String,
    capture: bool,
    local: Option<(reqwest::Url, String, String)>,
) -> Result<Shared> {
    let root = serve_root(state)?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(root.join("server.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("Serve state already in use")?;
    let token = secret("OW_APP_TOKEN")?;
    ensure!(
        viewer.len() >= 24
            && viewer
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
        "Invalid viewer token"
    );
    ensure!(
        token != viewer,
        "Use distinct application and viewer tokens"
    );
    let project = local.as_ref().map(|(_, _, p)| p.clone());
    let destination = if let Some((url, key, _)) = local {
        ensure!(key != viewer && key != token, "Use a separate ingest token");
        Some((url, key))
    } else if let Ok(raw) = env::var("OW_SERVE_OTLP_URL") {
        let url = reqwest::Url::parse(&raw)?;
        ensure!(
            url.path() == "/v1/traces"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && (url.scheme() == "https"
                    || (url.scheme() == "http"
                        && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost")))),
            "Use a trusted OTLP /v1/traces URL"
        );
        let key = env::var("OW_OBSERVE_INGEST_TOKEN")
            .context("Set OW_OBSERVE_INGEST_TOKEN for export")?;
        ensure!(
            !key.trim().is_empty() && key != viewer && key != token,
            "Use a separate ingest token"
        );
        Some((url, key))
    } else {
        None
    };
    let active = Definition {
        family: String::new(),
        variation: String::new(),
        description: String::new(),
        skills: vec![],
        rules: vec![],
        tools: vec![],
        resources: schema(),
        registration: Default::default(),
        revision: 1,
        model: "default".into(),
        instructions: "Server defaults".into(),
        endpoint: env::var("OW_MODEL_URL").unwrap_or_else(|_| "http://127.0.0.1:11434/v1".into()),
        require_approval: false,
    };
    active.validate()?;

    let observe = Delivery {
        address,
        ui,
        project,
        viewer,
        capture,
        destination,
        client: reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?,
    };
    let service = store::init(&root, &active)?;
    let service_file = env::var_os("OW_SERVE_SERVICES_FILE").map(PathBuf::from);
    let services = openworker_sdk::services::HostServices::from_file(service_file.as_deref())?;
    let server = Arc::new(Server {
        services,
        service_exports: Arc::new(tokio::sync::Semaphore::new(8)),
        root,
        service,
        token,
        observe,
        active,
        connections: Default::default(),
        slots: Arc::new(tokio::sync::Semaphore::new(2)),
        updates: tokio::sync::watch::channel(0).0,
        _lock: lock,
    });
    Ok(server)
}

async fn run_runtime(
    server: Shared,
    listener: tokio::net::TcpListener,
    ui: Option<tokio::net::TcpListener>,
) -> Result<()> {
    let router = api::routes(server.clone());
    println!(
        "Server http://{}\nApp bearer {}",
        server.observe.address(),
        server.token
    );
    engine::start(server.clone());
    let dashboard = async move {
        match ui {
            Some(socket) => axum::serve(socket, inspection::routes(server)).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        result=axum::serve(listener,router)=>result?,
        result=dashboard=>result?,
        _=tokio::signal::ctrl_c()=>(),
    }
    Ok(())
}
