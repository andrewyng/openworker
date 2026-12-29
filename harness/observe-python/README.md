# OpenWorker Observe for Python

Report a real intervention within an active session with `observe.guardrail("Require consent", action="block", tool="cancel_booking")`. Actions are block, redact or flag. Use constant names without sensitive inputs. Your application owns enforcement. See [Monitor](../observe/MONITOR.md).

This private preview exports OpenTelemetry traces from your application to a separate Observe server. Python 3.10+ is required. The base package needs no agent framework.

## First conversation

Install the local wheel or run `python -m pip install .` in this directory. Start a matching `openworker-server --mode dev --db /private/path/demo.sqlite --capture-content` with separate private operator and ingestion tokens. Give the application only the server origin in `OW_SERVER_URL` (for example `http://127.0.0.1:7311`, using the actual printed port) and the ingestion secret in `OW_OBSERVE_INGEST_TOKEN`. Keep the operator credential in the evaluation shell.

Initialize once per process. This example uses fictional data and opts in to recording message text and tool arguments and results. Leave content capture off for sensitive data. The server also needs to allow recording. Session IDs, labels and tool names appear even with content disabled, so use opaque values.

```python
from openworker import observe

observe.init(project="shop", service="shop-support",
             capture_content=True, tools_complete=True)

@observe.tool
def lookup_order(order):
    return {"A1": "shipped"}.get(order, "unknown")

@observe.agent(name="support", variation="lookup")
def chat(message, session_id):
    return lookup_order(message)

with observe.session("demo-01", agent="support", variation="lookup", complete=True):
    print(chat("A1", "demo-01"))
observe.flush()
```

Open **Sessions** in the private server tab. Inspect the turn, tool and reply. A decorated function can also take the session ID directly on each call. An explicit session scope sets the final turn marker and takes precedence over decorator labels. Reuse one ID for the entire conversation. Wrap a function returning a completed Chat Completions response with `@observe.model` or call `observe.record_usage(response)` once inside a turn. Use completed responses with these decorators. For a streaming app, record the assembled response at the end. Sync and async functions work. The app owns history, retries, tool execution and credentials.

## Existing framework

Use `python -m pip install '.[langchain]'` or `python -m pip install '.[openai-agents]'`. Pick one framework per worker. With an existing OpenInference integration, preserve that instrumentation and its exporter instead of installing a second instrumentor.

```python
observe.init(project="shop", service="shop-support", framework="langchain",
             capture_content=True, tools_complete=True)
with observe.session(conversation_id, agent="support", variation="verified",
                     complete=last_turn):
    reply = agent.invoke({"messages": history})
```

For the OpenAI Agents SDK, choose `framework="openai-agents"` and run `await Runner.run(agent, history)` inside the scope. This package uses the matching OpenInference instrumentor with a private tracer provider. Review any existing framework tracing destinations separately. Set `tools_complete=True` only after verifying every tool path is visible, including failures. Otherwise a missing span could be mistaken for a skipped tool.

## Matched evaluation inputs

Use the operator CLI to export the pinned test set. Give the app the exported JSON containing only the test set reference, case IDs and ordered user messages. Supply your own conversation factory and send function.

```python
with observe.test_run(test_set="inputs.json", agent="support",
                      variation="verified", run="batch-01") as batch:
    for case in batch.cases():
        app = fresh_conversation(case.session_id)
        for _ in case.inputs:
            with case.turn() as message:
                app.send(message)
```

Each case receives a fresh session. Each turn carries the batch and case identity, test set revision and variation. The context marks completion and flushes. Repeat for each variation with the same inputs. Use a new run ID for a new attempt. Check server coverage before grading. A successful export alone cannot establish completeness. Call `observe.flush()` before exiting a short-lived process and `observe.shutdown()` during teardown. The exporter sends batches by OTLP HTTP/protobuf to `/v1/traces` without redirects. There is no durable retry queue.

## Operator handoff

Use `openworker-server quality help` for request schemas. Use `discover`, `coverage`, `submit`, then `wait` or `result`. Send the developer the returned report link and a concrete finding. Use `variations[i].links.failed` for a single variation or `result.rows[i].grades[j].links.failedCheck` for a specific check when present. API links are relative. The CLI resolves them against the configured server origin. A new browser tab may ask for the private address from the server terminal. Never paste that address into chat.
