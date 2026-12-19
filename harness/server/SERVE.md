# Run a standalone agent service locally

Use one native executable per process. Test is the default. Monitor grades recorded traffic and can run headless. Serve hosts SDK-registered agents and exposes a read-only console with Agents and Sessions. Choose the role at startup.

## Start Serve

Build from the repository's `harness` directory. Use the optimized build for interactive testing.

```sh
cargo build --locked --release -p openworker-server
OW_MODEL_URL=http://127.0.0.1:11434/v1 target/release/openworker-server --mode serve --port 8090
```

Set `OW_MODEL_URL` to your Chat Completions base URL. Set `OW_MODEL_KEY` in the server environment when required. Use HTTPS for remote providers. The agent selects the model. No sibling runtime executable or Kubernetes installation is needed for SDK callbacks.

Open the private Serve URL printed on startup. Give the **application** the separate app bearer as `OW_APP_TOKEN`. The companion uses the same SDK service handle as any connected session. To keep credentials stable across restarts, supply distinct random `OW_APP_TOKEN` and `OW_SERVE_VIEW_TOKEN` values before starting Serve. Use 32 or more URL-safe characters. Protect startup output. Copied page links omit the credential and work in an already authorized tab.

## Connect an application

Use Node 20.3 or later, the existing `@openworkerai/harness-sdk` and [the local registration helper](client/serve.mjs). The helper is part of this source tree. Adjust its import path for your app. Use a stable, lowercase agent name containing letters, digits and hyphens. Supply your model ID as `MODEL`.

```js
import { Harness } from '@openworkerai/harness-sdk';
import { registerAgent } from './server/client/serve.mjs';

const service = await Harness.connect({
  url: 'http://127.0.0.1:8090',
  namespace: 'default',
  credentials: { tokenEnv: 'OW_APP_TOKEN' },
});
const binding = await registerAgent(service, {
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

An optional `requireApproval: true` pauses each turn before inference. Use the SDK's interaction binding and `control` receipt as shown in [the service test](tests/serve.mjs). The read-only console cannot approve turns.

## Check a session

Expand an agent to see variations, tool schemas, pre-tool guards and inline checks. Select a count to see matching sessions. Inspect the Trace, Transcript, Evals and Guardrails tabs. A guard may block a tool and the conversation can still complete. A failing inline check is a separate event. Only the latest 1,000 sessions active in the selected window contribute to the list and metrics. The UI shows a warning if that limit is reached.

Use a private state directory, by default `~/.openworker/server/serve`. The server persists session content and evidence on disk to support execution and recovery. Protect the directory even with capture disabled. By default the viewer and OTLP exporter omit message and tool content. Add `--capture-content` at startup only for data you can share. Instructions, tool schemas, labels and identifiers remain visible. Keep secrets out of them.

To grade this traffic in Test or Monitor, start a second server with its own state and port. Set `OW_SERVE_OTLP_URL` to its printed HTTP endpoint including `/v1/traces` and `OW_OBSERVE_INGEST_TOKEN` to its ingest bearer in the Serve environment. Enable capture in both processes for content-based checks. The receiver can be offline during a turn. The outbox retries delivery with stable span IDs and a delay capped at 30 seconds. Changing destination does not redirect previously queued turns. Turns started with export off stay local.

## Callback ownership

The helper sends descriptors only. It runs guards, handlers and checks inside the app. A guard must explicitly allow a call. The method label describes the app's implementation. Use an application-level idempotency key for external effects. Polling renews a 15-second lease. Callback waits are bounded to 45 seconds. Honor the supplied abort signal. Cancellation cannot undo an external action. If an in-flight result is lost, inspect the external system before retrying. Serve never transfers that callback to another connection. Use a stable SDK submission idempotency key when retrying the same user request.

## Local verification

Build the SDK's existing JavaScript output with `npm --prefix typescript-sdk run build` if needed. Set `OBSERVE_PLAYWRIGHT` to a local Playwright installation to include the browser check. Set `SHOTS` to a private screenshot directory if desired.

```sh
SERVER_BIN="$PWD/target/release/openworker-server" node server/tests/serve.mjs
```
