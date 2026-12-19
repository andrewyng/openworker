"""Record turns without owning the agent loop."""

import atexit
import inspect
import json
from contextlib import contextmanager
from functools import wraps
from uuid import uuid4

from ._export import active, setup

_client = None


def _id(value):
    if not isinstance(value, str) or not value.strip() or len(value.encode()) > 256:
        raise ValueError("Expected a nonempty identifier up to 256 bytes")
    return value


def _get():
    if _client is None:
        raise RuntimeError("Call observe.init() first")
    return _client


def init(
    *,
    project,
    service=None,
    framework=None,
    endpoint=None,
    token=None,
    capture_content=False,
    tools_complete=False,
):
    """Initialize a process once. Never replace the application's global tracer."""
    global _client
    if _client is not None:
        raise RuntimeError("Observe already initialized")
    if not isinstance(capture_content, bool) or not isinstance(tools_complete, bool):
        raise TypeError("Use booleans for capture and coverage")
    _id(project)
    instrumentor = None
    if framework == "langchain":
        from openinference.instrumentation.langchain import LangChainInstrumentor

        instrumentor = LangChainInstrumentor()
    elif framework == "openai-agents":
        from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor

        instrumentor = OpenAIAgentsInstrumentor()
    elif framework is not None:
        raise ValueError("Use langchain, openai-agents or omit framework")
    if instrumentor and instrumentor.is_instrumented_by_opentelemetry:
        raise RuntimeError(
            "Existing instrumentation detected. Use the existing OTLP pipeline."
        )
    provider, exporter = setup(
        _id(service or project), endpoint, token, capture_content
    )
    try:
        if instrumentor:
            from openinference.instrumentation import TraceConfig

            instrumentor.instrument(
                tracer_provider=provider,
                config=TraceConfig(
                    hide_inputs=not capture_content, hide_outputs=not capture_content
                ),
            )
            if not instrumentor.is_instrumented_by_opentelemetry:
                raise RuntimeError("Check instrumentor dependencies")
    except Exception:
        provider.shutdown()
        raise
    _client = {
        "project": project,
        "capture": capture_content,
        "tools": tools_complete,
        "provider": provider,
        "tracer": provider.get_tracer("openworker.observe"),
        "exporter": exporter,
        "instrumentor": instrumentor,
    }
    atexit.register(shutdown)


def flush():
    c = _get()
    if not c["provider"].force_flush(timeout_millis=15000) or c["exporter"].failed:
        raise RuntimeError(
            "Observe export failed. Inspect endpoint, credential and coverage."
        )


def shutdown():
    global _client
    c = _client
    if c:
        _client = None
        atexit.unregister(shutdown)
        try:
            if c["instrumentor"]:
                c["instrumentor"].uninstrument()
        finally:
            c["provider"].shutdown()


@contextmanager
def session(
    session_id,
    *,
    agent,
    variation=None,
    tag=None,
    complete=False,
    turn_id=None,
    _case=None,
):
    """Scope one invocation. Reuse the same session ID across user turns."""
    if active.get() is not None:
        raise RuntimeError("Nested sessions are ambiguous")
    c = _get()
    ids = {
        "session.id": _id(session_id),
        "gen_ai.turn.id": _id(turn_id or uuid4().hex),
        "openworker.project.id": c["project"],
        "openworker.agent.id": _id(agent),
    }
    if variation is not None:
        ids["openworker.variation.id"] = _id(variation)
    if tag is not None:
        ids["observe.tag"] = _id(tag)
    if _case:
        ids.update(_case)
    marker = active.set({"ids": ids, "tools": c["tools"], "complete": complete})
    try:
        if c["instrumentor"]:
            from openinference.instrumentation import using_session

            with using_session(session_id=session_id):
                yield session_id
        else:
            yield session_id
    finally:
        active.reset(marker)


def guardrail(name, *, action, tool=None):
    """Record a real intervention inside an active session, never the sensitive value."""
    if active.get() is None:
        raise RuntimeError("Record an intervention inside an Observe session")
    if action not in ("block", "redact", "flag"):
        raise ValueError("Use block, redact or flag")
    attrs = {"observe.guardrail.name": _id(name), "observe.guardrail.action": action}
    if tool is not None:
        attrs["observe.guardrail.tool"] = _id(tool)
    if action == "block":
        attrs["openworker.outcome"] = "blocked"
    with _get()["tracer"].start_as_current_span("guardrail", attributes=attrs):
        pass


def _text(v):
    if isinstance(v, str):
        return v
    try:
        return json.dumps(v, ensure_ascii=False, allow_nan=False)
    except (ValueError, TypeError):
        return None


def _decorator(fn, scope):
    if inspect.isasyncgenfunction(fn) or inspect.isgeneratorfunction(fn):
        raise TypeError("Instrument the completed response outside the stream")
    if inspect.iscoroutinefunction(fn):

        @wraps(fn)
        async def async_call(*args, **kwargs):
            with scope(args, kwargs) as finish:
                return finish(await fn(*args, **kwargs))

        return async_call

    @wraps(fn)
    def call(*args, **kwargs):
        with scope(args, kwargs) as finish:
            return finish(fn(*args, **kwargs))

    return call


def _field(obj, key):
    return obj.get(key) if isinstance(obj, dict) else getattr(obj, key, None)


def _wrap(
    fn,
    kind,
    name,
    message="message",
    session_key="session_id",
    variation=None,
    tag=None,
):
    sig = inspect.signature(fn)

    @contextmanager
    def traced(args, kwargs):
        if not active.get() and (kind != "CHAIN" or _client is None):
            yield lambda value: value
            return
        from contextlib import nullcontext

        call = sig.bind(*args, **kwargs)
        call.apply_defaults()
        params = call.arguments
        if kind == "CHAIN" and message not in params:
            raise ValueError("Choose the user input parameter with message=")
        ctx = (
            nullcontext()
            if active.get()
            else session(
                params.get(session_key), agent=name, variation=variation, tag=tag
            )
        )
        c = _get()
        with (
            ctx,
            c["tracer"].start_as_current_span(
                "observe.turn" if kind == "CHAIN" else name,
                attributes={"openinference.span.kind": kind},
            ) as span,
        ):
            if kind == "TOOL":
                span.set_attribute("tool.name", name)
            if c["capture"] and kind != "LLM":
                data = (
                    params[message]
                    if kind == "CHAIN"
                    else {k: v for k, v in params.items() if k not in ("self", "cls")}
                )
                raw = _text(data)
                if raw is not None:
                    span.set_attribute("input.value", raw)

            def finish(value):
                if kind == "LLM":
                    record_usage(value, model=name, span=span)
                elif c["capture"]:
                    raw = _text(value)
                    if raw is not None:
                        span.set_attribute("output.value", raw)
                return value

            yield finish

    return _decorator(fn, traced)


def agent(
    *, name, message="message", session_key="session_id", variation=None, tag=None
):
    return lambda f: _wrap(f, "CHAIN", _id(name), message, session_key, variation, tag)


def tool(fn=None, *, name=None):
    def decorate(f):
        return _wrap(f, "TOOL", _id(name or f.__name__))

    return decorate(fn) if fn else decorate


def model(fn=None, *, name=None):
    """Wrap a non-streaming OpenAI-compatible model call. Never capture its request."""

    def decorate(f):
        return _wrap(f, "LLM", _id(name or f.__name__))

    return decorate(fn) if fn else decorate


def record_usage(response, *, model=None, span=None):
    if not active.get():
        return
    if span is None:
        with _get()["tracer"].start_as_current_span(
            "generation", attributes={"openinference.span.kind": "LLM"}
        ) as current:
            record_usage(response, model=model, span=current)
        return
    span.set_attribute(
        "llm.model_name", _field(response, "model") or model or "unknown"
    )
    usage = _field(response, "usage") or response
    for dest, source, alternate in [
        ("prompt", "prompt_tokens", "input_tokens"),
        ("completion", "completion_tokens", "output_tokens"),
    ]:
        count = _field(usage, source)
        if count is None:
            count = _field(usage, alternate)
        if isinstance(count, int) and count >= 0:
            span.set_attribute("llm.token_count." + dest, count)


class Case:
    """A single, ordered pass over a scripted case. The app owns history."""

    def __init__(self, run, row):
        if (
            not isinstance(row, dict)
            or set(row) != {"id", "inputs"}
            or not isinstance(row["inputs"], list)
            or not row["inputs"]
        ):
            raise ValueError("Use quality export output with only id and inputs")
        self.id = _id(row["id"])
        self.inputs = tuple(row["inputs"])
        if not all(isinstance(s, str) and s.strip() for s in self.inputs):
            raise ValueError("Expected nonempty user messages")
        self.session_id = uuid4().hex
        self._run = run
        self._next = 0
        self._busy = False

    @contextmanager
    def turn(self):
        if self._busy or self._next >= len(self.inputs):
            raise RuntimeError("Case is busy or already collected")
        self._busy = True
        r = self._run
        i = self._next
        try:
            with session(
                self.session_id,
                agent=r.agent,
                variation=r.variation,
                tag=r.tag,
                turn_id=str(i + 1),
                complete=i == len(self.inputs) - 1,
                _case={**r._ids, "openworker.case.id": self.id},
            ):
                yield self.inputs[i]
        finally:
            self._busy = False
            self._next += 1


class _Run:
    def __init__(self, test_set, agent, variation, run, tag):
        from pathlib import Path

        data = (
            test_set
            if isinstance(test_set, dict)
            else json.loads(Path(test_set).read_text())
        )
        if (
            not isinstance(data, dict)
            or set(data) != {"test_set", "cases"}
            or not isinstance(data["cases"], list)
            or not data["cases"]
        ):
            raise ValueError("Expected an input-only export")
        ds = data["test_set"]
        if (
            not isinstance(ds, dict)
            or set(ds) != {"id", "rev"}
            or type(ds["rev"]) is not int
            or ds["rev"] < 1
        ):
            raise ValueError("A pinned test set is required")
        self.agent = _id(agent)
        self.variation = _id(variation)
        self.run = _id(run or uuid4().hex)
        self.tag = tag
        self._ids = {
            "openworker.run.id": self.run,
            "openworker.test_set.id": _id(ds["id"]),
            "openworker.test_set.revision": str(ds["rev"]),
        }
        self._cases = tuple(Case(self, c) for c in data["cases"])
        if len({c.id for c in self._cases}) != len(self._cases):
            raise ValueError("Duplicate case ID")

    def cases(self):
        return self._cases


@contextmanager
def test_run(*, test_set, agent, variation, run=None, tag=None):
    """Correlate app-driven recordings. The operator exports the pinned inputs first."""
    _get()
    batch = _Run(test_set, agent, variation, run, tag)
    yield batch
    flush()
    if any(c._next != len(c.inputs) for c in batch.cases()):
        raise RuntimeError("Missing turns. Check coverage before grading")
