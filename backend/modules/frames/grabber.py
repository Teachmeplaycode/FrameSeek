"""Read one frame at a timestamp straight from a remote stream (HTTP range seek, no download)."""
from __future__ import annotations

import asyncio
import math
import os
import re
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path

from modules.media import hdr
from modules.runtime.concurrency import ffmpeg_threads
from ..video_source import Stream

FRAME_WIDTH = 640
PAUSE_WIDTH = 1280   # balanced medium-res inspection frame for Swarm workers; never upscale
DETAIL_WIDTH = 3840  # retain 1080p / 4K source pixels for small UI text & crop_and_zoom; never upscale


@dataclass
class GrabResult:
    ok: bool
    # forbidden: address refused/expired (refresh it) · timeout · error: anything else
    kind: str = ""
    detail: str = ""
    source_time: float | None = None


# Whole-word status codes only: ffmpeg logs hex addresses such as 0xc50c44000.
REFUSED_RE = re.compile(r"\b(403|404|410)\b|forbidden|not found")


def input_args(stream: Stream) -> list[str]:
    """ffmpeg input options: network ones only for URLs (ffmpeg rejects them for local files)."""
    if "://" not in stream.url:
        return ["-i", stream.url]
    headers = "".join(f"{k}: {v}\r\n" for k, v in stream.headers.items())
    return ["-rw_timeout", "15000000",  # µs without data before giving up on the socket
            "-headers", headers, "-i", stream.url]


def classify(stderr: str) -> str:
    text = stderr.lower()
    if REFUSED_RE.search(text):
        return "forbidden"
    if "timed out" in text or "timeout" in text:
        return "timeout"
    return "error"


async def _tone_map(stream: Stream, hdr_transfer: str | None) -> str:
    """Filters that bring an HDR picture to SDR, "" for the rest. Unless the caller says what the video
    is, a local file is probed (once, remembered) and an address only looked up: frames never cost a
    remote stream an extra request."""
    if hdr_transfer is None:
        hdr_transfer = hdr.known(stream.url) if "://" in stream.url else await hdr.detect(stream.url)
    return await hdr.tone_map(hdr_transfer)


async def grab_frame(stream: Stream, time_sec: float, out: Path, timeout: float = 40, width: int = FRAME_WIDTH,
                     hdr_transfer: str | None = None, *, capture_time: bool = False) -> GrabResult:
    """hdr_transfer: the video's HDR transfer (modules/media/hdr.py), "" for SDR, None when not known."""
    tone_map = await _tone_map(stream, hdr_transfer)
    result = await _grab(stream, time_sec, out, timeout, width, tone_map, capture_time)
    if tone_map and result.kind == "error":  # a picture the filters refuse is still worth having as it is
        result = await _grab(stream, time_sec, out, timeout, width, "", capture_time)
    return result


async def _grab(stream: Stream, time_sec: float, out: Path, timeout: float, width: int, tone_map: str, capture_time: bool = False) -> GrabResult:
    tmp = out.with_name(f"{out.stem}.{uuid.uuid4().hex[:8]}.part.jpg")
    *before, i, url = input_args(stream)
    threads = str(ffmpeg_threads())
    # For precise local rechecks, FFmpeg reports the first decoded frame's
    # presentation time relative to -ss. Never enable verbose logs on URLs.
    capture_time = capture_time and "://" not in stream.url
    filters = ("showinfo," if capture_time else "") + f"scale='min({width},iw)':-2{tone_map}"
    args = [
        "ffmpeg", "-nostdin", "-hide_banner", "-v", "info" if capture_time else "error", "-y", *before,
        "-ss", f"{max(0.0, time_sec):.3f}", "-threads", threads, i, url,
        "-frames:v", "1", "-an", "-vf", filters,
        "-threads", threads, "-q:v", "2" if width > PAUSE_WIDTH else "4", str(tmp),
    ]
    from modules.runtime.subproc import no_window_kwargs

    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE, **no_window_kwargs(),
        )
    except FileNotFoundError:
        return GrabResult(False, "error", "未安装 ffmpeg")
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()
        tmp.unlink(missing_ok=True)
        if isinstance(exc, asyncio.CancelledError):
            raise
        return GrabResult(False, "timeout", f"超过 {timeout:.0f}s")
    text = stderr.decode(errors="replace")
    if proc.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
        os.replace(tmp, out)
        if capture_time:
            stamp = re.search(r"(?m)^\[Parsed_showinfo_\d+ [^\]]+\]\s+n:\s*0\s+pts:\s*-?\d+\s+"
                              r"pts_time:(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)", text)
            if stamp:
                offset = float(stamp[1])
                if math.isfinite(offset) and offset >= 0:
                    return GrabResult(True, source_time=round(max(0.0, time_sec) + offset, 2))
        return GrabResult(True)
    tmp.unlink(missing_ok=True)
    # Keep signed addresses out of logs and messages.
    if capture_time:
        return GrabResult(False, "error", "未能解码指定时刻的画面")
    detail = " ".join(w for w in text.split() if "://" not in w)[-300:]
    return GrabResult(False, classify(text), detail or f"ffmpeg 退出码 {proc.returncode}")


async def grab_batch(stream: Stream, items: list[tuple[float, Path]], *,
                     width: int = FRAME_WIDTH, timeout: float = 40, hdr_transfer: str | None = None) -> dict[Path, bool]:
    """Read multiple timestamps from a local file in a single ffmpeg process (fast keyframe seek per output)."""
    if not items or "://" in stream.url:
        return {}
    tone_map = await _tone_map(stream, hdr_transfer)
    # Stage each process separately. An incomplete or canceled batch must not publish any of its files.
    with tempfile.TemporaryDirectory(prefix=".frame-batch-", dir=items[0][1].parent) as staging:
        tmps = [Path(staging) / f"{i}.jpg" for i in range(len(items))]
        args = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-filter_threads", "1", "-y"]
        # Every mapped seek has a decoder and an encoder. Bound their threads independently.
        for timestamp, _ in items:
            args += ["-ss", f"{max(0.0, timestamp):.3f}", "-threads:v", "1", "-i", stream.url]
        vf = f"scale='min({width},iw)':-2{tone_map}"
        qv = "2" if width > FRAME_WIDTH else "4"
        for idx, tmp in enumerate(tmps):
            args += ["-map", f"{idx}:v:0", "-frames:v", "1", "-an", "-vf", vf,
                     "-threads:v", "1", "-q:v", qv, str(tmp)]
        from modules.runtime.subproc import no_window_kwargs

        try:
            proc = await asyncio.create_subprocess_exec(
                *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL, **no_window_kwargs(),
            )
        except FileNotFoundError:
            return {}
        try:
            exit_code = await asyncio.wait_for(proc.wait(), timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
            if isinstance(exc, asyncio.CancelledError):
                raise
            return {}
        if exit_code:
            return {}

        results: dict[Path, bool] = {}
        for (_, out), tmp in zip(items, tmps):
            ok = tmp.is_file() and tmp.stat().st_size > 0
            if ok:
                os.replace(tmp, out)
            results[out] = ok
        return results
