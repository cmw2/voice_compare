"""Configuration for the standalone voice comparison demo."""

from __future__ import annotations

import os
from dataclasses import dataclass

from dotenv import load_dotenv

load_dotenv()

SUPPORTED_VOICELIVE_MODELS = {
    "gpt-realtime",
    "gpt-realtime-mini",
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-5-chat",
    "phi4-mm-realtime",
    "phi4-mini",
}


@dataclass(frozen=True)
class VoiceCompareConfig:
    """Runtime configuration for all voice comparison modes."""

    azure_search_endpoint: str
    azure_search_index_name: str
    azure_openai_endpoint: str
    azure_openai_realtime_deployment: str
    azure_speech_region: str
    azure_speech_resource_id: str
    azure_voicelive_endpoint: str | None = None
    azure_voicelive_model: str | None = None
    azure_voicelive_voice: str | None = None
    voice: str = "alloy"
    temperature: float = 0.3
    realtime_api_version: str = "2025-04-01-preview"
    realtime_transcription_model: str = "gpt-4o-mini-transcribe"
    voicelive_api_version: str = "2025-10-01"

    @classmethod
    def from_env(cls) -> "VoiceCompareConfig":
        return cls(
            azure_search_endpoint=os.environ["AZURE_SEARCH_ENDPOINT"],
            azure_search_index_name=os.environ["AZURE_SEARCH_INDEX_NAME"],
            azure_openai_endpoint=os.environ["AZURE_OPENAI_ENDPOINT"],
            azure_openai_realtime_deployment=os.environ["AZURE_OPENAI_REALTIME_DEPLOYMENT"],
            azure_speech_region=os.environ["AZURE_SPEECH_REGION"],
            azure_speech_resource_id=os.environ["AZURE_SPEECH_RESOURCE_ID"],
            azure_voicelive_endpoint=os.getenv("AZURE_VOICELIVE_ENDPOINT"),
            azure_voicelive_model=os.getenv("AZURE_VOICELIVE_MODEL"),
            azure_voicelive_voice=os.getenv("AZURE_VOICELIVE_VOICE"),
            voice=os.getenv("VOICE_COMPARE_VOICE", "alloy"),
            temperature=float(os.getenv("VOICE_COMPARE_TEMPERATURE", "0.3")),
            realtime_api_version=os.getenv("AZURE_OPENAI_REALTIME_API_VERSION", "2025-04-01-preview"),
            realtime_transcription_model=os.getenv("AZURE_OPENAI_REALTIME_TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe"),
            voicelive_api_version=os.getenv("AZURE_VOICELIVE_API_VERSION", "2025-10-01"),
        )

    @property
    def openai_http_endpoint(self) -> str:
        return self.azure_openai_endpoint.rstrip("/")

    @property
    def openai_resource_endpoint(self) -> str:
        endpoint = self.openai_http_endpoint
        if endpoint.endswith(".cognitiveservices.azure.com"):
            return f"https://{endpoint.removeprefix('https://').removesuffix('.cognitiveservices.azure.com')}.openai.azure.com"
        return endpoint

    @property
    def openai_ws_endpoint(self) -> str:
        endpoint = self.openai_http_endpoint
        if endpoint.startswith("https://"):
            return f"wss://{endpoint[len('https://'):]}"
        return endpoint.replace("http://", "ws://", 1)

    @property
    def realtime_temperature(self) -> float:
        return max(self.temperature, 0.6)

    @property
    def voicelive_endpoint(self) -> str:
        # Prefer *.services.ai.azure.com for Voice Live resources, but
        # *.cognitiveservices.azure.com endpoints still work with the SDK.
        if self.azure_voicelive_endpoint:
            return self.azure_voicelive_endpoint.rstrip("/")
        return self.openai_http_endpoint

    @property
    def voicelive_model(self) -> str:
        if self.azure_voicelive_model:
            return self.azure_voicelive_model
        deployment = self.azure_openai_realtime_deployment.strip()
        if deployment in SUPPORTED_VOICELIVE_MODELS:
            return deployment
        return "gpt-realtime"

    @property
    def voicelive_voice(self) -> str:
        if self.azure_voicelive_voice:
            return self.azure_voicelive_voice
        return self.voice

