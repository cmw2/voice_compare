"""Mode 2: Voice Live split-channel backend with server-owned control WebSocket."""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any

from azure.identity.aio import DefaultAzureCredential
from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect
from websockets.asyncio.client import ClientConnection, connect as ws_connect
from websockets.exceptions import ConnectionClosed

from src.voice_compare.backends.base import INITIAL_GREETING_PROMPT, SEARCH_HCDOM_TOOL, SYSTEM_PROMPT, format_voice, json_loads_safe, make_turn
from src.voice_compare.config import VoiceCompareConfig
from src.voice_compare.telemetry import TurnTelemetry
from src.voice_compare.tools.search_hcdom import search_hcdom

logger = logging.getLogger(__name__)


@dataclass
class ActiveCall:
    """Active split-channel call state keyed by backend call id."""

    upstream: ClientConnection
    control_task: asyncio.Task[None] | None = None
    subscribers: set[asyncio.Queue[dict[str, Any] | None]] = field(default_factory=set)
    turns: dict[str, TurnTelemetry] = field(default_factory=dict)
    current_turn_id: str | None = None
    first_audio_seen: set[str] = field(default_factory=set)
    response_turn_ids: dict[str, str] = field(default_factory=dict)
    item_turn_ids: dict[str, str] = field(default_factory=dict)


class VoiceLiveAgentBackend:
    """Owns Voice Live control channels for split-channel Mode 2 calls."""

    mode_name = "voice-live-agent"

    def __init__(self, config: VoiceCompareConfig, credential: DefaultAzureCredential):
        self._config = config
        self._credential = credential
        self._active_calls: dict[str, ActiveCall] = {}

    async def create_sdp_session(self, sdp_offer: str, *, model: str | None = None, voice: str | None = None) -> dict[str, str]:
        """Create a Voice Live call, negotiate SDP, and start the control loop."""
        session_model = model or self._config.voicelive_model
        session_voice = voice or self._config.voicelive_voice
        token = await self._credential.get_token("https://ai.azure.com/.default")
        try:
            upstream = await ws_connect(
                self._voice_live_ws_url(session_model),
                additional_headers={"Authorization": f"Bearer {token.token}"},
                max_size=10 * 1024 * 1024,
                ping_interval=20,
                ping_timeout=20,
            )
        except Exception as e:
            if hasattr(e, 'response') and hasattr(e.response, 'body'):
                logger.error("WS rejection body: %s", e.response.body)
            raise

        call_id = str(uuid.uuid4())
        active_call = ActiveCall(upstream=upstream)
        self._active_calls[call_id] = active_call

        try:
            await upstream.send(json.dumps({"type": "rtc.call.sdp.create", "sdp_offer": sdp_offer}))
            sdp_answer = await self._await_sdp_answer(upstream)
            await upstream.send(json.dumps(self._session_update_event(session_voice)))
            active_call.control_task = asyncio.create_task(
                self._control_loop(call_id, upstream),
                name=f"{self.mode_name}-control-{call_id}",
            )
            return {"sdp_answer": sdp_answer, "call_id": call_id}
        except Exception:
            logger.exception("Failed to create Mode 2 SDP session")
            await self._cleanup_call(call_id, close_upstream=True, cancel_task=True)
            raise

    async def run_telemetry_session(self, websocket: WebSocket, call_id: str) -> None:
        """Stream telemetry-only updates for one active split-channel call."""
        await websocket.accept()
        active_call = self._active_calls.get(call_id)
        if active_call is None:
            await websocket.close(code=4404, reason="Unknown call")
            return

        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        active_call.subscribers.add(queue)

        try:
            while True:
                message = await queue.get()
                if message is None:
                    break
                await websocket.send_json(message)
        except WebSocketDisconnect:
            logger.info("Mode 2 telemetry client disconnected for %s", call_id)
        finally:
            current_call = self._active_calls.get(call_id)
            if current_call is not None:
                current_call.subscribers.discard(queue)
            with suppress(RuntimeError):
                await websocket.close()

    async def disconnect(self, call_id: str) -> None:
        """Close one active split-channel call and clean up local state."""
        await self._cleanup_call(call_id, close_upstream=True, cancel_task=True)

    async def aclose(self) -> None:
        """Close any active Mode 2 calls during app shutdown."""
        await asyncio.gather(
            *(self._cleanup_call(call_id, close_upstream=True, cancel_task=True) for call_id in list(self._active_calls)),
            return_exceptions=True,
        )

    async def _control_loop(self, call_id: str, ws: ClientConnection) -> None:
        """Handle server-side Voice Live control messages and tool execution."""
        try:
            async for raw in ws:
                event = self._parse_event(raw)
                if not event:
                    continue

                event_type = str(event.get("type", ""))
                active_call = self._active_calls.get(call_id)
                if active_call is None:
                    return

                if event_type in {"rtc.call.error", "error"}:
                    message = self._error_message(event)
                    logger.error("Mode 2 upstream error for %s: %s", call_id, message)
                    await self._broadcast(active_call, {"type": "error", "mode": self.mode_name, "message": message})
                    return

                turn = await self._resolve_turn(
                    active_call,
                    event,
                    allow_new=event_type.endswith("speech_started")
                    or "input_audio_transcription" in event_type
                    or event_type in {"response.created", "response.function_call_arguments.done"},
                )

                if event_type.endswith("speech_started"):
                    await self._send_telemetry(active_call, turn, "speech_started")
                elif event_type.endswith("speech_stopped"):
                    await self._send_telemetry(active_call, turn, "speech_stopped")
                elif event_type == "response.created":
                    await self._send_telemetry(active_call, turn, "response_started")
                elif event_type in {"response.audio.delta", "response.output_audio.delta"}:
                    if turn.turn_id not in active_call.first_audio_seen:
                        active_call.first_audio_seen.add(turn.turn_id)
                        await self._send_telemetry(active_call, turn, "first_audio_received")
                elif event_type == "response.done":
                    await self._send_telemetry(active_call, turn, "response_completed")
                    await self._send_telemetry(active_call, turn, "turn_completed", turn.metrics())
                elif event_type == "response.function_call_arguments.done" and event.get("name") == "search_hcdom":
                    await self._handle_tool_call(active_call, turn, event)
        except asyncio.CancelledError:
            raise
        except ConnectionClosed:
            logger.info("Mode 2 control channel closed for %s", call_id)
        except Exception:
            logger.exception("Mode 2 control loop failed for %s", call_id)
        finally:
            await self._cleanup_call(call_id, close_upstream=True, cancel_task=False)

    async def _handle_tool_call(
        self,
        active_call: ActiveCall,
        turn: TurnTelemetry,
        event: dict[str, Any],
    ) -> None:
        arguments = event.get("arguments", "{}")
        payload = json_loads_safe(arguments) if isinstance(arguments, str) else {}
        query = payload.get("query")
        tool_call_id = event.get("call_id")
        if not query or not tool_call_id:
            return

        await self._send_telemetry(active_call, turn, "tool_call_started")
        tool_result = await search_hcdom(query=query, config=self._config, credential=self._credential)
        await self._send_telemetry(
            active_call,
            turn,
            "tool_call_completed",
            {"tool_latency_ms": tool_result["tool_latency_ms"]},
        )

        await active_call.upstream.send(
            json.dumps(
                {
                    "type": "conversation.item.create",
                    "item": {
                        "type": "function_call_output",
                        "call_id": tool_call_id,
                        "output": json.dumps(tool_result),
                    },
                }
            )
        )
        await active_call.upstream.send(
            json.dumps(
                {
                    "type": "response.create",
                    "response": {"modalities": ["text", "audio"]},
                }
            )
        )

    async def _resolve_turn(
        self,
        active_call: ActiveCall,
        event: dict[str, Any],
        *,
        allow_new: bool = False,
    ) -> TurnTelemetry:
        explicit_turn_id = event.get("turn_id")
        if explicit_turn_id:
            turn = self._get_turn(active_call, str(explicit_turn_id))
            self._bind_turn(active_call, event, turn)
            return turn

        response_id = self._get_response_id(event)
        if response_id and response_id in active_call.response_turn_ids:
            turn = self._get_turn(active_call, active_call.response_turn_ids[response_id])
            self._bind_turn(active_call, event, turn)
            return turn

        item_id = self._get_item_id(event)
        if item_id and item_id in active_call.item_turn_ids:
            turn = self._get_turn(active_call, active_call.item_turn_ids[item_id])
            self._bind_turn(active_call, event, turn)
            return turn

        current_turn = active_call.turns.get(active_call.current_turn_id) if active_call.current_turn_id else None
        if current_turn:
            if allow_new and current_turn.turn_id in active_call.first_audio_seen:
                turn = self._get_turn(active_call, None, force_new=True)
                turn.mark("turn_started")
                self._bind_turn(active_call, event, turn)
                await self._broadcast(active_call, {"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
                return turn
            if not allow_new or "response_completed" not in current_turn.events_ms:
                self._bind_turn(active_call, event, current_turn)
                return current_turn

        turn = self._get_turn(active_call, None, force_new=True)
        turn.mark("turn_started")
        self._bind_turn(active_call, event, turn)
        await self._broadcast(active_call, {"type": "turn", "mode": self.mode_name, "turn_id": turn.turn_id})
        return turn

    def _get_turn(self, active_call: ActiveCall, turn_id: str | None, *, force_new: bool = False) -> TurnTelemetry:
        use_turn_id = None if force_new else turn_id or active_call.current_turn_id
        if not use_turn_id:
            turn = make_turn(self.mode_name)
            active_call.turns[turn.turn_id] = turn
            active_call.current_turn_id = turn.turn_id
            return turn
        if use_turn_id not in active_call.turns:
            active_call.turns[use_turn_id] = make_turn(self.mode_name, use_turn_id)
            active_call.turns[use_turn_id].mark("turn_started")
        active_call.current_turn_id = use_turn_id
        return active_call.turns[use_turn_id]

    async def _send_telemetry(
        self,
        active_call: ActiveCall,
        turn: TurnTelemetry,
        event: str,
        payload: dict[str, Any] | None = None,
    ) -> None:
        turn.mark(event)
        await self._broadcast(active_call, {"type": "telemetry", "data": turn.event_payload(event, payload)})

    async def _broadcast(self, active_call: ActiveCall, message: dict[str, Any]) -> None:
        stale: list[asyncio.Queue[dict[str, Any] | None]] = []
        for subscriber in list(active_call.subscribers):
            try:
                subscriber.put_nowait(message)
            except asyncio.QueueFull:
                stale.append(subscriber)
        for subscriber in stale:
            active_call.subscribers.discard(subscriber)

    async def _await_sdp_answer(self, ws: ClientConnection) -> str:
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=30)
            event = self._parse_event(raw)
            event_type = str(event.get("type", ""))
            if event_type == "rtc.call.sdp.created":
                sdp_answer = event.get("sdp_answer")
                if isinstance(sdp_answer, str) and sdp_answer:
                    return sdp_answer
                raise RuntimeError("Voice Live SDP response did not include an answer")
            if event_type in {"rtc.call.error", "error"}:
                raise RuntimeError(self._error_message(event))

    async def _cleanup_call(self, call_id: str, *, close_upstream: bool, cancel_task: bool) -> None:
        active_call = self._active_calls.pop(call_id, None)
        if active_call is None:
            return

        for subscriber in list(active_call.subscribers):
            with suppress(asyncio.QueueFull):
                subscriber.put_nowait(None)
        active_call.subscribers.clear()

        current_task = asyncio.current_task()
        if close_upstream:
            with suppress(Exception):
                await active_call.upstream.close()

        if cancel_task and active_call.control_task is not None and active_call.control_task is not current_task:
            active_call.control_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await active_call.control_task

    def _session_update_event(self, voice: str = "") -> dict[str, Any]:
        return {
            "type": "session.update",
            "session": {
                "modalities": ["text", "audio"],
                "instructions": SYSTEM_PROMPT,
                "voice": format_voice(voice or self._config.voicelive_voice),
                "temperature": self._config.realtime_temperature,
                "tool_choice": "auto",
                "tools": [SEARCH_HCDOM_TOOL],
                "input_audio_format": "pcm16",
                "output_audio_format": "pcm16",
                "input_audio_transcription": {"model": "azure-speech", "language": "en-US"},
                "input_audio_echo_cancellation": {"type": "server_echo_cancellation"},
                "input_audio_noise_reduction": {"type": "azure_deep_noise_suppression"},
                "turn_detection": {
                    "type": "server_vad",
                    "threshold": 0.8,
                    "prefix_padding_ms": 300,
                    "silence_duration_ms": 500,
                    "create_response": True,
                    "interrupt_response": True,
                },
            },
        }

    def _voice_live_ws_url(self, model: str = "") -> str:
        endpoint = self._config.voicelive_endpoint.rstrip("/")
        if endpoint.startswith("https://"):
            endpoint = f"wss://{endpoint[len('https://'):]}"
        elif endpoint.startswith("http://"):
            endpoint = f"ws://{endpoint[len('http://'):]}"
        use_model = model or self._config.voicelive_model
        return (
            f"{endpoint}/voice-live/realtime/calls"
            f"?api-version={self._config.voicelive_api_version}"
            f"&model={use_model}"
        )

    @staticmethod
    def _parse_event(raw: str | bytes) -> dict[str, Any]:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="ignore")
        return json_loads_safe(raw)

    @staticmethod
    def _get_response_id(event: dict[str, Any]) -> str | None:
        response = event.get("response") or {}
        if isinstance(response, dict) and response.get("id"):
            return str(response["id"])
        response_id = event.get("response_id")
        return str(response_id) if response_id else None

    @staticmethod
    def _get_item_id(event: dict[str, Any]) -> str | None:
        item = event.get("item") or {}
        if isinstance(item, dict) and item.get("id"):
            return str(item["id"])
        item_id = event.get("item_id")
        return str(item_id) if item_id else None

    def _bind_turn(self, active_call: ActiveCall, event: dict[str, Any], turn: TurnTelemetry) -> None:
        response_id = self._get_response_id(event)
        if response_id:
            active_call.response_turn_ids[response_id] = turn.turn_id
        item_id = self._get_item_id(event)
        if item_id:
            active_call.item_turn_ids[item_id] = turn.turn_id

    @staticmethod
    def _error_message(event: dict[str, Any]) -> str:
        error = event.get("error") or {}
        return str(error.get("message") or event.get("message") or "Voice Live call failed")
