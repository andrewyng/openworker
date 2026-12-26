# Run a standalone agent service locally

Use [one executable](README.md) for four startup roles. `--serve` runs the standalone runtime and Monitor together. `--only-serve` runs the runtime and its read-only Agents and Sessions console. Both accept `--headless` to turn off the dashboard listener.

For sessions with built-in memory, opt in to automatic recall at session
creation with `memory: { autoRecall: {} }`. Standalone Serve persists that
choice on reconnect. See the [memory guide](../harness-sdk/README.md#memory-providers-and-conversation-sinks)
for limits and retention behavior.

## Application services

Set `OW_SERVE_SERVICES_FILE` to the path of a JSON file before starting Serve.
Every application connected to this host can invoke all configured methods,
including PII unmask. See the [configuration example](../../docs/harness/guides/application-services.md#standalone-serve).
Restart Serve to apply changes. Removing a definition removes it on restart.

## Start Serve

Build from the repository's `harness` directory. Use the optimized build for interactive testing.

```sh
cargo build --locked --release -p openworker-server
OW_MODEL_URL=http://127.0.0.1:11434/v1 target/release/openworker-server --serve --runtime-port 8090 --telemetry-port 8091 --ui-port 8092
```

Set `OW_MODEL_URL` to your Chat Completions base URL. Set `OW_MODEL_KEY` in the server environment when required. Use HTTPS for remote providers. The agent selects the model. No sibling runtime executable or Kubernetes installation is needed for SDK callbacks.

Open the private Serve dashboard URL printed on startup. Give the **application** the separate app bearer as `OW_APP_TOKEN`. The companion uses the same SDK service handle as any connected session. To keep credentials stable across restarts, supply distinct random `OW_APP_TOKEN` and `OW_SERVE_VIEW_TOKEN` values before starting Serve. Use 32 or more URL-safe characters. Protect startup output. Copied page links omit the credential and work in an already authorized tab.

## Connect an application

Use Node 20.3 or later and the SDK built from this checkout. Older SDKs can call the [portable registration helper](../typescript-sdk/src/registration.mjs) with their connected Service handle. The original [source import](client/serve.mjs) remains available in the repository. Use a stable, lowercase agent name containing letters, digits and hyphens. Supply your model ID as `MODEL`.

```js
import { Harness } from '@openworkerai/harness-sdk';

const service = await Harness.connect({
  url: 'http://127.0.0.1:8090',
  namespace: 'default',
  credentials: { tokenEnv: 'OW_APP_TOKEN' },
});
const binding = await service.registerAgent({
  name: 'support',
  variation: 'Policy first',
  model: process.env.MODEL,
  instructions: 'Look up the requested fare using read_fare before answering.',
  tools: {
    read_fare: {
      description: 'Read one of the sample fares.',
      inputSchema: {
        type: 'object', properties: { fare: { type: 'string' } },
        required: ['fare'], additionalProperties: false,
      },
      guard: {
        name: 'Known fares only', method: 'Code',
        description: 'Only the two sample fare classes can be read.',
        check: ({ fare }) => ({ allow: ['flex', 'saver'].includes(fare), reason: 'Unknown fare' }),
      },
      execute: ({ fare }) => ({ fare, refundable: fare === 'flex' }),
    },
  },
  checks: {
    'Consulted the fare': ({ effects }) => ({
      pass: effects.some(e => e.tool === 'read_fare' && e.outcome === 'ok'),
    }),
  },
});
try {
  const session = await binding.agent.newSession();
  const turn = await session.send('Is my flex fare refundable?');
  console.log((await turn.result()).finalOutput);
} finally {
  await binding.close();
  service.disconnect();
}
```

For a long-running application, keep the binding open across sessions. Observe `binding.done` for connection loss. On shutdown close the binding before disconnecting. For a new connection register the same descriptor to resume its current revision. A changed descriptor creates a new revision. Bump a tool's `version` when the implementation changes. An old session retains its pin and cannot run on a different revision. One active registration owns each agent and variation. All connected clients sharing the app bearer are trusted peers.

## Decisions and reconnects

Set `toolApprovals: true` to see each proposed tool and its arguments before dispatch.
The optional `reviewerModel` uses the server's configured provider. Uncertain decisions
wait for the application. `requireApproval: true` separately gates the entire model
request. Both can be enabled. The read-only console cannot authorize a call.

Keep the binding alive while a separate decision client disconnects. Save the session
reference and the run's submission ID. A new connected client can call
`service.resume(reference)` and `session.resumeRun(submissionId)`. Read
`run.result()` again after responding to an interruption. For example, this
handler declines a proposed action and leaves other interactions for the host.

```js
const result = await run.result();
const item = result.interruptions[0];
if (item?.kind === 'approval') {
  await session.respond(item, { decision: 'deny' });
}
```

Display the tool and arguments from the pending call before approving. Treat a
completed conversation and verified tool effects separately. The same application
loop works with a locally started agent and with a connected service. See the
[shared example](../tests/parity/application.mjs) and [qualification guide](../tests/parity/README.md).
Use `shutdown()` for a runtime you started. Use `disconnect()` to detach from a
running service. For Cluster use the existing managed release and worker policies.
Use `service.capabilities.features` to check optional features before requesting
them. The service rejects unsupported registration and decision options.

## Monitor a served agent

For automatic grading pass `--project ./openworker` to `--serve`. Use the manifest ID as the service name and project ID in policies. The registered SDK name is the agent ID. Match the session tag if a policy requires one. Without a project the runtime uses the service name `serve` and accepts independent OTLP traffic. Only configured policies grade automatically.

The same dashboard shows **Agents → Configuration**, **Sessions → Runtime**, and **Sessions → Monitored**. Runtime lists active and historical executions. Monitor shows received traces, traffic charts, post-run grades, review and reports. Use the project picker to inspect separate telemetry services. A service that only supplies telemetry has no SDK configuration panel.

The execution database stays under the Serve state root and the Monitor database lives in its own `monitor/` subdirectory. The outbox submits completed turns to the local OTLP listener with stable IDs. The app may send its own spans independently. Avoid exporting the same turn twice. Turns recorded with local monitoring off are never backfilled. Keep the same state root and project ID to resume queued local deliveries.

## Check a session

In Serve-only, expand an agent to see variations, tool schemas, pre-tool guards and inline checks. Select a count to see matching sessions. Inspect the Trace, Transcript and Checks tabs. A guard may block a tool and the conversation can still complete. A failing inline check is a separate event. Only the latest 1,000 sessions active in the selected window contribute to the list and metrics. The UI shows a warning if that limit is reached.

Use a private state directory, by default `~/.openworker/server/serve`. The server persists session content and evidence on disk to support execution and recovery. Protect the directory even with capture disabled. By default the viewer and OTLP exporter omit message and tool content. Add `--capture-content` at startup only for data you can share. Instructions, tool schemas, labels and identifiers remain visible. Keep secrets out of them.

For an external collector, select `--only-serve` and start a separate Test or Monitor instance with its own state and ports. The runtime uses the agent family for the external service and project ID. Set `OW_SERVE_OTLP_URL` to its printed HTTP endpoint including `/v1/traces` and `OW_OBSERVE_INGEST_TOKEN` to its ingest bearer in the Serve environment. Enable capture in both processes for content-based checks. The receiver can be offline during a turn. The outbox retries delivery with stable span IDs and a delay capped at 30 seconds. Changing destination does not redirect previously queued turns. Turns started with export off stay local.

## Callback ownership

The helper sends descriptors only. It runs guards, handlers and checks inside the app. A guard must explicitly allow a call. The method label describes the app's implementation. Use an application-level idempotency key for external effects. Polling renews a 15-second lease. Callback waits are bounded to 45 seconds. Honor the supplied abort signal. Cancellation cannot undo an external action. If an in-flight result is lost, inspect the external system before retrying. Serve never transfers that callback to another connection. Use a stable SDK submission idempotency key when retrying the same user request.

## Local verification

Build the SDK's existing JavaScript output with `npm --prefix typescript-sdk run build` if needed. Set `OBSERVE_PLAYWRIGHT` to a local Playwright installation to include the browser check. Set `SHOTS` to a private screenshot directory if desired.

```sh
SERVER_BIN="$PWD/target/release/openworker-server" node server/tests/serve.mjs
```
