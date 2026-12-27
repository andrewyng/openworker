"""Standing "never allow" rules — issue #996.

A block rule lives beside trust rules in ``risk_overrides.json``, matches a tool
name glob (and, for ``run_shell``, an optional command glob), and is checked right
after the self-protection floor. It must hold in every mode, beat a trust rule, and
win over an allowlist.
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from coworker.overrides import RiskOverrideStore
from coworker.permissions import Mode, PermissionEngine


ALL_MODES = [
    Mode.DISCUSS,
    Mode.PLAN,
    Mode.INTERACTIVE,
    Mode.AUTO_APPROVE,
    Mode.CUSTOM,
    Mode.BYPASS_APPROVALS,
    Mode.DANGEROUSLY_BYPASS_APPROVALS,
]


def _store(tmp_path) -> RiskOverrideStore:
    return RiskOverrideStore(tmp_path / "risk_overrides.json")


def _engine(tmp_path, store: RiskOverrideStore, mode=Mode.INTERACTIVE, **kw) -> PermissionEngine:
    return PermissionEngine(
        workspace_root=tmp_path,
        mode=mode,
        trust_overrides=store.trusted,
        grant_trust=store.set_trust,
        block_overrides=store.blocked,
        **kw,
    )


def test_block_rule_round_trips_through_json(tmp_path):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")

    reloaded = _store(tmp_path)
    assert reloaded.blocked("run_shell", "git push --force origin main") == "run_shell git push --force*"

    data = json.loads((tmp_path / "risk_overrides.json").read_text(encoding="utf-8"))
    assert data["block"] == [{"tool": "run_shell", "command": "git push --force*"}]


def test_tool_glob_blocks_a_non_shell_tool(tmp_path):
    store = _store(tmp_path)
    store.set_block("mcp__github__*")

    engine = _engine(tmp_path, store, mode=Mode.BYPASS_APPROVALS)
    meta = SimpleNamespace(category="mcp", requires_approval=True)
    denied = engine.evaluate("mcp__github__delete_repo", {"owner": "acme"}, meta)
    assert not denied.allowed
    assert not denied.needs_user
    assert "never-allow" in denied.reason

    other = engine.evaluate("mcp__gitlab__delete_repo", {"owner": "acme"}, meta)
    assert other.allowed  # Bypass grants it; the block does not match


@pytest.mark.parametrize("mode", ALL_MODES)
def test_blocked_in_every_mode(tmp_path, mode):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")

    denied = _engine(tmp_path, store, mode=mode).evaluate(
        "run_shell", {"command": "git push --force origin main"}, None
    )
    assert not denied.allowed, mode
    assert not denied.needs_user, mode
    assert "never-allow" in denied.reason, mode


def test_block_wins_over_a_trust_rule(tmp_path):
    store = _store(tmp_path)
    store.set_block("mcp__github__delete_repo")
    store.set_trust("mcp__github__delete_repo")

    meta = SimpleNamespace(category="mcp", requires_approval=True)
    denied = _engine(tmp_path, store).evaluate(
        "mcp__github__delete_repo", {"owner": "acme"}, meta
    )
    assert not denied.allowed
    assert "never-allow" in denied.reason


def test_block_wins_over_an_allowlist(tmp_path):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")

    engine = _engine(tmp_path, store, allowed_commands=["git push"])
    denied = engine.evaluate("run_shell", {"command": "git push --force"}, None)
    assert not denied.allowed

    allowed = engine.evaluate("run_shell", {"command": "git push origin main"}, None)
    assert allowed.allowed


def test_command_glob_matches_inside_a_compound_command(tmp_path):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")

    engine = _engine(tmp_path, store, allowed_commands=["cd", "git push"])
    denied = engine.evaluate(
        "run_shell", {"command": "cd repo && git push --force origin main"}, None
    )
    assert not denied.allowed
    assert "never-allow" in denied.reason


def test_unrelated_command_is_not_blocked(tmp_path):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")

    engine = _engine(tmp_path, store, allowed_commands=["git status"])
    assert engine.evaluate("run_shell", {"command": "git status"}, None).allowed


def test_revoke_block_restores_normal_handling(tmp_path):
    store = _store(tmp_path)
    store.set_block("run_shell", "git push --force*")
    store.revoke_block("run_shell", "git push --force*")

    assert store.blocked("run_shell", "git push --force") is None
    engine = _engine(tmp_path, store, allowed_commands=["git push"])
    assert engine.evaluate("run_shell", {"command": "git push --force"}, None).allowed


def test_save_keeps_rules_trust_and_block(tmp_path):
    store = _store(tmp_path)
    from coworker.risk import RiskClass

    store.set_rule("plugin_tool_*", RiskClass.READ)
    store.set_trust("mcp__x__read")
    store.set_block("mcp__x__delete")

    data = json.loads((tmp_path / "risk_overrides.json").read_text(encoding="utf-8"))
    assert data["rules"] == [{"pattern": "plugin_tool_*", "risk": "read"}]
    assert data["trust"] == [{"pattern": "mcp__x__read"}]
    assert data["block"] == [{"tool": "mcp__x__delete"}]
