# OpenWorker Observe

Observe is one local binary with two modes. Built-in mode opens an existing SDK recording read-only. Standalone mode accepts OTLP traces and owns datasets, evaluators, online grading, reviews and experiments. It runs independently of the application. Neither mode needs Kubernetes, a separate UI server or a Node runtime.

This is a private developer preview for **one trusted operator on one machine**. Application names group traces in a shared store. They do not provide tenant isolation. All dashboard users with the process token can see all applications, read captured content and configure evaluations.

## Run the standalone binary

From a native archive, unpack it and run `./openworker-observe --db observe.sqlite`. The CLI prints a private URL, including its access token, and a separate ingestion credential. Open the entire URL in your browser. The server binds to 127.0.0.1 on a free port unless you supply `--port`. Keep the startup output private. Use a dedicated directory and database. A second Observe process cannot write to the same file.

From the repository root, use the toolchain pinned in `harness/rust-toolchain.toml`.

```sh
cd harness
cargo build --locked -p openworker-observe
./target/debug/openworker-observe --db observe.sqlite
```

Run `python3 observe/package.py` from the harness directory to build a native ZIP and checksum under `target/`. This produces an unsigned local artifact. From a source checkout, `cargo install --locked --path observe` also works. For the disposable demo run `cd observe` then `node tests/demo.mjs` after building the debug binary. It starts a separate collector, seeds one synthetic session, and supplies local test endpoints. The demo drops its private temporary database on exit.

Optional environment variables for stable integrations are `OW_OBSERVE_TOKEN` and `OW_OBSERVE_INGEST_TOKEN`. Choose distinct, random, URL-safe values of at least 24 characters. Without these settings, both are regenerated on each launch. The browser keeps the dashboard token in session storage. There is no anonymous read endpoint. Keep tokens out of source, URLs shared with others, and CI logs.

## Built-in Observe

Build the SDK and host with recording enabled. From `harness/` run the following.

```sh
cargo build --locked -p openworker-sdk --features evaluations
npm --prefix typescript-sdk ci
npm --prefix typescript-sdk run build
```

In a Node application using the matching TypeScript SDK, start Observe once after the harness initializes the SQLite recorder. `startObserve` accepts an optional absolute executable path and otherwise finds `openworker-observe` on PATH. The TypeScript package does not bundle this binary. These APIs are from this checkout.

```ts
import { Harness, startObserve, type RecordingOptions } from "@openworkerai/harness-sdk";
import { resolve } from "node:path";

const recording: RecordingOptions = {
  database: { type: "sqlite", path: resolve("support-recording.sqlite") },
  deployment: "support",
  evaluations: true,
  // Optional. Omit to keep message text out of run records.
  evidence: { userInput: true, assistantOutput: true, maxBytes: 4096 }
};
const harness = await Harness.start({
  executable: resolve("target/debug/openworker-harness"),
  stateDir: resolve("agent-state"), recording
});
const viewer = await startObserve(recording, {
  executable: resolve("target/debug/openworker-observe")
});
// Open viewer.url privately. For a completed turn with an authorized record:
const record = await harness.observability.runRecord({ sessionId, turnId });
await viewer.show(record);
// When the developer is finished:
await viewer.close();
await harness.shutdown();
```

The SDK process controls the viewer through private stdin. Closing the pipe ends the viewer. You can instead start a viewer on a previous recording with `openworker-observe --recording support-recording.sqlite --deployment support`. Avoid using the execution journal as a recorder. Read-only mode exposes no write, ingestion or judge routes. It can display saved code-defined scores, model attempts, tool calls, approval and enforcement evidence when present.

The SDK recorder stores metadata and pseudonymous identifiers. `viewer.show(record)` explicitly forwards the evidence allowed by the SDK policy to memory, up to 256 KiB per record and the latest 100 records. The viewer never writes this content back to the recording. On restart the saved steps and scores remain, and the in-memory transcript is gone. Only share a run record that belongs to the selected deployment. For durable content, use standalone export with explicit capture.

## Connect an application

Use OTLP/HTTP POST to `/v1/traces`, with `Content-Type: application/x-protobuf` or `application/json` and an `Authorization: Bearer …` header containing the ingestion credential. Send uncompressed traces up to 4 MiB and 4,000 spans per request. A batch is atomic. A duplicate service name, trace ID and span ID reuses the first stored span. Keep the same IDs on retry.

For the Harness SDK, pass this telemetry configuration to `Harness.start` when you want raw execution spans. Set the environment variable to the complete bearer header value. Use the base endpoint here because the SDK appends the traces path.

```ts
const telemetry = {
  endpoint: "http://127.0.0.1:4318",
  headers: [{ name: "Authorization", value_env: "OBSERVE_INGEST_HEADER" }],
  signals: ["traces"] as ("traces")[],
  content: { capture: "off" as const }
};
```

To forward an explicitly completed SDK conversation instead, call the following once per finished turn, in order. Set `complete` only for the final turn. Use a separate service name if also exporting raw execution spans to avoid counting both. This path records the turn and its tools, not the full model-attempt timeline.

```ts
import { exportObserveTurn } from "@openworkerai/harness-sdk";

await exportObserveTurn(record, {
  endpoint: "http://127.0.0.1:4318/v1/traces",
  token: process.env.OW_OBSERVE_INGEST_TOKEN!,
  service: "support", version: "v3", tag: "billing",
  complete: isLastTurn, includeContent: true
});
```

Other frameworks can use standard OpenTelemetry instrumentation. A stock Python producer is exercised in `tests/third_party.py`. For an existing instrumented app, set `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces`, `OTEL_SERVICE_NAME=support` and the exporter’s authorization header. Start Observe with `--port 4318` for these examples.

| Information | Mapping |
| --- | --- |
| Application and release | `service.name`, `service.version` or `gen_ai.agent.version` |
| Session | `openworker.session.hash`, `gen_ai.conversation.id`, `session.id`, otherwise trace ID |
| Turn | `openworker.turn.hash` or `gen_ai.turn.id`, otherwise trace ID |
| Metadata | GenAI model, tool, usage, recorded outcome, span and parent IDs |
| Optional content | GenAI prompt, completion, message or tool payload attributes. The collector must be launched with `--capture-content` |
| Online grading | `observe.tag`, boolean `observe.turn.complete` or `observe.complete` |
| Optional signals | Numeric `observe.cost_usd`, `observe.eval.name` with boolean `observe.eval.passed` |

Mark the unit complete after its evidence arrives. A turn policy accepts a turn or session completion marker for that turn. A session policy requires a session completion marker. Missing boundaries do not start online work. The first scheduled snapshot is pinned through the closing timestamp. Late evidence does not rewrite a historical grade. View trace-only producers as trees. Do not infer whole conversations from a single model call. SDK Inline Evals remain code-defined. Sending an inline score alone never schedules another evaluation.

By default only selected metadata is stored. Service names, span names, model and tool labels, tags and identifiers are metadata and must themselves be safe. With capture enabled, resource and span attributes may contain sensitive data. Redact at the producer, restrict filesystem access and plan retention before use. This preview has no automated deletion for the standalone database. Keep the SQLite file and its WAL together when backing it up. Reopening without capture does not erase earlier evidence. A configured judge receives the case evidence. A replay executor receives the user requests and chosen version.

## Grade and improve an agent

1. Open **Sessions** and inspect an execution. Save an authorized session as a case, or create an application with **New application** before traffic arrives. In **Datasets**, create cases or import one JSON object per line, up to 500 cases. Include text `input` and `expected`. Supply `reply`, `tools`, `tokens` and `ms` as appropriate for grading saved answers. Every edit creates an immutable revision.
2. Open **Evaluators**. Add text, regex, tool-presence, exact tool-order, duration, token or model checks. Text checks are case-sensitive. Tool order requires the complete comma-separated sequence, including repeated calls. A call records an attempt and does not prove success. Choose optional request conditions to skip unrelated checks. Preview on a recorded session. A missing reply, missing measurement or failed judge can yield an unknown verdict. Missing evidence never counts as a successful check.
3. **Experiments** pins both revisions. Grade stored answers without executing any agent, run one approved version or compare two versions on the same cases. Inspect failed checks, evidence and regressions. An unknown verdict cannot be an improvement. A model check can still spend inference tokens when grading a saved answer.
4. **Online Evals** selects a rolling window, exact tag, scope, sample percentage, scan interval, daily judge-call cap and optional review routing. Stable sampling hashes the service, policy and session, independent of emitting node. The reservation is per policy and UTC scheduling day across revisions. It conservatively counts all model checks, even skipped checks. It is not a currency cap or a provider-side spending limit. A policy edit starts a new revision. Pausing prevents new scheduling and leaves existing work intact.
5. **Review queue** supports assignments and notes, confirmation, dismissal and reopening. Promote a confirmed failure once with its captured evidence into a new or existing regression dataset, then compare versions. Stale edits are rejected. **Production** shows UTC quality trends, release labels, reported cost coverage, daily P95 session duration, declines and experiment regressions. Alerts are in the UI only.
6. After process interruption, queued work resumes. Interrupted running jobs are marked interrupted instead of repeating possibly side-effecting tools. Check executor receipts before starting a new run.

## Optional model judge and replay

Set `OW_OBSERVE_JUDGE_URL` to a full chat-completions endpoint and `OW_OBSERVE_JUDGE_MODEL` to the served name. `OW_OBSERVE_JUDGE_TOKEN` is an optional bearer credential. Judges must respond with JSON containing `verdict` (pass or fail) and a non-empty `reason`. Evidence is untrusted. Use a dedicated judge with no tools and enforce sensitive-data controls independently.

The optional `OW_OBSERVE_EXECUTOR_URL` points to a trusted app, CI or cluster adapter. Set a comma-separated allowlist in `OW_OBSERVE_VERSIONS` and use `OW_OBSERVE_EXECUTOR_TOKEN` for authorization. Only HTTPS or loopback HTTP endpoints are accepted. Redirects are disabled. The adapter must authorize the version, isolate workspaces, enforce tool and approval policies and deduplicate by execution ID. Observe does not accept a target URL or commands from a trace or experiment. Never point replay at live side-effecting tools.

```json
{"id":"run-case-side","version":"v4","input":"I was charged twice.","requests":["I was charged twice."]}
```

Return the same version and a reply, plus evidence needed for checks. Requests is an empty list for single-input manual cases. In that case use input. See `tests/live.mjs` for a tool-free SDK executor.

```json
{"version":"v4","reply":"I opened case #B-4271.","tools":["get_refund_policy"],"tokens":513,"ms":2400}
```

## CI and tests

Copy the request from **Run details** into a JSON file with `app`, `name`, `dataset` and `rubric` (both with id and rev), and `versions`. Use an empty array for saved-answer grading. Configure `OW_OBSERVE_TOKEN` in CI. The client prints only the run ID and summary. Exit 0 means every tested case passed without unknowns, 1 means a failed or unknown result and 2 means a setup or run error. Only pass `--allow-execution` for a trusted replay.

```sh
openworker-observe experiment http://127.0.0.1:4318 run.json
```

From `harness/observe`, with both debug binaries built as above, run these checks.

```sh
cargo test --locked -p openworker-observe
node tests/sdk.mjs
node tests/workflow.mjs
node tests/scale.mjs
uv run --no-project --with opentelemetry-sdk --with opentelemetry-exporter-otlp-proto-http tests/third_party.py
```

For browser coverage, set `OBSERVE_PLAYWRIGHT` to an installed Playwright module, optionally `OBSERVE_BROWSER=chrome` and `OBSERVE_SHOTS` to a local folder, then run `node tests/browser.mjs`. The optional `node tests/live.mjs` uses real inference. Set `OBSERVE_TEST_MODEL_URL` to the model base URL including /v1, `OBSERVE_TEST_MODEL` and `OBSERVE_TEST_MODEL_KEY`. Only use a model approved for the synthetic test. The two controlled agent prompts verify plumbing, not general model quality.

## Limits

The service targets a local trusted workspace. One process owns the SQLite file. There is no multi-user identity, access control per application, TLS listener, distributed queue, hosted deployment or production cluster migration. The application must supply a replay adapter. The viewer inspects up to 2,000 spans per session, online evidence up to 2 MB and paired results up to 24 MB. Large catalogs and busy servers need further qualification. No credentials, databases or demo sessions are bundled with the UI.
