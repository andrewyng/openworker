---
name: openworker-harness-builder
description: Build or adapt desktop apps, web apps and Node.js scripts using the OpenWorker harness SDK, including custom tools, approvals, streamed sessions, model configuration, application packaging and Railway deployment. Use for OpenWorker integrations, not general website design or unrelated agent frameworks.
---

# Build apps with OpenWorker

Help the developer build their product while OpenWorker owns the agent loop.
Preserve their chosen UI framework, model and deployment target.

## Choose the track

- For project files, variations and named Observe evaluations in a project-aware build, read [Projects](references/projects.md).

- Read [SDK integration](references/sdk.md) for the shared lifecycle and package contract.
- For custom tools, directory scope and tool-activity display, read [Tools](references/tools.md).
- For approval modes and the complete streaming/approval/resume loop, read [Approvals](references/approvals.md).
- For saving and recalling facts within or across conversations, read [Agent memory](references/memory.md).
- For a command-line demo or local utility without a frontend, read [Node scripts](references/local-script.md).
- For provider configuration, retry-safe streaming, reasoning display, migrated
  history, auto-approver/compaction guidance or changing turn preferences, read [Runtime options](references/runtime-options.md).
- For model-created child agents, read [Standalone sub-agents](references/subagents.md)
  and check its runtime-version gate before using the option.
- For optional turn traces, Langfuse export or evaluation evidence, read
  [Observability](references/observability.md) and check its release gate.
- To test what the agent does (checks on a turn, a judge model, a dataset of test cases,
  comparing prompts or models, checks on live turns, past runs and score trends), read
  [Evaluations](references/evals.md) and check its release gate. Offer it once the app
  works end to end, or when the developer asks how to test or compare.
- For desktop apps, read [Desktop](references/desktop.md).
- For browser/server apps, read [Web](references/web.md).
- For a Railway deployment, read [Railway](references/railway.md). Default to one
  Node service serving the frontend and HTTP API with a managed Rust harness.

These references are bundled with the skill; an OpenWorker repository checkout
is not required. If `references/installation.json` exists, it records the exact
SDK version this skill supports. For a source checkout, use the skill package's
`openworkerSdkVersion`. Skill releases can advance independently of the SDK.
Match the application's installed version before using these APIs;
do not silently upgrade an existing application.

## Where to look when these pages are not enough

The developer should not have to point you at documentation. When these references do
not answer a question, look in this order, and stop at the first that answers:

1. These bundled references.
2. The installed SDK, which is exactly what will run:
   - TypeScript: its declarations, `node_modules/@openworkerai/harness-sdk/dist/*.d.ts`
     (with doc comments on functions and options), then its `README.md` and
     `examples/`.
   - Rust: the `openworker-sdk` crate's documentation for the installed version
     (`cargo doc -p openworker-sdk --open`, or docs.rs for that version).
3. The guides of the same version: `node_modules/@openworkerai/harness-sdk/docs/guides/`,
   starting at `index.md`. In a source checkout they are in `docs/harness/guides`.

When two sources disagree, the installed package wins: it is what runs. Tell the
developer which page is wrong or says nothing. When none of them offers what the
developer asks for, say plainly that this SDK version does not offer it, and suggest the
nearest way in their own application code. Do not invent an API, send undocumented engine
requests, or read the engine's internals to get around a gap.

For an unpublished local candidate, use the provided SDK and native runtime
archives. A manifest version is not proof that the package exists in a registry.
Do not fall back to similarly named third-party packages.

## Integration boundaries

- TypeScript starts a managed Rust subprocess in Electron's main process or the
  application server. Browser/renderer code uses the application's API or narrow
  IPC. Rust can embed the harness in-process.
- Keep model credentials in that trusted process. The application owns its UI,
  authentication, session ownership and lifecycle.
- Agent definitions are immutable within durable state. Changes to instructions,
  tools or approval mode require a new agent name. Keep the previous identity
  for existing sessions; use a separate fresh state directory for disposable demos.
- Select tools deliberately. The directory-summary and PDF examples supply their
  own input, so use `tools: []` and disable planning, memory and scheduling there.
  Other apps may need tools. Disabling optional memory does not disable history.
- File and document content is untrusted data. Render model text safely. The
  directory reader's exclusions are not a secret scanner or an OS sandbox.
- The bundled examples select `sandbox: "off"` for application-owned input.
  Application callbacks in that mode have application privileges. `workspace`
  is not an OS sandbox. Enforce directory scope in the callbacks as shown in
  the bundled Tools reference. For strong isolation, use a supported sandbox
  execution backend; enabling one does not sandbox arbitrary Node callbacks.

## Verify the integration

Test streaming and terminal status, errors, cancellation, restart and the packaged
runtime path for the chosen product. A deterministic model fixture can verify
transport and lifecycle without a live key; it does not establish answer quality.
Only claim target-platform and deployment support actually exercised. Installing
this skill does not publish an application or grant cloud-deployment permission.
