"""Route Xindu models through OpenWorker's existing OpenAI clients."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .base import AssistantTurn, ModelCapabilities, ProviderClient
from .capabilities import capabilities_for


@dataclass
class XinduProvider(ProviderClient):
    responses: ProviderClient
    chat: ProviderClient

    def _route(self, model: str) -> ProviderClient:
        return self.responses if model == "gpt-6.3-astra" else self.chat

    def complete(self, *, model: str, **kwargs: Any) -> AssistantTurn:
        return self._route(model).complete(model=model, **kwargs)

    def stream(self, *, model: str, **kwargs: Any):
        return self._route(model).stream(model=model, **kwargs)

    def capabilities(self, model: str) -> ModelCapabilities:
        return capabilities_for(f"xindu:{model}")
