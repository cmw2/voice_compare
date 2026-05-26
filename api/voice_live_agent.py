"""Voice Live agent split-channel API routes."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Request, WebSocket
from pydantic import BaseModel

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/voice-live-agent")


class VoiceLiveSdpRequest(BaseModel):
    sdp_offer: str
    model: str | None = None
    voice: str | None = None


@router.post("/sdp")
async def voice_live_agent_sdp(payload: VoiceLiveSdpRequest, request: Request) -> dict[str, Any]:
    backend = request.app.state.voice_live_agent_backend
    try:
        return await backend.create_sdp_session(payload.sdp_offer, model=payload.model, voice=payload.voice)
    except Exception as exc:
        logger.exception("Failed to create voice-live-agent SDP session")
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.websocket("/telemetry/{call_id}")
async def voice_live_agent_telemetry(websocket: WebSocket, call_id: str) -> None:
    backend = websocket.app.state.voice_live_agent_backend
    try:
        await backend.run_telemetry_session(websocket, call_id)
    except Exception:
        logger.exception("Voice Live agent telemetry session failed")
        await websocket.close()


@router.post("/disconnect/{call_id}")
async def voice_live_agent_disconnect(call_id: str, request: Request) -> dict[str, str]:
    backend = request.app.state.voice_live_agent_backend
    try:
        await backend.disconnect(call_id)
        return {"status": "ok"}
    except Exception as exc:
        logger.exception("Failed to disconnect voice-live-agent call")
        raise HTTPException(status_code=500, detail=str(exc)) from exc
