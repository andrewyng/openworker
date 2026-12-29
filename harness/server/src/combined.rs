use openworker_observe::Recorder;
mod backup;
mod catalog;
mod drafts;
mod project_cli;
mod projects;
mod registry;
mod release;
mod replay;
mod sources;
mod workspace;

struct Server {
    registry: registry::Registry,
    root: PathBuf,
    service: String,
    token: String,
    observe: Recorder,
    active: Definition,
    slots: Arc<tokio::sync::Semaphore>,
    updates: tokio::sync::watch::Sender<u64>,
    _lock: std::fs::File,
}
type Shared = Arc<Server>;
#[tokio::main]
async fn main() -> Result<()> {
    if env::args().nth(1).as_deref() == Some("--mode") {
        return openworker_observe::serve(env::args().skip(1).collect(), |_| Ok(Router::new()))
            .await;
    }
    if env::args().nth(1).as_deref() == Some("observe") {
        let args = std::iter::once("--recorded-only".to_owned())
            .chain(env::args().skip(2))
            .collect();
        return openworker_observe::serve(args, |_| Ok(Router::new())).await;
    }
    if env::args().nth(1).as_deref() == Some("quality") {
        return openworker_observe::quality(env::args().skip(2).collect()).await;
    }
    if env::args().nth(1).as_deref() == Some("project") {
        return project_cli::main().await;
    }
    let mut args = env::args().skip(1);
    let mut root = None;
    let mut transfer = None;
    let mut port = 0u16;
    let mut capture = false;
    let mut config = None;
    let mut workspace_path = None;
    let mut allowed = vec![];
    let mut approval = false;
    while let Some(arg) = args.next() {
        let mut value = || args.next().context("Missing argument");
        match arg.as_str() {
            "--state-dir" => root = Some(PathBuf::from(value()?)),
            "--backup-to" | "--restore-from" => {
                ensure!(transfer.is_none(), "Choose one transfer operation");
                transfer = Some((arg == "--restore-from", PathBuf::from(value()?)));
            }
            "--port" => port = value()?.parse()?,
            "--capture-content" => capture = true,
            "--workspace" => workspace_path = Some(PathBuf::from(value()?)),
            "--allow-dir" => allowed.push(PathBuf::from(value()?)),
            "--config" => config = Some(value()?),
            "--require-approval" => approval = true,
            "-V" | "--version" => {
                println!("openworker-server {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "-h" | "--help" => {
                println!("openworker-server [--state-dir DIR] [--workspace FILE] [--allow-dir DIR] [--config FILE] [--port PORT] [--capture-content] [--require-approval]\nRecorded evidence: openworker-server observe --help or openworker-server quality help\nProjects: openworker-server project help\nOffline: --state-dir DIR --backup-to NEW_DIR or --state-dir NEW_DIR --restore-from BACKUP\nLocal preview. Uses a Chat Completions model. Set OW_MODEL_URL, OW_MODEL and optionally OW_MODEL_KEY. Default is llama3.2:1b on local Ollama. Keep the printed credentials private.");
                return Ok(());
            }
            _ => bail!("Unknown option. See --help"),
        }
    }
    let root = match root {
        Some(p) => p,
        None => PathBuf::from(
            env::var_os("HOME")
                .or_else(|| env::var_os("USERPROFILE"))
                .context("Supply --state-dir")?,
        )
        .join(".openworker/server"),
    };
    if let Some((restore, path)) = transfer {
        return if restore {
            backup::transfer(&path, &root, true)
        } else {
            backup::transfer(&root, &path, false)
        };
    }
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
            "Use a private --state-dir (mode 700)"
        );
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("server.lock"))?;
    fs2::FileExt::try_lock_exclusive(&file).context("Server state is already in use")?;
    let mut active = if let Some(file) = config {
        serde_json::from_slice::<Definition>(&std::fs::read(file)?)?
    } else {
        Definition {
            family: seed_family(),
            variation: seed_label(),
            description: String::new(),
            tools: vec![],
            skills: vec![],
            rules: vec![],
            resources: schema(),
            revision: 1,
            instructions: "You are a concise support assistant. Ask for missing details and never invent a policy or a case number.".into(),
            model: env::var("OW_MODEL").unwrap_or_else(|_| "llama3.2:1b".into()),
            endpoint: env::var("OW_MODEL_URL").unwrap_or_else(|_| "http://127.0.0.1:11434/v1".into()),
            require_approval: false,
        }
    };
    active.require_approval |= approval;
    active.validate()?;
    ensure!(
        active.family == seed_family() && active.variation == seed_label(),
        "Use the agent catalog for named variations"
    );
    capabilities::validate(&active)?;
    let token = env::var("OW_APP_TOKEN").unwrap_or_else(|_| format!("{}{}", id(), id()));
    let mut options = vec![
        "--db".into(),
        root.join("observe.sqlite")
            .to_str()
            .context("State path must be UTF-8")?
            .into(),
        "--port".into(),
        port.to_string(),
    ];
    if capture {
        options.push("--capture-content".into())
    }
    openworker_observe::serve(options, move |observe| {
        ensure!(
            (32..=4096).contains(&token.len())
                && token.bytes().all(|v| v.is_ascii_graphic())
                && !observe.credential_in_use(&token),
            "Set a distinct OW_APP_TOKEN of at least 32 characters"
        );
        observe.reserve_service("support-assistant")?;
        let service = store::init(&root, &active)?;
        let registry = registry::discover(&root, workspace_path, allowed)?;
        let server = Arc::new(Server {
            registry,
            service,
            root,
            active,
            token,
            observe,
            slots: Arc::new(tokio::sync::Semaphore::new(2)),
            updates: tokio::sync::watch::channel(0).0,
            _lock: file,
        });
        println!(
            "Server http://{}\nNamespace default\nApp bearer {}\nAgent {} · {}",
            server.observe.address(),
            server.token,
            server.active.name(),
            server.active.model
        );
        server
            .observe
            .install(Arc::new(replay::Bridge(Arc::downgrade(&server))))?;
        registry::initialize(&server)?;
        engine::start(server.clone());
        Ok(api::routes(server.clone()).merge(workspace::routes(server)))
    })
    .await
}
