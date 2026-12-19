"""Every conclusion names its evidence, and every citation is checked before the answer is final.

The answer cites with typed markers (SYSTEM_PROMPT in run.py):

  [画面 01:19]            the original picture at that moment
  [原声 01:13-01:24]      what is said then (speech recognition)
  [画面文字 01:26]         text on screen then (on-screen text recognition)
  [资料 https://…]         an outside source this run actually opened or found
  [知识]                   the model's own general knowledge: not from the video, not looked up this run
  [推断]                   the model's own reasoning, no direct evidence
  [01:23]                 an untyped moment (older answers): any of the first three will do

When the answer is complete, `check` tests each one against what this video and this run hold:
the moment lies inside the video and outside its unreadable stretches; a picture citation has a
frame near it (or the run looked at that stretch again with view_frames / replay / active player tools);
speech and on-screen text citations have recognised text overlapping it; a source is a link the run's
tools returned or the user gave. A citation that fails is reported with the reason, and the page shows
it as "缺少可回看的证据" instead of a link, so an invented citation never looks like evidence.
"""
from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncGenerator
from contextlib import aclosing

from ..frames import FrameJob
from .state import CLOCK_BASE, EvidenceRecord, MemoryNode, ToolBudget, VideoAgentState
from .tools import parse_time

__all__ = [
    "EvidenceRecord",
    "MemoryNode",
    "ToolBudget",
    "VideoAgentState",
    "check",
    "parse",
    "seconds",
    "summary",
    "with_evidence",
]

STAMP = CLOCK_BASE + r"(?:\.\d{1,3})?"
MARKER = re.compile(rf"\[(?:(画面文字|画面|原声|资料|知识|推断)(?:\s*([^\[\]]*))?|({STAMP}))\]")
SPAN = re.compile(rf"({STAMP})(?:\s*[-–—~至到]\s*({STAMP}))?")
URL = re.compile(r"https?://[^\s<>()（）\[\]，。；、\"'“”]+")
KINDS = {"画面": "frame", "原声": "speech", "画面文字": "screentext", "资料": "source", "知识": "knowledge", "推断": "inference"}
NAMES = {v: k for k, v in KINDS.items()} | {"moment": "时间点"}
LOOKED = {"frames.view", "frames.replay"}
ACTIVE_LOOKED = {
    "player.step_forward",
    "player.pause_at",
    "player.fast_forward",
    "player.rewind_slowmo",
    "player.crop_zoom",
    "perception.calibrate",
}
SLACK = 1.5          # seconds a text citation may sit outside the recognised segment
MIN_FRAME_SLACK = 2.0


def seconds(stamp: str) -> float:
    total = 0.0
    for part in stamp.split(":"):
        total = total * 60 + float(part)
    return total


def parse(text: str) -> list[dict]:
    """The citations in an answer, in order: {marker, kind, start, end, url}."""
    out = []
    for m in MARKER.finditer(text or ""):
        word, rest, bare = m.group(1), (m.group(2) or "").strip(), m.group(3)
        item = {"marker": m.group(0), "kind": KINDS.get(word, "moment"), "start": None, "end": None, "url": ""}
        if bare:
            item["start"] = item["end"] = seconds(bare)
        elif item["kind"] == "source":
            found = URL.search(rest)
            item["url"] = found.group(0).rstrip(".,;:") if found else ""
        elif item["kind"] not in ("inference", "knowledge"):
            span = SPAN.search(rest)
            if span:
                item["start"] = seconds(span.group(1))
                item["end"] = seconds(span.group(2)) if span.group(2) else item["start"]
                if item["end"] < item["start"]:
                    item["start"], item["end"] = item["end"], item["start"]
        out.append(item)
    return out


def _overlaps(segments, start: float, end: float, slack: float) -> bool:
    return any(getattr(s, "start", 0) <= end + slack and getattr(s, "end", 0) >= start - slack for s in segments or [])


def _frame_slack(times: list[float]) -> float:
    """How far from a keyframe a picture citation may be: about half the usual gap between them."""
    if len(times) < 2:
        return MIN_FRAME_SLACK
    gaps = sorted(b - a for a, b in zip(times, times[1:]))
    return max(MIN_FRAME_SLACK, gaps[len(gaps) // 2] * 0.6)


def check(job: FrameJob, items: list[dict], looked: list[tuple[float, float]], urls: set[str],
          *, ocr_spans: list[tuple[float, float]] = ()) -> list[dict]:
    """Each citation with ok and, when not, the reason (in the user's words)."""
    duration = float(job.video.duration or 0)
    frames = sorted(s.time for s in job.slots if s.status == "ok")
    slack = _frame_slack(frames)
    gaps = job.coverage().get("missing_ranges") or []
    speech = job.transcript.segments if job.transcript else []
    screen = job.screentext.segments if job.screentext else []
    known = {u.rstrip("/") for u in urls}
    out = []
    for item in items:
        reason = ""
        kind, start, end = item["kind"], item["start"], item["end"]
        if kind in ("inference", "knowledge"):
            pass
        elif kind == "source":
            if not item["url"]:
                reason = "没有给出资料链接"
            elif item["url"].rstrip("/") not in known:
                reason = "这个链接不是本次检索或打开过的资料"
        elif start is None:
            reason = "没有写明时间点"
        elif start < 0 or end > duration + 1:
            reason = f"超出视频时长（{int(duration // 60):02d}:{int(duration % 60):02d}）"
        else:
            second_look = any(a - 1 <= start and end <= b + 1 for a, b in looked)
            in_gap = any(a <= start and end <= b for a, b in gaps) and not second_look
            near_frame = second_look or (not in_gap and any(abs(t - start) <= slack or start <= t <= end for t in frames))
            said = _overlaps(speech, start, end, SLACK)
            shown = _overlaps(screen, start, end, SLACK) or any(
                a - SLACK <= end and b + SLACK >= start for a, b in ocr_spans
            )
            if in_gap and kind in ("frame", "moment"):
                reason = "这段视频没有取到画面"
            elif kind == "frame" and not near_frame:
                reason = "这个时间附近没有取到画面"
            elif kind == "speech" and not said:
                reason = "这个时间没有识别到说话内容"
            elif kind == "screentext" and not shown:
                reason = "这个时间没有识别到画面文字"
            elif kind == "moment" and not (near_frame or said or shown):
                reason = "这个时间附近没有画面、语音或文字"
        out.append({**item, "ok": not reason, "reason": reason})
    return out


def summary(checked: list[dict]) -> dict:
    counts: dict[str, int] = {}
    for item in checked:
        counts[item["kind"]] = counts.get(item["kind"], 0) + 1
    return {"counts": counts, "failed": sum(not i["ok"] for i in checked), "total": len(checked)}


def _active_frame_span(name: str, event: dict) -> tuple[float, float] | None:
    data = event.get("data") or {}
    frames = data.get("images" if name == "perception.calibrate" else "frames")
    if event.get("exit_code") != 0 or not frames:
        return None
    if name == "perception.calibrate" and data.get("mode") != "screen_ocr":
        return None
    if name == "player.fast_forward":
        # Fast-forward only returns the landing image, which may be an existing nearby keyframe.
        times = data.get("secs") or []
        time = parse_time(times[0]) if times else None
        return (time, time) if time is not None else None
    a, b = parse_time(data.get("start")), parse_time(data.get("end"))
    return (a, b) if a is not None and b is not None and a <= b else None


async def with_evidence(events: AsyncGenerator[dict, None], job: FrameJob, question: str = "", *,
                        recheck_fn=None, max_rechecks: int = 1) -> AsyncGenerator[dict, None]:
    """Keep progress live, but never release a timed assertion before its check."""
    from .claim_verifier import EXTERNAL, INFER, tool_materials, verify_answer_claims

    text: list[str] = []
    readings = []
    # Streams without any video material or agent activity can be plain chat.
    pending = bool(recheck_fn or any(s.status == "ok" for s in job.slots)
                   or getattr(job.transcript, "status", None) != "pending"
                   or getattr(job.screentext, "status", None) != "pending")
    observations: dict[str, list[str]] = {}
    started: dict[str, str] = {}
    looked: list[tuple[float, float]] = []
    ocr_spans: list[tuple[float, float]] = []
    urls: set[str] = {m.group(0).rstrip(".,;:") for m in URL.finditer(question or "")}
    urls.add(job.video.canonical_url)

    def _run_check(items: list[dict]) -> list[dict]:
        return check(job, items, looked, urls, ocr_spans=ocr_spans) if ocr_spans else check(job, items, looked, urls)

    async with aclosing(events):
        async for event in events:
            kind = event.get("type")
            name = started.get(event.get("call_id", ""), "")
            if kind == "assistant.message.delta":
                delta = event.get("delta", "")
                # Legacy plain streams without agent events can still be resumed mid-word.
                pending = pending or "[" in delta or bool(SPAN.search(delta))
                if pending:
                    text.append(delta)
                    continue
            elif kind == "progress.update":
                pending = True
            elif kind == "assistant.observation.delta":
                observations.setdefault(event["id"], []).append(event["delta"])
            elif kind == "assistant.observation.completed":
                draft = "".join(observations.pop(event["id"], []))
                items = _run_check(parse(draft))
                event = {**event, "evidence": {"items": items, "summary": summary(items)}}
            elif kind == "tool_call.started":
                pending = True
                started[event.get("call_id", "")] = event.get("tool_name", "")
            elif kind == "tool_call.input" and name in LOOKED:
                params = (event.get("input") or {}).get("params") or {}
                a, b = parse_time(params.get("start")), parse_time(params.get("end"))
                if a is not None:
                    looked.append((a, b if b is not None and b >= a else a))
            elif kind == "tool_call.output":
                inspected = tool_materials(name, event)
                readings.extend(inspected)
                looked.extend((row.start, row.end) for row in inspected if row.kind == "raw_frame")
                ocr_spans.extend((row.start, row.end) for row in inspected if row.kind == "screentext")
                urls |= {m.group(0).rstrip(".,;:") for m in URL.finditer(event.get("stdout") or "")}
                if name in ACTIVE_LOOKED and (span := _active_frame_span(name, event)) is not None:
                    looked.append(span)
            if kind == "run.completed":
                answer = "".join(text)
                report = event.get("claim_verification")
                path = event.get("claim_path", "followup")
                if report is None and answer and (
                    "claim_path" in event
                    or MARKER.search(answer) or SPAN.search(answer)
                    or EXTERNAL.search(answer) or INFER.search(answer)
                    or path in ("auto_overview", "local_query", "swarm")
                    or event.get("is_followup") or recheck_fn
                    or (event.get("agent_state") or {}).get("stages_agreed") is True
                ):
                    report = await asyncio.to_thread(verify_answer_claims, job, answer, path=path,
                                                     materials=readings, recheck_fn=recheck_fn,
                                                     max_rechecks=max_rechecks)
                    answer = report.pop("answer")
                    event = {**event, "claim_verification": report}
                if answer:
                    yield {"type": "assistant.message.delta", "delta": answer}
                items = _run_check(parse(answer))
                if items:
                    counts = summary(items)
                    if report is not None:
                        counts["claim_verification"] = report
                    yield {"type": "evidence.checked", "items": items, "summary": counts}
            yield event
