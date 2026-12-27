"""Anubis Router provider registration (no network, no real key)."""

from __future__ import annotations

import pytest

from coworker.providers import capabilities_for, verify_provider_key
from coworker.providers.matrix import models_for_provider
from coworker.providers.registry import build_provider_client, get_descriptor
from coworker.server.manager import SessionManager

ANUBIS_MODELS = [
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6.2-sol",
    "google/gemini-4-argon",
    "deepseek/deepseek-v4.1-flash",
]


def test_anubis_router_descriptor_metadata():
    d = get_descriptor("anubisrouter")
    assert d is not None
    assert d.name == "anubisrouter"
    assert d.title == "Anubis Router"
    assert d.needs_key is True
    assert d.env_key == "ANUBIS_ROUTER_API_KEY"
    assert d.recommended_model == "anthropic/claude-sonnet-5.5"
    assert "OpenAI-compatible" in d.blurb
    base = next(f for f in d.fields if f.key == "base_url")
    assert base.default == "https://api.anubisrouter.com/v1"
    assert base.required is False


def test_anubis_router_models_are_curated():
    d = get_descriptor("anubisrouter")
    assert models_for_provider("anubisrouter") == [d.recommended_model]


def test_anubis_router_compat_models_table_matches():
    assert SessionManager.COMPAT_MODELS["anubisrouter"] == ANUBIS_MODELS
    d = get_descriptor("anubisrouter")
    assert d.recommended_model in SessionManager.COMPAT_MODELS["anubisrouter"]


def test_anubis_router_builder_uses_env_and_base_url(monkeypatch):
    monkeypatch.setenv("ANUBIS_ROUTER_API_KEY", "anubis-env-key")
    p = build_provider_client("anubisrouter", {}, None)
    assert p._base_url == "https://api.anubisrouter.com/v1"
    assert p._api_key == "anubis-env-key"

    p2 = build_provider_client(
        "anubisrouter",
        {"api_key": "anubis-key", "base_url": "https://proxy.example/v1"},
        None,
    )
    assert p2._base_url == "https://proxy.example/v1"
    assert p2._api_key == "anubis-key"


def test_anubis_router_builder_never_leaks_openai_key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-real")
    monkeypatch.delenv("ANUBIS_ROUTER_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="Anubis Router"):
        build_provider_client("anubisrouter", {}, None)


def test_anubis_router_verify_uses_models_endpoint(monkeypatch):
    cap: dict = {}

    def fake_get(url, **kwargs):
        cap["url"] = url
        cap.update(kwargs)
        if "/chat/completions" not in url:
            cap.setdefault("calls", []).append({"url": url, **kwargs})
        return type("R", (), {"status_code": 200})()

    monkeypatch.setattr("httpx.get", fake_get)
    assert verify_provider_key("anubisrouter", api_key="ar-key") == {"ok": True}
    assert cap["url"] == "https://api.anubisrouter.com/v1/models"
    assert cap["headers"]["Authorization"] == "Bearer ar-key"


def test_anubis_router_live_listing_request():
    from coworker.providers import live_models

    d = get_descriptor("anubisrouter")
    req = live_models.listing_request("anubisrouter", {"api_key": "ar-key"}, d)
    assert req is not None
    assert req["url"] == "https://api.anubisrouter.com/v1/models"
    assert req["headers"]["Authorization"] == "Bearer ar-key"


def test_anubis_router_route_and_capabilities():
    from coworker.providers.router import ProviderRouter

    router = ProviderRouter.__new__(ProviderRouter)
    model = "anubisrouter:anthropic/claude-sonnet-5.5"
    assert router._provider_name(model) == "anubisrouter"
    assert ProviderRouter._bare(model) == "anthropic/claude-sonnet-5.5"
    caps = capabilities_for(model)
    assert caps.tools and caps.streaming
