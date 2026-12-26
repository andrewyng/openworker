---
name: openworker-observe-setup
description: Connect a framework-free Python app, LangChain or OpenAI Agents SDK to OpenWorker Observe, instrument tools and verify a real two-turn trace. Use for first setup, missing spans and telemetry wiring.
---

# Connect an application to Observe

For current workflows, see [Monitor](../openworker-observe/references/monitor.md). The development server needs the explicit --monitor option and a project to run continuous or scheduled checks. A tab change never enables workers. Set the final completion marker only after the last customer turn.

Find the application's actual entry point, conversation ID, model client and tool registry. Preserve the existing framework. If OpenTelemetry or OpenInference is already configured, use the existing exporter pipeline and avoid duplicate instrumentation. Confirm the local package version and available server commands. This integration is a private wheel until released.

1. Use a private store with `openworker-server --mode dev --db "$PRIVATE_DIR/observe.sqlite"`. Enable `--capture-content` only for authorized data. Keep the server URL fragment private. The app needs the origin in `OW_SERVER_URL` and the separate `OW_OBSERVE_INGEST_TOKEN`. The operator uses `OW_OBSERVE_TOKEN` in a separate shell.
2. Install the supplied `openworker-observe` wheel with the existing Python package manager. Choose the `langchain` or `openai-agents` extra for those frameworks. Initialize once per worker. Use opaque, non-sensitive identifiers. The base package works with plain Python. Adapt this pattern to a function that receives one customer message and returns the final text.

```python
from openworker import observe

observe.init(project="shop", service="shop-support", capture_content=False)

@observe.tool
def lookup_order(order_id):
    return orders.lookup(order_id)

@observe.agent(name="support")
def chat(message, session_id):
    return answer(message)
```

Use `@observe.model` around the function returning a completed Chat Completions response, or `observe.record_usage(response)` inside a recorded turn. Select one. Decorated tools may include arguments and results when content recording is on. Exclude secrets before instrumentation. For LangChain or OpenAI Agents use the matching framework argument and wrap each invocation instead.

```python
observe.init(project="shop", service="shop-support", framework="langchain")
with observe.session(session_id, agent="support", variation="original"):
    result = agent.invoke({"messages": history})
```

For the OpenAI Agents SDK use `framework="openai-agents"` with `await Runner.run(agent, history)`. Check other tracing destinations with the developer. Keep history in the application. Reuse the session ID across turns, set `complete=True` only on the last turn and opt into `tools_complete=True` only when every relevant call is instrumented. Flush at the end of a test, then shut down. Avoid recording a decorated outer turn twice.

3. Drive two synthetic messages and a harmless tool through the real app. Use `openworker-server quality discover -` with `{"app":"shop-support"}` on stdin. Check the returned session for exactly two turns, correct tool, known token usage when available and no duplicated history. Link to the session using its returned `link`. If exporting fails, check service name, endpoint, authorization and capture settings first. Never paste a credential into chat.
