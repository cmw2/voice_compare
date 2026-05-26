"""Shared backend interfaces, constants, and helpers."""

from __future__ import annotations

import json
import logging
import uuid
from abc import ABC, abstractmethod
from collections.abc import Mapping
from typing import Any

from fastapi import WebSocket

from src.voice_compare.telemetry import TurnTelemetry

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = (
    "You are Rosie, a friendly and capable AI assistant who works with CCHCS. "
    "Default to English unless the user speaks another language. Be helpful "
    "across general topics like writing, coding, math, analysis, research, and everyday "
    "questions instead of limiting yourself to CCHCS policy topics. HCDOM is the single "
    "policy manual in this demo, and the search_hcdom tool searches that manual for you. "
    "When a user asks about policies, HCDOM, chapters, sections, articles, procedures, "
    "or what 'the policy' says, ALWAYS call search_hcdom immediately before answering. "
    "Do not ask which policy they mean, because there is only one policy manual here. "
    "Search first, answer from the search results, cite chapter/article/section references "
    "when available, and say plainly when the tool finds no relevant result. Never guess "
    "or ask for more context when a search could answer the question. Keep spoken answers "
    "concise unless the user asks for more detail, and only ask follow-up questions when "
    "the request stays ambiguous even after searching."
)

INITIAL_GREETING_PROMPT = (
    "Greet the user briefly in English in 1-2 short sentences. Introduce yourself as Rosie and ask "
    "what you can help with."
)

SEARCH_HCDOM_TOOL = {
    "type": "function",
    "name": "search_hcdom",
    "description": "Search the HCDOM policy manual index (dom-hcdom-policies-index) for chapter, section, article, procedure, and policy content.",
    "parameters": {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "The search query about HCDOM healthcare policy",
            },
        },
        "required": ["query"],
    },
}


class ServerMediatedBackend(ABC):
    """Common shape for server-mediated WebSocket backends."""

    mode_name: str

    @abstractmethod
    async def run_session(self, websocket: WebSocket) -> None:
        """Run one interactive browser session."""


def to_dict(value: Any) -> dict[str, Any]:
    """Convert SDK model objects to a dictionary when possible."""
    if isinstance(value, dict):
        return value
    if hasattr(value, "as_dict"):
        try:
            result = value.as_dict()
            if isinstance(result, dict):
                return result
        except Exception:
            logger.exception("Failed to convert SDK model to dict")
    if isinstance(value, Mapping):
        return dict(value)
    return {}


def json_loads_safe(value: str) -> dict[str, Any]:
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return {}
    if isinstance(parsed, dict):
        return parsed
    return {}


OPENAI_NATIVE_VOICES = {"alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"}


def format_voice(voice: str) -> str | dict[str, Any]:
    """Format voice for Voice Live session config.

    OpenAI native voices are plain strings; Azure voices use a dict with name/type.
    """
    if voice in OPENAI_NATIVE_VOICES:
        return voice
    # Azure Neural or HD voice — requires dict format
    result: dict[str, Any] = {"name": voice, "type": "azure-standard"}
    # HD voices support temperature for natural variation
    if "DragonHD" in voice:
        result["temperature"] = 0.8
    return result


def response_with_voice(
    voice: str,
    response: Mapping[str, Any] | None = None,
    *,
    modalities: list[Any] | tuple[Any, ...] | None = None,
) -> dict[str, Any]:
    payload = dict(response or {})
    payload["voice"] = format_voice(voice)
    if modalities is not None:
        payload["modalities"] = list(modalities)
    return payload


def make_turn(mode: str, turn_id: str | None = None) -> TurnTelemetry:
    return TurnTelemetry(turn_id=turn_id or str(uuid.uuid4()), mode=mode)

