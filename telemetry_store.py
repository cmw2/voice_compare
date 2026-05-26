"""Persistent telemetry storage using JSONL files."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data"
TELEMETRY_FILE = DATA_DIR / "telemetry.jsonl"


@dataclass
class TelemetryRecord:
    timestamp: str
    session_id: str
    mode: str
    model: str
    voice: str
    turn_id: str
    eos_to_first_audio_ms: int | None = None
    tool_duration_ms: int | None = None
    pre_tool_transport_ms: int | None = None
    total_turn_time_ms: int | None = None
    had_tool_call: bool = False
    user_transcript: str = ""
    assistant_transcript: str = ""


_lock = asyncio.Lock()


async def append_turn(record: TelemetryRecord) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    line = json.dumps(asdict(record), default=str) + "\n"
    async with _lock:
        with open(TELEMETRY_FILE, "a", encoding="utf-8") as f:
            f.write(line)


async def read_all() -> list[dict[str, Any]]:
    if not TELEMETRY_FILE.exists():
        return []
    async with _lock:
        with open(TELEMETRY_FILE, "r", encoding="utf-8") as f:
            lines = f.readlines()
    records = []
    for line in lines:
        line = line.strip()
        if line:
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return records


async def clear() -> int:
    if not TELEMETRY_FILE.exists():
        return 0
    async with _lock:
        with open(TELEMETRY_FILE, "r", encoding="utf-8") as f:
            count = sum(1 for line in f if line.strip())
        TELEMETRY_FILE.unlink()
    return count


def export_csv(records: list[dict[str, Any]]) -> str:
    if not records:
        return ""
    fieldnames = list(TelemetryRecord.__dataclass_fields__.keys())
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=fieldnames, extrasaction="ignore")
    writer.writeheader()
    for r in records:
        writer.writerow(r)
    return output.getvalue()
