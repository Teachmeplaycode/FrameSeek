"""Sample frames from a resolved link, one independent seek per frame.

Partial results are a normal outcome: every slot ends either `ok` or `missing` (with a reason),
and the job reports coverage plus the missing time ranges instead of failing as a whole.
"""
from __future__ import annotations

import asyncio
import bisect
import math
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from modules.runtime import concurrency
from modules.tutorials.context_terms import ContextTerms
from ..video_source import ResolveError, ResolvedVideo, Resolver, Stream
from .grabber import GrabResult, grab_batch, grab_frame

LOCAL_BATCH = 16  # local-file frames extracted per single ffmpeg process

Grab = Callable[[Stream, float, Path], Awaitable[GrabResult]]

# Platforms round durations up (B 站: 21 s for a 20.33 s stream), so the last sample can land
# past the end of the stream. Near the end, a decode error steps back and tries again.
TAIL_WINDOW = 2.0
TAIL_STEP = 1.0
TAIL_RETRIES = 2

REASONS = {
    "trial": "试看限制，无法读取",
    "unreachable": "播放地址均无法读取",
    "timeout": "读取超时",
    "error": "解码失败",
    "interrupted": "抓取被中断（后端重启）",
}


def frame_count(duration: float) -> int:
    """Same density as the in-browser sampler: one frame per ~2 s, 48–64 frames."""
    return min(64, max(48, round(duration / 2))) if duration > 0 else 48


MAX_FRAMES = 128   # keyframes a video may have once shots are filled in (the uniform pass stays 48–64)
MIN_SHOT = 1.5     # seconds; a shorter "shot" is a flash or a fast cut and gets no frame of its own


def shot_fill(cuts: list[float], duration: float, times: list[float], cap: int = MAX_FRAMES,
              min_shot: float = MIN_SHOT) -> list[float]:
    """Moments to add so that every shot has a keyframe: the middle of each shot (between two shot
    changes) that no existing frame falls in. With more such shots than room under `cap`, the longest
    ones get frames first. Returned in time order."""
    if duration <= 0:
        return []
    bounds = [0.0, *sorted(c for c in cuts if 0 < c < duration), duration]
    taken = sorted(times)
    empty = []
    for a, b in zip(bounds, bounds[1:]):
        if b - a < min_shot:
            continue
        lo = bisect.bisect_left(taken, a)
        if lo < len(taken) and taken[lo] < b:
            continue  # this shot already has a frame
        empty.append((b - a, round((a + b) / 2, 3)))
    room = max(0, cap - len(times))
    return sorted(t for _, t in sorted(empty, reverse=True)[:room])


def coarse_first(n: int, first: int = 16) -> list[int]:
    """Order slot indices so the first `first` done are spread evenly, then halve the gaps."""
    step = 1 << max(0, math.floor(math.log2(max(1, n / first))))
    order, seen = [], set()
    while step >= 1:
        for i in range(0, n, step):
            if i not in seen:
                seen.add(i)
                order.append(i)
        step //= 2
    return order


def sequential_first(slots: list["Slot"]) -> list[int]:
    """Strict chronological slot order (00:00 → end) so incremental ReAct playback can consume from t=0 immediately."""
    return [s.index for s in sorted(slots, key=lambda s: (s.time, s.index))]


def use_sequential_sampling(explicit: bool | None = None) -> bool:
    if explicit is not None:
        return explicit
    from modules.config.settings import settings, video_agent_mode

    env = settings()
    order_pref = env.get("FRAME_SAMPLING_ORDER", "").strip().lower()
    if order_pref in ("sequential", "time", "asc", "chronological"):
        return True
    if order_pref in ("coarse", "coarse_first", "binary"):
        return False
    return video_agent_mode(env) in ("sequential", "two_stage")


@dataclass
class Slot:
    index: int
    time: float
    status: str = "pending"  # pending | ok | missing
    reason: str = ""
    attempts: int = 0


class FrameJob:
    def __init__(self, job_id: str, video: ResolvedVideo, resolver: Resolver, root: Path, *,
                 count: int | None = None, concurrency: int = 4, grab: Grab = grab_frame,
                 max_refreshes: int = 2) -> None:
        self.id = job_id
        self.video = video
        self.resolver = resolver
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.grab = grab
        self.concurrency = concurrency
        n = count or frame_count(video.duration)
        self.slots = [Slot(i, round((i + 0.5) / n * video.duration, 3)) for i in range(n)]
        self.events: list[dict] = []
        self._waiters: set[asyncio.Event] = set()
        self._refresh_lock = asyncio.Lock()
        self.detail_lock = asyncio.Lock()  # serialize on-demand full-size frame cache writes
        self.extra_times: dict[str, float] = {}  # local supplemental JPEG -> observed presentation time
        self._refreshes = 0
        self._max_refreshes = max_refreshes
        self._fallback_added = False
        self._generation = 0  # bumps whenever the address list changes
        self._refused: set[str] = set()  # addresses the CDN refused; skipped by every slot
        self.running = False
        self.filling = False  # keyframes for shots the uniform pass missed are still to come
        self.restored = False  # rebuilt from a saved session: no stream addresses yet
        self.material_revision = 0  # local database generation for transcript, captions and terminology
        self.audience: dict = {}  # comments and danmaku read for this video, kept while the job is in memory
        self.transcript = None  # modules.transcript.Transcript, attached by the app
        self.screentext = None  # modules.screentext.ScreenText, attached by the app
        self.context_terms = ContextTerms()  # filled by each stage: import metadata, screen text, transcript, steps (#168)
        self.created = time.time()

    # ---- events -------------------------------------------------------------------------
    def emit(self, event: dict) -> None:
        event = {"seq": len(self.events), **event}
        self.events.append(event)
        for waiter in list(self._waiters):
            waiter.set()
        notify = getattr(self, "on_material_change", None)
        if notify and event["type"] in {"transcript", "screentext", "frame", "missing", "slots", "done", "status"}:
            notify(self)

    async def wait_events(self, since: int, timeout: float = 15) -> list[dict]:
        """Events from `since`; waits briefly when there are none yet (empty list = keep-alive)."""
        if since < len(self.events):
            return self.events[since:]
        waiter = asyncio.Event()
        self._waiters.add(waiter)
        try:
            await asyncio.wait_for(waiter.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        finally:
            self._waiters.discard(waiter)
        return self.events[since:]

    # ---- state --------------------------------------------------------------------------
    def frame_path(self, index: int) -> Path:
        return self.root / f"{index:03d}.jpg"

    def add_slots(self, times: list[float]) -> list[int]:
        """New pending slots at these moments (indexes continue after the existing ones, so frames
        already taken keep their index); announced with a `slots` event."""
        start = len(self.slots)
        self.slots += [Slot(start + k, round(t, 3)) for k, t in enumerate(times)]
        added = self.slots[start:]
        if added:
            self.emit({"type": "slots", "slots": [{"index": s.index, "time": s.time, "status": s.status, "reason": s.reason}
                                                  for s in added]})
        return [s.index for s in added]

    def in_time_order(self) -> list[Slot]:
        return sorted(self.slots, key=lambda s: s.time)

    def coverage(self) -> dict:
        ok = [s for s in self.slots if s.status == "ok"]
        missing = [s for s in self.slots if s.status == "missing"]
        ordered = self.in_time_order()
        ranges: list[list[float]] = []
        for k, s in enumerate(ordered):
            if s.status != "missing":
                continue
            # the stretch this frame stands for: halfway to its neighbours in time
            start = (ordered[k - 1].time + s.time) / 2 if k else 0.0
            end = (s.time + ordered[k + 1].time) / 2 if k + 1 < len(ordered) else self.video.duration
            if ranges and abs(ranges[-1][1] - start) < 1e-6:
                ranges[-1][1] = end
            else:
                ranges.append([round(start, 2), round(end, 2)])
        reasons: dict[str, int] = {}
        for s in missing:
            reasons[s.reason] = reasons.get(s.reason, 0) + 1
        return {"ok": len(ok), "missing": len(missing), "total": len(self.slots),
                "pending": len(self.slots) - len(ok) - len(missing),
                "missing_ranges": ranges, "reasons": reasons}

    def snapshot(self) -> dict:
        return {
            "job_id": self.id,
            "video": self.video.public(),
            "running": self.running,
            "slots": [{"index": s.index, "time": s.time, "status": s.status, "reason": s.reason} for s in self.slots],
            "coverage": self.coverage(),
            "seq": len(self.events),
        }

    # ---- sampling -----------------------------------------------------------------------
    async def run(self, indexes: list[int] | None = None, *, sequential: bool | None = None) -> None:
        targets = set(indexes) if indexes is not None else {s.index for s in self.slots}
        if sequential is None and (self.video.extra.get("sampling") or {}).get("swarm"):
            sequential = False
        sequential = use_sequential_sampling(sequential)
        base_order = sequential_first(self.slots) if sequential else coarse_first(len(self.slots))
        order = [i for i in base_order if i in targets]
        self.running = True
        self.emit({"type": "started", "indexes": order, "order": "sequential" if sequential else "coarse_first"})
        sem = asyncio.Semaphore(self.concurrency)

        async def one(i: int) -> None:
            async with sem, concurrency.frame_slot():
                await self._sample(self.slots[i])

        try:
            stream = next((s for s in self.video.streams if s.url not in self._refused and not s.expired()), None)
            # Explicit mapping is equivalent to the normal FFmpeg stream selection for single-track video.
            local_batch = (self.grab is grab_frame and self.video.extra.get("local_video_tracks") == 1
                           and stream is not None and "://" not in stream.url and len(order) > self.concurrency)
            if not local_batch:
                await asyncio.gather(*(one(i) for i in order))
                return

            # Release the first viewing evidence using the normal concurrent seeks, before a whole batch finishes.
            await asyncio.gather(*(one(i) for i in order[:self.concurrency]))
            playable = self.video.playable_duration
            for start in range(self.concurrency, len(order), LOCAL_BATCH):
                chunk = order[start:start + LOCAL_BATCH]
                if stream.url in self._refused or not self.video.streams or self.video.streams[0] != stream:
                    await asyncio.gather(*(one(i) for i in order[start:]))
                    break
                batch_slots: list[Slot] = []
                for i in chunk:
                    slot = self.slots[i]
                    if playable is not None and slot.time > playable - 0.5:
                        self._finish(slot, "missing", "trial")
                    else:
                        batch_slots.append(slot)
                items = [(slot.time, self.frame_path(slot.index)) for slot in batch_slots]
                got = await grab_batch(stream, items)
                fallback: list[int] = []
                for slot, (_, path) in zip(batch_slots, items):
                    slot.attempts += 1
                    if got.get(path):
                        self._finish(slot, "ok")
                    else:
                        fallback.append(slot.index)
                if fallback:
                    await asyncio.gather(*(one(i) for i in fallback))
        finally:
            self.running = False
            self.emit({"type": "done", "coverage": self.coverage()})

    async def retry_missing(self) -> list[int]:
        indexes = [s.index for s in self.slots if s.status == "missing" and s.reason != "trial"]
        for i in indexes:
            self.slots[i].status, self.slots[i].reason = "pending", ""
        self._refreshes = 0
        return indexes

    async def _sample(self, slot: Slot) -> None:
        playable = self.video.playable_duration
        if playable is not None and slot.time > playable - 0.5:
            return self._finish(slot, "missing", "trial")
        last_kind = "error"
        tried: set[str] = set()
        generation = self._generation
        backoffs = 0
        while True:
            if generation != self._generation:
                # Another slot already refreshed the addresses; try the new ones first.
                generation, tried = self._generation, set()
            candidates = [s for s in self.video.streams
                          if s.url not in tried and s.url not in self._refused and not s.expired()]
            if not candidates:
                if any(s.url in self._refused for s in self.video.streams):
                    last_kind = "forbidden"  # skipped addresses other slots saw refused
                # A decode error at one timestamp is not an address problem.
                if last_kind in ("forbidden", "timeout") and await self._recover(generation):
                    generation, tried = self._generation, set()
                    continue
                return self._finish(slot, "missing", "unreachable" if last_kind == "forbidden" else last_kind)
            stream = candidates[0]
            tried.add(stream.url)
            slot.attempts += 1
            result = await self.grab(stream, slot.time, self.frame_path(slot.index))
            if result.ok:
                return self._finish(slot, "ok")
            if result.kind == "forbidden":
                self._refused.add(stream.url)
            elif (result.kind == "error" and backoffs < TAIL_RETRIES
                  and slot.time > self.video.duration - TAIL_WINDOW and slot.time > TAIL_STEP):
                # Past the real end of the stream: read a little earlier, same address.
                backoffs += 1
                slot.time = round(slot.time - TAIL_STEP, 3)
                tried.discard(stream.url)
                continue
            last_kind = result.kind

    async def refresh_streams(self, seen_generation: int | None = None, *, allow_fallback: bool = False) -> bool:
        """Serialize stream refreshes across frames, cuts, transcript and screentext pipelines."""
        target_gen = self._generation if seen_generation is None else seen_generation
        async with self._refresh_lock:
            if self._generation != target_gen:
                return True  # refreshed by another pipeline while waiting for the lock
            if self._refreshes < self._max_refreshes:
                self._refreshes += 1
                try:
                    from .sampling import preserve
                    self.video = preserve(self.video, await self.resolver.refresh(self.video))
                    self._fallback_added = False
                    self._refused.clear()
                    self._generation += 1
                    self.emit({"type": "status", "message": "播放地址已重新获取"})
                    return True
                except ResolveError as exc:
                    self.emit({"type": "status", "message": f"重新获取地址失败：{exc.message}"})
                    if not allow_fallback:
                        raise
            if allow_fallback and not self._fallback_added:
                self._fallback_added = True
                extra = await self.resolver.fallback_streams(self.video)
                if extra:
                    self.video.streams = self.video.streams + extra
                    self._generation += 1
                    self.emit({"type": "status", "message": "已切换到备用播放地址"})
                    return True
            return False

    async def _recover(self, seen_generation: int) -> bool:
        """All known addresses failed: re-acquire them, then fall back to permissive ones."""
        return await self.refresh_streams(seen_generation, allow_fallback=True)

    def _finish(self, slot: Slot, status: str, reason: str = "") -> None:
        slot.status, slot.reason = status, reason
        if status == "ok":
            self.emit({"type": "frame", "index": slot.index, "time": slot.time})
        else:
            self.emit({"type": "missing", "index": slot.index, "time": slot.time,
                       "reason": reason, "message": REASONS.get(reason, reason)})
