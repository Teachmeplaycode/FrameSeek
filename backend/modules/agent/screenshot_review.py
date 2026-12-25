"""Bounded, source-only screenshot lookup. Time and boxes are evidence, never identity."""
from __future__ import annotations

import asyncio
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated

import cv2
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from modules.agent import locate
from modules.frames.grabber import grab_frame
from modules.frames.job import Slot
from modules.media import cv_compat
from modules.runtime.concurrency import frame_slot
from modules.video_source import ResolveError

MAX_EXTRA = 12
REVIEW_SECONDS = 5
# A weak similarity is useful for display, but should never narrow a temporal search.
STRONG_MATCH = .70
Seconds = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Fraction = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class Review(BaseModel):
    model_config = ConfigDict(extra="forbid")
    after: Seconds = 0
    before: Seconds | None = None
    exclude: tuple[Seconds, Seconds] | None = None
    region: tuple[Fraction, Fraction, Fraction, Fraction] | None = None
    previous: list[Seconds] = Field(default_factory=list, max_length=60)
    focus: Seconds | None = None

    @model_validator(mode="after")
    def check_box(self):
        if self.before is not None and self.before <= self.after:
            raise ValueError("结束时间要晚于起点")
        if self.exclude and (self.exclude[0] >= self.exclude[1] or self.after or self.before is not None):
            raise ValueError("请指定一个有效的已查区间")
        if self.region:
            left, top, right, bottom = self.region
            if right <= left or bottom <= top:
                raise ValueError("请框选有效的目标区域")
        return self


def extra_name(t):
    return f"{round(t * 100):08d}.jpg"


def windows(start, end, exclude):
    if not exclude:
        return [(start, end)]
    left, right = exclude
    return [(a, b) for a, b in [(start, left), (right, end)] if a < b]


def intervals(points, ranges):
    pairs = []
    for a, b in ranges:
        marks = sorted({a, b, *(t for t in points if a <= t < b)})
        pairs.extend(zip(marks, marks[1:]))
    return sorted(pairs, key=lambda pair: pair[0] - pair[1])


def sampling_plan(start, end, checked, focus, exclude=None):
    """Prefer a weak match's neighbours, then bisect the largest remaining gaps."""
    ranges = windows(start, end, exclude)
    marks = {round(t, 2) for t in checked}
    plan = []
    if focus is not None:
        for delta in (-.25, .25, -.5, .5, -1, 1):
            t = round(focus + delta, 2)
            if any(a < t < b for a, b in ranges) and t not in marks:
                plan.append(t)
                marks.add(t)
    while len(plan) < MAX_EXTRA:
        a, b = intervals(marks, ranges)[0]
        if b - a < .16:
            break
        t = round((a + b) / 2, 2)
        plan.append(t)
        marks.add(t)
    return plan


def edge_probe(order, start, end, checked, strong):
    """Bisect the gap on the requested side of the outermost confirmed sample."""
    if order == "first":
        right = min(strong)
        left = max((t for t in checked if t < right), default=start)
    else:
        left = max(strong)
        right = min((t for t in checked if t > left), default=end)
    if right - left <= .5:
        return None
    # Work to a half-second grid. A seek is a discrete observation, not a
    # frame-accurate estimate of the instant the object crossed the boundary.
    return round(left + right) / 2


def prepare_query(path, region, folder):
    image = cv_compat.imread(path)
    if image is None:
        return None
    original_shape = image.shape
    if region:
        h, w = image.shape[:2]
        x, y, right, bottom = region
        image = image[round(h*y):round(h*bottom), round(w*x):round(w*right)]
    elif max(image.shape[:2]) <= 224:
        # Small crops often include a narrow strip of the screenshot viewer.
        # Exclude only contiguous flat borders. An explicit box always wins.
        for axis in (0, 1):
            flat = image.std(axis=axis).max(axis=1) < 5
            first, last = int(np.argmax(~flat)), int(np.argmax(~flat[::-1]))
            start = first if 3 <= first <= len(flat) // 5 else 0
            end = len(flat) - (last if 3 <= last <= len(flat) // 5 else 0)
            image = image[:, start:end] if axis == 0 else image[start:end]
    if min(image.shape[:2]) < 8 or cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).std() < 3:
        return None
    if original_shape != image.shape:
        path = folder / "region.png"
        if not cv_compat.imwrite(path, image):
            return None
    return path


def rank(job, query, samples, hints=None, *, temporal=False):
    # Only count frames that can be read. A missing or damaged file is a gap.
    cache = job.root / ".locate_cache"
    valid = [(t, p, index) for t, p, index in samples if p.is_file() and locate.frame_grid(p, cache) is not None]
    slots = [Slot(i, t, "ok") for i, (t, _, _) in enumerate(valid)]
    matches = locate.rank("", query, slots, lambda i: valid[i][1], [], cache_dir=cache, review_hints=hints,
                          **({"temporal": True} if temporal else {}))
    result = []
    for match in matches:
        t, path, index = valid[match.slot.index]
        if match.picture < locate.GOOD_PICTURE:
            continue
        result.append({"time": t, "score": round(match.picture, 3),
                       **({"frame": index} if index is not None else {"extra": path.name}),
                       **({"bbox": [round(v, 5) for v in match.bbox]} if match.bbox else {})})
    return result, [t for t, _, _ in valid]


async def collect(job, plan, samples, attempted, *, timed=False):
    folder = job.root / "extra"
    folder.mkdir(exist_ok=True)
    streams = [s for s in job.video.streams if not s.expired()]
    if not streams and job.resolver:
        try:
            await job.refresh_streams()
        except (ResolveError, NotImplementedError):
            return
        streams = [s for s in job.video.streams if not s.expired()]
    # Never dispatch the whole plan at once. Cancellation also reaches the FFmpeg child.
    precise = (timed and streams and job.grab is grab_frame and "://" not in streams[0].url
               and Path(streams[0].url).is_file())
    async def read(t):
        path = folder / extra_name(t)
        attempted.append(t)
        if streams and (not path.is_file() or precise and path.name not in job.extra_times):
            async with frame_slot():
                try:
                    if precise:
                        result = await job.grab(streams[0], t, path, capture_time=True)
                        if result.source_time is not None:
                            job.extra_times[path.name] = result.source_time
                    else:
                        await job.grab(streams[0], t, path)
                except (OSError, ResolveError):
                    return  # a failed frame need not discard the other reads
        if path.is_file():
            samples.append((t, path, None))

    for i in range(0, len(plan), 2):
        async with asyncio.TaskGroup() as group:
            for t in plan[i:i+2]:
                group.create_task(read(t))


def event(key, phase, **fields):
    return {"type": f"tool_call.{phase}", "call_id": key, **fields}


def payload(matches, checked, start, end, exclude=None, **extra):
    gaps = intervals(checked, windows(start, end, exclude))
    return {"matches": matches, "checked": sorted(checked), "start": start, "end": end,
            **({"exclude": exclude} if exclude else {}),
            "gaps": gaps[:3], "discrete": True, **extra}


async def review_screenshot(job, path, options, *, order=None):
    started = time.monotonic()
    duration = float(job.video.duration or 0)
    start, end = options.after, options.before if options.before is not None else duration
    exclude = options.exclude
    if not 0 <= start < end <= duration or exclude and (exclude[1] > duration or exclude == (0, duration)):
        yield {"type": "run.error", "code": "outside", "message": "这个片段之后没有可检查的画面。"}
        return
    ranges = windows(start, end, exclude)

    def included(t):
        return any(a <= t < b for a, b in ranges)

    yield event("locate", "started", tool_name="screenshot.locate")
    params = {"start": start, "end": end}
    if exclude:
        params["exclude"] = exclude
    yield event("locate", "input", input={"kind": "params", "params": params})
    with TemporaryDirectory() as folder:
        query = await asyncio.to_thread(prepare_query, path, options.region, Path(folder))
        if not query:
            yield {"type": "run.error", "code": "bad_region", "message": "区域太小、太单一或截图不可读，请重新框选。"}
            return
        samples = [(s.time, job.frame_path(s.index), s.index) for s in job.slots
                   if s.status == "ok" and included(s.time)]
        for t in sorted(set(options.previous)):
            if start < t and included(t) and round(t, 2) == t:
                samples.append((t, job.root / "extra" / extra_name(t), None))
        hints = []
        initial, checked = await asyncio.to_thread(rank, job, query, samples, hints, temporal=bool(order))
        yield event("locate", "output", exit_code=0, data=payload(initial, checked, start, end, exclude))
        yield event("locate", "completed", result_count=len(initial))
        focus = options.focus if options.focus is not None else initial[0]["time"] if initial else None
        strong = [hit["time"] for hit in initial if hit["score"] >= STRONG_MATCH]
        directional = bool(strong) and order in ("first", "last") and options.focus is None and not exclude
        if directional:
            focus = (min if order == "first" else max)(strong)
        if focus is None and hints:
            focus = max(hints)[1]
        lo, hi = start, end
        if directional and order == "last":
            lo = focus
        elif directional and order == "first":
            hi = focus
        plan = sampling_plan(lo, hi, checked, focus, exclude) if hi > lo else []
        probe = edge_probe(order, start, end, checked, strong) if directional else None
        if probe is not None:
            # Retain nearby and distant probes, reserving half of the existing
            # budget to adjust the bracket after seeing each new comparison.
            plan = list(dict.fromkeys([probe, *plan]))[:MAX_EXTRA // 2]
        outcome, added, extra, elapsed = "complete", [], [], 0
        if plan:
            strategy = "neighbors" if focus is not None else "gaps"
            yield event("review", "started", tool_name="screenshot.review")
            yield event("review", "input", input={"kind": "params", "params": {"strategy": strategy}})
            then = time.monotonic()
            attempted = []
            try:
                async with asyncio.timeout(REVIEW_SECONDS):
                    pending = plan.copy()
                    while pending:
                        more = []
                        await collect(job, pending, more, attempted, timed=bool(order))
                        hits, read = await asyncio.to_thread(rank, job, query, more, temporal=bool(order))
                        extra.extend(hits)
                        added.extend(read)
                        if probe is None or not read or len(plan) >= MAX_EXTRA:
                            break
                        strong.extend(hit["time"] for hit in hits if hit["score"] >= STRONG_MATCH)
                        probe = edge_probe(order, start, end, [*checked, *added], strong)
                        if probe is None or probe in plan:
                            break
                        plan.append(probe)
                        pending = [probe]
                    if len(added) < len(plan):
                        outcome = "partial" if added else "unavailable"
            except TimeoutError:
                outcome = "timeout"
            elapsed = round((time.monotonic() - then) * 1000)
            added = [t for t in plan if t in added]
            if order:
                # Extra JPEG names identify seeks; a low frame rate can map
                # several seeks to the same frame, even beyond the selection.
                actual = {t: job.extra_times.get(extra_name(t), t) for t in added}
                if any(not included(t) for t in actual.values()) and outcome == "complete":
                    outcome = "partial"
                extra = list({actual[h["time"]]: {**h, "time": actual[h["time"]]} for h in extra
                              if included(actual[h["time"]])}.values())
                added = list(dict.fromkeys(t for t in actual.values() if included(t) and t not in checked))
            checked += added
            yield event("review", "output", exit_code=0,
                        data=payload(extra, checked, start, end, exclude, strategy=strategy, sampled=added,
                                     outcome=outcome, attempted=len(attempted), elapsed_ms=elapsed))
            yield event("review", "completed", result_count=len(extra))
        found = sorted(initial + extra, key=lambda hit: -hit["score"])
        if found:
            summary = "有相似画面，请回看目标区域核对。仅凭外观无法确认是同一物件。"
        elif checked:
            summary = "已检查的画面里没有明显匹配。采样之间仍可能有遗漏，可以框选目标重查。"
        else:
            summary = "没有读到可比对的画面，请检查原片是否可用。"
        yield {"type": "assistant.message.delta", "delta": summary}
        yield {"type": "run.completed", "steps": 1 + int(bool(plan)),
               "elapsed_ms": round((time.monotonic() - started) * 1000),
               "usage": {"prompt": 0, "completion": 0, "complete": True}, "model_free": True}
