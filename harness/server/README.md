# OpenWorker Server · Test, Monitor and Serve

Use [Test](../observe/TEST.md) for agent development. Add --monitor with an explicit project for [local monitoring](../observe/MONITOR.md). Production keeps its separate database.

Use [Serve](SERVE.md) to host registered agents with the standalone runtime. Test and Monitor receive recordings and evaluate saved evidence. Use the [Observe walkthrough](../observe/README.md#development-and-production) for session tags, review and comparison. Use the [quality CLI](../../skills/openworker-observe/references/quality.md) to automate a run.

## Local use

Use [file-managed online evaluations](../observe/ONLINE-EVALS.md) to validate a project offline, check saved sessions and start headless monitoring.

Run `openworker-server` or `openworker-server --mode test` for Test. Open the private URL printed at startup. `openworker-server --mode monitor --project ./openworker` starts headless monitoring with file-managed policies. For a local rehearsal use the same command with `--dashboard --state-dir "$(mktemp -d)"` and send fresh synthetic traffic. The mode is fixed at startup. Each database is bound to one mode. The local endpoints bind to loopback. The operator credential has full access to every application in this database. Give producers only the separate OTLP ingest credential. Keep startup output private. Configure `--capture-content` only for evidence authorized for storage and grading.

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
