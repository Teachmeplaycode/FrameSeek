"""Bounded WAV chunks for providers that take the audio directly."""
from __future__ import annotations

import asyncio
import io
import wave
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path

from . import checkpoint, timing
from .audio import RATE

CHUNK_SECONDS = 180  # Under 6 MB per WAV, also below Qwen's five-minute request limit.
CONCURRENT_CHUNKS = 2


class CloudASRError(RuntimeError):
    """A user-facing error without upstream bodies, credentials or audio."""


@dataclass(frozen=True)
class Chunk:
    offset: float
    frames: int
    wav: bytes

    @property
    def duration(self) -> float:
        return self.frames / RATE

    @property
    def chunk_id(self) -> str:
        start = round(self.offset * RATE)
        return f"{start}-{start + self.frames}"


def _plan(path: Path, segments: list[tuple[float, float]] | None) -> list[tuple[int, int]]:
    """Use the same half-open sample intervals for reads, diagnostics and checkpoints."""
    with wave.open(str(path)) as source:
        if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, RATE):
            raise CloudASRError("云端语音转写需要 16 kHz 单声道 PCM WAV")
        total = source.getnframes()
    if segments is None:
        size = round(CHUNK_SECONDS * RATE)
        return [(start, min(total, start + size)) for start in range(0, total, size)]
    spans = {(max(0, round(start * RATE)), min(total, round(end * RATE))) for start, end in segments}
    return sorted((start, end) for start, end in spans if start < end)


def _read_batch(path: Path, spans: list[tuple[int, int]]) -> list[Chunk]:
    batch = []
    with wave.open(str(path)) as source:
        for start, end in spans:
            frames = end - start
            source.setpos(start)
            raw = source.readframes(frames)
            if len(raw) != 2 * frames:
                raise CloudASRError("音轨数据不完整，请重新读取音轨")
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as out:
                out.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
                out.writeframes(raw)
            batch.append(Chunk(start / RATE, frames, buffer.getvalue()))
    return batch


async def recognize_wav(
    path: Path,
    recognize: Callable[[Chunk], Awaitable[list[dict]]],
    *,
    segments: list[tuple[float, float]] | None = None,
) -> list[dict]:
    from . import diagnostics, recovery

    cache = checkpoint.current()
    managed = cache is not None or recovery.active()
    results, part_count, reused = [], 0, 0
    failure = None

    async def one(chunk: Chunk) -> list[dict]:
        nonlocal reused
        if not managed:
            return await recognize(chunk)
        diagnostics.record(chunk, "preparing")
        if cache is not None:
            digest, hit = await asyncio.to_thread(cache.lookup, chunk)
            if hit is not None:
                rows, source = hit
                recovery.reuse_chunk(chunk, rows, source.engine, silent=source.silent)
                reused += 1
                return rows
        with checkpoint.capture(cache.engine if cache else "") as source:
            rows = await recovery.recognize_chunk(chunk, recognize)
            if (task := asyncio.current_task()) and task.cancelling():
                raise asyncio.CancelledError
            # A sibling can hang or fail. Commit each result before notifying the
            # UI or saving the session, without waiting on the rest of the batch.
            if cache is not None:
                await asyncio.to_thread(cache.save, chunk, digest, rows, source)
            recovery.complete_chunk(chunk, rows, source)
            return rows

    try:
        with timing.stage("recognize"):
            spans = await asyncio.to_thread(_plan, path, segments)
            if managed:
                diagnostics.plan(len(spans))
            if cache is not None:
                await asyncio.to_thread(cache.begin, segments is not None, CHUNK_SECONDS)
            for index in range(0, len(spans), CONCURRENT_CHUNKS):
                batch = await asyncio.to_thread(_read_batch, path, spans[index:index + CONCURRENT_CHUNKS])
                part_count += len(batch)
                # Don't close the provider client while another request is in flight.
                completed = await asyncio.gather(*(one(chunk) for chunk in batch), return_exceptions=True)
                for part in completed:
                    if isinstance(part, BaseException):
                        if not managed or not isinstance(part, CloudASRError):
                            raise part
                        # A failed interval remains retryable. Continue to collect
                        # later successful intervals without reporting completion.
                        if failure is None:
                            failure = part.with_traceback(None)
                    else:
                        results.extend(part)
            if failure is not None:
                raise failure
    finally:
        timing.note(parts=part_count)
        if cache is not None:
            timing.note(asr_reused_chunks=reused)
    return sorted(results, key=lambda row: row["start"])
