"""Optional interoperability check with a stock Python OTLP exporter."""
import json
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor

binary = Path("../target/debug/openworker-observe").absolute()
with tempfile.TemporaryDirectory() as tmp:
    token = uuid4().hex
    ingest = uuid4().hex
    host = subprocess.Popen(
        [binary, "--db", str(Path(tmp) / "test.sqlite")],
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ, "OW_OBSERVE_TOKEN": token, "OW_OBSERVE_INGEST_TOKEN": ingest},
    )
    try:
        base = host.stdout.readline().split()[1].split("/#")[0]
        provider = TracerProvider(resource=Resource.create({"service.name": "python-worker"}))
        provider.add_span_processor(SimpleSpanProcessor(OTLPSpanExporter(
            endpoint=base+"/v1/traces", headers={"Authorization": "Bearer "+ingest}
        )))
        tracer = provider.get_tracer("support")
        with tracer.start_as_current_span("ticket") as parent:
            with tracer.start_as_current_span("lookup") as child:
                child.set_attribute("gen_ai.tool.name", "lookup")
                child.set_attribute("gen_ai.tool.call.result", "sensitive-omitted")
        provider.shutdown()
        trace_id = f"{parent.get_span_context().trace_id:032x}"
        request = Request(
            f"{base}/api/session?app=python-worker&sid={trace_id}",
            headers={"Authorization": "Bearer "+token},
        )
        with urlopen(request, timeout=5) as response:
            data = json.load(response)
        assert len(data["steps"]) == 2
        tool = next(s for s in data["steps"] if s["tool"] == "lookup")
        assert tool["parent_span_id"] == f"{parent.get_span_context().span_id:016x}"
        assert "sensitive-omitted" not in json.dumps(data)
        print("Standard Python OTLP export passed, including parent linkage and content off")
    finally:
        host.terminate()
        host.wait(timeout=5)
