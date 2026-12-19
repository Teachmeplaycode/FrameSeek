"""Opt-in DashScope retrieval. Vectors locate windows, never verify their contents.

Independent text and image vectors share Qwen's cosine space. The cache lives
under the session so normal session deletion removes it along with the frames.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import closing
from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
from typing import Sequence

import httpx

from modules.accounts import visitors
from modules.config.settings import settings
from modules.frames import FrameJob
from .search_engine import RRF_CHANNEL_TOP_K, SearchHit, temporal_nms

ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding"
CACHE_FILE = ".multimodal-embedding.sqlite3"
MAX_SNIPPETS = 60
MAX_FRAMES = 10
BATCH_SIZE = 10  # DashScope accepts at most 10 images or 20 total items.
MAX_FRAME_BYTES = 2 * 1024 * 1024
TimedText = tuple[float, float, str, str]


def _on(value: str) -> bool:
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class _Config:
    key: str = field(repr=False)
    model: str
    dimensions: int
    version: str
    scope: str


def _config(enable_multimodal_embedding: bool | None) -> _Config | None:
    env = settings()
    enabled = enable_multimodal_embedding
    if enabled is None:
        enabled = _on(env.get("MULTIMODAL_EMBEDDING_ENABLED", ""))
    if enabled is not True or any(_on(layer.get(name, "")) for layer in (env, os.environ)
                                  for name in ("OFFLINE_MODE", "HF_HUB_OFFLINE")):
        return None
    key = env.get("DASHSCOPE_API_KEY", "").strip()
    scope = visitors.owner() if visitors.enabled() else "local"
    if not key or not scope:
        return None
    try:
        dimensions = int(env.get("MULTIMODAL_EMBEDDING_DIMENSIONS", "1024"))
    except ValueError:
        return None
    if dimensions not in {256, 512, 768, 1024, 1536, 2048, 2560}:
        return None
    return _Config(key, env.get("MULTIMODAL_EMBEDDING_MODEL") or "qwen3-vl-embedding",
                   dimensions, env.get("MULTIMODAL_EMBEDDING_CONTENT_VERSION") or "1", scope)


def _digest(value: str | bytes) -> str:
    return hashlib.sha256(value.encode() if isinstance(value, str) else value).hexdigest()


def media_fingerprint(job: FrameJob) -> str:
    video = job.video
    return _digest(json.dumps([job.id, video.platform, video.video_id, video.part, video.duration]))


def purge_cache(root: Path, *, user_scope: str | None = None, media_fingerprint: str | None = None) -> int:
    """Delete matching query and document vectors, scoped to this session directory."""
    if not user_scope and not media_fingerprint:
        raise ValueError("user_scope or media_fingerprint is required")
    path = root / CACHE_FILE
    if not path.is_file():
        return 0
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA secure_delete = ON")
        return db.execute(
            "DELETE FROM vectors WHERE (? IS NULL OR scope=?) AND (? IS NULL OR media=?)",
            (user_scope, _digest(user_scope or ""), media_fingerprint, media_fingerprint),
        ).rowcount


@dataclass
class _Item:
    start: float
    end: float
    kind: str
    value: str | bytes
    vector: list[float] = field(default_factory=list)

    def cache_key(self, config: _Config, media: str) -> tuple:
        version = _digest(json.dumps([config.version, self.kind, _digest(self.value)]))
        return (_digest(config.scope), media, self.start, self.end, config.model, config.dimensions, version)

    def content(self) -> dict:
        if isinstance(self.value, bytes):
            return {"image": "data:image/jpeg;base64," + base64.b64encode(self.value).decode("ascii")}
        return {"text": self.value}


def _sample(items: list, limit: int) -> list:
    if len(items) <= limit:
        return items
    return [items[round(i * (len(items) - 1) / (limit - 1))] for i in range(limit)]


def _unit(values: list, dimensions: int) -> list[float]:
    if not isinstance(values, list) or len(values) != dimensions or any(type(v) not in (int, float) for v in values):
        raise ValueError("unexpected embedding dimensions")
    norm = math.hypot(*values)
    if not math.isfinite(norm) or norm == 0:
        raise ValueError("invalid embedding")
    return [v / norm for v in values]


def _prepare(job: FrameJob, query: str, texts: Sequence[TimedText], config: _Config,
             start: float, end: float) -> list[_Item]:
    if not query.strip():
        return []
    # Reserved negative span separates the question from documents at t=0.
    items = [_Item(-1, -1, "query", query.strip()[:1024])]
    snippets = [_Item(s, e, kind, text.strip()[:512]) for s, e, text, kind in texts
                if kind in ("speech", "screen") and start <= s <= e <= end and text.strip()]
    items.extend(_sample(snippets, MAX_SNIPPETS))
    slots = [slot for slot in job.in_time_order() if slot.status == "ok" and start <= slot.time <= end]
    for slot in _sample(slots, MAX_FRAMES):
        path = job.frame_path(slot.index)
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_FRAME_BYTES:
            continue
        items.append(_Item(slot.time, slot.time, "image", path.read_bytes()))
    if len(items) == 1:
        return []
    media = media_fingerprint(job)
    unique = {item.cache_key(config, media): item for item in items}
    path = job.root / CACHE_FILE
    if path.is_file():
        with closing(sqlite3.connect(path, timeout=0.3)) as db:
            for key, item in unique.items():
                row = db.execute(
                    "SELECT vector FROM vectors WHERE (scope,media,start,end,model,dimensions,version)=(?,?,?,?,?,?,?)",
                    key,
                ).fetchone()
                if row:
                    item.vector = _unit(json.loads(row[0]), config.dimensions)
    return list(unique.values())


def _save(job: FrameJob, batch: list[_Item], config: _Config) -> None:
    media = media_fingerprint(job)
    with closing(sqlite3.connect(job.root / CACHE_FILE, timeout=0.3)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS vectors (
            scope TEXT, media TEXT, start REAL, end REAL, model TEXT, dimensions INTEGER, version TEXT, vector TEXT,
            PRIMARY KEY(scope, media, start, end, model, dimensions, version))""")
        db.executemany("INSERT OR REPLACE INTO vectors VALUES (?,?,?,?,?,?,?,?)",
                       [(*item.cache_key(config, media), json.dumps(item.vector)) for item in batch])


def describe_embedding_disclosure(job: FrameJob, query: str, texts: Sequence[TimedText], *,
                                  start: float = 0, end: float = math.inf,
                                  enable_multimodal_embedding: bool | None = None) -> dict:
    """Local preflight only. Counts exclude cache hits. Tokens are rough planning estimates."""
    config = _config(enable_multimodal_embedding)
    items = _prepare(job, query, texts, config, start, end) if config else []
    pending = [item for item in items if not item.vector]
    frames = [item.start for item in pending if item.kind == "image"]
    snippets = [(item.start, item.end, item.kind) for item in pending if item.kind in ("speech", "screen")]
    # Approximate one token per text character and 512 per sampled JPEG, not a billing quote.
    return {
        "enabled": config is not None, "provider": "DashScope",
        "model": config.model if config else None, "dimensions": config.dimensions if config else None,
        "sends_query": any(item.kind == "query" for item in pending),
        "transcript_snippets": snippets, "selected_keyframes_sec": frames,
        "estimated_requests": math.ceil(len(pending) / BATCH_SIZE),
        "estimated_tokens": sum(len(i.value) for i in pending if i.kind != "image") + 512 * len(frames),
    }


def rank_vectors(query: Sequence[float], documents: Sequence[tuple[float, float, Sequence[float]]],
                 *, top_k: int = RRF_CHANNEL_TOP_K) -> list[SearchHit]:
    """Cosine rank for unit vectors. Never expose document content as visual evidence."""
    hits = []
    for start, end, vector in documents:
        cosine = sum(a * b for a, b in zip(query, vector, strict=True))
        if cosine > 0:
            hits.append(SearchHit(start, end, "", "vector_candidate", cosine, channels=("vector",),
                                  meta={"requires_raw_verification": True}))
    hits.sort(key=lambda hit: (-hit.score, hit.start))
    return temporal_nms(hits, limit=top_k)


async def _embed_batch(client: httpx.AsyncClient, config: _Config, batch: list[_Item]) -> None:
    response = await client.post(
        ENDPOINT, headers={"Authorization": f"Bearer {config.key}"},
        json={"model": config.model, "input": {"contents": [item.content() for item in batch]},
              "parameters": {"dimension": config.dimensions}},
    )
    response.raise_for_status()
    rows = response.json()["output"]["embeddings"]
    indices = [row["index"] for row in rows]
    if any(type(i) is not int for i in indices) or sorted(indices) != list(range(len(batch))):
        raise ValueError("missing or duplicate embedding index")
    for row in rows:
        batch[row["index"]].vector = _unit(row["embedding"], config.dimensions)


async def vector_candidates(job: FrameJob, query: str, texts: Sequence[TimedText], *,
                            start: float = 0, end: float = math.inf,
                            enable_multimodal_embedding: bool | None = None,
                            transport: httpx.AsyncBaseTransport | None = None) -> list[SearchHit]:
    """All-or-baseline ranking. Completed batches survive a later timeout for incremental retry."""
    config = _config(enable_multimodal_embedding)
    if config is None:
        return []
    try:
        items = await asyncio.to_thread(_prepare, job, query, texts, config, start, end)
        if not items:
            return []
        pending = [item for item in items if not item.vector]
        if pending:
            async with asyncio.timeout(12), httpx.AsyncClient(transport=transport, timeout=5) as client:
                for offset in range(0, len(pending), BATCH_SIZE):
                    batch = pending[offset:offset + BATCH_SIZE]
                    # Honor an offline switch or revoked credentials between batches.
                    if _config(enable_multimodal_embedding) != config:
                        return []
                    await _embed_batch(client, config, batch)
                    await asyncio.to_thread(_save, job, batch, config)
        return rank_vectors(items[0].vector, [(i.start, i.end, i.vector) for i in items[1:]])
    except (httpx.HTTPError, TimeoutError, OSError, sqlite3.Error, KeyError, TypeError, ValueError, OverflowError):
        # Never send provider errors, request content or secrets to the agent.
        return []
