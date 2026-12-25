"""Recover a failed WAV interval without replaying successful provider calls (#312)."""
from __future__ import annotations

import asyncio
import tempfile
import time
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from . import checkpoint, diagnostics, timing
from .cloud import Chunk, CloudASRError

RETRY_DELAY = 0.5
MAX_RETRY_DELAY = 3.0
TRANSIENT_STATUS = {408, 429, 500, 502, 503, 504}


class ProviderError(CloudASRError):
    """Only safe, provider-authored messages and allowlisted metadata enter diagnostics."""

    def __init__(self, message: str, *, category: str = "invalid_response", http_status: int | None = None,
                 retry_after: float | None = None, chunk_offset: float | None = None):
        super().__init__(message)
        self.http_status = http_status
        self.retry_after = retry_after
        self.chunk_offset = chunk_offset
        if http_status in (401, 403):
            category = "auth"
        elif http_status == 429:
            category = "rate_limit"
        elif http_status == 408:
            category = "timeout"
        elif http_status and http_status >= 500:
            category = "server"
        self.category = category


def retry_delay(response) -> float | None:
    if response.status_code not in TRANSIENT_STATUS:
        return None
    try:
        seconds = float(response.headers.get("retry-after", RETRY_DELAY))
    except ValueError:
        return None
    # Never shorten a provider's wait. A longer or unrecognized delay needs a later manual retry.
    return max(RETRY_DELAY, seconds) if 0 <= seconds <= MAX_RETRY_DELAY else None


@dataclass
class _Run:
    path: Path
    config: dict[str, str]
    engine: str
    terms: list[str] | None
    publish: Callable | None
    attempts: dict[str, int] = field(default_factory=dict)
    results: dict[str, list[dict]] = field(default_factory=dict)
    silent: set[str] = field(default_factory=set)
    blocked: ProviderError | None = None
    last_update: float = 0
    resume_at: float = 0

    def segments(self):
        from .asr import clean

        rows = [row for part in self.results.values() for row in part]
        return clean(sorted(rows, key=lambda row: row["start"]), injected_terms=self.terms)

    def keep(self, chunk: Chunk, rows: list[dict], *, cached: bool = False) -> None:
        self.results[chunk.chunk_id] = rows
        # A warm resume may complete hundreds of chunks in quick succession.
        now = time.monotonic()
        if self.publish and rows and (not cached or now - self.last_update >= 0.25):
            self.publish(self.segments())
            self.last_update = now


_job = ContextVar("asr_job", default=None)
_current: ContextVar[_Run | None] = ContextVar("asr_recovery", default=None)


@contextmanager
def bind_job(job):
    token = _job.set(job)
    try:
        yield
    finally:
        _job.reset(token)


@contextmanager
def session(path, config, engine, terms, publish):
    job = _job.get()
    scope = checkpoint.session(job, config, context_terms=terms) if job is not None else nullcontext()
    with scope:
        run = _Run(path, config, engine, terms, publish)
        token = _current.set(run)
        try:
            yield run
        except asyncio.CancelledError:
            # Publish throttled cache hits before the job saves its last snapshot.
            if run.publish and run.results:
                run.publish(run.segments())
            raise
        finally:
            _current.reset(token)


def active() -> bool:
    return _current.get() is not None


def confirm_silence(chunk: Chunk) -> None:
    if run := _current.get():
        run.silent.add(chunk.chunk_id)


def take_segments(chunk_id):
    """Only streaming imports consume a committed block instead of keeping full snapshots."""
    from .asr import clean

    run = _current.get()
    if run is None:
        return []
    rows = run.results.pop(chunk_id, [])
    return clean(sorted(rows, key=lambda row: row["start"]), injected_terms=run.terms)


def local_engines(config, backend):
    """The local-only routing choice is handled before entering a cloud session."""
    from .asr import _platform_whisper

    if backend not in {"qwen-cloud", "groq", "paraformer"}:
        return ()
    policy = config.get("ASR_LOCAL_FALLBACK", "auto").strip().lower()
    whisper = "faster-whisper" if backend == "paraformer" else _platform_whisper()
    if policy == "auto":
        return ("qwen-local", whisper)
    if policy == "qwen-local":
        return ("qwen-local",)
    if policy == "whisper":
        return (whisper,)
    return ()


def _ensure_running() -> None:
    # A transport or a native worker can translate cancellation into a timeout.
    if (task := asyncio.current_task()) and task.cancelling():
        raise asyncio.CancelledError


async def request(chunk: Chunk, send):
    """The sole retry budget for both chunked providers, including standalone clients."""
    run = _current.get()
    for attempt in (1, 2):
        _ensure_running()
        if run:
            # A sibling may extend the cooldown while this task is asleep.
            while not run.blocked and (wait := run.resume_at - time.monotonic()) > 0:
                await asyncio.sleep(wait)
                _ensure_running()
            if run.blocked:
                raise ProviderError(str(run.blocked), http_status=run.blocked.http_status,
                                    chunk_offset=chunk.offset)
            run.attempts[chunk.chunk_id] = attempt
            diagnostics.record(chunk, "running", engine=run.engine, attempts=attempt)
        try:
            return await send()
        except ProviderError as exc:
            _ensure_running()
            if run and exc.http_status in (429, 503) and exc.retry_after is not None:
                run.resume_at = max(run.resume_at, time.monotonic() + exc.retry_after)
            if run and (exc.http_status in (401, 403)
                        or (exc.http_status in TRANSIENT_STATUS and exc.retry_after is None)):
                # Do not issue more calls with rejected credentials or break a long Retry-After.
                # Keep only the public fields; exception tracebacks can hold a full audio request.
                run.blocked = ProviderError(str(exc), http_status=exc.http_status)
            if attempt == 2 or exc.retry_after is None:
                raise
            diagnostics.record(chunk, "retry", error=exc.category, http_status=exc.http_status, attempts=attempt)
            await asyncio.sleep(exc.retry_after)


def reuse_chunk(chunk: Chunk, rows: list[dict], engine: str, *, silent: bool) -> None:
    if run := _current.get():
        run.keep(chunk, rows, cached=True)
    diagnostics.record(chunk, "silence" if silent else "cached", engine=engine, attempts=0, cached=True)


async def _local_rows(run, chunk, engine):
    from . import asr

    # Native engines take a path. Close the handle before they re-open it on Windows.
    with tempfile.NamedTemporaryFile(dir=run.path.parent, suffix=".wav", delete=False) as output:
        path = Path(output.name)
    try:
        # Do not let cancellation leave an executor queued to recreate an unlinked file.
        write = asyncio.create_task(asyncio.to_thread(path.write_bytes, chunk.wav))
        try:
            await asyncio.shield(write)
        except asyncio.CancelledError:
            await asyncio.gather(write, return_exceptions=True)
            raise
        segments = await asr._local_transcribe(path, run.config, engine, context_terms=run.terms,
                                               vad_filtered=chunk.vad_filtered)
        rows = []
        for segment in segments:
            if not 0 <= segment.start < segment.end <= chunk.duration + 1 or segment.start >= chunk.duration:
                raise ProviderError("本机转写未能提供有效时间戳", category="invalid_timestamp")
            rows.append({"start": round(chunk.offset + segment.start, 6),
                         "end": round(chunk.offset + min(segment.end, chunk.duration), 6),
                         "text": segment.text})
        if not rows:
            if isinstance(segments, asr.VadSilence):
                confirm_silence(chunk)
                return []
            raise ProviderError("本机转写没有返回有效语句", category="empty")
        return rows
    finally:
        path.unlink(missing_ok=True)


async def recognize_local(chunk: Chunk) -> list[dict]:
    """Use the same scoped timestamps and per-chunk checkpoint as cloud fallback."""
    from .qwen_local import LocalASRError

    run = _current.get()
    run.attempts[chunk.chunk_id] = 1
    diagnostics.record(chunk, "running", engine=run.engine, attempts=1)
    try:
        return await _local_rows(run, chunk, run.engine)
    except ProviderError:
        raise
    except LocalASRError as exc:
        raise ProviderError(str(exc), category="unavailable") from None
    except Exception:
        raise ProviderError("本机语音识别失败，请检查引擎后重试", category="unavailable") from None


async def recognize_chunk(chunk: Chunk, recognize) -> list[dict]:
    from . import asr

    run = _current.get()
    if run is None:
        return await recognize(chunk)
    key = chunk.chunk_id
    _ensure_running()
    run.attempts[key] = 0
    engine = run.engine
    silent = chunk.wav.count(b"\0", -2 * chunk.frames) == 2 * chunk.frames
    try:
        rows = [] if silent else await recognize(chunk)
        silent = silent or key in run.silent
        # Hallucinated captions and prompt echoes must not seal an interval.
        if not silent and not asr.clean(rows, injected_terms=run.terms):
            raise ProviderError("语音转写未返回有效语句，无法确认静音", category="empty")
    except CloudASRError as first:
        _ensure_running()
        error, status = getattr(first, "category", "unknown"), getattr(first, "http_status", None)
        for local in local_engines(run.config, run.engine):
            _ensure_running()
            if not await asr.local_ready(local, run.config):
                continue
            _ensure_running()
            engine = local
            diagnostics.record(chunk, "fallback", engine=engine, error=error, http_status=status,
                               attempts=run.attempts[key])
            run.attempts[key] += 1
            try:
                rows = await _local_rows(run, chunk, engine)
                silent = key in run.silent
            except Exception as local_error:
                # Loader errors may carry file paths. Never expose them in a transcript.
                error, status = getattr(local_error, "category", "unavailable"), None
                continue
            timing.note(asr_fallback=engine)
            break
        else:
            # An otherwise useful provider response can contain some invalid timestamps.
            # Keep the timed sentences readable, but do not commit the interval as complete.
            if partial := getattr(first, "valid_rows", None):
                run.keep(chunk, partial)
            diagnostics.record(chunk, "failed", engine=engine, error=error, http_status=status,
                               attempts=run.attempts[key])
            raise
    checkpoint.mark_result(engine, silent=silent)
    return rows


def complete_chunk(chunk: Chunk, rows: list[dict], source: checkpoint.Source) -> None:
    """Report a result only after the per-interval commit has settled."""
    if run := _current.get():
        run.keep(chunk, rows)
        diagnostics.record(chunk, "silence" if source.silent else "success",
                           engine=source.engine, attempts=run.attempts[chunk.chunk_id])
