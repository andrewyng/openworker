"""A connector connected from Settings reaches sessions that are already open (#987).

An engine builds its tool registry once, when it is created, so a connect that happens
outside a turn must make the live sessions rebuild: both the `request_connector` path
(the agent recovering on its own) and the Settings connect route. No network, no LLM.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import coworker.server.manager as manager_module
from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
from coworker.server import create_app
from coworker.server.manager import SessionManager
from coworker.sessions import SessionRecord


class _Stub(ProviderClient):
    def complete(self, **_kw):  # pragma: no cover
        return AssistantTurn()

    def capabilities(self, model):  # pragma: no cover
        return ModelCapabilities()


def _mgr(tmp_path, monkeypatch) -> SessionManager:
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    return SessionManager(workspace=tmp_path, provider=_Stub())


def _ops_session(mgr) -> None:
    mgr.session_store.save(
        SessionRecord(
            session_id="s-ops",
            workspace=str(mgr.default_workspace),
            model="gpt-5.5",
            mode="interactive",
            agent="ops",
        )
    )


def _connect_github(mgr) -> None:
    mgr.secrets.put("github:default", {"token": "ghp_test", "enabled": True})


@pytest.mark.asyncio
async def test_request_connector_rebuilds_a_session_opened_before_the_connect(tmp_path, monkeypatch):
    mgr = _mgr(tmp_path, monkeypatch)
    _ops_session(mgr)  # github is a core recommend of `ops`, but not connected yet
    engine = mgr.get_engine("s-ops", agent="ops")
    assert engine is not None and "github_reply" not in engine.registry.names()

    # The user connects GitHub from Settings while the session stays open.
    _connect_github(mgr)

    out = await mgr.inbox_connector_requester("s-ops", "ops")(
        {"connector": "github", "reason": "read the pull request"}
    )
    assert out == {
        "approved": True,
        "connected": True,
        "note": "github is connected; its tools are available from your next turn",
    }
    rebuilt = mgr.get_engine("s-ops", agent="ops")
    assert rebuilt is not engine
    assert "github_reply" in rebuilt.registry.names()


@pytest.mark.asyncio
async def test_request_connector_keeps_an_engine_that_already_has_the_tools(tmp_path, monkeypatch):
    mgr = _mgr(tmp_path, monkeypatch)
    _connect_github(mgr)
    _ops_session(mgr)
    engine = mgr.get_engine("s-ops", agent="ops")
    assert engine is not None and "github_reply" in engine.registry.names()

    out = await mgr.inbox_connector_requester("s-ops", "ops")({"connector": "github"})
    assert out == {"approved": True, "connected": True, "note": "github is already connected"}
    assert mgr._engines.get("s-ops") is engine  # nothing to rebuild, so nothing dropped


def test_settings_connect_drops_the_engines_of_live_sessions(tmp_path, monkeypatch):
    mgr = _mgr(tmp_path, monkeypatch)
    _ops_session(mgr)
    engine = mgr.get_engine("s-ops", agent="ops")
    assert engine is not None and "github_reply" not in engine.registry.names()

    def fake_connect(secrets, name, fields, *, acknowledged=False):
        secrets.put("github:default", {"token": "ghp_test", "enabled": True})
        return {"ok": True, "connector": name}

    monkeypatch.setattr(manager_module, "connect_connector", fake_connect)

    client = TestClient(create_app(mgr))
    assert client.post("/v1/connectors/github/connect", json={"fields": {"token": "ghp_test"}}).json()["ok"] is True

    assert "s-ops" not in mgr._engines
    rebuilt = mgr.get_engine("s-ops", agent="ops")
    assert rebuilt is not None and "github_reply" in rebuilt.registry.names()
