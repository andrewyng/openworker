# Agent harness SDK parity fixture

From harness, build the workspace versions of the host and server with
`cargo build -p openworker-sdk -p openworker-server --bin openworker-harness --bin openworker-server`
and build typescript-sdk with `npm ci && npm run build` there. Run
`node tests/parity/agent.mjs`. The decision client disconnects for five
minutes. Set PARITY_DELAY_MS=25 for the fast smoke check only. The model
is deterministic and loopback only. The callback owns a single temporary
file. It runs separately from the decision client. No production credentials.

## M0 baseline at da956059

| Concern | Managed start | Standalone connect | Cluster connect |
| --- | --- | --- | --- |
| Registration and model | registerTools, setModelProvider, createAgent | server/client/serve.mjs registration and immutable variant, server-owned endpoint | managed releases, catalog and model registry in server-reference/src/management.rs |
| Sessions | local runtime journal | SQLite revisions, runs and receipts in server/src/store.rs | PostgreSQL admission, submissions and service_run in store-postgres/src/service.rs |
| Approval | proposed callback with arguments | requireApproval gates model.request before arguments exist | runtime interactions via service controls, real executor deferred |
| Reconnect | resumeSession | resume, resumeRun, SSE and idempotent controls | service references, controls, events and scoped reads |
| Coding | explicit tools and workspace policy | application callback owner, separate 45 s RPC deadline | sandbox execution deferred to M10 |
| Long work | planning, memory, steering, teams | engine.rs disables planning, scheduling, memory and user questions | deployment features include teams and limits |
| Lifetime | shutdown stops child | disconnect leaves server running | disconnect leaves service running |

Local and Standalone approval and denial controls passed with a short delay.
The served baseline records a GAP when only the pre-turn gate is available.
The five-minute tool decision, durable proposal and per-tool replay cannot be
claimed at baseline. Run the long variant after enabling tool decisions.
Cluster's independent recording_queries integration test passed against two
HTTP processes and two disposable PostgreSQL databases. This covers scoped
read, revocation and outage behavior. The callback fixture is initially
unavailable in Cluster. Test the service boundary separately from M10.
Observe export is optional and must be tested separately from the file effect.

## M4 decision contract

With a current server the fixture requires the toolApprovals capability.
PARITY_BASELINE=1 permits measuring an older pre-turn-only server. Use
PARITY_CONTROLS=1 for an additional user question, reviewer escalation,
cancellation and disconnected handler check. PARITY_SERVED_ONLY=1 skips
the managed start control when iterating on the service. The long check
keeps the registration owner online, drops only the credentials-bearing
decision client, and recovers the same proposal with a fresh connection.

Run the PostgreSQL equivalent with an isolated local OW_PG_TEST_URL and
`PARITY_DELAY_MS=300000 cargo test -p openworker-store-postgres --test controls reconnect_before_tool_dispatch -- --ignored`.
The test executor applies a stored decision to a temporary file. The
PostgreSQL store handles binding validation, receipts and replay. This
exercise does not provision real Cluster workers. Those run in M10.

### Standalone registration

- Existing requireApproval asks before inference. Add toolApprovals to
  pause after the model proposes a call. These flags are independent.
  Old registrations keep their original behavior. A reviewerModel uses the
  configured provider and requires toolApprovals. Uncertain reviews wait
  for the operator. Enable askUser for questions.
- Respond using the exact interaction ID, four binding fields and a stable
  idempotency key. Approvals accept once or deny. Questions take text.
  The service checks the pinned handler lease and a 30-minute decision
  window. Waiting releases the execution permit. Application guards still
  run after authorization. The 45-second callback deadline starts at RPC
  dispatch. File versions must be checked by the workspace owner at write time.
- The SQLite service stores the proposal and response transactionally.
  The local application bearer represents one operator. A fresh decision
  client may resume. Losing the registration owner or restarting the
  whole server ends the outstanding run, since its handler lease is gone.
  Reconcile any started effect before retrying. This does not guarantee
  exactly-once external delivery.
- A completed turn can include denied or failed operations. Check
  interaction_resolved and tool_finished plus actual artifact evidence.
  A valid shell result with a nonzero exit is distinct from an RPC error.

## M5 coding exercise

Run `node tests/parity/coding.mjs` with Python 3 on PATH. The loopback model
scripts a checkout regression, an approved edit and a second test execution.
The application maps the session ID to a stable workspace object and owns
the exact check commands, text attachments and MCP client. The fixture
uses a test double for MCP. No live remote MCP service is required.
Run the PostgreSQL test executor with the controls command above, replacing
the test filter with checkout_edit_requires_current_decision_and_revision.

Use workspaceTools only in a trusted private directory with exclusive write
ownership. It accepts top-level, allowlisted regular files up to 48 KiB.
It checks the current revision before editing and refuses links, stale edits
and unknown sessions. Keep the same object until revocation. A callback
runs with the application's privileges. Even a fixed test command can run
code from the checkout. Use a separate execution boundary for untrusted
code. Standalone text attachment callbacks are distinct from native multipart
uploads, which remain capability-gated.

## M6 long assignments

Run `node tests/parity/workflow.mjs`. Enable workflow and toolApprovals
together on the registration. These options activate the runtime's session
plan, memory and history tools. Memory is scoped to the session's private
runtime. A fixed peer can receive an approved handoff via handoffTool.
Its session reference and submission ID are in the tool effect. Resume the
peer and check the outcome before claiming verification. Board tickets
remain application-owned. Cluster keeps its native team and worker APIs.

- Send a message with runAt (Unix milliseconds, up to 24 hours ahead)
  for a one-shot wake. It occupies that session's pending turn and can be
  cancelled. Keep the service and registration owner online. This is not
  a recurring job scheduler. An offline decision client can reattach.
- compactBefore asks the runtime to summarize earlier history before
  processing the next input. Inspect context_compaction for the outcome.
  Raw history remains available. The same summary quality checks apply.
- Use session.steer(run.id, text, noticeId) on an active turn. Reuse the
  same notice ID on retry. A queued receipt confirms admission only.
  Check steering_result for acceptance by the targeted runtime turn.
  Notices never roll into an unrelated assignment.

Run the PostgreSQL service contract tests with a disposable OW_PG_TEST_URL
and `cargo test -p openworker-store-postgres --test teams --test scheduling --test standalone_subagents -- --ignored`.

## M7 application compatibility

Build the TypeScript SDK with `npm --prefix typescript-sdk run build`.
Run `node tests/parity/application.mjs` for managed start and Standalone.
Use an isolated OW_PG_TEST_URL for
`cargo test -p openworker-server-reference --test sdk_parity -- --ignored --nocapture`.
This launches an authenticated API and a deterministic test worker using
the real PostgreSQL command and event stores. The worker starts with a
pre-admitted session. The API talks to the same Node application loop.
Run `sh tests/parity/package.sh` to check the packed consumer and type declarations.

| Application operation | Managed runtime | Standalone | Cluster |
| --- | --- | --- | --- |
| Bootstrap | setModelProvider, registerTools, createAgent | registerAgent and hold binding | use a managed agent and permitted runtime profile |
| Restore | agent.resumeSession | agent.resumeSession or service.resume | agent.resumeSession or service.resume |
| Interaction | session.respond | session.respond with bound decision | session.respond waits for worker receipt |
| Progress | run.events | run.events with cursor replay | run.events with cursor replay |
| Stop using service | shutdown | close own binding then disconnect | disconnect |

The test covers a common subset. Deployment administration, identity,
credential ownership, cancellation scope, native teams, resource provisioning
and process lifetime remain explicit. The CLI and live provider trials
belong to M8. Live Cluster sandbox qualification belongs to M10.
