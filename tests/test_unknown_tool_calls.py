"""Unknown tool calls: helpful error messages and safe alias resolution (#1068)."""

from __future__ import annotations

import json

import pytest

from coworker.engine import (
    ApprovalOutcome,
    EventType,
    TurnEngine,
    _unknown_tool_message,
)
from coworker.permissions import Mode, PermissionEngine
from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient, ToolCall
from coworker.tools import ToolRegistry


class SingleCallProvider(ProviderClient):
    """Issue one tool call on turn 1, then finish with plain text."""

    def __init__(self, name: str, arguments: dict):
        self.calls = 0
        self.name = name
        self.arguments = arguments

    def complete(self, *, model, messages, tools=None, **settings):
        self.calls += 1
        if self.calls == 1:
            return AssistantTurn(
                text="",
                tool_calls=[ToolCall(id="tc1", name=self.name, arguments=self.arguments)],
                finish_reason="tool_calls",
            )
        return AssistantTurn(text="done", tool_calls=[])

    def capabilities(self, model):
        return ModelCapabilities(tools=True)


def _last_tool_payload(engine: TurnEngine) -> dict:
    msg = [m for m in engine.messages if m.get("role") == "tool"][-1]
    return json.loads(str(msg["content"]))


def test_unknown_tool_message_formats_available_and_suggestion():
    assert _unknown_tool_message("nope", []) == "unknown tool: nope"

    msg = _unknown_tool_message("read_files", ["run_shell", "read_file", "write_file"])
    assert msg.startswith("unknown tool: read_files")
    assert "Available tools: run_shell, read_file, write_file" in msg
    assert "Did you mean read_file?" in msg

    # Alias suggestion works even when difflib wouldn't match ("bash" -> "run_shell")
    alias_msg = _unknown_tool_message("bash", ["run_shell", "read_file"])
    assert "Did you mean run_shell?" in alias_msg

    # No suggestion if target is not registered
    no_shell_msg = _unknown_tool_message("bash", ["read_file", "write_file"])
    assert "Available tools: read_file, write_file" in no_shell_msg
    assert "Did you mean" not in no_shell_msg


@pytest.mark.asyncio
async def test_unknown_tool_error_lists_available_tools_and_close_match(tmp_path):
    registry = ToolRegistry()

    def read_file(path: str) -> dict:
        return {"content": path}

    def write_file(path: str, content: str) -> dict:
        return {"ok": True}

    registry.register_all([read_file, write_file])
    engine = TurnEngine(
        provider=SingleCallProvider("read_files", {"path": "a.txt"}),
        registry=registry,
        permissions=PermissionEngine(
            workspace_root=tmp_path, mode=Mode.DANGEROUSLY_BYPASS_APPROVALS
        ),
        model="m",
    )

    events = [e async for e in engine.run("read a.txt")]
    finished = [e for e in events if e.type is EventType.TOOL_FINISHED]
    assert finished[0].data["status"] == "error"

    payload = _last_tool_payload(engine)
    assert payload["reason"].startswith("unknown tool: read_files")
    assert "Available tools: read_file, write_file" in payload["reason"]
    assert "Did you mean read_file?" in payload["reason"]


@pytest.mark.asyncio
@pytest.mark.parametrize("alias", ["shell", "bash", "shell_command"])
async def test_shell_alias_resolves_to_run_shell_when_args_fit(tmp_path, alias):
    seen: list[tuple[str, str]] = []
    registry = ToolRegistry()

    def run_shell(command: str, description: str = "") -> dict:
        seen.append((command, description))
        return {"exit_code": 0, "output": "ok"}

    registry.register(run_shell)
    engine = TurnEngine(
        provider=SingleCallProvider(alias, {"command": "echo hi", "description": "greet"}),
        registry=registry,
        permissions=PermissionEngine(
            workspace_root=tmp_path, mode=Mode.DANGEROUSLY_BYPASS_APPROVALS
        ),
        model="m",
    )

    events = [e async for e in engine.run("say hi")]
    assert seen == [("echo hi", "greet")]
    finished = [e for e in events if e.type is EventType.TOOL_FINISHED]
    assert finished[0].data["name"] == "run_shell"
    assert finished[0].data["status"] == "ok"


@pytest.mark.asyncio
async def test_alias_does_not_shadow_real_registered_tool(tmp_path):
    called: list[str] = []
    registry = ToolRegistry()

    def run_shell(command: str) -> dict:
        called.append("run_shell")
        return {"ok": True}

    def shell(command: str) -> dict:
        called.append("shell")
        return {"ok": True}

    registry.register_all([run_shell, shell])
    engine = TurnEngine(
        provider=SingleCallProvider("shell", {"command": "ls"}),
        registry=registry,
        permissions=PermissionEngine(
            workspace_root=tmp_path, mode=Mode.DANGEROUSLY_BYPASS_APPROVALS
        ),
        model="m",
    )

    _ = [e async for e in engine.run("list")]
    assert called == ["shell"]


@pytest.mark.asyncio
async def test_alias_with_mismatched_args_falls_back_to_helpful_unknown_error(tmp_path):
    called: list[str] = []
    registry = ToolRegistry()

    def run_shell(command: str) -> dict:
        called.append(command)
        return {"ok": True}

    registry.register(run_shell)
    engine = TurnEngine(
        provider=SingleCallProvider("shell", {"wrong_param": "ls"}),
        registry=registry,
        permissions=PermissionEngine(
            workspace_root=tmp_path, mode=Mode.DANGEROUSLY_BYPASS_APPROVALS
        ),
        model="m",
    )

    _ = [e async for e in engine.run("list")]
    assert called == []
    payload = _last_tool_payload(engine)
    assert payload["reason"].startswith("unknown tool: shell")
    assert "Available tools: run_shell" in payload["reason"]
    assert "Did you mean run_shell?" in payload["reason"]


@pytest.mark.asyncio
async def test_alias_still_enforces_permission_engine(tmp_path):
    called: list[str] = []
    registry = ToolRegistry()

    def run_shell(command: str) -> dict:
        called.append(command)
        return {"ok": True}

    registry.register(run_shell)

    async def deny(_event):
        return ApprovalOutcome.DENY

    engine = TurnEngine(
        provider=SingleCallProvider("shell", {"command": "rm -rf /tmp/foo"}),
        registry=registry,
        permissions=PermissionEngine(workspace_root=tmp_path, mode=Mode.INTERACTIVE),
        model="m",
        approver=deny,
    )

    events = [e async for e in engine.run("remove")]
    assert called == []
    finished = [e for e in events if e.type is EventType.TOOL_FINISHED]
    assert finished[0].data["name"] == "run_shell"
    assert finished[0].data["status"] == "denied"
