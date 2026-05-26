"""OpenAI Realtime client-direct API routes."""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from src.voice_compare.telemetry_store import TelemetryRecord, append_turn

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/openai-realtime-client")


class SearchToolRequest(BaseModel):
    query: str
    turn_id: str | None = None


class TurnTelemetryRequest(BaseModel):
    session_id: str
    turn_id: str
    eos_to_first_audio_ms: int | None = None
    tool_duration_ms: int | None = None
    pre_tool_transport_ms: int | None = None
    total_turn_time_ms: int | None = None
    had_tool_call: bool = False
    user_transcript: str = ""
    assistant_transcript: str = ""


@router.post("/session")
async def create_realtime_client_session(request: Request) -> dict[str, Any]:
    backend = request.app.state.realtime_client_backend
    try:
        return await backend.create_session()
    except Exception as exc:
        logger.exception("Failed to create realtime client session")
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/tools/search-hcdom")
async def search_hcdom_route(payload: SearchToolRequest, request: Request) -> dict[str, Any]:
    backend = request.app.state.realtime_client_backend
    try:
        return await backend.execute_tool(query=payload.query, turn_id=payload.turn_id)
    except Exception as exc:
        logger.exception("search_hcdom tool execution failed")
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/telemetry")
async def save_turn_telemetry(payload: TurnTelemetryRequest, request: Request) -> dict[str, str]:
    backend = request.app.state.realtime_client_backend
    record = TelemetryRecord(
        timestamp=datetime.now(timezone.utc).isoformat(),
        session_id=payload.session_id,
        mode=backend.mode_name,
        model=backend._config.azure_openai_realtime_deployment,
        voice=backend._config.voice,
        turn_id=payload.turn_id,
        eos_to_first_audio_ms=payload.eos_to_first_audio_ms,
        tool_duration_ms=payload.tool_duration_ms,
        pre_tool_transport_ms=payload.pre_tool_transport_ms,
        total_turn_time_ms=payload.total_turn_time_ms,
        had_tool_call=payload.had_tool_call,
        user_transcript=payload.user_transcript[:100],
        assistant_transcript=payload.assistant_transcript[:100],
    )
    await append_turn(record)
    return {"status": "ok"}
