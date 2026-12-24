"""Per-job, restartable recognition of bounded PCM intervals.

Only successful rows and confirmed silence are reusable. SQLite transactions commit
independently of siblings in the same request batch. The file lives with the frames,
so pruning/deleting a session also deletes its checkpoints.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import sqlite3
import uuid
from contextlib import closing, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from . import timing

if TYPE_CHECKING:
    from ..frames import FrameJob
    from .cloud import Chunk

CACHE_FILE = ".asr-chunks.sqlite3"
VERSION = 1
# Never include API credentials, URLs, or account configuration in persisted data.
_CONFIG_KEYS = (
    "ASR_BACKEND", "ASR_LANGUAGE", "ASR_MODEL", "ASR_BEAM_SIZE", "ASR_LOCAL_FALLBACK",
    "QWEN_ASR_MODEL", "GROQ_ASR_MODEL", "QWEN_LOCAL_RUNTIME", "QWEN_LOCAL_MODEL", "QWEN_LOCAL_ALIGNER",
    "ASR_VAD", "ASR_VAD_MODEL", "ASR_VAD_THRESHOLD", "ASR_VAD_MIN_SPEECH_MS", "ASR_VAD_MIN_SILENCE_MS",
    "ASR_VAD_PAD_MS", "ASR_VAD_TARGET_SECONDS", "ASR_VAD_SMART_TURN",
)
_ENGINES = {"qwen-cloud", "groq", "qwen-local", "mlx", "faster-whisper"}
_CONFIDENCE = ("no_speech_prob", "avg_logprob", "compression_ratio")


def _digest(values) -> str:
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


@dataclass
class Source:
    engine: str
    silent: bool = False


_current: ContextVar[Checkpoint | None] = ContextVar("asr_checkpoint", default=None)
_source: ContextVar[Source | None] = ContextVar("asr_chunk_source", default=None)


def current() -> Checkpoint | None:
    return _current.get()


def mark_result(engine: str, *, silent: bool = False) -> None:
    """Recovery can choose a different recognizer for each concurrent request."""
    source = _source.get()
    if source is not None:
        source.engine, source.silent = engine, silent


@contextmanager
def capture(engine: str):
    source = Source(engine)
    token = _source.set(source)
    try:
        yield source
    finally:
        _source.reset(token)


@contextmanager
def session(job: FrameJob, config: dict[str, str], *, context_terms: list[str] | None = None):
    """Scope a real import only. Standalone transcribe() calls do not create files."""
    from modules.accounts import visitors
    from . import asr

    owner = getattr(job, "import_owner", None)
    if owner is None:  # restored sessions run under the session owner's request
        owner = visitors.owner()
    cache = None
    if getattr(job, "id", None) and getattr(job, "root", None) and (owner or not visitors.enabled()):
        video = job.video
        task = _digest([owner, job.id])
        media = [getattr(video, key, None) for key in ("platform", "video_id", "part", "duration")]
        engine = asr.backend_name(config)
        model = asr.model_name(config)
        settings = [config.get(key, "") for key in _CONFIG_KEYS]
        identity = _digest([VERSION, task, media, engine, model, settings])
        # OCR/chapters can discover additional automatic hints between attempts. Keep
        # their provenance, but don't rebill already finished speech for those hints.
        # A manually configured local prompt affects only chunks handled by Qwen3-ASR.
        # Keep successful cloud chunks even if the user changes that prompt.
        prompt = _digest(config.get("QWEN_LOCAL_CONTEXT", "").strip())
        cache = Checkpoint(Path(job.root) / CACHE_FILE, task, identity, engine, _digest(context_terms or []), prompt)
    token = _current.set(cache)
    try:
        yield
    finally:
        if cache is not None:
            cache.active = False
        _current.reset(token)


def _clean_rows(chunk: Chunk, rows: list[dict]) -> list[dict] | None:
    """Keep the provider-independent transcript only. Damaged records are cache misses."""
    if not isinstance(rows, list):
        return None
    cleaned = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("text"), str) or not row["text"].strip():
            return None
        start, end = row.get("start"), row.get("end")
        # Providers round absolute timestamps to ms or centiseconds.
        if not (type(start) in (float, int) and type(end) in (float, int)
                and max(0, chunk.offset - 0.01) <= start < end <= chunk.offset + chunk.duration + 0.01):
            return None
        item = {"start": start, "end": end, "text": row["text"]}
        for key in _CONFIDENCE:
            value = row.get(key)
            if type(value) in (float, int) and math.isfinite(value):
                item[key] = value
        cleaned.append(item)
    return cleaned


@dataclass
class Checkpoint:
    path: Path
    task: str
    identity: str
    engine: str
    hints: str
    local_prompt: str
    generation: str = field(default_factory=lambda: uuid.uuid4().hex)
    scope: str = ""
    active: bool = True

    @contextmanager
    def _database(self, *, create: bool = False):
        if not self.active:
            raise asyncio.CancelledError
        if self.path.is_symlink():
            raise OSError("invalid checkpoint location")
        if create:
            try:
                self.path.touch(mode=0o600, exist_ok=False)
            except FileExistsError:
                pass
        # A result arriving after deletion must never recreate a job or its DB.
        uri = self.path.absolute().as_uri() + "?mode=rw"
        with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db, db:
            # Cancelling to_thread() cannot stop a worker that is already opening
            # the file. Recheck after obtaining the writer lock, including on begin().
            db.execute("BEGIN IMMEDIATE")
            if not self.active:
                raise asyncio.CancelledError
            if not create:
                row = db.execute("SELECT token FROM runs WHERE task=?", (self.task,)).fetchone()
                if row != (self.generation,):
                    raise asyncio.CancelledError
            yield db

    def begin(self, vad: bool, seconds: int) -> None:
        self.scope = _digest([self.identity, "vad" if vad else "fixed", seconds])
        try:
            with self._database(create=True) as db:
                db.execute("CREATE TABLE IF NOT EXISTS runs(task TEXT PRIMARY KEY, token TEXT)")
                db.execute("""CREATE TABLE IF NOT EXISTS chunks(
                    scope TEXT, chunk_id TEXT, pcm TEXT, status TEXT, engine TEXT, transcript TEXT,
                    version INTEGER, hints TEXT, PRIMARY KEY(scope, chunk_id))""")
                if not self.active:
                    raise asyncio.CancelledError
                db.execute("INSERT OR REPLACE INTO runs VALUES (?, ?)", (self.task, self.generation))
        except (OSError, sqlite3.Error):
            # Read-only data directories must not make an otherwise usable recognizer fail.
            self.scope = ""
            timing.note(asr_checkpoint_error=True)

    def lookup(self, chunk: Chunk) -> tuple[str, tuple[list[dict], Source] | None]:
        if not self.scope:
            return "", None
        digest = hashlib.sha256(chunk.wav).hexdigest()
        try:
            with self._database() as db:
                entry = db.execute(
                    "SELECT status, engine, transcript, hints FROM chunks WHERE scope=? AND chunk_id=? AND pcm=? AND version=?",
                    (self.scope, chunk.chunk_id, digest, VERSION),
                ).fetchone()
            if entry is not None:
                status, engine, payload, hints = entry
                if engine == "qwen-local":
                    context = json.loads(hints)
                    if not isinstance(context, dict) or context.get("prompt") != self.local_prompt:
                        return digest, None
                rows = _clean_rows(chunk, json.loads(payload))
                if engine in _ENGINES and rows is not None and (status == "ok" if rows else status == "silence"):
                    return digest, (rows, Source(engine, not rows))
        except (OSError, sqlite3.Error, ValueError, TypeError, OverflowError):
            timing.note(asr_checkpoint_error=True)
        return digest, None

    def save(self, chunk: Chunk, digest: str, rows: list[dict], source: Source) -> None:
        if not self.scope or source.engine not in _ENGINES:
            return
        if not rows and not source.silent:
            # An empty reply is not evidence of silence. Exact digital silence is.
            samples = 2 * chunk.frames
            if chunk.wav.count(b"\x00", -samples) != samples:
                return
        try:
            clean = _clean_rows(chunk, rows)
            if clean is None:
                return
            payload = json.dumps(clean, ensure_ascii=False, allow_nan=False)
            hints = {"automatic": self.hints}
            if source.engine == "qwen-local":
                hints["prompt"] = self.local_prompt
            with self._database() as db:
                db.execute(
                    "INSERT OR REPLACE INTO chunks VALUES (?,?,?,?,?,?,?,?)",
                    (self.scope, chunk.chunk_id, digest, "ok" if clean else "silence", source.engine,
                     payload, VERSION, json.dumps(hints)),
                )
        except (OSError, sqlite3.Error, ValueError, TypeError, OverflowError):
            timing.note(asr_checkpoint_error=True)
