"""A private tracer provider, with a narrow, explicit export boundary."""

import os
from contextvars import ContextVar
from urllib.parse import urlsplit

import requests
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    SpanExporter,
    SpanExportResult,
)
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.trace import Status

active = ContextVar("observe_turn", default=None)
METADATA = frozenset(
    [
        "session.id",
        "gen_ai.turn.id",
        "openworker.project.id",
        "openworker.agent.id",
        "openworker.variation.id",
        "openworker.run.id",
        "openworker.test_set.id",
        "openworker.test_set.revision",
        "openworker.case.id",
        "observe.tag",
        "observe.guardrail.name",
        "observe.guardrail.action",
        "observe.guardrail.tool",
        "openworker.outcome",
        "observe.complete",
        "observe.turn.complete",
        "observe.tools.complete",
        "openinference.span.kind",
        "tool.name",
        "llm.model_name",
        "llm.token_count.prompt",
        "llm.token_count.completion",
        "gen_ai.request.model",
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "gen_ai.tool.name",
        "observe.cost_usd",
    ]
)
CONTENT = {
    "input.value",
    "output.value",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.result",
}


def origin(value):
    parsed = urlsplit(value)
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
        or parsed.scheme != "https"
        and not (
            parsed.scheme == "http"
            and parsed.hostname in ("localhost", "127.0.0.1", "::1")
        )
    ):
        raise ValueError("Use a server origin with HTTPS or loopback HTTP")
    return value.rstrip("/")


class Correlation(SpanProcessor):
    def on_start(self, span, parent_context=None):
        state = active.get()
        if state is None:
            return
        span.set_attributes(state["ids"])
        if (span.parent is None or span.name == "observe.turn") and span.name != "guardrail":
            span.set_attribute("observe.tools.complete", state["tools"])
            span.set_attribute("observe.turn.complete", True)
            span.set_attribute("observe.complete", state["complete"])


class Exporter(SpanExporter):
    def __init__(self, url, token, capture):
        self.url = origin(url) + "/v1/traces"
        if not token or not token.strip():
            raise ValueError("Set OW_OBSERVE_INGEST_TOKEN")
        self.token = token
        self.allowed = METADATA | (CONTENT if capture else set())
        self.capture = capture
        self.failed = False
        self.http = requests.Session()
        self.http.trust_env = False

    def export(self, spans):
        clean = []
        for s in spans:
            a = s.attributes
            if "openworker.project.id" not in a or "gen_ai.turn.id" not in a:
                continue
            # Don't forward arbitrary attributes, exception events, headers or status text.
            clean.append(
                ReadableSpan(
                    name=s.name
                    if self.capture
                    else a.get("openinference.span.kind", "operation"),
                    context=s.context,
                    parent=s.parent,
                    resource=s.resource,
                    start_time=s.start_time,
                    end_time=s.end_time,
                    status=Status(s.status.status_code),
                    kind=s.kind,
                    attributes={
                        k: v
                        for k, v in a.items()
                        if k in self.allowed and isinstance(v, (str, int, float, bool))
                    },
                )
            )
        if not clean:
            return SpanExportResult.SUCCESS
        try:
            data = encode_spans(clean).SerializeToString()
            with self.http.post(
                self.url,
                data=data,
                headers={
                    "Content-Type": "application/x-protobuf",
                    "Authorization": "Bearer " + self.token,
                },
                timeout=8,
                allow_redirects=False,
            ) as res:
                if res.status_code == 200:
                    return SpanExportResult.SUCCESS
        except requests.RequestException:
            pass
        self.failed = True
        return SpanExportResult.FAILURE

    def shutdown(self):
        self.http.close()


def setup(service, url, token, capture):
    exporter = Exporter(
        url or os.environ.get("OW_SERVER_URL", ""),
        token or os.environ.get("OW_OBSERVE_INGEST_TOKEN", ""),
        capture,
    )
    provider = TracerProvider(
        resource=Resource({"service.name": service}),
        sampler=ALWAYS_ON,
        shutdown_on_exit=False,
    )
    provider.add_span_processor(Correlation())
    provider.add_span_processor(
        BatchSpanProcessor(
            exporter, max_export_batch_size=64, schedule_delay_millis=250
        )
    )
    return provider, exporter
