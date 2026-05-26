"""Mode 3: server-mediated Azure OpenAI Realtime WebSocket relay."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any

from azure.identity.aio import DefaultAzureCredential
from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect
from websockets.asyncio.client import connect as ws_connect

from src.voice_compare.backends.base import (
    INITIAL_GREETING_PROMPT,
    SEARCH_HCDOM_TOOL,
    SYSTEM_PROMPT,
    ServerMediatedBackend,
    json_loads_safe,
    make_turn,
    response_with_voice,
)
from src.voice_compare.config import VoiceCompareConfig
from src.voice_compare.telemetry import TurnTelemetry
from src.voice_compare.telemetry_store import TelemetryRecord, append_turn
from src.voice_compare.tools.search_hcdom import search_hcdom

logger = logging.getLogger(__name__)


class OpenAIRealtimeServerBackend(ServerMediatedBackend):
    """Owns upstream Realtime WebSocket and relays browser events/audio."""

    mode_name = "openai-realtime-server"

    def __init__(self, config: VoiceCompareConfig, credential: DefaultAzureCredential):
        self._config = config
        self._credential = credential

    @staticmethod
    def _audio_modalities() -> list[str]:
        return ["text", "audio"]

    def _voice_response(self, response: dict[str, Any] | None = None) -> dict[str, Any]:
        return response_with_voice(
            self._config.voice,
            response,
            modalities=self._audio_modalities(),
        )

    async def run_session(self, websocket: WebSocket) -> None:
        await websocket.accept()
        import uuid
        from datetime import datetime, timezone
        session_id = str(uuid.uuid4())
        turns: dict[str, TurnTelemetry] = {}
        current_turn_id: str | None = None
        first_audio_seen: set[str] = set()
        response_active = False
        response_turn_ids: dict[str, str] = {}
        item_turn_ids: dict[str, str] = {}

        async def send_telemetry(turn: TurnTelemetry, event: str, payload: dict[str, Any] | None = None) -> None:
            turn.mark(event)
            await websocket.send_json({"type": "telemetry", "data": turn.event_payload(event, payload)})

        def get_turn(turn_id: str | None, *, force_new: bool = False) -> TurnTelemetry:
            nonlocal current_turn_id
            use_turn_id = None if force_new else turn_id or current_turn_id
            if not use_turn_id:
                turn = make_turn(self.mode_name)
                turns[turn.turn_id] = turn
                current_turn_id = turn.turn_id
                return turn
            if use_turn_id not in turns:
                turns[use_turn_id] = make_turn(self.mode_name, use_turn_id)
                turns[use_turn_id].mark("turn_started")
            current_turn_id = use_turn_id
            return turns[use_turn_id]

        def get_response_id(event: dict[str, Any]) -> str | None:
            response = event.get("response") or {}
            if isinstance(response, dict) and response.get("id"):
                return str(response["id"])
            response_id = event.get("response_id")
            return str(response_id) if response_id else None

        def get_item_id(event: dict[str, Any]) -> str | None:
            item = event.get("item") or {}
            if isinstance(item, dict) and item.get("id"):
                return str(item["id"])
            item_id = event.get("item_id")
            return str(item_id) if item_id else None

        def bind_turn(event: dict[str, Any], turn: TurnTelemetry) -> None:
            response_id = get_response_id(event)
            if response_id:
                response_turn_ids[response_id] = turn.turn_id
            item_id = get_item_id(event)
            if item_id:
                item_turn_ids[item_id] = turn.turn_id

        async def resolve_turn(event: dict[str, Any], *, allow_new: bool = False) -> TurnTelemetry:
            explicit_turn_id = event.get("turn_id")
            if explicit_turn_id:
                turn = get_turn(str(explicit_turn_id))
                bind_turn(event, turn)
                return turn

            response_id = get_response_id(event)
            if response_id and response_id in response_turn_ids:
                turn = get_turn(response_turn_ids[response_id])
                bind_turn(event, turn)
                return turn

            item_id = get_item_id(event)
            if item_id and item_id in item_turn_ids:
                turn = get_turn(item_turn_ids[item_id])
                bind_turn(event, turn)
                return turn

            active_turn = turns.get(current_turn_id) if current_turn_id else None
            if active_turn and (not allow_new or "response_completed" not in active_turn.events_ms):
                bind_turn(event, active_turn)
                return active_turn

            turn = get_turn(None, force_new=True)
            turn.mark("turn_started")
            bind_turn(event, turn)
            await websocket.send_json({"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
            return turn

        async def cancel_active_response() -> None:
            nonlocal response_active
            if not response_active:
                return
            await upstream.send(json.dumps({"type": "response.cancel"}))

        token = await self._credential.get_token("https://cognitiveservices.azure.com/.default")
        ws_url = (
            f"{self._config.openai_ws_endpoint}/openai/realtime"
            f"?api-version={self._config.realtime_api_version}"
            f"&deployment={self._config.azure_openai_realtime_deployment}"
        )

        async with ws_connect(
            ws_url,
            additional_headers={
                "Authorization": f"Bearer {token.token}",
                "OpenAI-Beta": "realtime=v1",
            },
            max_size=10 * 1024 * 1024,
            ping_interval=20,
            ping_timeout=20,
        ) as upstream:
            await upstream.send(
                json.dumps(
                    {
                        "type": "session.update",
                        "session": {
                            "instructions": SYSTEM_PROMPT,
                            "voice": self._config.voice,
                            "temperature": self._config.realtime_temperature,
                            "tool_choice": "auto",
                            "tools": [SEARCH_HCDOM_TOOL],
                            "modalities": self._audio_modalities(),
                            "input_audio_format": "pcm16",
                            "input_audio_transcription": {"model": self._config.realtime_transcription_model},
                            "output_audio_format": "pcm16",
                            "turn_detection": {
                                "type": "server_vad",
                                "prefix_padding_ms": 300,
                                "silence_duration_ms": 500,
                                "threshold": 0.5,
                                "create_response": True,
                                "interrupt_response": True,
                            },
                        },
                    },
                ),
            )

            await websocket.send_json({"type": "connected", "mode": self.mode_name})
            await upstream.send(
                json.dumps(
                    {
                        "type": "response.create",
                        "response": self._voice_response({"instructions": INITIAL_GREETING_PROMPT}),
                    }
                )
            )

            async def client_loop() -> None:
                try:
                    while True:
                        incoming = await websocket.receive_text()
                        event = json_loads_safe(incoming)
                        event_type = str(event.get("type", ""))

                        if event_type == "control.start_turn":
                            turn = get_turn(event.get("turn_id"))
                            turn.mark("turn_started")
                            await websocket.send_json({"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
                            await cancel_active_response()
                            continue

                        if event_type == "control.stop_output":
                            await cancel_active_response()
                            continue

                        turn = await resolve_turn(event)
                        if event_type == "input_audio_buffer.speech_started":
                            await send_telemetry(turn, "speech_started")
                        elif event_type == "input_audio_buffer.commit":
                            await send_telemetry(turn, "speech_stopped")

                        upstream_event = {key: value for key, value in event.items() if key != "turn_id"}
                        if event_type == "response.create":
                            upstream_event["response"] = self._voice_response(event.get("response"))
                        await upstream.send(json.dumps(upstream_event))
                except WebSocketDisconnect:
                    logger.info("Browser disconnected from OpenAI Realtime server session")

            async def upstream_loop() -> None:
                nonlocal response_active
                async for raw in upstream:
                    event = json_loads_safe(raw)
                    event_type = str(event.get("type", ""))

                    if event_type == "error" and self._is_no_active_response_error(event):
                        logger.debug("Ignoring expected cancel error from upstream: %s", event)
                        response_active = False
                        continue

                    if event_type == "error" and self._is_small_audio_buffer_error(event):
                        logger.debug("Ignoring small audio buffer error: %s", event)
                        continue

                    if event_type == "error":
                        error = event.get("error") or {}
                        message = str(error.get("message") or event.get("message") or "Realtime session failed")
                        logger.error("OpenAI Realtime upstream error: %s", message)
                        await websocket.send_json({"type": "error", "mode": self.mode_name, "message": message})

                    turn = await resolve_turn(
                        event,
                        allow_new=event_type.endswith("speech_started")
                        or "input_audio_transcription" in event_type
                        or event_type == "response.created",
                    )

                    if event_type.endswith("speech_started"):
                        await send_telemetry(turn, "speech_started")
                    elif event_type.endswith("speech_stopped"):
                        await send_telemetry(turn, "speech_stopped")
                    elif event_type == "response.created":
                        response_active = True
                        await send_telemetry(turn, "response_started")
                    elif (
                        event_type == "response.audio.delta" or event_type == "response.output_audio.delta"
                    ) and turn.turn_id not in first_audio_seen:
                        first_audio_seen.add(turn.turn_id)
                        await send_telemetry(turn, "first_audio_received")
                    elif event_type == "response.done":
                        response_active = False
                        await send_telemetry(turn, "response_completed")
                        metrics = turn.metrics()
                        await send_telemetry(turn, "turn_completed", metrics)
                        record = TelemetryRecord(
                            timestamp=datetime.now(timezone.utc).isoformat(),
                            session_id=session_id,
                            mode=self.mode_name,
                            model=self._config.azure_openai_realtime_deployment,
                            voice=self._config.voice,
                            turn_id=turn.turn_id,
                            eos_to_first_audio_ms=metrics.get("eos_to_first_audio_ms"),
                            tool_duration_ms=metrics.get("tool_duration_ms"),
                            pre_tool_transport_ms=metrics.get("pre_tool_transport_ms"),
                            total_turn_time_ms=metrics.get("total_turn_time_ms"),
                            had_tool_call="tool_call_started" in turn.events_ms,
                            user_transcript=turn.user_transcript[:100],
                            assistant_transcript=turn.assistant_transcript[:100],
                        )
                        asyncio.create_task(append_turn(record))
                    elif event_type == "response.function_call_arguments.done":
                        await self._handle_tool_call(upstream, event, turn, send_telemetry)

                    if "input_audio_transcription" in event_type:
                        transcript = event.get("transcript", "")
                        if transcript:
                            turn.append_user_transcript(transcript)
                    elif "audio_transcript" in event_type or event_type in (
                        "response.text.delta", "response.output_text.delta",
                    ):
                        text = event.get("delta") or event.get("transcript") or event.get("text") or ""
                        if text:
                            turn.append_assistant_transcript(text)

                    await websocket.send_json(
                        {"type": "upstream_event", "mode": self.mode_name, "turn_id": turn.turn_id, "data": event}
                    )

            async with asyncio.TaskGroup() as tg:
                tg.create_task(client_loop())
                tg.create_task(upstream_loop())

    async def _handle_tool_call(
        self,
        upstream: Any,
        event: dict[str, Any],
        turn: TurnTelemetry,
        send_telemetry: Callable[[TurnTelemetry, str, dict[str, Any] | None], Awaitable[None]],
    ) -> None:
        call_id, query = self._extract_tool_call(event)
        if not call_id or not query:
            return

        await send_telemetry(turn, "tool_call_started")
        try:
            tool_result = await search_hcdom(query=query, config=self._config, credential=self._credential)
        except Exception:
            logger.exception("OpenAI Realtime tool call failed for turn %s", turn.turn_id)
            tool_result = {
                "query": query,
                "index_name": self._config.azure_search_index_name,
                "result_text": "Search is temporarily unavailable, so answer without policy citations and say the lookup failed.",
                "doc_count": 0,
                "tool_latency_ms": 0,
                "status": "error",
            }

        await send_telemetry(
            turn,
            "tool_call_completed",
            {"tool_latency_ms": int(tool_result.get("tool_latency_ms", 0))},
        )
        await self._send_function_call_output(upstream, call_id, json.dumps(tool_result))
        await upstream.send(
            json.dumps(
                {
                    "type": "response.create",
                    "response": self._voice_response(),
                }
            )
        )

    async def _send_function_call_output(self, upstream: Any, call_id: str, output: str) -> None:
        await upstream.send(
            json.dumps(
                {
                    "type": "conversation.item.create",
                    "item": {
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": output,
                    },
                },
            )
        )

    @staticmethod
    def _extract_tool_call(event: dict[str, Any]) -> tuple[str | None, str | None]:
        if event.get("type") != "response.function_call_arguments.done":
            return None, None

        if event.get("name") != "search_hcdom":
            return None, None

        arguments = event.get("arguments", "{}")
        payload = json_loads_safe(arguments) if isinstance(arguments, str) else {}
        call_id = event.get("call_id")
        return (str(call_id) if call_id else None), payload.get("query")

    @staticmethod
    def _is_no_active_response_error(event: dict[str, Any]) -> bool:
        if event.get("type") != "error":
            return False

        error = event.get("error") or {}
        message = str(error.get("message") or event.get("message") or "").lower()
        return "no active response" in message

    @staticmethod
    def _is_small_audio_buffer_error(event: dict[str, Any]) -> bool:
        if event.get("type") != "error":
            return False

        error = event.get("error") or {}
        message = str(error.get("message") or event.get("message") or "").lower()
        return "buffer too small" in message or ("audio buffer" in message and "too small" in message)

