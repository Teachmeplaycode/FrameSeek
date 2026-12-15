"""Decode a short stretch of video in one ffmpeg pass for slow-motion replay or HD close-look (`view_frames`).

Both `replay` (up to 16 frames at 640p for dense motion inspection) and `view_frames` (6–8 frames at
960p for UI/tutorial close-looks, #214) seek once and decode a continuous window. Each frame goes to
the model as its own image in strict ascending timestamp order with an exact `mm:ss.ss` label.
"""
from __future__ import annotations

import asyncio
import math
from dataclasses import dataclass
from pathlib import Path

from .grabber import GrabResult, classify, input_args
from ..video_source import Stream

MAX_SPAN = 10.0     # seconds one slow-motion replay covers
MAX_FRAMES = 16     # frames per replay, sent individually in ascending time order
MAX_FPS = 15.0      # finer than this rarely shows more on 25–30 fps video
WIDTH = 640         # decoded frame width for dense motion replay
VIEW_WIDTH = 960    # decoded frame width for 6–8 frame HD close-look (`view_frames`, #214)


@dataclass
class Plan:
    start: float
    end: float
    fps: float
    count: int
    clipped: bool = False  # the asked span was longer than MAX_SPAN
    width: int = WIDTH

    @property
    def times(self) -> list[float]:
        if self.count <= 1 or self.fps <= 0:
            return [round(self.start, 2)]
        return [round(self.start + i / self.fps, 2) for i in range(self.count)]

    @property
    def key(self) -> str:
        """Folder name: the same clip asked twice is served from disk."""
        base = f"{round(self.start * 100):07d}-{round(self.end * 100):07d}-{round(self.fps * 10):03d}"
        return base if self.width == WIDTH else f"{base}-w{self.width}"


def plan(start: float, end: float, duration: float, fps: float | None = None) -> Plan:
    """Clamp a replay request to the video and the limits; a single moment becomes the second around it."""
    start, end = max(0.0, min(start, duration)), max(0.0, min(end, duration))
    if end < start:
        start, end = end, start
    if end - start < 0.2:
        start, end = max(0.0, start - 0.5), min(duration, start + 0.5)
    clipped = end - start > MAX_SPAN
    if clipped:
        end = start + MAX_SPAN
    span = max(0.2, end - start)
    rate = min(MAX_FPS, MAX_FRAMES / span) if not fps else max(0.5, min(float(fps), MAX_FPS, MAX_FRAMES / span))
    count = max(1, min(MAX_FRAMES, math.floor(span * rate + 1e-6)))
    return Plan(round(start, 2), round(end, 2), round(rate, 2), count, clipped, WIDTH)


def view_plan(start: float, end: float, count: int, *, width: int = VIEW_WIDTH) -> tuple[Plan, list[float]]:
    """Build a single-seek continuous-decode `Plan` for `count` evenly spaced midpoint frames over `[start, end]`."""
    a, b = (start, end) if start <= end else (end, start)
    n = max(1, int(count))
    if n == 1 or b <= a:
        t = round((a + b) / 2.0, 2)
        return Plan(t, t, 1.0, 1, False, width), [t]
    span = b - a
    step = span / n
    times = [round(a + step * (i + 0.5), 2) for i in range(n)]
    # Dedup if a tiny sub-0.05s span rounded two midpoints to the same hundredth of a second
    times = list(dict.fromkeys(times))
    if len(times) == 1:
        return Plan(times[0], times[0], 1.0, 1, False, width), times
    fps = round(1.0 / max(0.02, step), 4)
    return Plan(round(times[0], 3), round(times[-1], 3), fps, len(times), False, width), times


async def _ffmpeg(args: list[str], timeout: float) -> tuple[int, str]:
    from modules.runtime.subproc import no_window_kwargs

    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE, **no_window_kwargs(),
        )
    except FileNotFoundError:
        return -1, "未安装 ffmpeg"
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return -2, f"超过 {timeout:.0f}s"
    return proc.returncode, stderr.decode(errors="replace")


async def grab_clip(stream: Stream, p: Plan, folder: Path, timeout: float = 45) -> GrabResult:
    """Frames 01.jpg… for the plan, decoded from one seek."""
    folder.mkdir(parents=True, exist_ok=True)
    width = int(getattr(p, "width", WIDTH) or WIDTH)
    fps = max(0.01, float(p.fps))
    decode_span = max(0.25, (p.end - p.start) + 1.0 / fps)
    *before, i, url = input_args(stream)
    code, text = await _ffmpeg([
        "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y", *before, "-ss", f"{p.start:.3f}", i, url,
        "-t", f"{decode_span:.3f}", "-an", "-vf", f"fps={fps:g},scale='min({width},iw)':-2",
        "-frames:v", str(p.count), "-q:v", "3", str(folder / "%02d.jpg")], timeout)
    if code == 0 and any(folder.glob("[0-9][0-9].jpg")):
        return GrabResult(True)
    if code == -2:
        return GrabResult(False, "timeout", text)
    detail = " ".join(w for w in text.split() if "://" not in w)[-300:]
    return GrabResult(False, classify(text) if code > 0 else "error", detail)
