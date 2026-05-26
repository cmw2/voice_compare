"""Standalone FastAPI app for voice implementation comparison demo."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path

from azure.identity.aio import DefaultAzureCredential
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from src.voice_compare.api.openai_realtime_client import router as openai_realtime_client_router
from src.voice_compare.api.openai_realtime_server import router as openai_realtime_server_router
from src.voice_compare.api.routes import router as health_router
from src.voice_compare.api.telemetry import router as telemetry_router
from src.voice_compare.api.voice_live_agent import router as voice_live_agent_router
from src.voice_compare.api.voice_live_server import router as voice_live_server_router
from src.voice_compare.backends.openai_realtime_client import OpenAIRealtimeClientBackend
from src.voice_compare.backends.openai_realtime_server import OpenAIRealtimeServerBackend
from src.voice_compare.backends.voice_live_agent import VoiceLiveAgentBackend
from src.voice_compare.backends.voice_live_server import VoiceLiveServerBackend
from src.voice_compare.config import VoiceCompareConfig
from src.voice_compare.tools.search_hcdom import warmup_search

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
)
# Truncate verbose Azure SDK logs to first line only
class _FirstLineFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if "\n" in record.msg:
            record.msg = record.msg.split("\n", 1)[0]
        return True

logging.getLogger("azure.core.pipeline.policies.http_logging_policy").addFilter(_FirstLineFilter())
logging.getLogger("azure.identity").setLevel(logging.WARNING)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    config = VoiceCompareConfig.from_env()
    credential = DefaultAzureCredential()

    app.state.config = config
    app.state.credential = credential
    app.state.realtime_client_backend = OpenAIRealtimeClientBackend(config, credential)
    app.state.realtime_server_backend = OpenAIRealtimeServerBackend(config, credential)
    app.state.voice_live_backend = VoiceLiveServerBackend(config, credential)
    app.state.voice_live_agent_backend = VoiceLiveAgentBackend(config, credential)

    await warmup_search(config, credential)
    logger.info("voice_compare app initialized")
    try:
        yield
    finally:
        await app.state.voice_live_agent_backend.aclose()
        await credential.close()
        logger.info("voice_compare app shutdown")


app = FastAPI(title="voice-compare-demo", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(health_router)
app.include_router(voice_live_server_router)
app.include_router(openai_realtime_client_router)
app.include_router(openai_realtime_server_router)
app.include_router(voice_live_agent_router)
app.include_router(telemetry_router)


@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    from fastapi.responses import FileResponse

    icon_path = Path(__file__).resolve().parent / "static" / "favicon.svg"
    return FileResponse(icon_path, media_type="image/svg+xml")

static_dir = Path(__file__).resolve().parent / "static"
app.mount(
    "/voice-live-server",
    StaticFiles(directory=str(static_dir / "voice-live-server"), html=True),
    name="voice-live-server-static",
)
app.mount(
    "/openai-realtime-client",
    StaticFiles(directory=str(static_dir / "openai-realtime-client"), html=True),
    name="openai-realtime-client-static",
)
app.mount(
    "/openai-realtime-server",
    StaticFiles(directory=str(static_dir / "openai-realtime-server"), html=True),
    name="openai-realtime-server-static",
)
app.mount(
    "/voice-live-agent",
    StaticFiles(directory=str(static_dir / "voice-live-agent"), html=True),
    name="voice-live-agent-static",
)
app.mount(
    "/analytics",
    StaticFiles(directory=str(static_dir / "analytics"), html=True),
    name="analytics-static",
)
app.mount("/assets", StaticFiles(directory=str(static_dir), html=False), name="voice-compare-assets")
app.mount("/", StaticFiles(directory=str(static_dir), html=True), name="voice-compare-static")

