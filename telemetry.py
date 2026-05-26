"""Telemetry models and latency calculations for voice comparison turns."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any


def monotonic_ms() -> int:
    """Return a monotonic timestamp in milliseconds."""
    return int(time.monotonic() * 1000)


@dataclass
class TurnTelemetry:
    """Tracks normalized per-turn event times and computes latency metrics."""

    turn_id: str
    mode: str
    turn_start_ms: int = field(default_factory=monotonic_ms)
    events_ms: dict[str, int] = field(default_factory=dict)
    user_transcript: str = ""
    assistant_transcript: str = ""

    def mark(self, event: str) -> int:
        ts = monotonic_ms()
        self.events_ms[event] = ts
        return ts

    def append_user_transcript(self, text: str) -> None:
        self.user_transcript += text

    def append_assistant_transcript(self, text: str) -> None:
        self.assistant_transcript += text

    def event_payload(self, event: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        ts = self.events_ms.get(event, monotonic_ms())
        return {
            "turn_id": self.turn_id,
            "mode": self.mode,
            "event": event,
            "ts_ms": ts - self.turn_start_ms,
            "server_ts": "monotonic-relative",
            "payload": payload or {},
        }

    def metrics(self) -> dict[str, int | None]:
        speech_stopped = self.events_ms.get("speech_stopped")
        first_audio = self.events_ms.get("first_audio_received")
        tool_started = self.events_ms.get("tool_call_started")
        tool_completed = self.events_ms.get("tool_call_completed")
        response_completed = self.events_ms.get("response_completed")

        def delta(start: int | None, end: int | None) -> int | None:
            if start is None or end is None:
                return None
            return max(end - start, 0)

        return {
            "eos_to_first_audio_ms": delta(speech_stopped, first_audio),
            "tool_duration_ms": delta(tool_started, tool_completed),
            "total_turn_time_ms": delta(speech_stopped, response_completed),
            "pre_tool_transport_ms": delta(speech_stopped, tool_started),
        }

