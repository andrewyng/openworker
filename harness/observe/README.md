# OpenWorker Observe

Open [the developer guide](onboarding.html) or try the offline refund example in first_run.py. See [Test](TEST.md) for simulated runs and [Monitor](MONITOR.md) for continuous, scheduled and on-demand evaluations.

Observe is one local binary with two modes. Built-in mode opens an existing SDK recording read-only. Standalone mode accepts OTLP traces and owns test sets, evaluators, online grading, reviews and comparisons. It runs independently of the application. Neither mode needs Kubernetes, a separate UI server or a Node runtime.

This is a private developer preview for **one trusted operator on one machine**. Application names group traces in a shared store. They do not provide tenant isolation. All dashboard users with the process token can see all applications, read captured content and configure evaluations.

## Development testing

Use the [Test perspective](TEST.md) for current scenarios, configured guardrails and checks, dated simulated runs and exportable reports. The application owns agent execution.

## Recorded quality jobs (local candidate)

From `harness/`, build with `cargo build --locked -p openworker-observe -p openworker-server`. Run `target/debug/openworker-server observe --db /path/to/private/quality.sqlite` or `target/debug/openworker-observe --recorded-only --db /path/to/private/quality.sqlite`. Use an isolated database. Add `--capture-content` only for authorized test data. This mode rejects the legacy executor URL. It needs no registered agent, runtime helper or model key for deterministic grades. The combined server preview remains available separately.

Use `quality help` on either executable. Set `OW_SERVER_URL` to the Observe origin and `OW_OBSERVE_TOKEN` to the operator credential in the client environment only. The [coding assistant contract](../../skills/openworker-observe/references/quality.md) documents v1 endpoints, selectors, asset planning, examples and case matching. Send only the ingest token to producers. Use a separate service name per application and source. This local store is single operator.

A submission pins a service, evidence sequence cutoff and rubric revision. A paired submission also pins the test set revision and requires exact ordered user inputs. Unknown or partial evidence and unmatched attempts never enter the paired denominator. Review unknowns and exclusions separately. Result and case links open in an authorized Observe tab. A fresh development tab can request the private server address and then reopen the requested report. Keep credentials out of shared links. Reports retain check explanations and IDs, while full message and tool payloads remain in the trace. Source traces can contain later spans beyond the grading cutoff.

Run `node tests/recorded.mjs` from this folder after building. The test creates disposable authenticated services, includes a model-judge fixture and asserts zero agent execution requests.

### Hand a result to a developer

The [Python integration](../observe-python/README.md) supports framework-free functions, LangChain and the OpenAI Agents SDK. The [focused coding agent skills](../../skills/README.md#focused-observe-skills) cover setup, evaluation, comparison and investigation. Use one selection for an individual report or two to eight distinct run and variation pairs on one pinned test set. Check coverage before submitting.

Select compatible **Eval runs** and choose **Compare selected runs**. Select a cell in the matrix or compare a pair. [Save, revise and export a report](REPORTS.md). The first and last selections define the default change counts. A matrix failure filter selects cases where all displayed variations failed. Use a variation's failure link for that variation alone. The CLI returns absolute links for the configured origin. The API returns relative links. Use `quality discover` again after a server port change. Separate the link to the pinned report from the link to the current session when late data is possible.

### Development and Production

Use [file-managed online evaluations](ONLINE-EVALS.md) to validate a project offline, check saved evidence and start headless monitoring.

Start the recorded-only dashboard with `openworker-server --mode dev --db /private/path/dev.sqlite`. Select the application by its OTLP service name. Use **Connect app** to find the endpoint or import a single-service OTLP JSON file. In Development, open a session to grade it with an evaluator. Use **Compare recorded runs** for two labeled application runs against the same test set revision. The paired report links to each trace. Regrade to apply new checks to the frozen evidence.

Use **Eval runs → Test monitoring plan** to check a proposed policy against saved sessions. Review coverage before submitting. This creates a manual eval run in Development. No live processing or review queue starts. To compare variations, select completed runs in **Eval runs**. For a new collection, export scripted inputs and run the application again.

For a rehearsal use `openworker-server --monitor --project ./openworker --state-dir "$(mktemp -d)"` with fresh synthetic traffic. Inspect **Online Evals**, confirm a failure in **Review queue**, then save the conversation to a test set and export the ordered user inputs. Deploy the reviewed project with `--monitor --headless --project ./openworker` and its own persistent private state. Use `--headless` to disable the dashboard and its operator APIs. Browser preferences cannot change modes. The preview indexes the latest 5,000 sessions and 200 recorded jobs per service. The previous [combined preview](../server/COMBINED-PREVIEW.md) requires a separate build.

Run `node tests/migration.mjs` to check quarantine and budget recovery. Run `node tests/perspectives.mjs` in the browser test environment to check onboarding, imports, frozen evidence, Production review, test set capture and headless behavior.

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

For the Agent harness SDK, pass this telemetry configuration to `Harness.start` when you want raw execution spans. Set the environment variable to the complete bearer header value. Use the base endpoint here because the SDK appends the traces path.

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
| Session | `gen_ai.conversation.id`, `session.id`, `openworker.session.hash` in priority order, otherwise trace ID |
| Turn | `openworker.turn.hash` or `gen_ai.turn.id`, otherwise trace ID |
| Metadata | GenAI model, tool, usage, recorded outcome, span and parent IDs |
| Optional content | GenAI prompt, completion, message or tool payload attributes. The collector must be launched with `--capture-content` |
| Online grading | `observe.tag`, boolean `observe.turn.complete` or `observe.complete` |
| Optional signals | Numeric `observe.cost_usd`, `observe.eval.name` with boolean `observe.eval.passed` |

For LangChain and the OpenAI Agents SDK, use an OTLP-producing integration such as the respective OpenInference instrumentor. Observe accepts `tool.name`, `llm.model_name`, `llm.token_count.prompt` and `llm.token_count.completion` alongside GenAI attributes. For model spans with JSON chat arrays in `input.value` and `output.value`, Observe extracts the last user input and assistant reply when present. A model history containing tool results is not a new user request. Saved-answer evaluation needs the relevant content. A third-party exporter supplies recorded evidence. It cannot run SDK Inline Evals or replay the external agent.

With an instrumented Python application, wrap every invocation for the same conversation in the same session context. For example, wrap `chain.invoke(...)` or `Runner.run_sync(...)` in the following block.

```python
from openinference.instrumentation import using_session

with using_session(session_id="conversation-12345"):
    answer = chain.invoke("How do I download an invoice?")
```

Check the session ID on the exported model and tool spans. Set a resource `service.name` for the application and use a separate span attribute like `observe.tag=billing` for filtering many conversations.

### OpenInference conversation evidence

Use a stable session identifier, one turn identifier per customer message and the same turn ID on its child spans. The session view and evaluator interpret the same captured text. For LangGraph chains carrying a message history, the last user input and final assistant response represent that turn. For an empty OpenAI Agents workflow envelope, Observe uses the first and last model generations in the turn. Raw spans are still available in the trace inspector.

The local qualification used LangChain 1.7.0 and OpenAI Agents SDK 0.27.0 with OpenInference instrumentors 0.1.94 and 2.9.4 respectively. A plain OTLP endpoint cannot identify a test case. Use the [recorded comparison identifiers](../../skills/openworker-observe/references/quality.md) for paired grading and the [online policy scope](ONLINE-EVALS.md) for continuous monitoring. Declare complete tool coverage only with a full record of tool use. Test with authorized text content before relying on an integration for grading.

### Whole-session grading and late arrivals

Use one stable session ID for all turns in a conversation and a fresh ID for each new conversation. New whole-session policies close at the first quiet interval after Observe receives a new span. The default is 10 minutes. Set `inactivityMinutes` to 1–43,200 minutes. Re-exporting the same span does not reset the clock. A trace ID fallback by itself cannot close a session by inactivity. An explicit `observe.complete=true` can close a session sooner. Existing policies without this setting stay marker-only until saved as a new revision. Individual-turn policies require a completion marker such as `observe.turn.complete=true` and have no idle timeout.

The scan interval controls how often Observe looks for closed sessions. Set the lookback window long enough to include closures between scans.

**Observe grades a session once per online evaluation policy revision.** A returning user or delayed telemetry can add to the trace, but the saved grade covers only the evidence captured in the original snapshot. Later arrivals do not trigger another evaluation or change that grade.

If the last span arrives at 10:05, the default timeout closes the snapshot at 10:15. A message at 10:30 is outside that evaluation even if the next scan is at 10:35. Choose a longer timeout if users often pause mid-conversation or telemetry arrives in batches.

SDK Inline Evals remain code-defined. Sending an inline score alone never schedules another evaluation.

By default only selected metadata is stored. Service names, span names, model and tool labels, tags and identifiers are metadata and must themselves be safe. With capture enabled, resource and span attributes may contain sensitive data. Redact at the producer, restrict filesystem access and plan retention before use. This preview has no automated deletion for the standalone database. Keep the SQLite file and its WAL together when backing it up. Reopening without capture does not erase earlier evidence. A configured judge receives the case evidence. A replay executor receives the user requests and chosen version.

## Grade and improve an agent in the legacy executor preview

The current standalone UI uses [Eval runs and Reports](REPORTS.md). The following executor screens are only in the earlier combined preview.

1. Open **Sessions** and inspect an execution. Save an authorized session as a case, or create an application with **New application** before traffic arrives. In **Test sets**, create cases or import one JSON object per line, up to 500 cases. Include text `input` and `expected`. Supply `reply`, `tools`, `tokens` and `ms` as appropriate for grading saved answers. Every edit creates an immutable revision.
2. Open **Evaluators**. Add text, regex, tool-presence, exact tool-order, duration, token or model checks. Text checks are case-sensitive. Tool order requires the complete comma-separated sequence, including repeated calls. A call records an attempt and does not prove success. Choose optional request conditions to skip unrelated checks. Preview on a recorded session. A missing reply, missing measurement or failed judge can yield an unknown verdict. Missing evidence never counts as a successful check.
3. **Evaluations** grades stored answers or runs one authorized OpenWorker version. **Comparisons** can run two authorized versions on identical cases. Both workflows pin the test set and evaluator revisions. Inspect failed checks, evidence and regressions. An unknown verdict cannot be an improvement. A model check can still spend inference tokens when grading a saved answer.
4. **Online Evals** selects a rolling window, exact tag, scope, sample percentage, scan interval, daily judge-call cap and optional review routing. Stable sampling hashes the service, policy and session, independent of emitting node. The reservation is per policy and UTC scheduling day across revisions. It conservatively counts all model checks, even skipped checks. It is not a currency cap or a provider-side spending limit. A policy edit starts a new revision. Pausing prevents new scheduling and leaves existing work intact.
5. **Review queue** shows the user, tool calls and agent replies grouped by turn. Save a note for developers, confirm a failure or dismiss a false alarm. Notes stay in Observe. There is no user directory or automatic notification. Promote a confirmed failure once with its captured evidence into a new or existing regression test set, then compare versions. Stale edits are rejected. **Production** shows UTC quality trends, release labels, reported cost coverage, daily P95 session duration, declines and version regressions. Alerts are in the UI only.
6. After process interruption, queued work resumes. Interrupted running jobs are marked interrupted instead of repeating possibly side-effecting tools. Check executor receipts before starting a new run.

### Compare recorded releases

Open **Comparisons → Recorded traffic**. Choose one online evaluation revision and two releases of the same application. Observe uses grades from the last 30 days, including grades on external traces. Send a consistent `gen_ai.agent.version` or `service.version`. New snapshots with missing or conflicting release labels are excluded. Pass rate excludes unknown grades. These are different samples of traffic, so a difference in pass rate alone cannot establish what caused it. Opening this view makes no new agent or judge calls.

## Optional model judge and replay

Set `OW_OBSERVE_JUDGE_URL` to a full chat-completions endpoint and `OW_OBSERVE_JUDGE_MODEL` to the served name. `OW_OBSERVE_JUDGE_TOKEN` is an optional bearer credential. Judges must respond with JSON containing `verdict` (pass or fail) and a non-empty `reason`. Evidence is untrusted. Use a dedicated judge with no tools and enforce sensitive-data controls independently.

Set `OW_OBSERVE_EXECUTOR_APP` to the exact OpenWorker service name authorized to use the trusted adapter at `OW_OBSERVE_EXECUTOR_URL`. Without this binding replay is disabled, including for previously queued work. Set a comma-separated allowlist in `OW_OBSERVE_VERSIONS` and use `OW_OBSERVE_EXECUTOR_TOKEN` for authorization. Only HTTPS or loopback HTTP endpoints are accepted. Redirects are disabled. The adapter must authorize the version, isolate workspaces, enforce tool and approval policies and deduplicate by execution ID. Observe does not accept a target URL or commands from a trace or experiment. Never point replay at live side-effecting tools.

```json
{"id":"run-case-side","version":"v4","input":"I was charged twice.","requests":["I was charged twice."]}
```

Return the same version and a reply, plus evidence needed for checks. Requests is an empty list for single-input manual cases. In that case use input. See `tests/live.mjs` for a tool-free SDK executor.

```json
{"version":"v4","reply":"I opened case #B-4271.","tools":["get_refund_policy"],"tokens":513,"ms":2400}
```

## CI and tests

Copy the request from **Run details** into a JSON file with `app`, `name`, `test_set` and `rubric` (both with id and rev), and `versions`. Use an empty array for saved-answer grading. Configure `OW_OBSERVE_TOKEN` in CI. The client prints only the run ID and summary. Exit 0 means every tested case passed without unknowns, 1 means a failed or unknown result and 2 means a setup or run error. Only pass `--allow-execution` for a trusted replay.

```sh
openworker-observe experiment http://127.0.0.1:4318 run.json
```

From `harness/observe`, with both debug binaries built as above, run these checks.

```sh
cargo test --locked -p openworker-observe
node tests/sdk.mjs
node tests/workflow.mjs
node tests/inactivity.mjs  # Uses a real one-minute timeout.
node tests/scale.mjs
uv run --no-project --with opentelemetry-sdk --with opentelemetry-exporter-otlp-proto-http tests/third_party.py
uv run --no-project --with opentelemetry-sdk --with opentelemetry-exporter-otlp-proto-http --with openinference-instrumentation-langchain --with openinference-instrumentation-openai-agents --with langchain --with openai-agents tests/frameworks.py
```

For browser coverage, set `OBSERVE_PLAYWRIGHT` to an installed Playwright module, optionally `OBSERVE_BROWSER=chrome` and `OBSERVE_SHOTS` to a local folder, then run `node tests/browser.mjs`. The optional `node tests/live.mjs` uses real inference. Set `OBSERVE_TEST_MODEL_URL` to the model base URL including /v1, `OBSERVE_TEST_MODEL` and `OBSERVE_TEST_MODEL_KEY`. Only use a model approved for the synthetic test. The two controlled agent prompts verify plumbing, not general model quality.

## Limits

The service targets a local trusted workspace. One process owns the SQLite file. There is no multi-user identity, access control per application, TLS listener, distributed queue, hosted deployment or production cluster migration. The application must supply a replay adapter. The viewer inspects up to 2,000 spans per session, online evidence up to 2 MB and paired results up to 24 MB. Large catalogs and busy servers need further qualification. No credentials, databases or demo sessions are bundled with the UI.
