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
