"""A single-video investigation. Model output can name observations, never timestamps or actions."""
from __future__ import annotations

import asyncio
import time
from bisect import bisect_right
from contextlib import aclosing
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .screenshot_review import (STRONG_MATCH, Seconds, collect, event, intervals,
                                prepare_query, rank, review_screenshot)
from .tools import fine_clock


class Investigation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    order: Literal["first", "last", "best", "all"] = "best"
    context: Literal["before", "after", "both", "none"] = "none"
    clip: Literal["gif", "mp4"] | None = None
    padding: float | None = Field(default=None, ge=.15, le=30, allow_inf_nan=False)
    prior: int | None = Field(default=None, gt=0, strict=True)
    start: Seconds = 0
    end: Seconds | None = None

    @model_validator(mode="after")
    def bounds(self):
        if self.end is not None and self.end <= self.start:
            raise ValueError("结束时间要晚于起点")
        if self.clip == "gif" and self.padding and self.padding > 15:
            raise ValueError("GIF 最长 30 秒")
        return self


def previous_target(goal, messages, duration):
    """Use only a completed investigation from this conversation and video."""
    for message in reversed(messages):
        if message["role"] != "assistant" or message["status"] != "done":
            continue
        for entry in reversed(message.get("events", [])):
            if entry.get("type") != "investigation.result" or entry.get("reference_id") != goal.prior:
                continue
            if (entry.get("target") and not entry.get("photo") and entry["start"] <= goal.start
                    and (goal.end or duration) <= entry["end"]):
                return {"target": entry["target"], "method": entry["channel"]}
    return None


@dataclass
class Plan:
    """Only schedule tools we have, and revise pending work when evidence changes."""
    goal: Investigation
    start: float
    end: float
    steps: list[str]
    checked: set[float] = field(default_factory=set)
    missing: set[float] = field(default_factory=set)
    notes: dict[float, dict] = field(default_factory=dict)
    matches: dict[float, dict] = field(default_factory=dict)
    partial: bool = False
    blocked: str = ""
    calls: int = 0
    usage: list = field(default_factory=list)
    target: str = ""
    channel: str = "visual"
    budget: int = 4
    split_usage: bool = False
    previous: dict | None = None

    def update(self, current, *, reason="", remaining=None):
        if remaining is not None:
            self.steps = self.steps[:self.steps.index(current)] + [current, *remaining]
        return {"type": "investigation.plan", "steps": self.steps.copy(), "current": current,
                "order": self.goal.order, "context": self.goal.context, "start": self.start, "end": self.end,
                "reason": reason, "target": self.target}

    def insert(self, step, before, reason):
        self.steps.insert(self.steps.index(before), step)
        return self.update(step, reason=reason)

    def start_tool(self, key, tool):
        self.calls += 1
        return event(key, "started", tool_name=tool)

    def add(self, item, *, match=False):
        t = item["time"]
        if not self.start <= t < self.end:
            return
        self.checked.add(t)
        self.missing.discard(t)
        if match:
            self.matches[t] = item
        self.notes[t] = self.matches.get(t, item)

    def candidates(self):
        available = sorted(self.matches.values(), key=lambda row: row["time"])
        if self.goal.order == "last":
            available.reverse()
        elif self.goal.order == "best":
            available.sort(key=lambda row: -row.get("score", 0))
        return available

    def neighborhood(self, t):
        before = self.goal.context in ("before", "both")
        after = self.goal.context in ("after", "both")
        return [max(self.start, round(t - (self.goal.padding or (4 if before else 1.5)), 2)),
                min(self.end, round(t + (self.goal.padding or (4 if after else 1.5)), 2))]

    def distinct(self):
        """Group adjacent hits, splitting at an observed miss. This is not an event count."""
        groups = []
        other = sorted(self.checked - self.matches.keys())
        for t in sorted(self.matches):
            last = groups[-1][-1]["time"] if groups else None
            if last is None or t - last > 2 or bisect_right(other, t) > bisect_right(other, last):
                groups.append([])
            groups[-1].append(self.matches[t])
        if self.goal.order == "last":
            return [group[-1] for group in groups]
        if self.goal.order == "best":
            return [max(group, key=lambda r: r.get("score", 0)) for group in groups]
        return [group[0] for group in groups]


def timeline(plan, anchor, distinct):
    """A small chronological strip, keeping the anchor even for many appearances."""
    if anchor is None:
        return []
    t = anchor["time"]
    lo, hi = plan.neighborhood(t)
    surrounding = sorted(v for v in plan.notes if lo <= v <= hi)
    selected = {t}
    for side in ([v for v in surrounding if v < t], [v for v in surrounding if v > t]):
        if side:
            selected.update((side[0], side[-1]))
    selected.update(r["time"] for r in distinct)
    return [plan.notes[x] for x in sorted(selected)]


def report(plan, *, photo=False):
    candidates = plan.candidates()
    best = candidates[0] if candidates else None
    t = best["time"] if best else None
    distinct = plan.distinct()
    groups = len(distinct)
    if len(distinct) > 6:
        # Preserve the chosen point, and spread the other suggestions across the video.
        keep = [distinct[round(i * (len(distinct) - 1) / 5)] for i in range(6)]
        if best not in keep:
            keep[2] = best
        distinct = sorted(keep, key=lambda row: row["time"])
    rows = timeline(plan, best, distinct)
    gaps = intervals(plan.checked, [(plan.start, plan.end)])
    order = {"first": "最早", "last": "最晚", "best": "推荐", "all": "按时间排列的首个"}[plan.goal.order]
    reasons = []
    if groups > len(distinct):
        reasons.append(f"已核对的线索分为 {groups} 组，选取其中 {len(distinct)} 组展示。可缩小范围继续查找。")
    if plan.blocked:
        reasons.append(plan.blocked)
    if best is None:
        if not reasons:
            reasons.append("已查画面没有可靠匹配。可以框选目标重查。" if photo else
                           "暂未找到可核对的目标。请补充外观、动作或参考截图。")
    if plan.missing or plan.partial:
        reasons.append("部分素材未能核对，结果仅覆盖已检查的部分。")
    if photo:
        reasons.append("相似画面只能作为线索，无法确认是同一物件。")
    if best:
        if plan.goal.context in ("after", "both") and not any(r["time"] > t for r in rows):
            reasons.append("没有可核对的后续画面。")
        if plan.goal.context in ("before", "both") and not any(r["time"] < t for r in rows):
            reasons.append("没有可核对的更早画面。")
    span = plan.neighborhood(t) if best and not plan.blocked else None
    if span and (span[1] - span[0] < .3 or not span[0] <= t <= span[1]):
        span = None
    if not span and plan.goal.clip:
        reasons.append("未创建剪辑预览。")
    source = {"visual": "采样", "speech": "语音转写", "screen": "画面文字"}[plan.channel]
    lead = f"{source}中{order}的候选在 {fine_clock(t)}。" if best else "没有确定可用片段。"
    choose = plan.goal.order in ("all", "best") and len(distinct) > 1
    if choose:
        span = None
        if plan.goal.clip:
            reasons.append("有多个候选，请先选择要剪的片段。")
    options = []
    for row in distinct:
        a, b = plan.neighborhood(row["time"])
        if b - a >= .3:
            options.append({"time": row["time"], "range": [a, b]})
    result = {"type": "investigation.result", "anchor": t, "timeline": rows, "target": plan.target,
              "checked": sorted(plan.checked), "missing": sorted(plan.missing), "gaps": gaps[:3],
              "start": plan.start, "end": plan.end, "order": plan.goal.order,
              "range": span, "format": plan.goal.clip, "photo": photo, "channel": plan.channel,
              "goal": plan.goal.model_dump(exclude_none=True), "choose": choose,
              "candidates": options,
              "partial": bool(plan.missing or plan.partial), "warnings": reasons}
    coverage = f"检查范围 {fine_clock(plan.start)}–{fine_clock(plan.end)}，共核对 {len(plan.checked)}"
    coverage += " 个采样点。采样间可能遗漏。" if plan.channel == "visual" else f" 条{source}。文字识别可能有误。"
    lines = [f"帧寻时间线 · {plan.target or ('参考图' if photo else '待明确目标')}", lead,
             *[f'- {fine_clock(row["time"])}　{row["note"]}' for row in rows], coverage, *reasons]
    if span and plan.goal.clip:
        lines.append(f"建议剪辑 {fine_clock(span[0])}–{fine_clock(span[1])}（{plan.goal.clip.upper()}）")
    return result, "\n\n".join(lines)


def match_location(hit):
    if not hit.get("bbox"):
        return "与参考图相似"
    x, y, right, bottom = hit["bbox"]
    col = "左" if x + right < .8 else "右" if x + right > 1.2 else ""
    row = "上" if y + bottom < .8 else "下" if y + bottom > 1.2 else ""
    spot = col + row + "侧" if col or row else "中央"
    return f"画面{spot}有相似目标"


def compare_nearby(job, path, region, points):
    samples = [(p["time"], job.frame_path(p["frame"]) if "frame" in p else
                job.root / "extra" / p["extra"], p.get("frame")) for p in points]
    with TemporaryDirectory() as folder:
        query = prepare_query(path, region, Path(folder))
        return rank(job, query, samples, temporal=True) if query else ([], [])


async def photo_search(plan, job, path, review):
    """Reuse the screenshot comparator, including its resource and permission limits."""
    async for ev in wait_ready(plan, job, "locate"):
        yield ev
    yield plan.update("locate")
    stream = review_screenshot(job, path, review, order=plan.goal.order)
    async with aclosing(stream):
        async for ev in stream:
            if ev["type"] == "run.error":
                yield ev
                return
            if not ev["type"].startswith("tool_call."):
                continue
            if ev["type"] == "tool_call.started":
                plan.calls += 1
                if ev["call_id"] == "review":
                    yield plan.insert("review", plan.steps[plan.steps.index("locate") + 1], "boundary" if plan.matches else "gap")
            if ev["type"] == "tool_call.output":
                data = ev["data"]
                plan.checked.update(data["checked"])
                if data.get("outcome") not in (None, "complete"):
                    plan.partial = True
                for hit in data["matches"]:
                    if hit["score"] >= STRONG_MATCH:
                        plan.add({**hit, "note": match_location(hit), "kind": "match"}, match=True)
            yield ev
    if not plan.checked:
        plan.blocked = "没有读到可比对的画面，请检查原片。"
    if not plan.matches:
        return
    anchor = plan.candidates()[0]["time"]
    if plan.goal.context == "none":
        return
    yield plan.update("context")
    yield plan.start_tool("context", "investigation.context")
    start, end = plan.neighborhood(anchor)
    times = neighbors(anchor, start, end, plan.goal.context)
    samples = await read_frames(plan, job, times)
    matches, checked = await asyncio.to_thread(compare_nearby, job, path, review.region, samples)
    plan.missing.update({point["time"] for point in samples} - set(checked) - plan.checked)
    found = {hit["time"]: hit for hit in matches if hit["score"] >= STRONG_MATCH}
    for point in samples:
        if hit := found.get(point["time"]):
            plan.add({**hit, "note": match_location(hit), "kind": "match"}, match=True)
        elif point["time"] in checked:
            plan.add({**point, "kind": "context", "note": "此帧未匹配到相似目标"})
    yield event("context", "output", exit_code=0, data={"start": start, "end": end,
                "sampled": checked, "outcome": "complete" if len(checked) == len(samples) and not plan.missing else "partial"})
    yield event("context", "completed", result_count=len(checked))


async def wait_ready(plan, job, before, *, text=None, visual=True):
    """A link import can expose a few frames long before extraction finishes."""
    def pending():
        if not visual:
            return getattr(text, "status", "") in ("pending", "running")
        return job.running and any(s.status == "pending" and plan.start <= s.time < plan.end for s in job.slots)

    if not pending():
        return
    yield plan.insert("prepare", before, "")
    yield plan.start_tool("prepare", "investigation.prepare")
    try:
        async with asyncio.timeout(8):
            while pending():
                await job.wait_events(len(job.events), timeout=.4)
    except TimeoutError:
        plan.partial = True
    yield event("prepare", "output", exit_code=0, data={"outcome": "partial" if plan.partial else "complete"})
    yield event("prepare", "completed", result_count=0)


def neighbors(t, start, end, direction):
    offsets = [-3.5, -1.5, -.45, .45, 1.5, 3.5]
    return sorted({round(t + d, 2) for d in offsets if start <= round(t + d, 2) < end
                   and (direction != "after" or d > 0) and (direction != "before" or d < 0)})


async def read_frames(plan, job, times):
    """Resolve times solely inside this job. Keep successes even on partial reads."""
    times = sorted({t for t in times if plan.start <= t < plan.end})
    slots = {s.time: s.index for s in job.slots if s.status == "ok" and s.time in times and job.frame_path(s.index).is_file()}
    more = []
    try:
        async with asyncio.timeout(8):
            await collect(job, [t for t in times if t not in slots], more, [], timed=True)
    except TimeoutError:
        plan.partial = True
    found = {t: dict(time=t, frame=index) for t, index in slots.items()}
    missing = set(times) - slots.keys()
    for requested, path, _ in sorted(more):
        t = job.extra_times.get(path.name, requested)
        if plan.start <= t < plan.end:
            found.setdefault(t, dict(time=t, extra=path.name))
            missing.discard(requested)
    plan.missing.update(missing)
    return [found[t] for t in sorted(found)]


async def investigate(job, question, goal, *, path=None, review=None, client=None, visual=True, previous=None):
    from .investigation_model import model_search, totals
    started = time.monotonic()
    duration = float(job.video.duration or 0)
    start, end = goal.start, goal.end if goal.end is not None else duration
    if not 0 <= start < end <= duration:
        yield {"type": "run.error", "code": "outside", "message": "请在当前视频内指定有效的查找范围。"}
        return
    steps = ["locate"] if path else ["strategy", "scan"]
    if goal.context != "none":
        steps.append("context")
    steps.append("report")
    if goal.clip:
        steps.append("clip")
    plan = Plan(goal, start, end, steps, previous=previous)
    search = photo_search(plan, job, path, review) if path else model_search(plan, job, question, client, visual)
    async with aclosing(search) as stream:
        async for e in stream:
            yield e
            if e["type"] == "run.error":
                return
    if not plan.matches and "context" in plan.steps and "verify" not in plan.steps:
        plan.steps.remove("context")
    result, text = report(plan, photo=bool(path))
    draft = bool(goal.clip and result["range"])
    reason = "choose" if result["choose"] and goal.clip else "" if plan.matches else "no_match"
    yield plan.update("report", reason=reason, remaining=["clip"] if draft else [])
    yield plan.start_tool("report", "investigation.report")
    yield event("report", "output", exit_code=0, data={"start": start, "end": end, "checked": sorted(plan.checked),
                "outcome": "partial" if result["partial"] else "complete", "found": bool(plan.matches)})
    yield event("report", "completed", result_count=len(result["timeline"]))
    if draft:
        yield plan.update("clip")
        yield plan.start_tool("clip", "investigation.clip")
        yield event("clip", "output", exit_code=0, data=dict(zip(("start", "end"), result["range"])))
        yield event("clip", "completed", result_count=1)
    yield result
    yield {"type": "assistant.message.delta", "delta": text}
    fallback = next((u for u in reversed(plan.usage) if u.fallback_to), None)
    yield {"type": "run.completed", "steps": plan.calls, "elapsed_ms": round((time.monotonic() - started) * 1000),
           "usage": totals(plan), "model_free": not plan.usage,
           **({"fallback": {"from": fallback.fallback_from, "to": fallback.fallback_to}} if fallback else {}),
           "model": getattr(getattr(client, "config", None), "model", None) if plan.usage else None}
