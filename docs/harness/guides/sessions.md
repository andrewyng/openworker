# Sessions and recovery

An agent is a reusable definition. A session is its durable conversation and
execution state. Sending a message starts a run; the run exposes events and a final
result or interruption. Keep the session reference in your application database.

Use `session.state()` for current activity, pending interactions and outstanding
timers. On restart, reattach to the saved session rather than creating a replacement.
Reconnect/replay does not mean replaying side effects. If an action's outcome is
unknown, inspect its status before retrying it.

Use [agent memory](memory.md) when an agent needs to save and recall selected
facts in addition to continuing a conversation.

## Agent identity and workspace

Agent names identify persisted definitions. Changing instructions or other
definition fields normally requires a new name. Identical registration is
idempotent. For local app tool edits, see [Tool changes and saved sessions](#tool-changes-and-saved-sessions).
Use the session approval API to switch between manual approval and LLM review.

An explicit `workspace` selects the working directory. Omitting it normally
allocates a private scratch workspace. `scratch: false` requires an explicit
workspace; `scratch: true` cannot accompany one. Scratch does not promise automatic
deletion. Keep state outside files available to tools, and enforce directory scope
in app callbacks; a workspace is not an OS sandbox.

## Continue after an application restart

Save the session reference with your application's conversation and owner record:

```typescript
const session = await agent.newSession();
const reference = session.reference(); // Persist in the application's database.
await session.run('Investigate this support request.');
```

After starting the harness with the same persistent state and registering the
same agent definition, load that record and reattach:

```typescript
const session = await agent.resumeSession(reference);
const state = await session.state(); // Inspect pending work or interactions first.
// Submit a new message only when the session is ready for it.
const result = await session.run('What should we do next?');
```

Your app authorizes the user before loading the reference. Recovery uses the saved
execution state; it does not rerun old tool calls as a new task. Restore model
credentials at startup when using memory-only credential storage.

Sessions created from SDK agent definitions can continue across compatible
runtime builds with the same agent, tool definitions and execution policies.
The runtime can also upgrade sessions from the published beta.3 and beta.5
runtimes when those settings match the saved execution identity. If the identity
is incompatible, resume returns `SessionExecutionMismatch`. Use the original
runtime and configuration to open that session.

## Context and limits for each turn

Use `instructionAddendum` in TypeScript, or `TurnOptions.instruction_addendum` in
Rust, for application-owned preferences that change between turns. The addendum
accompanies every model call and retry in that turn, survives recovery, and is
included in the assembled request inspected by before-model hooks. User-input
guardrails apply to the user message, not this application-owned field. It is stored with the turn rather than
as user transcript text. It expires for the next turn. Keep user-supplied text in
the user message; an addendum does not grant tools, approvals or sandbox access.

```typescript
const run = await session.send("Suggest names for my app.", {
  submissionId: "naming-turn-42",
  instructionAddendum: "Prefer .ai domains. The application budget is $40.",
  limits: {
    maxModelCalls: 8,
    maxOutputTokens: 60000,
    maxOutputTokensPerCall: 24000,
    summaryTokens: 512,
  },
});
```

`maxOutputTokensPerCall` defaults to 8,192 and applies to each working-model call.
The remaining turn budget may reduce it. `maxOutputTokens` is the total output
budget for the turn, including the final summary reserve; increasing a per-call
limit does not increase that total. Set limits on the agent for defaults or on
`send` for one turn. The selected model must support the requested per-call limit.
Reusing a submission ID requires the same message, context, limits and safety
options; a changed addendum is a new turn with a new submission ID.

## Guide the auto-approver and compactor

**Source preview:** use the matching updated runtime. For embedded Rust and
managed-subprocess TypeScript sessions, `autoApproverContext` supplies application
facts and review guidance to the action reviewer. `compaction.additionalInstructions`
adds summary guidance. Both can be set on an agent, a new session, or one turn.

<!-- sdk-tabs -->
### TypeScript

```typescript
const session = await agent.newSession({
  autoApproverContext: "Staging workspace. Ask before publishing.",
  compaction: { additionalInstructions: "Preserve decisions and unfinished tests." },
});
await session.run("Continue.", {
  autoApproverContext: "For this turn, changes must remain inside src/.",
  compaction: { additionalInstructions: "Keep the migration checklist." },
});
```

### Rust

```rust
let session = agent.new_session_with(
    SessionOptions::default()
        .auto_approver_context("Staging workspace. Ask before publishing.")
        .compaction(CompactionOptions::additional_instructions(
            "Preserve decisions and unfinished tests."
        ))
).await?;
let run = session.send_with_options("Continue.", TurnOptions {
    auto_approver_context: Some("Changes must remain inside src/.".into()),
    compaction: Some(CompactionOptions::additional_instructions("Keep the migration checklist.")),
    ..Default::default()
}).await?;
let result = run.result().await?;
```
<!-- /sdk-tabs -->

Precedence is agent → session → turn. Omitted fields inherit; an empty string
clears inherited guidance for that scope. Turn overrides survive recovery and
apply to retries and tool follow-ups in that turn. They do not change the next
turn's defaults. Reusing a submission ID with changed guidance fails.

Each string supports up to 32,000 UTF-8 bytes and no NUL. Guidance is stored
separately from user history. Reviewer context does not enable auto-approval or
grant tool access: configure auto-approval and a reviewer model separately.
Hard policy checks still run first; an unavailable or unsure reviewer asks the
human. Compaction guidance supplements the required summary structure. These
session/turn overrides are not yet exposed by the service-cluster REST client.

## Explain a refused tool call

A refusal can include a short reason for the model. In TypeScript, pass
`{ decision: "deny", reason: "Keep the generated file untouched." }` to
`session.respond`. In Rust, use
`Response::DenyWithReason("Keep the generated file untouched.".into())`.
The runtime applies the session's input checks to the explanation. The refusal
still takes effect when the checks withhold the reason.

## Deliver an update to a running session

In TypeScript, use `session.steer` for collaborator updates to an active turn.
Pass the run's submission ID and a stable ID for the update.

```typescript
const receipt = await session.steer("The verifier posted its findings.", {
  submissionId: run.id,
  noticeId: "verification-finished",
});
```

On runtimes with session steering, the update enters the same turn at its next
model step. The runtime emits a `turn_steering_delivered` journal event when it
adds the update to model history. Tool approvals and questions continue through
the usual response flow. If the submission is no longer active or the runtime
does not support steering, a new update returns `accepted: false`. Repeating an
accepted ID with the same text returns the receipt while that submission is
current.

## Attach a file

The SDK supports images, PDFs and UTF-8 files as ordered user-message
content. See [Attachments](attachments.md) for the convenience and interleaved
forms, storage limits and guardrail behavior.

## Import a conversation

Use `initialHistory` only when creating a new session. Ordinary recovery should
resume the existing session reference. The portable import format supports plain
user/assistant text and completed tool calls/results:

```typescript
const session = await agent.newSession({ initialHistory: [
  { type: "user", text: "Check Atlas." },
  { type: "tool_call", callId: "old-lookup", name: "app__lookup",
    arguments: { name: "Atlas" } },
  { type: "tool_result", callId: "old-lookup", output: '{"available":false}' },
  { type: "assistant", text: "Atlas is taken." },
] });
```

Imported calls are historical data and never execute. Import validates the entire
transcript before creating a session, and the history and new session commit
together. A nonempty transcript must start with a user message. Every tool call
needs exactly one matching result; duplicate IDs and unfinished calls are rejected.
Limits are 256 items, 256,000 bytes per text/arguments/result, 512,000 serialized
bytes total, and 32 levels of argument nesting. Tool arguments must be objects.

This format does not accept system messages, approvals, internal runtime notices,
images or provider-private reasoning/signatures. Translate your application's
transcript to the portable fields rather than passing raw provider JSON. If a
provider requires signed reasoning metadata to replay an old tool call, resume
the original harness session or import a text-only conversation summary instead.
An import never restores permission grants or an in-progress operation.

Import validates structure and bounds; it does not retroactively run user-input
guardrails or tool-result hooks over the old transcript. The application must
sanitize migrated content before import. Before-model hooks can inspect the
assembled request, including imported history, before the next model call.

## Approvals and questions

Render durable approval/question interruptions in your UI, then send the user's
actual response. Configure the decision path in the agent definition:

| TypeScript mode | Behavior |
| --- | --- |
| `always` (default) | Requests a human decision unless a valid session grant covers the tool. |
| `only` with a tool list | Requests approval for listed tools; ordinary unlisted tools receive application-policy approval. |
| `auto` with `reviewerModel` | An explicit LLM reviews eligible calls: allow executes, deny returns a denial, uncertain requests human input. |
| `never` | Bypasses approval review; hard security checks still apply. |

Rust exposes `Approvals::Always`, `Only`, `auto(model)` and `Never`. Auto review
can include read-only tools. Hard denials and valid session grants are checked
first. Privileged child/type-creation operations have additional requirements;
omission from an `only` list does not automatically exempt them.

Use `once` when each mutation requires a new card. A `session` grant covers the
entire tool, including different valid arguments, survives restart and does not
override hard checks. Questions are separate from approval decisions. See the
[complete streamed approval loop](streaming.md#streaming-with-tool-approvals).

The typed `auto_approved` summary currently describes application-policy approval,
not a model review verdict. Raw `interaction_required` / `interaction_resolved`
events can include `data.review.verdict`, a safe `reason`, `origin` and nested
`call.call_id`; handle absent/withheld content. A denied tool result tells the
working model not to retry or evade the denial, but currently omits the reviewer's
reason. The app can display an available safe journal reason itself.

A tool-free guide can disable optional tools, memory, planning and scheduling.
Auto-skip questions is a separate setting, not an authorization mode.

An agent with application tools can also opt out of implicit session tools:

```typescript
const agent = harness.createAgent({
  name: "naming", instructions: "Help the user choose a name.",
  tools: ["app.lookup"],
  builtinTools: { askUser: false, readHistory: false },
  defaultModel: { provider: "OpenAI", name: "YOUR_MODEL_ID" },
});
```

Omitting `builtinTools` retains the existing behavior: question/history tools
accompany a nonempty selected tool catalog, while a completely tool-free agent
gets neither. Explicit `true` enables that built-in tool, including on an otherwise
tool-free agent. Disabled tools are absent from the provider request and unexpected
calls are rejected. These settings are part of the immutable agent definition;
changing them requires a new agent identity and new sessions.

These APIs require an updated native runtime as well as the SDK package. Clients
check host capabilities before sending the new options. Omitted options retain
existing agent definitions and session schema digests across upgrades.

## Standalone sub-agents

Enable delegation on a normal agent, then let its model create and message children.
See [sub-agents and teams](subagents.md) for configuration, the model-facing tool
and workspace behavior.

## Teams

Use an explicit team for named agent types, board communication and configurable
sandbox placement. [Compare teams with standalone sub-agents](subagents.md#choose-how-agents-work-together).

### Tool changes and saved sessions

Registering tools in the host catalog does not grant them to existing sessions.
The session's bound tools define what it can call. An API for explicitly granting
a newly registered tool to an existing session requires a separate change to
session tool bindings and policy resolution.

The intended API is `session.addTools(["app.lookup"])`. A trusted caller would
add registered tools between turns, with the runtime checking their routes and
permissions against app and cluster policy before persisting the expanded list.
The new tools would use the session's existing approval mode. This API is planned.

When execution discovers an updated catalog, the runtime compares the tools
bound to the session. An unrelated catalog change does not affect those
bindings. A changed descriptor invalidates decisions for that tool and requires
a fresh approval. A missing descriptor makes the tool unavailable and leaves
the other tools usable. The `tools_bound` journal event reports changed and
unavailable aliases. Clients can present this event when a saved session starts
executing again.

A legacy catalog fingerprint that still matches preserves the session's
approvals. If it differs, the runtime keeps the bundle's tool list and requires
fresh approvals because the old hash cannot identify individual changes. This
comparison applies to catalog discovery. The separately pinned host executable,
installed bundle, and resource policy still have to match.

Application tool definitions registered with `registerTools()` are pinned by
default. During local development with SQLite and `sandbox: "off"`, start the
harness with `toolFingerprinting: false` to edit a standalone agent's app tools
and keep its saved conversations.

```typescript
const harness = await Harness.start({
  stateDir: appStateDir,
  sandbox: "off",
  toolFingerprinting: false,
});
await harness.registerTools(appTools);
const agent = harness.createAgent({ ...agentDefinition, tools: currentToolNames });
const session = await agent.resumeSession(savedReference);
```

After you edit a callback's schema, or add, remove or rename an application
tool, restart the app and register the current definitions before reattaching.
Keep the same state directory and agent name. Finish or cancel active turns
before editing tools. The runtime checks the new definitions before executing
the next turn. Added or changed tools need fresh approval, and saved grants
for unchanged tools can still apply. Instructions, execution policies and
non-application tool bindings remain pinned.

### Change how a session approves calls

Use the session API between turns to switch between human approval and LLM
review. An active turn, including one waiting for an answer or approval, must
finish or be cancelled first.

```typescript
await session.setApprovalMode({
  mode: "auto",
  reviewerModel: { provider: "anthropic", name: "claude-sonnet-5-5" },
});
await session.setApprovalMode({ mode: "always" });
```

In Rust, call `session.set_approval_mode(SessionApprovalMode::Auto(model)).await?`
or `session.set_approval_mode(SessionApprovalMode::Always).await?`. The choice
survives restart and applies to that session. Existing valid session grants and
security policies still apply.

### Compact a saved session

Set `compaction.maxTriggerTokens` and `compaction.keepRecentTokens` in
`Harness.start()` to tune automatic compaction. The trigger is the lower of
the cap and `contextWindow × triggerAtContextFraction`. The cap defaults to
250,000 tokens. By default, compaction targets one quarter of the effective
trigger for recent history. It keeps message and tool-call groups together.
Read the effective settings from `(await session.state()).compaction`.

Call `await session.compact({ additionalInstructions: "Keep unresolved tasks." })`
between turns. It uses the configured compaction model and guidance, with
the supplied instructions added for this call. It returns a summary and
estimated history token counts before and after, or `null` when there is
nothing eligible to compact. The SDK rejects the request while a turn is
running or waiting for a decision.

Use `session.compact({ keepRecentTokens: 2_000 })` to retain less history on
one manual compaction. In Rust, use `compaction_max_trigger_tokens()` and
`compaction_keep_recent_tokens()` on the harness builder, then read the
settings with `session.compaction_policy()`. For a one-time override, set
`ManualCompactionOptions.keep_recent_tokens` and pass the options to
`session.compact_with_options()`.

The raw session journal records `compacting` and `compacted` on success.
A started compaction that cannot apply emits `compaction_finished` with its
outcome. Both ending events include the token estimates. A summarizer call
emits `model_usage` when the provider reports usage. Replay these events
using the session ID with `event/read`. The original transcript
remains available. The estimates cover history, excluding tool schemas
and other context injected at request time.

### Display a run that reached a limit

Check `result.limitReached` (Rust `result.limit_reached`) before displaying
`finalOutput` as a completed answer. It carries the reason, configured
limits and usage counters. The raw journal records `turn_budget_exceeded`.
`finalOutput` contains model text if available.
