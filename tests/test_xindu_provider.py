"""Xindu provider routing and credential isolation."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from coworker.providers.base import AssistantTurn, ModelCapabilities


class _FakeProvider:
    def __init__(self, text: str):
        self.text = text
        self.calls: list[str] = []

    def complete(self, *, model, messages, tools=None, **settings):
        self.calls.append(model)
        return AssistantTurn(text=self.text)

    def stream(self, *, model, messages, tools=None, **settings):
        self.calls.append(model)
        return iter(())

    def capabilities(self, model):
        return ModelCapabilities()


def test_xindu_selects_the_wire_for_each_model():
    from coworker.providers.xindu_provider import XinduProvider

    responses = _FakeProvider("responses")
    chat = _FakeProvider("chat")
    provider = XinduProvider(responses=responses, chat=chat)

    assert provider.complete(model="gpt-6.3-astra", messages=[]).text == "responses"
    assert provider.complete(model="claude-opus-5-6", messages=[]).text == "chat"
    assert provider.complete(model="gemini-4-argon", messages=[]).text == "chat"
    list(provider.stream(model="gpt-6.3-astra", messages=[]))
    assert responses.calls == ["gpt-6.3-astra", "gpt-6.3-astra"]
    assert chat.calls == ["claude-opus-5-6", "gemini-4-argon"]


def test_xindu_responses_request_uses_v1_path_and_its_own_bearer():
    from coworker.providers.registry import build_provider_client

    captured: dict = {}

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - stdlib handler contract
            captured["path"] = self.path
            captured["authorization"] = self.headers.get("Authorization")
            length = int(self.headers.get("Content-Length", "0"))
            captured["body"] = json.loads(self.rfile.read(length))
            payload = {
                "id": "resp_test",
                "object": "response",
                "created_at": 0,
                "status": "completed",
                "model": "gpt-6.3-astra",
                "output": [
                    {
                        "id": "msg_test",
                        "type": "message",
                        "status": "completed",
                        "role": "assistant",
                        "content": [
                            {"type": "output_text", "text": "hello", "annotations": []}
                        ],
                    }
                ],
                "usage": {
                    "input_tokens": 1,
                    "input_tokens_details": {"cached_tokens": 0},
                    "output_tokens": 1,
                    "output_tokens_details": {"reasoning_tokens": 0},
                    "total_tokens": 2,
                },
            }
            body = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):  # noqa: A002 - stdlib handler contract
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        provider = build_provider_client(
            "xindu",
            {"api_key": "xindu-test-key", "base_url": f"http://127.0.0.1:{server.server_port}/v1"},
            None,
        )
        turn = provider.complete(
            model="gpt-6.3-astra",
            messages=[{"role": "user", "content": "hello"}],
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

    assert turn.text == "hello"
    assert captured["path"] == "/v1/responses"
    assert captured["authorization"] == "Bearer xindu-test-key"
    assert captured["body"]["model"] == "gpt-6.3-astra"


def test_xindu_descriptor_models_and_key_are_isolated(monkeypatch):
    from coworker.providers.live_models import listing_request
    from coworker.providers.matrix import MATRIX
    from coworker.providers.registry import build_provider_client, get_descriptor
    from coworker.server.manager import SessionManager

    descriptor = get_descriptor("xindu")
    assert descriptor is not None
    assert descriptor.env_key == "XINDU_API_KEY"
    assert descriptor.recommended_model == "gpt-6.3-astra"
    assert SessionManager.COMPAT_MODELS["xindu"] == [
        "gpt-6.3-astra",
        "claude-opus-5-6",
        "gemini-4-argon",
    ]
    assert MATRIX["xindu:gpt-6.3-astra"].caps.vision

    request = listing_request("xindu", {"api_key": "x-key"}, descriptor)
    assert request["url"] == "https://xindu.xyz/v1/models"
    assert request["headers"] == {"Authorization": "Bearer x-key"}

    monkeypatch.setenv("OPENAI_API_KEY", "must-not-fallback")
    monkeypatch.delenv("XINDU_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="Xindu API key"):
        build_provider_client("xindu", {}, None)


def test_xindu_upgrade_keeps_custom_route_and_credentials(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from coworker.providers import OpenAIProvider
    from coworker.providers.registry import CUSTOM_PROVIDERS_PROFILE
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("XINDU_API_KEY", "builtin-only")
    manager = SessionManager(data_dir=tmp_path)
    # The exact two records written by Add custom before this slug was bundled.
    index = {"providers": {"xindu": "My gateway"}, "removed": {}}
    profile = {"api_key": "custom-only", "base_url": "https://gateway.example/v1"}
    manager.secrets.put(CUSTOM_PROVIDERS_PROFILE, index)
    manager.secrets.put("provider:xindu", profile)
    model = "xindu:gpt-6.3-astra"
    client = manager.provider._client_for(model)
    assert isinstance(client, OpenAIProvider)  # still Chat Completions
    assert (client._base_url, client._api_key) == (profile["base_url"], profile["api_key"])
    cards = [p for p in manager.get_providers() if p["name"] == "xindu"]
    assert len(cards) == 1 and cards[0]["is_custom"]
    assert cards[0]["title"] == "My gateway" and not cards[0]["suggested_models"]
    assert model not in manager._curated_models()
    settings = manager.add_model(model)
    assert model in settings["models"]
    assert model not in settings["model_labels"]
    assert settings["model_verification"][model] == "unverified"
    assert manager._label_suffix("xindu") == "My gateway"
    assert manager.secrets.get(CUSTOM_PROVIDERS_PROFILE) == index
    assert manager.secrets.get("provider:xindu") == profile

    def probe(url, **kwargs):
        assert url == "https://gateway.example/v1/models"
        assert kwargs["headers"] == {"Authorization": "Bearer custom-only"}
        return SimpleNamespace(status_code=404)

    monkeypatch.setattr("httpx.get", probe)
    assert "warning" in manager.verify_provider("xindu", {})
    assert manager.remove_provider("xindu")["ok"]
    with pytest.raises(RuntimeError, match="was removed"):
        manager.provider._client_for(model)


def test_xindu_upgrade_keeps_deleted_route_disabled(tmp_path, monkeypatch):
    from coworker.providers.registry import CUSTOM_PROVIDERS_PROFILE
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("XINDU_API_KEY", "builtin-only")
    manager = SessionManager(data_dir=tmp_path)
    manager.secrets.put(CUSTOM_PROVIDERS_PROFILE, {"providers": {}, "removed": {"xindu": "Old"}})
    with pytest.raises(RuntimeError, match="was removed"):
        manager.provider._client_for("xindu:gpt-6.3-astra")
    assert "xindu" not in {p["name"] for p in manager.get_providers()}
    assert not manager.set_provider("xindu", {"api_key": "unexpected"})["ok"]
    assert not manager._provider_configured("xindu")
    assert not manager.verify_provider("xindu", {})["ok"]
    assert manager.provider_catalog("xindu")["rows"] == []
    profile = {"api_key": "replacement", "base_url": "https://gateway.example/v1"}
    assert manager.create_custom_provider("xindu", "Restored", profile)["ok"]
    assert manager.provider._client_for("xindu:other")._base_url == profile["base_url"]


def test_xindu_fresh_install_reserves_the_builtin_route(tmp_path, monkeypatch):
    from coworker.providers.xindu_provider import XinduProvider
    from coworker.server.manager import SessionManager

    monkeypatch.delenv("XINDU_API_KEY", raising=False)
    manager = SessionManager(data_dir=tmp_path)
    assert not manager._provider_configured("xindu")
    profile = {"api_key": "unrelated", "base_url": "https://gateway.example/v1"}
    assert not manager.create_custom_provider("xindu", "Other", profile)["ok"]
    assert not manager.secrets.get("provider:xindu")
    monkeypatch.setenv("XINDU_API_KEY", "builtin-only")
    client = manager.provider._client_for("xindu:gpt-6.3-astra")
    assert isinstance(client, XinduProvider)
    assert client.responses._base_url == "https://xindu.xyz/v1"
    assert client.responses._api_key == "builtin-only"
