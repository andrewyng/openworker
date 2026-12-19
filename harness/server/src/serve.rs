// The execution router and the read-only inspector share a listener, never an identity.
mod callbacks;
#[path = "registrations.rs"]
mod catalog;
mod inspection;

struct Server {
    root: PathBuf,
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
    viewer: String,
    capture: bool,
    destination: Option<(reqwest::Url, String)>,
    client: reqwest::Client,
}

impl Delivery {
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

async fn serve(state: Option<PathBuf>, port: u16, capture: bool) -> Result<()> {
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
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .read(true)
        .open(root.join("server.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("Serve state already in use")?;
    ensure!(
        !["observe.sqlite", "development.sqlite", "production.sqlite"]
            .iter()
            .any(|p| root.join(p).exists()),
        "Use a separate Serve state directory"
    );
    let token = secret("OW_APP_TOKEN")?;
    let viewer = secret("OW_SERVE_VIEW_TOKEN")?;
    ensure!(
        token != viewer,
        "Use distinct application and viewer tokens"
    );
    let destination = if let Ok(raw) = env::var("OW_SERVE_OTLP_URL") {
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
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let address = listener.local_addr()?.to_string();
    let observe = Delivery {
        address,
        viewer,
        capture,
        destination,
        client: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?,
    };
    let service = store::init(&root, &active)?;
    let server = Arc::new(Server {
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
    let router = inspection::routes(server.clone()).merge(api::routes(server.clone()));
    println!(
        "Serve http://{}/#{}\nServer http://{}\nApp bearer {}",
        server.observe.address(),
        server.observe.viewer,
        server.observe.address(),
        server.token
    );
    engine::start(server);
    axum::serve(listener, router).await?;
    Ok(())
}
