# OpenWorker harness SDK for TypeScript

Build a desktop app, web app or Node.js utility with an agent that can use your
tools and keep its conversation across restarts. Your app owns the interface;
OpenWorker manages the agent loop.

[SDK overview](../README.md) · [Desktop guide](../../docs/harness/guides/desktop.md) · [Web guide](../../docs/harness/guides/server.md) · [API declarations](src/index.ts)

The installed package carries the guides of its own version in `docs/guides/` (start
at `docs/guides/index.md`) and its declarations, with doc comments, in
`dist/*.d.ts`.

## Install

```sh
npm install @openworkerai/harness-sdk
```

Requires Node.js 20+ and ESM. This documentation-only client release uses the
unchanged native runtime **0.1.0-beta.3**. npm selects the exact platform package;
keep optional dependencies enabled. No Rust compiler or Python installation is
needed. Run the SDK in Node, Electron's main process or your application server;
browser code calls your app's API or IPC.

## Run your first agent

Save as `agent.mjs`. Provide `OPENAI_API_KEY` and `OPENWORKER_MODEL` in your process
environment or a private env file. Use an exact model ID available to your account.

```typescript
import { resolve } from 'node:path';
import { Harness } from '@openworkerai/harness-sdk';

const model = process.env.OPENWORKER_MODEL;
if (!model) throw new Error('Set OPENWORKER_MODEL');
const harness = await Harness.start({
  stateDir: resolve('.openworker-state'), sandbox: 'off',
});
try {
  await harness.setModelProvider({
    name: 'OpenAI', api: 'responses',
    baseUrl: process.env.OPENWORKER_MODEL_URL ?? 'https://api.openai.com/v1',
    credentials: { apiKeyEnv: 'OPENAI_API_KEY', storage: 'memory' },
  });
  const agent = harness.createAgent({
    name: 'first-agent-v1', instructions: 'Give concise, helpful answers.',
    defaultModel: { provider: 'OpenAI', name: model },
    tools: [], planning: false, memory: false, scheduling: false,
  });
  const session = await agent.newSession();
  const result = await session.run('Suggest three names for a file-organizing app.');
  if (result.status !== 'completed') throw new Error(`Run ended: ${result.status}`);
  console.log(result.finalOutput);
} finally {
  await harness.shutdown();
}
```

```sh
node --env-file=/path/to/private.env agent.mjs
```

`OPENWORKER_MODEL_URL` optionally selects another Responses-compatible endpoint.

This text-only example exposes no tools and explicitly disables sandboxing.
When adding tools, choose their execution boundary deliberately. Node callbacks
retain your app's privileges; `workspace` alone does not confine filesystem access.
See [custom tools and scope](../../docs/harness/guides/tools.md).

## Add evidence for each LLM review

On hosts with `harness.capabilities.review_context_provider`, pass a
`reviewContextProvider` to `createAgent` or bind it on a session.

```ts
await session.setReviewContextProvider(async ({ sessionId, turnId, signal }) => {
  const task = await lookupAssignedTask(sessionId, turnId, signal);
  if (!task) throw new Error("Assignment unavailable");
  return [
    { source: "operator_request", reference: task.id, text: task.originalUserRequest },
    { source: "collaborator", reference: task.id, text: task.workerReport },
  ];
});
```

The callback runs only for actions reaching the reviewer. Resolve identity
from authenticated application state. Reserve `operator_request` for actual
human requests. Use `application_fact` for state such as a verified checkout.
Keep static policy guidance in `autoApproverContext`. The runtime retains
its review policy and ordinary approval checks.

Return up to 32 entries and 24,000 UTF-8 bytes of JSON within five seconds.
Missing, failed or invalid callbacks require human review. The requirement
survives restart. Use the configured agent handle's `resumeSession` or rebind
after `harness.resume`. Returned evidence goes to the reviewer only.

## Manage saved memory

Set `memory: true` for session storage or choose a stable `memoryScope` to share
memories across sessions in the same runtime store. Use a scope derived from
the authenticated project and role. Check `harness.capabilities.memory_management`
before using these methods with older hosts.

```ts
const lead = harness.createAgent({
  name: "lead", instructions: "Help plan the project.", memoryScope: "project-42/lead",
  defaultModel: { provider: "OpenAI", name: model },
});
const session = await lead.newSession({ workspace: process.cwd() });
const saved = await session.memory.initialize([
  { key: "planning", summary: "Planning", content: "Share a plan first.", alwaysInclude: true },
]);
const plan = saved.entries.find(entry => entry.key === "planning")!;
await session.memory.update(plan.id, plan.revision, { content: "Plan large tasks first." });
```

Initialization runs once per scope. Use `list()` and `read(id)` to refresh before
editing. If another client changed the revision, reload and reconcile the edit.
Use `clear(id, revision)` for named slots and `delete(id, revision)` for ordinary
entries. Clearing disables inclusion. The application controls keys and
`alwaysInclude`. Agents can edit content and create ordinary memories. Included
entries appear from the next accepted turn as context and confer no permissions.

## Conversation sinks

Choose an optional memory provider independently of transcript export.
The local SDK ships two capture destinations. The example samples completed
turns for later review and archives tool names separately.

```ts
const harness = await Harness.start({
  conversationSinks: [
    { provider: "evals", providerOptions: { dataset: "support" },
      include: ["userText", "assistantText"], samplingRate: 0.1 },
    { provider: "audit-archive", providerOptions: { bucket: "operations" },
      include: ["toolNames", "approvalDecisions"] },
  ],
});
```

Omit `memory` to inherit the host setting. With no host setting or memory
scope, memory is off by default. Explicit `memory: false` disables inherited
memory. Session settings take precedence over agent settings.

Set `memory: true` for built-in memory, `false` to disable it or
`memory: { provider: "project-notes", providerOptions: { project: "docs" } }`
for a [registered Rust provider](../harness-sdk/README.md#memory-providers-and-conversation-sinks).
Use references to credentials. Settings are persisted. A provider must
support application management to use `session.memory`. External providers
currently reject `alwaysInclude: true` and never read the built-in bank.

Opt in to [automatic recall](../harness-sdk/README.md#memory-providers-and-conversation-sinks)
with `memory: { autoRecall: {} }` for built-in memory or add
`autoRecall: { limit: 5, timeoutMs: 1500, maxTokens: 2000 }` to a provider
configuration. Each new user turn sends a text query to the selected memory
backend before inference. Matches persist across turns and compaction within
the estimated token budget. Search failures leave explicit memory tools available.

A session setting overrides its agent default, then its harness default.
Use `agent.newSession({ conversationSinks: [] })` to disable optional capture.
The list replaces inherited destinations. Without an explicit field selection
only metadata is eligible. Attachments, tool arguments, tool outputs and
retained instructions are excluded. Selected text goes through the telemetry
secret redactor. Only opt in to fields that the destination is allowed to see.

Local destinations write the `captures` table under the harness state directory
in `conversation-capture/eval-candidates.sqlite` or
`conversation-capture/audit.sqlite`. Dataset and bucket are local labels.
Candidates are for review. No evaluation, billing or tool replay happens on
capture. Keep this directory private and manage its retention alongside your
session data. Use `await session.conversationHealth()` for pending and blocked
counts and the number of destinations with acknowledged deliveries.
If history is unavailable or a single session and destination accumulate
1,024 outstanding deliveries, a `gap` count indicates interrupted capture.
The affected stream stops accepting new turns until reconciled. Other
destinations keep running.

On a service, select operator-installed names, e.g.
`agent.newSession({ conversationSinks: ["support-review"] })`.
The operator controls destinations, allowed principals, sampling and fields.
An empty list cannot disable required destinations.

## Run the agent loop in local OpenShell

On macOS and Linux, `Harness.start` accepts `openshellSsh: { configPath, host }`.
Use an absolute path to a trusted SSH configuration generated by
`openshell sandbox ssh-config` and its `Host` alias. Set `executable` and
`stateDir` to absolute paths inside the sandbox, and use an executable that
matches the SDK version. Set `sandbox: "off"` to disable nested sandbox creation.
The existing OpenShell sandbox owns the agent loop and coding commands.

Call `setModelProvider` after startup. With `credentials: { apiKeyEnv, storage:
"memory" }`, the Rust runtime resolves the variable inside the sandbox.
See the [CLI setup](../../workerbots/README.md#run-in-local-openshell) for preparing a
local gateway and sandbox.

`LocalOpenShell.connect()` selects a local gateway. Use `attach()` for a
prepared sandbox, or `prepare()` with an image and a trusted Linux executable
to create or reuse a project-owned sandbox. The returned target includes the
generated SSH config and absolute runner paths. `stop(target)` releases
compute and preserves the workspace.

`Mailroom` coordinates one worker hosted by the application. Register its
lead and worker tools on the two harnesses with `registerTools` and resolve
each callback using its session ID. `snapshot()` exposes the task status and
agent messages for a UI. The CLI uses it with two separate OpenShell sandboxes.

## Build with your coding agent

```sh
npx @openworkerai/openworker-harness-builder --agent claude --project .
```

Use `--agent openworker` for the OpenWorker desktop app, `--agent copilot` for
GitHub Copilot, `--agent codex` (or `cursor`, `gemini`, `opencode`, `windsurf`)
for agents that read `.agents/skills`, or `--global` for user-wide installation. Existing
installs prompt before replacement; `--replace-existing` skips the prompt and
saves a backup. The Skill's `installation.json` records its tested SDK version.
See the [Skill guide](../../skills/README.md) and runnable
[file-organizer example](../../skills/openworker-harness-builder/references/local-script.md).

## Add the next capability

| You want to… | Start here |
| --- | --- |
| Add tools and show their arguments | [Tools and MCP](../../docs/harness/guides/tools.md) |
| Stream text and handle approval cards | [Streaming and approval loop](../../docs/harness/guides/streaming.md#streaming-with-tool-approvals) |
| Change models or refresh credentials | [Models and credentials](../../docs/harness/guides/providers.md) |
| Resume a conversation or delegate work | [Sessions and teams](../../docs/harness/guides/sessions.md) |
| Accept images, PDFs and text files | [Attachments](../../docs/harness/guides/attachments.md) |
| Let an agent see and use the screen | [Computer use](../../docs/harness/guides/computer-use.md) |
| Isolate tools and inspect content | [OpenShell](../../docs/harness/guides/openshell.md) · [Guardrails](../../docs/harness/guides/guardrails.md) |
| Inspect turns and export traces | [Observability](../../docs/harness/guides/observability.md) |
| Test what the agent does: checks, test cases, comparing prompts or models, live quality | [Evaluations](../../docs/harness/guides/evals.md) · `harness.evals` |
| Detect or mask PII and search the web | [Application services](../../docs/harness/guides/application-services.md) · `harness.services` |
| Run a shared service | [Deployment options](../../docs/harness/guides/deployment.md) |

## Integration contract

- Start one harness for the app/service lifecycle; always shut it down on exit.
- Use `createAgent` and `setModelProvider` for new apps. Explicit executables,
  startup agent arrays and `setConnection` are advanced interfaces.
- Agent definitions are immutable in durable state. Change the name when changing
  instructions, tools or approval mode. Identical registration is safe.
- With a local runner, Node resolves `apiKeyEnv` and sends the key over
  private stdio. `inheritEnv` is unnecessary for this credential path.
  Resupply memory-only keys after app restart. The SDK reads its environment.
- Save `session.reference()` and use `agent.resumeSession(reference)` for recovery.
  Stopping observation does not cancel work; use `session.cancel()` for Stop.
- Never automatically retry an action whose outcome is unknown. Reconcile durable
  state and the external system first.

See [versions and compatibility](../../docs/harness/guides/releases.md) and
[troubleshooting](../../docs/harness/guides/troubleshooting.md).
