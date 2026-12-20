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
