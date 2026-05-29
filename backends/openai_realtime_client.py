"""Mode 4: client-direct Azure OpenAI Realtime bootstrap and tool endpoint logic."""

from __future__ import annotations

import logging
from typing import Any

import httpx
from azure.identity.aio import DefaultAzureCredential

from src.voice_compare.backends.base import SEARCH_HCDOM_TOOL, SYSTEM_PROMPT
from src.voice_compare.config import VoiceCompareConfig
from src.voice_compare.tools.search_hcdom import search_hcdom

logger = logging.getLogger(__name__)


class OpenAIRealtimeClientBackend:
    """Provides session bootstrap for browser WebRTC and shared tool execution."""

    mode_name = "openai-realtime-client"

    def __init__(self, config: VoiceCompareConfig, credential: DefaultAzureCredential):
        self._config = config
        self._credential = credential

    async def _auth_header(self) -> dict[str, str]:
        token = await self._credential.get_token("https://cognitiveservices.azure.com/.default")
        return {"Authorization": f"Bearer {token.token}"}

    def _session_config(self) -> dict[str, Any]:
        return {
            "type": "realtime",
            "model": self._config.azure_openai_realtime_deployment,
            "output_modalities": ["audio"],
            "instructions": SYSTEM_PROMPT,
            "tool_choice": "auto",
            "audio": {
                "input": {
                    "transcription": {"model": self._config.realtime_transcription_model},
                    "turn_detection": {
                        "type": "semantic_vad",
                        "eagerness": "low",
                        "create_response": True,
                        "interrupt_response": True,
                    },
                    "noise_reduction": {"type": "near_field"},
                },
                "output": {"voice": self._config.voice},
            },
            "tools": [SEARCH_HCDOM_TOOL],
        }

    async def create_session(self) -> dict[str, Any]:
        """Create an ephemeral Realtime session for browser client-direct mode."""
        url = f"{self._config.openai_resource_endpoint}/openai/v1/realtime/client_secrets"
        payload = {"session": self._session_config()}

        headers = await self._auth_header()
        headers["Content-Type"] = "application/json"

        logger.info("Requesting ephemeral token from %s (deployment=%s)", url, self._config.azure_openai_realtime_deployment)

        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(url, headers=headers, json=payload)

        if response.status_code >= 400:
            logger.error("Realtime session creation failed: %s %s %s", response.status_code, response.text[:500], url)
            raise RuntimeError(f"Failed to create Azure OpenAI realtime client secret: {response.status_code} {response.text[:200]}")

        session_data = response.json()
        client_secret = session_data.get("value") or (session_data.get("client_secret") or {}).get("value")
        if not client_secret:
            logger.error("Realtime client secret response missing ephemeral token; response keys=%s", list(session_data.keys()))
            raise RuntimeError("Azure OpenAI realtime client secret response was missing value")

        return {
            "mode": self.mode_name,
            "session": session_data,
            "client_secret": client_secret,
            "deployment": self._config.azure_openai_realtime_deployment,
            "webrtc_url": f"{self._config.openai_resource_endpoint}/openai/v1/realtime/calls",
            "session_update": {
                "type": "session.update",
                "session": self._session_config(),
            },
        }

    async def execute_tool(self, query: str, turn_id: str | None = None) -> dict[str, Any]:
        result = await search_hcdom(query=query, config=self._config, credential=self._credential)
        return {
            "mode": self.mode_name,
            "turn_id": turn_id,
            "tool_name": "search_hcdom",
            "tool_result": result,
            "telemetry": {
                "turn_id": turn_id,
                "mode": self.mode_name,
                "event": "tool_call_completed",
                "server_ts": "monotonic-relative",
                "payload": {"tool_latency_ms": result["tool_latency_ms"]},
            },
        }

