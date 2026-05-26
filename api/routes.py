"""Shared app routes that stay outside the mode-specific routers."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter()

APP_VERSION = "v0.17.0"


@router.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/api/version")
async def version() -> dict[str, str]:
    return {"version": APP_VERSION}

