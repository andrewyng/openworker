"""The compaction boundary is an index into `engine.messages`. A message inserted
mid-history (a stub result for an interrupted tool call) must not shift the boundary
off the message it was set on, or the verbatim tail starts early, often on a tool
result whose call was summarized away (#655). Scripted provider, no network."""

import asyncio

from coworker.compaction import CompactionState
from coworker.engine import TurnEngine
from coworker.events import EventType
from coworker.permissions import PermissionEngine
from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
from coworker.tools import ToolRegistry


def unpaired_tool_results(messages):
    """Positions of `tool` messages that don't answer a call of the assistant message
    directly before their run of tool results."""
    found, open_ids = [], set()
    for i, msg in enumerate(messages):
        role = msg.get("role")
        if role == "assistant":
            open_ids = {tc.get("id") for tc in msg.get("tool_calls") or []}
        elif role == "tool":
            if msg.get("tool_call_id") not in open_ids:
                found.append(i)
        else:
            open_ids = set()
    return found


class StrictProvider(ProviderClient):
    """Rejects an unpaired tool result the way the OpenAI API does."""

    def __init__(self):
        self.calls = []

    def complete(self, *, model, messages, tools=None, **settings):
        self.calls.append(messages)
        if unpaired_tool_results(messages):
            raise RuntimeError(
                "Error code: 400 - Messages with role 'tool' must be a response to a "
                "preceding message with 'tool_calls'."
            )
        return AssistantTurn(text="done", finish_reason="stop")

    def capabilities(self, model):
        return ModelCapabilities()


def call(call_id):
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": "read_file", "arguments": "{}"},
    }


def make_engine(tmp_path, provider, messages):
    engine = TurnEngine(
        provider=provider,
        registry=ToolRegistry(),
        permissions=PermissionEngine(workspace_root=tmp_path),
        model="gpt-5.5",
        messages=messages,
    )
    # A window far larger than these histories: no compaction is due during the run.
    engine.compaction_settings = lambda: {
        "cap_tokens": 1_000_000,
        "threshold_pct": 0.8,
        "context_window": 1_000_000,
    }
    return engine


def run(engine, text="continue"):
    async def _run():
        return [e async for e in engine.run(text)]

    return asyncio.run(_run())


def test_repair_stub_keeps_the_boundary_on_the_same_message(tmp_path):
    # An interrupted call (no result) sits BEFORE the boundary. The next turn inserts a
    # stub result after it, which moves every later message down by one. Unless the
    # boundary moves too, the tail starts on the `c2` result instead of the reply.
    messages = [
        {"role": "system", "content": "be helpful"},
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "", "tool_calls": [call("c1")]},  # interrupted
        {"role": "user", "content": "second"},
        {"role": "assistant", "content": "", "tool_calls": [call("c2")]},
        {"role": "tool", "tool_call_id": "c2", "content": "ok"},
        {"role": "assistant", "content": "here is what I found"},  # boundary head
    ]
    provider = StrictProvider()
    engine = make_engine(tmp_path, provider, messages)
    head = engine.messages[6]
    engine.compaction_state = CompactionState(
        boundary_index=6, summary_text="earlier work", working_state=""
    )

    events = run(engine)

    assert not [e for e in events if e.type == EventType.ERROR]
    assert engine.messages[engine.compaction_state.boundary_index] is head
    assert unpaired_tool_results(provider.calls[-1]) == []


def test_parallel_stubs_move_the_boundary_by_the_number_inserted(tmp_path):
    messages = [
        {"role": "system", "content": "be helpful"},
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "", "tool_calls": [call("a"), call("b")]},
        {"role": "user", "content": "second"},
        {"role": "assistant", "content": "here is what I found"},  # boundary head
    ]
    engine = make_engine(tmp_path, StrictProvider(), messages)
    head = engine.messages[4]
    engine.compaction_state = CompactionState(
        boundary_index=4, summary_text="earlier work", working_state=""
    )

    run(engine)

    assert engine.compaction_state.boundary_index == 6
    assert engine.messages[6] is head


def test_repair_stub_after_the_boundary_leaves_it_alone(tmp_path):
    messages = [
        {"role": "system", "content": "be helpful"},
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "earlier answer"},  # boundary head
        {"role": "user", "content": "second"},
        {"role": "assistant", "content": "", "tool_calls": [call("c1")]},  # interrupted
    ]
    engine = make_engine(tmp_path, StrictProvider(), messages)
    engine.compaction_state = CompactionState(
        boundary_index=2, summary_text="earlier work", working_state=""
    )

    run(engine)

    assert engine.compaction_state.boundary_index == 2
