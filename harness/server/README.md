# OpenWorker Agent harness Server · Test, Monitor and Serve

## Build from a Git checkout

Use a full source checkout that includes `harness/` and `surfaces/gui/`. Install Rust via rustup and the native build tools for your platform. The [toolchain file](../rust-toolchain.toml) pins the Rust version. On macOS use Xcode Command Line Tools. On Ubuntu install `build-essential`, `pkg-config` and `libssl-dev`. See the [Windows prerequisites](../WINDOWS.md) for MSVC.

From the repository root, enter the Rust workspace and build just the server.

```sh
cd harness
cargo build --locked --release -p openworker-server
```

The executable is `target/release/openworker-server` (`openworker-server.exe` on Windows). The Rust runtime and dashboard assets are built in. Building and starting the server requires no Node.js, npm, Docker or separate runtime installation. The first build downloads Rust dependencies if they are not cached.

```sh
./target/release/openworker-server --capabilities
./target/release/openworker-server --serve
```

Open the private dashboard address printed at startup. The Agents page shows registrations once an application connects. For inference, set `OW_MODEL_URL` to the provider's Chat Completions base URL before starting Serve. See [Serve setup and SDK registration](SERVE.md) for credentials and a client example.

## Startup modes

Choose a role at launch. The dashboard never changes what the process can execute.

| Command | SDK runtime | OTLP/HTTP | Dashboard and operator APIs |
|---|---|---|---|
| `openworker-server` | Off | 8091 | [Test](../observe/TEST.md) on 8092 |
| `openworker-server --monitor` | Off | 8091 | [Monitor](../observe/MONITOR.md) on 8092 |
| `openworker-server --serve` | 8090 | 8091 | [Serve with Monitor](SERVE.md) on 8092 |
| `openworker-server --only-serve` | 8090 | Off | Read-only Serve on 8092 |

Use `--runtime-port`, `--telemetry-port` and `--ui-port` to change active listeners. Choose 0 for an available port. All bind to 127.0.0.1. Use `--headless` to omit the dashboard, including its APIs. Background checks continue. Set distinct ports and private state directories when running multiple instances on one host.

- Give the application the runtime URL and `OW_APP_TOKEN`. Keep the telemetry endpoint independent of `Harness.connect()`.
- Send OTLP/HTTP traces to `http://127.0.0.1:8091/v1/traces` with the separate `OW_OBSERVE_INGEST_TOKEN`. A producer does not need SDK credentials.
- Use the private dashboard address printed at startup. The [quality CLI](../../skills/openworker-observe/references/quality.md) connects to the UI port. Protect startup output. Set `OW_OBSERVE_TOKEN` for a persistent operator credential. Serve prefers `OW_SERVE_VIEW_TOKEN` when set. The combined operator can review and grade sessions but cannot execute agents through the dashboard.

## Local use

Start `openworker-server --monitor --project ./openworker` to apply [file-managed online evaluations](../observe/ONLINE-EVALS.md). For unattended monitoring add `--headless`. Use `--capture-content` only for evidence authorized for storage and grading. Test and Monitor keep separate databases. The legacy `--mode dev|prod|test|monitor|serve` spellings map to the corresponding new role. Use `--only-serve` for the previous runtime-only behavior. The old `--port` sets the runtime port when serving and the UI port otherwise. It never selects the telemetry port.

State defaults to `~/.openworker/server/development.sqlite` or `production.sqlite`. Use `--state-dir` for a separate private directory, or `--db` for an explicit path. On Unix use a directory with permissions 0700. Use distinct files for independent projects or trust boundaries. Service names organize the view. The same local operator can access all services. Test and Monitor do not need an agent provider key, an installed SDK, runtime helper, executor service, Docker or Kubernetes. Model checks require a configured judge.

## Previous recorded-only packaging workflow

**Paused for the three-role server.** The previous npm check intentionally rejects execution-capable binaries. Use the [native build instructions](SERVE.md) for this local build.

From `harness/`, use the repository Rust toolchain and Node 20 or later. This creates a private launcher and a matching platform archive. The installer checks both archives and the launcher checks the installed native binary. The test uses an empty cache and disables install scripts.

```sh
cargo build --locked --release -p openworker-server
work=$(mktemp -d)
node server/npm/pack.mjs target/release/openworker-server "$work/packages"
node server/npm/check.mjs "$work/packages"
mkdir "$work/client"
cd "$work/client"
npm init -y
npm install --offline --ignore-scripts --save-dev ../packages/*.tgz
npx --offline openworker-server --version
```

To test an actual upgrade, set `PREVIOUS_SERVER_BIN` to an earlier executable supporting `--mode dev --db` before running the check. Otherwise the check exercises a same-build snapshot and restart. The separate manual CI workflow checks native targets without publishing. These packages are for local qualification only.

## Migrate a previous Observe database

Stop the old monitor first to prevent duplicate grading. Retain the original state directory, including the service catalog and drafts. Use a fresh destination in a private directory.

```sh
openworker-server migrate /private/old/observe.sqlite /private/new/development.sqlite
openworker-server --db /private/new/development.sqlite
```

Migration copies an Observe v1 SQLite snapshot, verifies integrity and refuses an existing destination. On startup, before workers start, the server holds legacy replay jobs, execution schedules and requests without verified grading consent. Open **Evaluations** to inspect held entries and archive them. Archiving never schedules new work. Create a fresh saved-answer evaluation and authorize the estimated per-run judge calls separately. A changed online judge requires saving a new policy revision. Daily reservations include interrupted calls. Running jobs interrupted by a crash are marked interrupted to avoid repeating external calls automatically. An eligible missed schedule runs once on restart.

For rollback, stop the new server and open the untouched original database with the prior binary. New reviews and results stay in the new database. The original can still contain active execution jobs. Check those authorizations before enabling its workers. The old agent definitions, drafts, project adapters and export workflow stay in the [combined preview](COMBINED-PREVIEW.md). Test and Monitor do not run agent definitions. Serve accepts registrations from the connected application.
