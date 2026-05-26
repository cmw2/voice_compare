"""Telemetry data API endpoints."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import PlainTextResponse

from src.voice_compare.telemetry_store import clear, export_csv, read_all

router = APIRouter(prefix="/api/telemetry")


@router.get("")
async def get_telemetry() -> list:
    return await read_all()


@router.delete("")
async def clear_telemetry() -> dict:
    count = await clear()
    return {"cleared": count}


@router.get("/export")
async def export_telemetry() -> PlainTextResponse:
    records = await read_all()
    csv_content = export_csv(records)
    return PlainTextResponse(
        content=csv_content,
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=telemetry.csv"},
    )
