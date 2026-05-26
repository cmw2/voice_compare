"""Voice Live server-mediated API routes."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Request, WebSocket

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/voice-live-server")


@router.get("/config")
async def voice_live_config(request: Request) -> dict:
    config = request.app.state.config
    return {
        "default_model": config.voicelive_model,
        "default_voice": config.voicelive_voice,
    }


@router.websocket("/session")
async def voice_live_session(websocket: WebSocket) -> None:
    model = websocket.query_params.get("model") or None
    voice = websocket.query_params.get("voice") or None
    backend = websocket.app.state.voice_live_backend
    try:
        await backend.run_session(websocket, model_override=model, voice_override=voice)
    except Exception:
        logger.exception("Voice Live server-mediated session failed")
        try:
            await websocket.close()
        except RuntimeError:
            pass
