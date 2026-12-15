"""Read a remote audio-only stream into a 16 kHz mono WAV for speech recognition (no video bytes).

A read the server cut off part-way (ffmpeg exits 0 at a dropped connection) is carried on from where
it stopped, in further reads appended to the WAV, until the whole stated duration is there
(modules/frames/resume.py). If it still falls short the result says how much was read.
"""
from __future__ import annotations

import asyncio
import os
import uuid
import wave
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


async def _ffmpeg(stream: Stream, offset: float, out: Path, timeout: float) -> tuple[int | None, str]:
    """(exit code, stderr) of one read from `offset`; exit code None on timeout."""
    args = ["ffmpeg", "-nostdin", "-hide_banner", *resume.LOG_ARGS, "-y", "-threads", str(ffmpeg_threads()),
            *resume.seek_args(stream, offset), "-vn", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(out)]
    from modules.runtime.subproc import no_window_kwargs

    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE, **no_window_kwargs(),
    )
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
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
