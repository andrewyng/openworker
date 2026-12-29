# Historical combined service preview

These instructions apply only to a separately built compatibility binary. From the harness directory, build it with `cargo build --locked -p openworker-server --features combined-preview --target-dir target/combined`. Keep a matching openworker-harness helper available. This build hosts agent execution and can replay work. Keep its state separate from the recorded server. The server npm packer rejects this build. Use the original private state directory for draft export, with application credentials and network access appropriate to that environment.

## Develop with a project

Read the [self-contained HTML guide](docs/index.html), [v1 project spec](PROJECTS.md) and [coding agent instructions](../../skills/openworker-harness-builder/references/projects.md). The running server also serves the guide at `/guide` from the **Standalone** menu. The example in the guide works from an empty directory. Use `openworker-server project help` to inspect the local CLI.

The Agent harness SDK reads runtime definitions in Rust and TypeScript. The standalone server separately imports the local billing example, stores named evaluations in Observe and runs them with operator consent. The new commands require a fresh build from this checkout. Existing preview tarballs predate this workflow.

## Configure a model and run

The default targets a separately running Ollama Chat Completions endpoint at `http://127.0.0.1:11434/v1` with `llama3.2:1b`. To use a different endpoint, set `OW_MODEL_URL` to its base URL including the API prefix, `OW_MODEL` to the served model ID and optionally `OW_MODEL_KEY` in the server environment. Use HTTPS outside loopback. The server does not install a model.

```sh
openworker-server --state-dir "$work/state" --capture-content
```

- The default state directory is `~/.openworker/server`. The directory must be private on Unix. The server chooses a free loopback port unless given `--port`.
- The printed Observe URL grants operator access, including execution and configuration. The application uses the server address, namespace `default` and **app bearer**. The **ingest bearer** only authorizes OTLP POSTs. Keep the dashboard link and both tokens private. To reconnect across restarts set long, distinct random `OW_APP_TOKEN`, `OW_OBSERVE_TOKEN` and `OW_OBSERVE_INGEST_TOKEN` in the server environment. Otherwise use the new credentials printed on each startup.
- Set `--capture-content` only for authorized evidence. Without the flag, exported Observe metadata omits message text. The private runtime, service receipts, approval state and results still persist conversation data on disk. No automatic deletion is provided. This build is unsuitable for multi-tenant or sensitive production use.
- `--require-approval` pauses before each model submission. The application must use the control API to allow once or deny. It does not provide approval of external tools. Unattended replay is unavailable with approvals enabled. This preview runs without kernel sandbox isolation.
- The server pins one definition per revision. To change a definition in an existing store, pass `--config path/to/seed.json` with a new positive revision. Preserve the original endpoint when resuming old conversations. The server refuses to pass a new endpoint's credentials to a historical endpoint.

```json
{
  "revision": 2,
  "model": "llama3.2:1b",
  "endpoint": "http://127.0.0.1:11434/v1",
  "instructions": "Ask one clarifying question before suggesting a next step.",
  "require_approval": false
}
```

## Call the service

Use the matching SDK from a trusted application process. Give that process `OW_SERVER_URL` and `OW_APP_TOKEN`. The key for the model stays with the server.

```ts
import { Harness } from "@openworkerai/harness-sdk"

const service = await Harness.connect({
  url: process.env.OW_SERVER_URL!,
  namespace: "default",
  credentials: { tokenEnv: "OW_APP_TOKEN" }
})
const agent = await service.agent("support-assistant")
const chat = await agent.newSession()
const run = await chat.send("I was charged twice. What should I check?")
const result = await run.result()
console.log(result.status, result.finalOutput)
service.disconnect()
```

Persist the session reference, submission ID and last event ID when reconnecting. Use the same idempotency key on retries. A changed body conflicts. On a pending interaction use the returned approval identity and all four binding digests, as shown in [the recovery test](tests/recovery.mjs). Decision receipts are durable. An ambiguous in-flight model request after a crash is failed for inspection and is never automatically replayed.

## Build, try and compare

1. Open the private Observe link. Choose **Agents → New agent** or open Support assistant. One unfinished new agent is saved in this server’s database. Use **Save agent** for the first configuration and **Save changes** for edits. Each save creates a revision. **Models** accepts IDs listed at the configured provider's `/models` endpoint. Credentials remain on the server.
2. For a synthetic billing example, enable `list_charges` and `get_refund_policy`, then **Redact card numbers**. Ask the agent to verify a duplicate and refer it to billing. Inspect Activity and Open trace. The tools read example order EX-41. Only `open_case` writes to a local test ledger. Built-in skill text is included in the instructions. These are versioned presets, with no filesystem, shell, external ticketing, or skill-folder discovery.
3. With authorized capture enabled, save the whole session as a case. Add an evaluator with **Tool called** (`open_case`) and a final-answer **Regex** (`B-[A-F0-9]{6}`). For a stronger check use a model judge to match the returned ID to a successful tool result. Set `OW_OBSERVE_JUDGE_URL` to a trusted Chat Completions URL including `/chat/completions`, `OW_OBSERVE_JUDGE_MODEL` and optionally `OW_OBSERVE_JUDGE_TOKEN`. A judge receives the saved evidence. Use synthetic inputs.
4. **Create variation** copies the configuration. Add the handoff instruction and enable `open_case`. **Comparisons → New comparison** runs the user turns of the same dataset revision in fresh sessions for each variation. Saved assistant replies and grading criteria stay out of the agent context. **Make default** affects new sessions. Imported OTLP sessions support grading saved evidence only.
5. The server caps each workspace run at 1,000 agent turns and 1,000 judge checks. A turn can make multiple model requests. These are work limits, not a dollar ceiling. Online policies have a separate daily judge budget. Usage comes from provider reports. Trials do not enter online monitoring. Private harness history may contain the raw model output before a refund promise is blocked for delivery. Input redaction is pattern-based. Keep the state directory private.

## Route a new conversation in application code

With an operator account, use `service.saveVariation` or Rust `save_variation` to register a definition. See [TypeScript](tests/routing.mjs) and [Rust](../harness-sdk/tests/variation_routing.rs). Use the lower-privilege application client below for normal execution. The helper also accepts embedded handles from `Harness.start()`. The Rust equivalent is `select_variation`.

```ts
import { selectVariation } from "@openworkerai/harness-sdk"

const { variations } = await service.variations("support-assistant")
const selected = selectVariation(conversationKey, [
  { value: variations[0].pin, weight: 50 },
  { value: variations[1].pin, weight: 50 },
])
const handle = await service.agent(selected)
const session = await handle.newSession({ idempotencyKey: conversationKey })
```

Use two installed variations in a consistent order and an opaque unique key per conversation. Persist the choice before retrying creation and keep `session.reference()` for later turns. Changing weights only affects future admissions when the application reuses its saved references.

## Monitor live conversations

Use `agent.newSession({ tag: "billing" })` in TypeScript or `agent.new_tagged_session("billing", None).await?` in Rust on a server advertising `sessionTags`. Use a short, non-sensitive category. The standalone service persists it on the session and emits `observe.tag` independently of the variation and revision. External exporters should use a stable `session.id` across all turns and the same `observe.tag` for the whole conversation.

Choose **Online Evals → New online eval**. Select a saved evaluator, a tag if needed, a sample percentage, and a quiet period. Sampling is deterministic by app, policy and session. Ten percent is a target, not a quota. On first inactivity or an earlier completion marker, Observe freezes that evidence. Later turns remain visible without another grade for that policy revision. Review a failure, save a note, confirm, and choose **Add to dataset**. Each confirmed review can be captured once. Exported evidence alone never registers a runnable agent.

## Schedule a dataset evaluation

Choose **Evaluations → Schedule**. Select a dataset and evaluator revision, then grade captured answers or run one registered variation. Use the displayed local time for the first run within one year. Repeat once, hourly, daily or weekly. The server stores an instant and advances in fixed intervals. Local clock time can shift with daylight saving time. Scheduled replay pins the resolved variation revision. The daily online judge budget is separate. Each recurrence can incur new model charges.

The server must be running to execute work. It queues one missed run after downtime, preserves the next interval, and avoids overlapping runs of one schedule. Runs interrupted during inference remain interrupted. Pause or remove stops future dispatches. Existing results and queued work remain. If the configured judge changes, restore the original judge and resume, or create a new schedule. To change revisions remove and recreate the schedule.

## Back up and restore

Stop the server and wait for outstanding work to finish. Use trusted, private directories. Both destinations must be new and their parent directories must exist.

```sh
openworker-server --state-dir "$work/state" --backup-to "$work/backup"
openworker-server --state-dir "$work/recovered" --restore-from "$work/backup"
openworker-server --state-dir "$work/recovered" --capture-content
```

Keep the original offline while using the restored copy. Supply provider settings again. Restored active dataset schedules are paused. Previously queued work and active online policies can still run on startup. The backup includes private transcripts, local model configuration, evidence and session state. Keep it encrypted at rest. SHA-256 checks detect file changes but do not authenticate the source or encrypt the archive. Restore only trusted snapshots. Before upgrading, retain the old application package and a backup. Verify recovery in a fresh directory before retiring the original.

## Implementation and verification

The HTTP service exposes a subset of service v1. The application credential represents a single local application. A logical agent resolves the default at session creation. An exact handle selects its saved revision. Existing sessions retain their original revision. A public session and its receipt are committed atomically. On first inference the server materializes one private harness session under that binding. At most two hosts execute concurrently. Hosts shut down between turns. This adds startup latency in exchange for bounded active profiles. Observe receives a durable, deduplicated turn summary with reported usage when available. The SSE journal contains lifecycle events and final messages, without token-by-token model deltas.

Run these from `harness/` after building the server, Observe and the TypeScript SDK.

```sh
cargo test --locked --features combined-preview -p openworker-server -p openworker-observe
REVISIONS=25 node server/tests/recovery.mjs
```

The recovery test uses Python 3 with SQLite for a transaction fault and a disposable local HTTP model. For the optional live check, use a fresh server with content capture, an approved model and no approval requirement. The browser test needs the dashboard token, Playwright and Chrome. Use synthetic inputs only.

```sh
node server/tests/live.mjs
cargo run --locked --features combined-preview -p openworker-server --example connected
SHOTS="$work/screens" OBSERVE_PLAYWRIGHT=/path/to/playwright node server/tests/browser.mjs
```

To check the developer UI against a **fresh test server**, use Qwen with capture and judge enabled. Export `OW_SERVER_URL`, `OW_APP_TOKEN` and `OW_OBSERVE_TOKEN` privately. Set `OBSERVE_PLAYWRIGHT` to the Playwright installation, `SHOTS` to an existing output directory and optionally `OW_MOCK_URL` to the original preview. The live review test assumes the sample fails on Original and passes on Case first. Actual model output can vary.

```sh
OW_TEST_JUDGE=1 node server/tests/workspace.mjs
node server/tests/workspace-review.mjs
node server/tests/workspace-layout.mjs
```

The review check creates a 100% sampling policy with a one-minute cutoff and a two-judge-call daily limit for this sample. Use a disposable database. For separate SDK checks run `node server/tests/variations.mjs` and `node server/tests/routing.mjs` with the sample Qwen model. Run the optional Rust tests with `OW_MODEL` and `OW_MODEL_URL` configured and `cargo test -p openworker-sdk --test variation_routing -- --include-ignored`.
