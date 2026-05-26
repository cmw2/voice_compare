"""OpenAI Realtime server-mediated API routes."""

from __future__ import annotations

import logging

from fastapi import APIRouter, WebSocket

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/openai-realtime-server")


@router.websocket("/session")
async def realtime_server_session(websocket: WebSocket) -> None:
    backend = websocket.app.state.realtime_server_backend
    try:
        await backend.run_session(websocket)
    except Exception as exc:
        logger.exception("Realtime server-mediated session failed")
        message = str(exc) or "Realtime server-mediated session failed"
        try:
            await websocket.send_json({
                "type": "error",
                "mode": backend.mode_name,
                "message": message,
            })
        except Exception:
            logger.debug("Failed to send websocket error payload after backend exception", exc_info=True)
        await websocket.close(code=1011, reason=message[:120])
