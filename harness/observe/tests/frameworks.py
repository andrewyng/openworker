"""Integration test using real instrumentors, a local tool and an in-memory model transport."""

import importlib.metadata
import json
import os
import subprocess
import tempfile
import time
import urllib.request as u
import uuid
from pathlib import Path


def main():
    # Keep this process independent of local telemetry destinations and credentials.
    for k in list(os.environ):
        if k.startswith(("OPENAI_", "LANGCHAIN_", "LANGSMITH_", "OTEL_")):
            del os.environ[k]

    import httpx
    from agents import (
        Agent,
        OpenAIChatCompletionsModel,
        Runner,
        function_tool,
        set_trace_processors,
    )
    from langchain_core.runnables import RunnableLambda
    from langchain_core.tools import tool
    from openai import AsyncOpenAI
    from openinference.instrumentation import using_session
    from openinference.instrumentation.langchain import LangChainInstrumentor
    from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor

    def lookup(amount: int) -> str:
        """Check a duplicate charge."""
        return f"Confirmed duplicate payment of {amount}."

    def model(req):
        messages = json.loads(req.content)["messages"]
        answer = (
            {"role": "assistant", "content": "Confirmed both payments."}
            if messages[-1]["role"] == "tool"
            else {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_123",
                        "type": "function",
                        "function": {"name": "lookup", "arguments": '{"amount":199}'},
                    }
                ],
            }
        )
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-test",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": "test-model",
                "choices": [
                    {
                        "index": 0,
                        "message": answer,
                        "finish_reason": "tool_calls"
                        if "tool_calls" in answer
                        else "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 7,
                    "total_tokens": 17,
                },
            },
        )

    with tempfile.TemporaryDirectory() as tmp:
        token = uuid.uuid4().hex
        ingest = uuid.uuid4().hex
        child = subprocess.Popen(
            [
                os.environ.get(
                    "OBSERVE_BIN",
                    str(
                        Path(__file__).resolve().parents[2]
                        / "target/debug/openworker-observe"
                    ),
                ),
                "--db",
                tmp + "/demo.db",
                "--capture-content",
            ],
            env={"OW_OBSERVE_TOKEN": token, "OW_OBSERVE_INGEST_TOKEN": ingest},
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            host = child.stdout.readline().split()[1].split("/#")[0]

            def api(path, data=None):
                return json.load(
                    u.urlopen(
                        u.Request(
                            host + "/api/" + path,
                            headers={
                                "Authorization": "Bearer " + token,
                                "Content-Type": "application/json",
                            },
                            data=json.dumps(data).encode() if data else None,
                        )
                    )
                )

            for service in ("langchain", "openai-agents"):
                p = TracerProvider(resource=Resource.create({"service.name": service}))
                p.add_span_processor(
                    SimpleSpanProcessor(
                        OTLPSpanExporter(
                            endpoint=host + "/v1/traces",
                            headers={"Authorization": "Bearer " + ingest},
                        )
                    )
                )
                if service == "langchain":
                    LangChainInstrumentor().instrument(tracer_provider=p)
                    t = tool(lookup)
                    for question in ["Two charges?", "Check again."]:
                        with using_session(session_id="conversation-12345"):
                            result = RunnableLambda(
                                lambda q, tool=t: tool.invoke({"amount": 199})
                            ).invoke(question)
                else:
                    set_trace_processors([])
                    OpenAIAgentsInstrumentor().instrument(tracer_provider=p)
                    m = OpenAIChatCompletionsModel(
                        model="test-model",
                        openai_client=AsyncOpenAI(
                            api_key="fixture",
                            http_client=httpx.AsyncClient(
                                transport=httpx.MockTransport(model)
                            ),
                        ),
                    )
                    for question in ["Two charges?", "Check again."]:
                        with using_session(session_id="conversation-12345"):
                            result = Runner.run_sync(
                                Agent(
                                    name="Support",
                                    model=m,
                                    tools=[function_tool(lookup)],
                                ),
                                question,
                            ).final_output
                p.force_flush()
                p.shutdown()
                feed = api("sessions?app=" + service)
                assert feed["sdk"] is False and feed["versions"] == []
                assert [s["id"] for s in feed["sessions"]] == ["conversation-12345"]
                r = api("session?app=" + service + "&sid=conversation-12345")
                assert all(
                    s["attributes"].get("session.id") == "conversation-12345"
                    for s in r["steps"]
                )
                assert r["case"]["input"] == "Two charges?\nCheck again.", r["case"][
                    "input"
                ]
                assert r["case"]["reply"] == result
                assert [t["tool"] for t in r["case"]["tools"]] == ["lookup", "lookup"]
                if service == "openai-agents":
                    assert r["case"]["tokens"] == 68
                check = api(
                    "preview",
                    {
                        "app": service,
                        "sid": "conversation-12345",
                        "rule": {
                            "checks": [
                                {
                                    "name": "Text",
                                    "type": "Text contains",
                                    "text": "Confirmed",
                                },
                                {
                                    "name": "Lookup",
                                    "type": "Tool called",
                                    "text": "lookup",
                                },
                            ]
                        },
                    },
                )
                assert check["result"]["status"] == "pass"
                instrumentor = "openinference-instrumentation-" + service
                print(
                    service,
                    importlib.metadata.version(service),
                    instrumentor,
                    importlib.metadata.version(instrumentor),
                    "passed",
                )
        finally:
            child.terminate()
            child.wait(timeout=5)


if __name__ == "__main__":
    main()
