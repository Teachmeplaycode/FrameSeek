"""Read 16 kHz mono PCM for speech recognition, through bounded windows or a legacy WAV.

If the source stops early, resume at the next sample. The streaming reader reports unread
holes explicitly while the whole-track compatibility reader pads them to preserve timestamps.
"""
from __future__ import annotations

import asyncio
import os
import uuid
import wave
from dataclasses import dataclass
from pathlib import Path

from modules.runtime.concurrency import ffmpeg_threads, scan_slot
from ..frames import resume
from ..frames.grabber import GrabResult, classify
from ..video_source import Stream

RATE = 16000  # samples per second, mono, 16-bit


def wav_seconds(path: Path) -> float:
    try:
        with wave.open(str(path)) as w:
            return w.getnframes() / w.getframerate()
    except (OSError, wave.Error, EOFError):
        return 0.0


_CHUNK_FRAMES = RATE * 30  # stream 30 s (~960 KB) at a time instead of loading whole WAVs into RAM


def _copy_frames(src: wave.Wave_read, dst: wave.Wave_write, limit: int | None = None) -> None:
    left = src.getnframes() if limit is None else min(limit, src.getnframes())
    while left > 0:
        data = src.readframes(min(_CHUNK_FRAMES, left))
        if not data:
            break
        dst.writeframes(data)
        left -= len(data) // (src.getsampwidth() * src.getnchannels())


def append_wav(into: Path, part: Path) -> None:
    """Append `part`'s samples to `into` (both 16 kHz mono 16-bit, as ffmpeg wrote them)."""
    joined = into.with_suffix(".join.wav")
    with wave.open(str(into)) as a, wave.open(str(part)) as b, wave.open(str(joined), "wb") as w:
        w.setparams(a.getparams())
        _copy_frames(a, w)
        _copy_frames(b, w)
    os.replace(joined, into)


def truncate_wav(path: Path, seconds: float) -> None:
    """Keep only the first `seconds` (drops silence padded for jumps that led nowhere)."""
    cut = path.with_suffix(".cut.wav")
    with wave.open(str(path)) as a, wave.open(str(cut), "wb") as w:
        params = a.getparams()
        w.setparams(params)
        _copy_frames(a, w, int(seconds * params.framerate))
    os.replace(cut, path)


def pad_silence(into: Path, seconds: float) -> None:
    """Append `seconds` of silence (a stretch that couldn't be read), so later speech keeps its times."""
    joined = into.with_suffix(".join.wav")
    with wave.open(str(into)) as a, wave.open(str(joined), "wb") as w:
        params = a.getparams()
        w.setparams(params)
        _copy_frames(a, w)
        w.writeframes(b"\x00\x00" * int(seconds * params.framerate))
    os.replace(joined, into)


def _seek_args(stream: Stream, offset: float) -> list[str]:
    args = resume.seek_args(stream, offset)
    if offset > 0:
        # A millisecond seek can duplicate or omit up to eight 16 kHz samples.
        args[args.index("-ss") + 1] = f"{offset:.6f}"
    return args


async def _ffmpeg(stream: Stream, offset: float, out: Path, timeout: float) -> tuple[int | None, str]:
    """(exit code, stderr) of one read from `offset`; exit code None on timeout."""
    args = ["ffmpeg", "-nostdin", "-hide_banner", *resume.LOG_ARGS, "-y", "-threads", str(ffmpeg_threads()),
            *_seek_args(stream, offset), "-vn", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(out)]
    from modules.runtime.subproc import no_window_kwargs

    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE, **no_window_kwargs(),
    )
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.communicate()
        if isinstance(exc, asyncio.CancelledError):
            raise
        return None, ""
    return proc.returncode, stderr.decode(errors="replace")


async def read_audio(stream: Stream, out: Path, timeout: float) -> GrabResult:
    tag = uuid.uuid4().hex[:8]
    tmp = out.with_name(f"{out.stem}.{tag}.part.wav")
    piece = out.with_name(f"{out.stem}.{tag}.piece.wav")
    try:
        try:
            async with scan_slot():
                code, text = await _ffmpeg(stream, 0.0, tmp, timeout)
        except FileNotFoundError:
            return GrabResult(False, "error", "未安装 ffmpeg")
        if code is None:
            return GrabResult(False, "timeout", f"超过 {timeout:.0f}s")
        if code != 0 or not tmp.is_file() or tmp.stat().st_size <= 44:  # nothing beyond a WAV header
            return GrabResult(False, classify(text), resume.error_text(text) or f"ffmpeg 退出码 {code}")
        # An uploaded video can continue after its audio ends. Don't retry or pad that silent tail.
        duration = stream.audio_duration or resume.input_duration(text)
        covered = wav_seconds(tmp)
        stalls = resume.Stalls()
        for _ in range(resume.MAX_RESUMES):
            if not resume.short(covered, duration):
                break
            async with scan_slot():
                code, _ = await _ffmpeg(stream, covered, piece, timeout)
            got = wav_seconds(piece) if code == 0 and piece.is_file() else 0.0
            if got < 1:
                jump = await stalls.next(covered)
                if jump is None:  # nothing after waiting and jumping ahead: keep what was really read
                    back = stalls.gave_up()
                    if back:
                        covered -= back
                        truncate_wav(tmp, covered)
                    break
                if jump:
                    pad_silence(tmp, jump)
                    covered += jump
                continue
            stalls.progressed()
            append_wav(tmp, piece)
            covered += got
        os.replace(tmp, out)
        if resume.short(covered, duration):
            return GrabResult(True, "partial", f"只读到 {resume.clock(covered)}（共 {resume.clock(duration)}）")
        if stalls.skipped:
            return GrabResult(True, "gaps", stalls.note())
        return GrabResult(True)
    finally:
        tmp.unlink(missing_ok=True)
        piece.unlink(missing_ok=True)


async def _pipe_pcm(stream: Stream, offset: float, timeout: float, consume) -> tuple[int | None, str]:
    """Drain ffmpeg continuously. Time blocked on a slow recognizer isn't a source read timeout."""
    from modules.runtime.subproc import no_window_kwargs

    args = ["ffmpeg", "-nostdin", "-hide_banner", *resume.LOG_ARGS, "-threads", str(ffmpeg_threads()),
            *_seek_args(stream, offset), "-vn", "-ac", "1", "-ar", str(RATE),
            "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"]
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, **no_window_kwargs(),
    )

    async def read_log():
        # ffmpeg logs can be arbitrarily long on damaged streams. Keep the header and last error.
        header = tail = b""
        while data := await proc.stderr.read(16384):
            if len(header) < 16384:
                header += data[:16384 - len(header)]
            tail = (tail + data)[-4096:]
        return (header + b"\n" + tail).decode(errors="replace")

    log = asyncio.create_task(read_log())
    try:
        while True:
            try:
                data = await asyncio.wait_for(proc.stdout.read(128 * 1024), timeout)
                if not data:
                    return await asyncio.wait_for(proc.wait(), timeout), await log
            except asyncio.TimeoutError:
                return None, ""
            await consume(data)
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        # Process.wait() alone can hang on a full, paused stdout pipe after cancellation.
        await asyncio.gather(proc.stdout.read(), log, proc.wait(), return_exceptions=True)


@dataclass
class PartialRead(GrabResult):
    # The video may continue after the audio ends. Only use the audio reader's own extent.
    duration: float | None = None


async def read_chunks(stream: Stream, timeout: float, frames: int, send) -> GrabResult:
    """Send non-overlapping (absolute sample number, PCM) windows even across source restarts.

    A jump over damaged audio closes the preceding window. No manufactured zeroes can get
    committed as evidence of silence. Backpressure reaches the decoder via its stdout pipe.
    """
    if frames <= 0:
        raise ValueError("frames must be positive")
    # Reuse the same allocation. Repeatedly growing then slicing a multi-megabyte bytearray
    # causes some native allocators to retain hundreds of megabytes across long imports.
    pending = memoryview(bytearray(frames * 2))
    filled = start = 0
    duration = stream.audio_duration
    stalls = resume.Stalls()

    async def flush():
        nonlocal start, filled
        if filled:
            await send(start, bytes(pending[:filled]))
            start += filled // 2
            filled = 0

    async def consume(data):
        nonlocal filled
        view = memoryview(data)
        while view:
            take = min(len(view), len(pending) - filled)
            pending[filled:filled + take] = view[:take]
            view = view[take:]
            filled += take
            if filled == len(pending):
                await flush()

    for attempt in range(resume.MAX_RESUMES + 1):
        offset = start + filled // 2
        try:
            async with scan_slot():
                code, text = await _pipe_pcm(stream, offset / RATE, timeout, consume)
        except FileNotFoundError:
            return GrabResult(False, "error", "未安装 ffmpeg")
        # A truncated half sample cannot be paired with a byte from the next seek.
        filled -= filled % 2
        duration = duration or resume.input_duration(text)
        covered = start + filled // 2
        if not covered:
            return GrabResult(False, "timeout" if code is None else classify(text))
        if covered > offset:
            stalls.progressed()
            if not resume.short(covered / RATE, duration):
                break
            continue
        if attempt == resume.MAX_RESUMES:
            break
        jump = await stalls.next(covered / RATE)
        if jump is None:
            break
        if jump:
            await flush()
            start += round(jump * RATE)
    await flush()
    end = start / RATE - stalls.gave_up()
    if resume.short(end, duration) or code != 0:
        return PartialRead(True, "partial", f"只读到 {resume.clock(end)}", duration=duration)
    if stalls.skipped:
        return GrabResult(True, "gaps", stalls.note())
    return GrabResult(True)
