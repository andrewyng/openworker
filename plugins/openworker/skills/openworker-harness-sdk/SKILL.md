---
name: openworker-harness-sdk
description: Build or adapt desktop apps, web apps and Node utilities with the OpenWorker Harness SDK (@openworkerai/harness-sdk), including model setup, sessions, tools, approvals and the published builder skill. Use for OpenWorker SDK integrations, not the Desktop App Python engine or unrelated agent frameworks.
---

# Build with the OpenWorker Harness SDK

Help the developer build their product while OpenWorker owns the agent loop.
Preserve their UI framework, model choice and deployment target.

## Start here

1. Prefer the published builder skill when the user is scaffolding an app and does not need this repository:

```sh
npx @openworkerai/openworker-harness-builder --agent claude --project .
```

Use `--agent codex` (or `cursor`, `gemini`, `opencode`, `windsurf`, `agents`) for agents that share `.agents/skills/`, `--agent copilot` for GitHub Copilot, or `--agent openworker` for the OpenWorker Desktop App. Replace `--project .` with `--global` for a user-wide install, or `--dir /path/to/skills` for a custom destination. Details: repository `skills/README.md`.

2. Install the SDK in the application project:

```sh
npm install @openworkerai/harness-sdk
```

npm installs the matching native runtime. Keep optional dependencies enabled and commit the lockfile. The SDK runs in a Node server, Electron main process or other trusted process; browser code calls the application's API.

3. Read the repository guides that match the track:

| Track | Guide |
| --- | --- |
| Shared overview | `harness/README.md` |
| Desktop / Electron | `docs/harness/guides/desktop.md` |
| Web / server | `docs/harness/guides/server.md` |
| Models and credentials | `docs/harness/guides/providers.md` |
| Tools and MCP | `docs/harness/guides/tools.md` |
| Streaming and approvals | `docs/harness/guides/streaming.md` |
| Sessions, teams, sub-agents | `docs/harness/guides/sessions.md` · `docs/harness/guides/subagents.md` |
| Troubleshooting | `docs/harness/guides/troubleshooting.md` |

When this plugin is installed outside a checkout, use the same paths relative to a clone, or open https://openworker.com/docs/sdk/ and https://github.com/andrewyng/openworker.

## Minimal TypeScript shape

From `harness/README.md` (text-only example; no sandbox required):

```typescript
const harness = await Harness.start({
  stateDir: resolve('.openworker-state'), sandbox: 'off',
});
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
```

Set `OPENAI_API_KEY` and `OPENWORKER_MODEL` (exact model id) in a private env file outside the project. Optional `OPENWORKER_MODEL_URL` selects another Responses-compatible endpoint. Always `await harness.shutdown()` in a `finally` block.

## Boundaries agents must keep

- Agent definitions are immutable in durable state. Changing instructions, tools or approval mode requires a new agent `name`.
- Keep model credentials in the trusted process. Do not put secrets in model-readable files.
- Application tool callbacks run with application privileges. A workspace path alone is not an OS sandbox. Prefer scoped callbacks as in the file-organizer example under `skills/openworker-harness-builder/references/local-script.md`, or a documented sandbox backend.
- Do not invent SDK methods, CLI flags or package names. Prefer public SDK interfaces and the guides above over private runtime tables.
- The Desktop App Python engine under `coworker/` is separate from this Rust/TypeScript Harness SDK.

## Example apps in this repository

| Build | Location |
| --- | --- |
| File organizer (skill assets) | `skills/openworker-harness-builder/assets/local-script/` |
| Code Atlas (desktop) | `harness/examples/quickstart/` · `docs/harness/guides/desktop.md` |
| PDF Notes (web) | `harness/examples/quickstart/` · `docs/harness/guides/server.md` |
| InspectionBuddy | `harness/examples/expertbuddy/` |
| Arcade Studio | `harness/examples/arcade/` |

## Validate

For consumer apps: run the application's tests, exercise streaming, cancellation and restart, and only claim platforms you actually ran. For this checkout's harness packages, see `harness/README.md` ("Build and test this checkout"): `cargo` / `npm --prefix typescript-sdk` commands listed there.

More detail for coding agents: [references/sdk-map.md](references/sdk-map.md).
