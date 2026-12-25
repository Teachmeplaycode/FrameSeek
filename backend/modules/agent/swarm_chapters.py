"""Chapter scheduling and raw material receipts for a single swarm answer (#317).

A chapter can be requested, read, or independently verified. These are different
facts. Only the material sent to a successful worker enters the coverage ranges.
"""
from __future__ import annotations

import asyncio
from collections import Counter
from collections.abc import Awaitable, Callable, Sequence
from copy import copy
from dataclasses import dataclass
import math
import re
from uuid import uuid4

from modules.accounts import visitors
from modules.frames import FrameJob
from modules.llm import LLMError
from modules.llm.client import ANSWER_TIMEOUT, FIRST_TOKEN_TIMEOUT
from .claim_verifier import Material, NEGATIVE, NOISE, _negated, _norm, _resolve_job_frame_path, _rows
from .state import clock


@dataclass(frozen=True)
class ShardSpec:
    index: int
    total: int
    start_sec: float
    end_sec: float
    core_start: float
    core_end: float
    title: str = ""
    chapter_id: str = ""
    index_version: str = ""


def indexed_plan(chapters: list[dict], duration: float) -> list[ShardSpec]:
    """An incomplete/legacy index is still usable for the fixed-window fallback."""
    from modules.chapters.split import MAX_CHAPTERS
    if not 2 <= len(chapters) <= MAX_CHAPTERS:
        return []
    tasks = []
    ids = set()
    for i, c in enumerate(chapters, 1):
        try:
            key, version = c["id"], c["index_version"]
            a, b = float(c["start"]), float(c["end"])
        except (KeyError, ValueError, TypeError, OverflowError):
            return []
        if (not isinstance(key, str) or not key or key in ids or not isinstance(version, str) or not version
                or not 0 <= a < b <= duration + .01 or abs(a - (tasks[-1].core_end if tasks else 0)) > .01):
            return []
        ids.add(key)
        a = tasks[-1].core_end if tasks else 0.
        if i == len(chapters):
            if abs(b - duration) > .01:
                return []
            b = duration
        tasks.append(ShardSpec(i, len(chapters), a, b, a, b, str(c.get("title") or "")[:80], key, version))
    return tasks


async def drive_chapters(
    tasks: list[ShardSpec], limit: int,
    priority: Callable[[Sequence[ShardSpec]], dict[int, float]],
    worker: Callable[[ShardSpec, int], Awaitable[str]],
    finish: Callable[[ShardSpec, str, LLMError | None], None],
    wait_for_change: Callable[[], Awaitable] | None = None,
    *, worker_timeout: float = FIRST_TOKEN_TIMEOUT, stage_timeout: float = ANSWER_TIMEOUT,
) -> None:
    """Offer ready chapters as slots free up. Give every ready chapter one turn before retries."""
    todo = list(tasks)
    running: dict[asyncio.Task, ShardSpec] = {}
    attempts = Counter()
    settled = asyncio.Queue()
    watcher = None
    loop = asyncio.get_running_loop()
    deadline = loop.time() + stage_timeout

    async def bounded(shard, attempt):
        if loop.time() >= deadline:
            raise LLMError("timeout", "蜂群预览已超时，未处理此章", False)
        try:
            async with asyncio.timeout_at(min(deadline, loop.time() + worker_timeout)):
                return await worker(shard, attempt)
        except TimeoutError:
            raise LLMError("timeout", "本章预览超时，已保留其他章节结果", False) from None

    try:
        while todo or running:
            scores = priority(todo) if todo else {}
            ready = sorted((s for s in todo if s.index in scores),
                           key=lambda s: (attempts[s.index], -scores[s.index], s.index))
            for s in ready[:max(1, limit) - len(running)]:
                todo.remove(s)
                attempts[s.index] += 1
                task = asyncio.create_task(bounded(s, attempts[s.index]))
                running[task] = s
                task.add_done_callback(settled.put_nowait)
            if not running:
                # The first-material wait already ran. Never stall the answer on empty windows.
                for s in todo:
                    finish(s, "pending", None)
                break
            # A late ASR publication can use a free worker before a slow chapter returns.
            if todo and len(running) < limit and wait_for_change and watcher is None:
                watcher = asyncio.create_task(wait_for_change())
                watcher.add_done_callback(settled.put_nowait)
            task = await settled.get()
            if task is watcher:
                watcher.result()
                watcher = None
                continue
            s = running.pop(task)
            try:
                status = task.result()
            except (LLMError, OSError) as exc:
                err = exc if isinstance(exc, LLMError) else LLMError("material", "章节材料暂时不可读", True)
                if err.retryable and err.code != "timeout" and attempts[s.index] < 2:
                    todo.append(s)
                else:
                    finish(s, "failed", err)
            else:
                finish(s, status, None)
    finally:
        outstanding = [*running] + ([watcher] if watcher else [])
        for task in outstanding:
            task.cancel()
        if outstanding:
            await asyncio.gather(*outstanding, return_exceptions=True)


def ranges(rows) -> list[list[float]]:
    """Union measured intervals without extrapolating from frames or bridging gaps."""
    spans = []
    for a, b in sorted((m.start, m.end) for m in rows):
        if spans and a <= spans[-1][1]:
            spans[-1][1] = max(b, spans[-1][1])
        else:
            spans.append([a, b])
    return spans


def _label(m: Material) -> str:
    return {"raw_frame": "画面", "screentext": "画面文字", "manual_subtitle": "人工字幕"}.get(m.kind, "原声")


def text_line(m: Material) -> str:
    return f"[{_label(m)} {clock(m.start)}] {m.text}"


class ChapterSources:
    """Run-local index. No model-created notes or global worker caches are accepted."""

    def __init__(self, job: FrameJob, tasks: list[ShardSpec], terms: list[str]) -> None:
        self.job = job
        self.owner = visitors.owner()
        self.media_id = job.id
        self.task_id = uuid4().hex
        self.tasks = tasks
        self.terms = terms
        self.statuses: dict[int, str] = {}
        self.receipts: dict[str, tuple[ShardSpec, Material]] = {}
        self.refs = {s.index: [] for s in tasks}
        self._rows_key = None
        self._issued = set()
        self._local: dict[int, list[Material]] = {}
        self._scores = {}
        self._slots = {}
        self.refresh()

    def _guard(self, shard: ShardSpec | None = None):
        if self.owner != visitors.owner() or self.media_id != self.job.id or not visitors.may_see(self.owner):
            raise PermissionError("蜂群任务与当前用户或素材不匹配")
        # A concurrent answer may have an identical chapter plan on the same video.
        if shard is not None and not any(shard is s for s in self.tasks):
            raise PermissionError("章节不属于本次蜂群任务")

    @staticmethod
    def _identity(m: Material):
        return m.kind, m.start, m.end, m.text

    def _frame_available(self, m: Material) -> bool:
        regular = re.fullmatch(r"(?:/api/link-jobs/)?([^/]+)/frames/(\d+)\.jpg", m.ref)
        if regular:
            slot = self._slots.get(int(regular[2]))
            return bool(regular[1] == self.media_id and slot and abs(slot.time - m.start) <= .01)
        return _resolve_job_frame_path(self.job, m.ref) is not None

    def _rebind(self, rows):
        # #315 references contain the ordinal in the current transcript. Inserting
        # an earlier ASR block shifts ordinals even for otherwise unchanged text.
        self._by_content = {self._identity(m): m for m in reversed(rows)}
        rebound = {}
        for idx, refs in self.refs.items():
            current = []
            for ref in refs:
                task, m = self.receipts[ref]
                if m.kind != "raw_frame" and ref.startswith(self.media_id + "/"):
                    m = self._by_content.get(self._identity(m))
                    if not m:
                        continue
                elif not self._frame_available(m):
                    continue
                current.append(m.ref)
                rebound[m.ref] = (task, m)
            self.refs[idx] = current
            if not current and self.statuses.get(idx) == "succeeded":
                self.statuses[idx] = "pending"
        self.receipts = rebound

    def _read_slots(self, job):
        root = job.root.resolve()
        self._slots = {}
        for slot in job.in_time_order():
            if slot.status != "ok":
                continue
            path = job.frame_path(slot.index)
            if path.is_file() and path.resolve().is_relative_to(root):
                self._slots[slot.index] = slot

    def refresh(self):
        self._guard()
        self._read_slots(self.job)
        # #313 swaps or extends the segment list as the producer commits ranges.
        key = []
        for ch in (self.job.transcript, self.job.screentext):
            rows = getattr(ch, "segments", ()) or ()
            key.append((id(rows), len(rows), id(rows[-1]) if rows else None, getattr(ch, "status", None)))
        if key != self._rows_key:
            self._rows_key = key
            rows = sorted(_rows(self.job), key=lambda m: m.start)
            self._rebind(rows)
            for s in self.tasks:
                # #316 assigns a sentence by its start, rounded to centiseconds.
                # The raw timestamp in the receipt still belongs to the producer.
                local = [m for m in rows if s.core_start <= (round(m.start, 2) if s.chapter_id else m.start) < s.core_end
                         and m.text.strip()
                         and m.end <= self.job.video.duration + .01]
                self._local[s.index] = local
                blob = " ".join(m.text for m in local).lower()
                self._scores[s.index] = sum((2 if t in s.title.lower() else 0) + int(t in blob)
                                            for t in self.terms)

    def publication(self, readings: Sequence[Material]):
        """Give #315 and the board one view of the source after the model wait.

        Freeze only the rows and slots the verifier reads. A new ASR block can
        renumber old lines, but it must never count as a line a worker read.
        """
        self._guard()
        job = copy(self.job)
        job.slots = [copy(s) for s in job.slots]
        for key in ("transcript", "screentext"):
            channel = copy(getattr(job, key))
            if channel is not None:
                channel.segments = [copy(s) for s in channel.segments]
                setattr(job, key, channel)
        self._read_slots(job)
        self._rebind(list(_rows(job)))
        # Calibration receipts are tied to a tool call. Frame and OCR readings
        # backed by an image must still resolve to that frame in this job.
        current = [m for m in readings if m.kind == "heatmap" or m.ref.startswith("tool_")
                   or self._frame_available(m)]
        return job, self.snapshot(), current

    def priority(self, todo) -> dict[int, float]:
        self.refresh()
        return {s.index: self._scores[s.index] for s in todo if self._local[s.index] or self.slots(s)}

    def slots(self, s: ShardSpec):
        self._guard(s)
        return [slot for slot in self._slots.values() if s.core_start <= slot.time < s.core_end]

    def excerpt(self, s: ShardSpec, max_chars: int = 2000) -> list[Material]:
        """Keep query hits, and use the remaining budget across the whole chapter."""
        from .run import spread

        self._guard(s)
        local = list({self._identity(m): m for m in self._local[s.index]}.values())
        size = sum(len(text_line(m)) + 1 for m in local)
        if size <= max_chars:
            self._issued.update(local)
            return local
        hits = [m for m in local if any(t in m.text.lower() for t in self.terms)]
        n = max(1, int(len(local) * max_chars / size))
        picked = []
        for m in dict.fromkeys([*spread(hits, max(1, n // 2)), *spread(local, n), *local]):
            cost = len(text_line(m)) + 1
            if cost <= max_chars:
                picked.append(m)
                max_chars -= cost
            if max_chars < 12:
                break
        self._issued.update(picked)
        return sorted(picked, key=lambda m: m.start)

    def frame(self, slot) -> Material:
        return Material("raw_frame", slot.time, slot.time, "", f"{self.media_id}/frames/{slot.index}.jpg")

    def commit(self, s: ShardSpec, rows: list[Material]) -> None:
        """Record only actual, in-scope raw references, once per original."""
        self._guard(s)
        allowed = set(self._local[s.index]) | {self.frame(slot) for slot in self.slots(s)}
        for m in rows:
            if m in self._issued:
                m = self._by_content.get(self._identity(m))
            if m not in allowed:
                continue
            if m.ref not in self.refs[s.index]:
                self.refs[s.index].append(m.ref)
            self.receipts.setdefault(m.ref, (s, m))

    def inspections(self, shard: ShardSpec, rows: list[Material]) -> list[Material]:
        """A query time or heatmap is not a frame. Keep the successful tool's actual time."""
        self._guard(shard)
        eligible = []
        for m in dict.fromkeys(rows):
            if not shard.start_sec <= m.start <= m.end <= shard.end_sec:
                continue
            if m.kind == "heatmap" or m.ref.startswith(f"tool_s{shard.index}_"):
                # Calibration data has a tool receipt only. The verifier restricts its use.
                eligible.append(m)
                continue
            if m.kind not in ("raw_frame", "screentext"):
                continue
            regular = re.fullmatch(r"/api/link-jobs/([^/]+)/frames/(\d+)\.jpg", m.ref)
            if regular:
                slot = self._slots.get(int(regular[2]))
                if regular[1] != self.media_id or not slot or abs(slot.time - m.start) > .01:
                    continue
                receipt = self.frame(slot)
            elif _resolve_job_frame_path(self.job, m.ref):
                receipt = m
            else:
                continue
            eligible.append(m)
            if receipt.ref not in self.refs[shard.index]:
                self.refs[shard.index].append(receipt.ref)
            self.receipts.setdefault(receipt.ref, (shard, receipt))
        return eligible

    def progress(self) -> dict:
        self._guard()
        counts = Counter(self.statuses.values())
        return {
            "task_progress": {
                "completed_shards": len(self.statuses) - counts["skipped"],
                "active_shards": len(self.tasks) - counts["skipped"],
                "total_shards": len(self.tasks),
                "skipped_shards": counts["skipped"],
                "succeeded_chapters": counts["succeeded"],
                "pending_chapters": counts["pending"],
                "failed_chapters": counts["failed"],
            },
            "coverage_ranges": ranges(m for _, m in self.receipts.values()),
        }

    def _links(self) -> list[dict]:
        """Candidates for synthesis. Never resolve a pronoun or a conflict by worker vote."""
        links = []
        earlier = []
        for s in self.tasks:
            rows = [self.receipts[r][1] for r in self.refs[s.index]]
            if not rows:
                continue
            rows.sort(key=lambda m: m.start)
            texts = [m for m in rows if m.text]
            # Index all supplied lines, so a late explicit retraction is not lost to the prompt preview limit.
            by_topic = {}
            for m in texts:
                norm = NOISE.sub("", _norm(m.text))
                topic = NEGATIVE.sub("", norm)
                if len(topic) >= 4:
                    by_topic.setdefault((topic, bool(NEGATIVE.search(norm))), m)
            if earlier:
                previous, _ = earlier[-1]
                links.append({"kind": "sequence", "refs": [previous[-1].ref, rows[0].ref]})
                previous_text = next((m for m in reversed(previous) if m.text), None)
                pronoun = next((m for m in texts if re.search(r"^(?:他|她|它|该|上述|前者|后者|这个|那个)", m.text)), None)
                if pronoun and previous_text:
                    links.append({"kind": "reference", "refs": [previous_text.ref, pronoun.ref]})
                for before, index in earlier:
                    conflict = next(((index[topic, not denial], b) for (topic, denial), b in by_topic.items()
                                     if (topic, not denial) in index), None)
                    if not conflict:
                        # Partial quotes and denial cues get a bounded comparison on the opening lines.
                        conflict = next(((a, b) for a in [m for m in before if m.text][:4] for b in texts[:4]
                                         if _negated(a.text, b.text) or _negated(b.text, a.text)), None)
                    if conflict:
                        links.append({"kind": "conflict", "refs": [m.ref for m in conflict]})
            earlier.append((rows, by_topic))
        return links

    def snapshot(self) -> dict:
        self._guard()
        return {
            "task_id": self.task_id, "media_id": self.media_id, **self.progress(),
            "chapters": [{
                "chapter_id": s.chapter_id or f"window-{s.index}", "index_version": s.index_version or "fixed-v1",
                "start_sec": s.core_start, "end_sec": s.core_end,
                "status": self.statuses.get(s.index, "waiting"), "refs": list(self.refs[s.index]),
            } for s in self.tasks],
            "materials": [{
                "chapter_id": s.chapter_id or f"window-{s.index}", "index_version": s.index_version or "fixed-v1",
                "kind": m.kind, "start_sec": m.start, "end_sec": m.end, "ref": m.ref,
            } for s, m in sorted(self.receipts.values(), key=lambda item: item[1].start)],
            "links": self._links(),
        }

    def timeline(self, snapshot: dict) -> str:
        self._guard()
        if snapshot.get("media_id") != self.media_id or snapshot.get("task_id") != self.task_id:
            raise PermissionError("线索看板不属于本次蜂群任务")
        lines = ["【跨章线索，须逐段核对】指代只是候选，矛盾须保留双方原话并分别引用。"]
        for chapter in snapshot["chapters"]:
            a, b = clock(chapter["start_sec"]), clock(chapter["end_sec"])
            status = chapter["status"]
            if status != "succeeded":
                reason = {"failed": "预览失败", "skipped": "预筛跳过"}.get(status, "待补材料")
                lines.append(f"{a}–{b} {reason}，结论留空。")
            else:
                rows = [self.receipts[r][1] for r in chapter["refs"]]
                lines.append(f"{a}–{b} " + " ".join(text_line(m)[:120] for m in rows[:2]))
        for link in snapshot["links"]:
            if link["kind"] == "sequence":
                continue
            kind = "说法矛盾" if link["kind"] == "conflict" else "前后指代"
            lines.append(kind + "候选：" + " → ".join(text_line(self.receipts[r][1])[:120] for r in link["refs"]))
        return "\n".join(lines)


class InspectionPool:
    """Share identical successful visual reads between workers within this request only."""

    def __init__(self, sources: ChapterSources):
        self.sources = sources
        self._reads = {}
        self._locks = {}
        self._heavy = asyncio.Semaphore(2)
        self._attempts = Counter()
        self.reused = 0
        self.blocked = 0

    def _valid(self, shard, result):
        """Check the actual returned timestamps and paths, including nearby-frame fallbacks."""
        from .tools import parse_time

        data = result.data
        times = [data[k] for k in ("start", "end", "timestamp") if k in data]
        times.extend(data.get("secs") or data.get("times") or [])
        for value in times:
            t = parse_time(value)
            if t is None or not shard.start_sec - .01 <= t <= shard.end_sec + .01:
                return False
        job = self.sources.job
        root = job.root.resolve()
        urls = data.get("frames") or data.get("images") or []
        stamps = data.get("secs") or data.get("times") or [data.get("timestamp")]
        for i, ref in enumerate(urls):
            if not isinstance(ref, str) or not ref.startswith(f"/api/link-jobs/{job.id}/"):
                return False
            if regular := re.fullmatch(r"/api/link-jobs/[^/]+/frames/(\d+)\.jpg", ref):
                slot = self.sources._slots.get(int(regular[1]))
                t = parse_time(stamps[i]) if i < len(stamps) else None
                if not slot or t is None or abs(slot.time - t) > .01:
                    return False
                path = job.frame_path(slot.index)
            elif ref in (data.get("images") or []):
                # Motion diagrams never enter the raw-frame coverage.
                continue
            else:
                path = _resolve_job_frame_path(job, ref)
            if not path or not path.is_file():
                return False
            if result.images and (i >= len(result.images) or result.images[i][1].resolve() != path.resolve()):
                return False
        return all(path.is_file() and path.resolve().is_relative_to(root) for _, path in result.images)

    async def read(self, shard: ShardSpec, tools, name: str, args: dict):
        from .tools import ToolResult, parse_time

        self.sources._guard(shard)
        if getattr(tools, "job", self.sources.job) is not self.sources.job:
            raise PermissionError("取证工具与本次蜂群素材不匹配")
        if name == "save_evidence":  # worker-local annotation, never a primary reading
            return await tools.run(name, args), False
        a = parse_time(args.get("timestamp") if name in ("pause_at", "crop_and_zoom") else args.get("start_sec"))
        b = parse_time(args.get("end_sec", a))
        if (a is None or b is None or not math.isfinite(a) or not math.isfinite(b)
                or not shard.start_sec <= min(a, b) <= max(a, b) <= shard.end_sec):
            self.blocked += 1
            return ToolResult("请在当前章节的起止时间内取证。", "取证越界", error=True), False
        key = (name, a, b, bool(args.get("run_ocr")), str(args.get("bbox")), str(args.get("fps")), str(args.get("mode", "auto")))
        async with self._locks.setdefault(key, asyncio.Lock()):
            if key in self._reads and self._valid(shard, self._reads[key]):
                self.reused += 1
                return self._reads[key], True
            async with self._heavy:
                if self._attempts[shard.index] >= 3:
                    self.blocked += 1
                    return ToolResult("本章已用完三次精细取证预算，请根据现有材料收尾。", "取证已达上限", error=True), False
                self._attempts[shard.index] += 1
                # ActiveVideoTools buffers visuals before it returns. A rejected
                # nearby fallback must not reappear via a later save_evidence.
                state = getattr(tools, "state", None)
                if state:
                    before = (state.recent_visuals[:], state.recent_calibrations[:], state.memory_chain[:])
                result = await tools.run(name, args)
            if not result.error:
                if not self._valid(shard, result):
                    if state:
                        state.recent_visuals, state.recent_calibrations, state.memory_chain = before
                    return ToolResult("返回材料不属于本章的原片或时间范围。", "材料无法核对", error=True), False
                self._reads[key] = result
            return result, False
