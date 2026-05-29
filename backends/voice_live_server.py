"""Mode 1: server-mediated Azure Voice Live session bridge."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import uuid
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any

from azure.identity.aio import DefaultAzureCredential
from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect

from src.voice_compare.backends.base import (
    INITIAL_GREETING_PROMPT,
    SEARCH_HCDOM_TOOL,
    SYSTEM_PROMPT,
    ServerMediatedBackend,
    format_voice,
    json_loads_safe,
    make_turn,
    response_with_voice,
    to_dict,
)
from src.voice_compare.config import VoiceCompareConfig
from src.voice_compare.telemetry import TurnTelemetry
from src.voice_compare.telemetry_store import TelemetryRecord, append_turn
from src.voice_compare.tools.search_hcdom import search_hcdom

logger = logging.getLogger(__name__)

try:
    from azure.ai.voicelive.aio import connect as voicelive_connect
    from azure.ai.voicelive.models import (
        AudioEchoCancellation,
        AudioInputTranscriptionOptions,
        AudioNoiseReduction,
        AzureSemanticVad,
        FunctionCallOutputItem,
        InputAudioFormat,
        Modality,
        OutputAudioFormat,
    )
except ImportError:  # pragma: no cover - dependency is runtime optional for local dev
    voicelive_connect = None
    AudioEchoCancellation = None
    AudioInputTranscriptionOptions = None
    AudioNoiseReduction = None
    AzureSemanticVad = None
    FunctionCallOutputItem = None
    InputAudioFormat = None
    Modality = None
    OutputAudioFormat = None


class VoiceLiveServerBackend(ServerMediatedBackend):
    """Owns a Voice Live connection and bridges browser transport/events."""

    mode_name = "voice-live-server"

    def __init__(self, config: VoiceCompareConfig, credential: DefaultAzureCredential):
        self._config = config
        self._credential = credential

    @staticmethod
    def _audio_modalities() -> list[Any]:
        return [Modality.AUDIO if Modality is not None else "audio"]

    def _voice_response(self, response: dict[str, Any] | None = None) -> dict[str, Any]:
        return response_with_voice(
            self._config.voicelive_voice,
            response,
            modalities=self._audio_modalities(),
        )

    def _input_audio_transcription(self) -> Any:
        if AudioInputTranscriptionOptions is not None:
            return AudioInputTranscriptionOptions(
                model=self._config.realtime_transcription_model,
                language="en-US",
            )
        return {
            "model": self._config.realtime_transcription_model,
            "language": "en-US",
        }

    @staticmethod
    def _input_audio_echo_cancellation() -> Any:
        if AudioEchoCancellation is not None:
            return AudioEchoCancellation(type="server_echo_cancellation")
        return {"type": "server_echo_cancellation"}

    @staticmethod
    def _input_audio_noise_reduction() -> Any:
        if AudioNoiseReduction is not None:
            return AudioNoiseReduction(type="azure_deep_noise_suppression")
        return {"type": "azure_deep_noise_suppression"}

    async def run_session(
        self,
        websocket: WebSocket,
        model_override: str | None = None,
        voice_override: str | None = None,
    ) -> None:
        await websocket.accept()
        session_id = str(uuid.uuid4())
        session_model = model_override or self._config.voicelive_model
        session_voice = voice_override or self._config.voicelive_voice
        if voicelive_connect is None:
            await websocket.send_json(
                {
                    "type": "error",
                    "mode": self.mode_name,
                    "message": "azure-ai-voicelive is not installed",
                },
            )
            await websocket.close()
            return

        turns: dict[str, TurnTelemetry] = {}
        current_turn_id: str | None = None
        first_audio_seen: set[str] = set()
        response_active = False
        pending_tool_turn_id: str | None = None
        response_turn_ids: dict[str, str] = {}
        item_turn_ids: dict[str, str] = {}
        browser_disconnected = asyncio.Event()
        greeting_sent = False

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
            if active_turn:
                # Force a new turn when new speech arrives after the assistant
                # already started replying (first audio was received).
                if allow_new and active_turn.turn_id in first_audio_seen:
                    turn = get_turn(None, force_new=True)
                    turn.mark("turn_started")
                    bind_turn(event, turn)
                    await websocket.send_json({"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
                    return turn
                if not allow_new or "response_completed" not in active_turn.events_ms:
                    bind_turn(event, active_turn)
                    return active_turn

            turn = get_turn(None, force_new=True)
            turn.mark("turn_started")
            bind_turn(event, turn)
            await websocket.send_json({"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
            return turn

        async def cancel_active_response(conn) -> None:
            nonlocal response_active
            if not response_active:
                return
            await conn.send({"type": "response.cancel"})

        def voice_response(response: dict[str, Any] | None = None) -> dict[str, Any]:
            return response_with_voice(session_voice, response, modalities=self._audio_modalities())

        async with voicelive_connect(
            endpoint=self._config.voicelive_endpoint,
            credential=self._credential,
            api_version=self._config.voicelive_api_version,
            model=session_model,
        ) as conn:
            await conn.session.update(
                session={
                    "instructions": SYSTEM_PROMPT,
                    "voice": format_voice(session_voice),
                    "temperature": self._config.realtime_temperature,
                    "tool_choice": "auto",
                    "tools": [SEARCH_HCDOM_TOOL],
                    "modalities": self._audio_modalities(),
                    # The current SDK exposes PCM16/G711 enums only; this demo's
                    # Voice Live/browser pipeline uses 24 kHz PCM16 end-to-end.
                    "input_audio_format": InputAudioFormat.PCM16,
                    "input_audio_transcription": self._input_audio_transcription(),
                    "output_audio_format": OutputAudioFormat.PCM16,
                    "input_audio_echo_cancellation": self._input_audio_echo_cancellation(),
                    "input_audio_noise_reduction": self._input_audio_noise_reduction(),
                    "turn_detection": AzureSemanticVad(
                        threshold=0.8,
                        prefix_padding_ms=300,
                        silence_duration_ms=500,
                        auto_truncate=True,
                        create_response=True,
                        interrupt_response=True,
                    ),
                },
            )
            await websocket.send_json({"type": "connected", "mode": self.mode_name})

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
                            await cancel_active_response(conn)
                            continue

                        if event_type == "control.stop_output":
                            await cancel_active_response(conn)
                            continue

                        turn = get_turn(event.get("turn_id"))

                        if event_type == "input_audio_buffer.append":
                            await conn.input_audio_buffer.append(audio=event.get("audio", ""))
                        elif event_type == "input_audio_buffer.commit":
                            await send_telemetry(turn, "speech_stopped")
                            try:
                                await conn.input_audio_buffer.commit()
                            except Exception as exc:
                                if self._is_small_audio_buffer_error(exc):
                                    logger.warning(
                                        "Ignoring Voice Live audio commit error for turn %s: %s",
                                        turn.turn_id,
                                        exc,
                                    )
                                else:
                                    raise
                        elif event_type == "input_audio_buffer.speech_started":
                            await send_telemetry(turn, "speech_started")
                        elif event_type == "conversation.item.create":
                            await conn.send(event)
                        elif event_type == "response.create":
                            await conn.response.create(response=voice_response(event.get("response")))
                        else:
                            await conn.send(event)
                except WebSocketDisconnect:
                    browser_disconnected.set()
                    logger.info("Browser disconnected from Voice Live session")

            async def server_loop() -> None:
                nonlocal greeting_sent, pending_tool_turn_id, response_active
                conn_iter = aiter(conn)
                while True:
                    if browser_disconnected.is_set():
                        break

                    next_event = asyncio.create_task(anext(conn_iter))
                    disconnect_wait = asyncio.create_task(browser_disconnected.wait())
                    done, pending = await asyncio.wait(
                        {next_event, disconnect_wait},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in pending:
                        task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await task

                    if disconnect_wait in done and browser_disconnected.is_set():
                        next_event.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await next_event
                        break

                    try:
                        evt = next_event.result()
                    except StopAsyncIteration:
                        break

                    event = to_dict(evt)
                    event_type = str(event.get("type", ""))

                    if event_type == "error" and self._is_no_active_response_error(event):
                        logger.debug("Ignoring expected Voice Live cancel error: %s", event)
                        response_active = False
                        continue

                    if event_type == "session.updated":
                        if not greeting_sent:
                            greeting_sent = True
                            await conn.response.create(
                                response=voice_response({"instructions": INITIAL_GREETING_PROMPT})
                            )
                        continue

                    turn = await resolve_turn(
                        event,
                        allow_new=event_type.endswith("speech_started")
                        or "input_audio_transcription" in event_type
                        or event_type == "response.created",
                    )

                    if event_type == "error":
                        error = event.get("error") or {}
                        message = str(error.get("message") or "Voice Live session failed")
                        logger.error("Voice Live upstream error: %s", message)
                        try:
                            await websocket.send_json({"type": "error", "mode": self.mode_name, "message": message})
                            await websocket.close(code=1011, reason=message[:120])
                        except RuntimeError:
                            pass
                        return

                    if event_type.endswith("speech_started"):
                        await send_telemetry(turn, "speech_started")
                    elif event_type.endswith("speech_stopped"):
                        await send_telemetry(turn, "speech_stopped")
                    elif event_type == "response.created":
                        response_active = True
                        await send_telemetry(turn, "response_started")
                    elif event_type == "response.audio.delta" and turn.turn_id not in first_audio_seen:
                        first_audio_seen.add(turn.turn_id)
                        await send_telemetry(turn, "first_audio_received")
                    elif event_type == "response.done":
                        response_active = False
                        if pending_tool_turn_id == turn.turn_id and turn.turn_id not in first_audio_seen:
                            pass
                        else:
                            pending_tool_turn_id = None
                            await send_telemetry(turn, "response_completed")
                            metrics = turn.metrics()
                            await send_telemetry(turn, "turn_completed", metrics)
                            record = TelemetryRecord(
                                timestamp=datetime.now(timezone.utc).isoformat(),
                                session_id=session_id,
                                mode=self.mode_name,
                                model=session_model,
                                voice=session_voice,
                                turn_id=turn.turn_id,
                                eos_to_first_audio_ms=metrics.get("eos_to_first_audio_ms"),
                                tool_duration_ms=metrics.get("tool_duration_ms"),
                                pre_tool_transport_ms=metrics.get("pre_tool_transport_ms"),
                                total_turn_time_ms=metrics.get("total_turn_time_ms"),
                                had_tool_call="tool_call_started" in turn.events_ms,
                                user_transcript=turn.user_transcript[:100],
                                assistant_transcript=turn.assistant_transcript[:100],
                            )
                            await append_turn(record)
                    elif event_type == "response.function_call_arguments.done":
                        pending_tool_turn_id = turn.turn_id
                        await self._handle_tool_call(conn, event, turn, send_telemetry, voice_response)

                    if "input_audio_transcription" in event_type:
                        transcript = event.get("transcript", "")
                        if transcript:
                            turn.append_user_transcript(transcript)

                    if "audio_transcript" in event_type or event_type in (
                        "response.text.delta",
                        "response.output_text.delta",
                        "response.output_audio_transcript.delta",
                    ):
                        delta = event.get("delta", "") or event.get("transcript", "")
                        if delta:
                            turn.append_assistant_transcript(delta)

                    try:
                        await websocket.send_json(
                            {"type": "upstream_event", "mode": self.mode_name, "turn_id": turn.turn_id, "data": event}
                        )
                    except RuntimeError:
                        return

            async with asyncio.TaskGroup() as tg:
                tg.create_task(client_loop())
                tg.create_task(server_loop())

    async def _handle_tool_call(
        self,
        conn: Any,
        event: dict[str, Any],
        turn: TurnTelemetry,
        send_telemetry: Callable[[TurnTelemetry, str, dict[str, Any] | None], Awaitable[None]],
        voice_response_fn: Callable[[dict[str, Any] | None], dict[str, Any]],
    ) -> None:
        call_id, query = self._extract_tool_call(event)
        item_id = event.get("item_id")
        if not call_id or not query:
            return

        await send_telemetry(turn, "tool_call_started")
        try:
            tool_result = await search_hcdom(query=query, config=self._config, credential=self._credential)
        except Exception:
            logger.exception("Voice Live tool call failed for turn %s", turn.turn_id)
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
        await self._send_function_call_output(
            conn,
            call_id,
            json.dumps(tool_result),
            previous_item_id=str(item_id) if item_id else None,
        )
        await conn.response.create(response=voice_response_fn())

    async def _send_function_call_output(
        self,
        conn: Any,
        call_id: str,
        output: str,
        previous_item_id: str | None = None,
    ) -> None:
        conversation = getattr(conn, "conversation", None)
        item_resource = getattr(conversation, "item", None) if conversation else None
        # The SDK helper accepts subtype instances like FunctionCallOutputItem, but crashes on a plain dict.
        if item_resource and FunctionCallOutputItem is not None and previous_item_id is None:
            await item_resource.create(item=FunctionCallOutputItem(call_id=call_id, output=output))
            return

        payload = {
            "type": "conversation.item.create",
            "item": {
                "type": "function_call_output",
                "call_id": call_id,
                "output": output,
            },
        }
        if previous_item_id is not None:
            payload["previous_item_id"] = previous_item_id

        await conn.send(payload)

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
    def _is_small_audio_buffer_error(exc: Exception) -> bool:
        message = str(exc).lower()
        return "buffer too small" in message or ("audio buffer" in message and "too small" in message)

    @staticmethod
    def _is_no_active_response_error(event: dict[str, Any]) -> bool:
        if event.get("type") != "error":
            return False

        error = event.get("error") or {}
        message = str(error.get("message") or event.get("message") or "").lower()
        return "no active response" in message or ("no response" in message and "cancel" in message)

