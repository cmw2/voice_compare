"""HCDOM hybrid search used by the standalone voice comparison demo."""

from __future__ import annotations

import logging
import re
import time

from azure.core.credentials_async import AsyncTokenCredential
from azure.core.exceptions import ResourceNotFoundError
from azure.search.documents.aio import SearchClient
from azure.search.documents.models import VectorizableTextQuery

from src.voice_compare.config import VoiceCompareConfig

logger = logging.getLogger(__name__)
_DOC_PATTERN = re.compile(r"\[Document\s+\d+\]")
_MAX_DOCS = 6
_MAX_CHARS_PER_DOC = 1200

# Cached search client for reuse across calls
_cached_client: SearchClient | None = None
_cached_index: str | None = None


def _get_search_client(endpoint: str, index_name: str, credential: AsyncTokenCredential) -> SearchClient:
    global _cached_client, _cached_index
    if _cached_client is not None and _cached_index == index_name:
        return _cached_client
    _cached_client = SearchClient(endpoint=endpoint, index_name=index_name, credential=credential)
    _cached_index = index_name
    return _cached_client


async def warmup_search(config: VoiceCompareConfig, credential: AsyncTokenCredential) -> None:
    """Pre-warm the search client and credential token at startup."""
    try:
        client = _get_search_client(config.azure_search_endpoint, config.azure_search_index_name, credential)
        await client.get_document_count()
        logger.info("Search warmup complete — index %s ready", config.azure_search_index_name)
    except Exception as exc:
        logger.warning("Search warmup failed (non-fatal): %s", exc)


async def search_hcdom(query: str, config: VoiceCompareConfig | None = None, credential: AsyncTokenCredential | None = None) -> dict:
    """Search HCDOM with shared hybrid search behavior plus timing metadata."""
    cfg = config or VoiceCompareConfig.from_env()

    started = time.monotonic()
    result_text = await _search_policies(
        query=query,
        index_name=cfg.azure_search_index_name,
        endpoint=cfg.azure_search_endpoint,
        credential=credential,
    )
    tool_latency_ms = int((time.monotonic() - started) * 1000)

    return {
        "query": query,
        "index_name": cfg.azure_search_index_name,
        "result_text": result_text,
        "doc_count": len(_DOC_PATTERN.findall(result_text)),
        "tool_latency_ms": tool_latency_ms,
    }


async def _search_policies(*, query: str, index_name: str, endpoint: str, credential: AsyncTokenCredential | None = None) -> str:
    if credential is None:
        from azure.identity.aio import DefaultAzureCredential as AsyncDefaultAzureCredential
        async with AsyncDefaultAzureCredential() as fallback_cred:
            return await _search_policies(query=query, index_name=index_name, endpoint=endpoint, credential=fallback_cred)

    client = _get_search_client(endpoint, index_name, credential)
    try:
        docs = await _do_search(client, query)
        if not docs:
            return "No relevant policy documents found."
        return "\n\n".join(docs)
    except ResourceNotFoundError:
        logger.warning("Azure AI Search index %s not found", index_name)
        return "No relevant policy documents found."


async def _do_search(client: SearchClient, query: str) -> list[str]:
    results = await client.search(
        search_text=query,
        vector_queries=[
            VectorizableTextQuery(
                text=query,
                k_nearest_neighbors=10,
                fields="content_vector",
            ),
        ],
        query_type="semantic",
        semantic_configuration_name="dom-hcdom-semantic-config",
        top=_MAX_DOCS,
        select=[
            "content",
            "chapter_title",
            "article_title",
            "chapter_number",
            "article_number",
            "section_number",
            "section_title",
            "document_type",
            "full_citation",
            "source_url",
        ],
    )

    docs: list[str] = []
    async for result in results:
        doc = _format_document(result, len(docs) + 1)
        if doc:
            docs.append(doc)
    return docs


def _format_document(result: dict, doc_number: int) -> str | None:
    content = (result.get("content") or "").strip()
    if not content:
        return None

    if len(content) > _MAX_CHARS_PER_DOC:
        content = content[:_MAX_CHARS_PER_DOC].rsplit(" ", 1)[0] + "…"

    ref_parts: list[str] = []
    if title := result.get("chapter_title"):
        ref_parts.append(title)
    if article_title := result.get("article_title"):
        ref_parts.append(article_title)
    if chapter := result.get("chapter_number"):
        ref_parts.append(f"Chapter {chapter}")
    if article := result.get("article_number"):
        ref_parts.append(f"Article {article}")
    if section := result.get("section_number"):
        ref_parts.append(f"Section {section}")
    if section_title := result.get("section_title"):
        ref_parts.append(section_title)

    header = " — ".join(ref_parts) if ref_parts else "Untitled"
    doc_type = result.get("document_type", "Policy")
    return f"[Document {doc_number}] ({doc_type}) {header}\n{content}"

