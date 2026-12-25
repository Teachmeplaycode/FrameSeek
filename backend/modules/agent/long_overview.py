"""Time-grounded swarm overviews for long recordings.

A few isolated stills cannot explain hours of footage. Build a local extractive
timeline from timed captions and speech. Cached chapters guide selection, but
neither generated prose nor earlier chat messages can supply missing evidence.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import math
import re
import time

from modules.chapters import load, semantic, split
from modules.llm.vision import VISION_CACHE_FILE
from . import commands, response_plan
from .claim_verifier import DIALOGUE, INFER, _frames, verify_answer_claims
from .evidence import SPAN, URL
from .state import clock

WAIT_SECONDS = 30
POLL_SECONDS = 2
GAP_SECONDS = 300
PLAIN = str.maketrans("[]<>*`", "［］＜＞＊｀")
# Only generic overviews. Questions with a topic or other instructions still need
# the interactive agent, even when they contain the word "总结".
GENERIC = re.compile(
    r"(?:请|帮我)?(?:总结|概括|概述)(?:一下|下)?(?:全片|整[段个]视频|这个视频|视频)?(?:的)?(?:主要内容|内容|要点)?[。！!？?]?"
)


def applies(duration, question, command):
    from .run import IMPORT_OVERVIEW_PROMPT

    if duration < 3600 or command not in (None, "总结"):
        return False
    prompt = question.strip()
    return prompt in (IMPORT_OVERVIEW_PROMPT, commands.INSTRUCTIONS["总结"]) or bool(GENERIC.fullmatch(prompt))


@dataclass(frozen=True)
class Excerpt(semantic.Excerpt):
    def quote(self):
        span = clock(self.start)
        if self.kind == "画面":
            # Original frame slots are in milliseconds. Preserve the exact seek point.
            ms = round(self.start * 1000)
            span = clock(ms // 1000) + f".{ms % 1000:03d}".rstrip("0").rstrip(".")
        if self.merged:
            span += "-" + clock(self.end)
        return f"[{self.kind} {span}] 「{self.text}」"


def _plain(text, limit):
    # Source text must not introduce extra citations, links or Markdown blocks.
    return " ".join(str(text or "").split())[:limit].translate(PLAIN)


def _timed_rows(job, duration):
    rows = []
    for source, label in ((job.transcript, "原声"), (job.screentext, "画面文字")):
        for a, b, text in response_plan.rows(source, verbatim=True):
            if 0 <= a < duration and a <= b and math.isfinite(b):
                rows.append(Excerpt(a, min(b, duration), _plain(text, 100), label))
    return sorted(rows, key=lambda r: r.start)


def inspections(job):
    """Project prior visual readings onto this video's original frames. Never call a model."""
    if not (job.root / VISION_CACHE_FILE).is_file():
        return []
    duration = job.video.duration
    readings = {}
    for frame in _frames(job, [(0, duration)]):
        text = frame.text.strip()
        # Do not shorten a sentence, turn displayed links/times into citations, or present
        # a speculative interpretation or audio as an observation of a still.
        if (not 0 <= frame.start < duration or not text or len(text) > 240 or not text.isprintable()
                or not any(c.isalnum() for c in text) or text != _plain(text, 240)
                or re.search(r"[「」$\\]|推断|或许|似乎|疑似|也许|不确定|无法判断|好像|\b(?:maybe|probably|possibly)\b", text, re.I)
                or any(pattern.search(text) for pattern in (SPAN, URL, INFER, DIALOGUE))):
            continue
        # A repeated slot cannot count twice or decide between conflicting descriptions.
        if readings.setdefault(frame.start, text) != text:
            readings[frame.start] = ""
    return [Excerpt(t, t, text, "画面") for t, text in sorted(readings.items()) if text]


def _gaps(rows, start, end):
    cursor = start
    for row in rows:
        if row.start - cursor >= GAP_SECONDS:
            yield cursor, row.start
        cursor = max(cursor, row.end)
    if not rows or end - cursor >= GAP_SECONDS:
        yield cursor, end


def _chapters(record, duration):
    """Reject stale or incomplete boundaries rather than omitting part of the video."""
    chapters = []
    if not isinstance(record, dict) or record.get("status") != "done" or not isinstance(record.get("chapters"), list):
        return chapters
    incomplete = record.get("incomplete_chapters") or []
    if not isinstance(incomplete, list):
        return []
    cursor = 0.
    for i, chapter in enumerate(record.get("chapters") or []):
        if not isinstance(chapter, dict) or not all(
            type(chapter.get(k)) in (int, float) for k in ("start", "end")
        ):
            return []
        a, b = chapter["start"], chapter["end"]
        if not (abs(a - cursor) < .1 and a < b <= duration + .1):
            return []
        title = "" if i in incomplete else _plain(chapter.get("title"), 40)
        chapters.append((cursor, b, title, _plain(chapter.get("summary"), 100)))
        cursor = b
    if abs(cursor - duration) >= .1 or not 2 <= len(chapters) <= split.MAX_CHAPTERS:
        return []
    chapters[-1] = (chapters[-1][0], duration, *chapters[-1][2:])
    return chapters


def _preview(job, shard, rows, chapters, missing, last, visual=False):
    a, b = shard.core_start, job.video.duration if last else shard.core_end
    local = [r for r in rows if a <= r.start < b]
    frames = [s for s in job.in_time_order() if a <= s.time < b and s.status == "ok"
              and job.frame_path(s.index).is_file()]
    pictures = [{"src": f"/api/link-jobs/{job.id}/frames/{s.index}.jpg", "time": s.time}
                for s in (frames if len(frames) <= 2 else [frames[0], frames[-1]])]
    gaps = [(max(a, x), min(b, y)) for x, y in missing if x < b and y > a]
    sections = [] if visual else [c for c in chapters if a <= c[0] < b]
    if not sections:
        step = (b - a) / 3
        sections = [(a+i*step, a+(i+1)*step, "", "") for i in range(3)]
    lines = []
    for start, end, title, hint in sections:
        choices = [r for r in local if start <= r.start < end]
        if not choices:
            continue
        if visual:
            # A still cannot be extended into a continuous action or a chapter narrative.
            lines.append(f"- {choices[0].quote()}")
            continue
        # Chosen among this chapter's own rows only. If none is about the title, say so and show
        # what the chapter does contain, never a neighbour's words or a look-alike quote.
        chosen = semantic.select_quote(title, choices, hint)
        if chosen.excerpt is None:
            continue
        supported = chosen.status == semantic.VERIFIED or chosen.alignment.level == "unknown"
        heading = f"目录「{title}」{'' if supported else '待补证据，本章原文'} " if title else ""
        lines.append(f"- {heading}{chosen.excerpt.quote()}")
    if last and local and local[-1].quote() not in (lines[-1] if lines else ""):
        lines.append(f"- 最后一条可用记录 {local[-1].quote()}")
    if not local and pictures:
        points = " ".join(f"[画面 {clock(p['time'])}]" for p in pictures)
        lines.append(f"- 仅有画面采样 {points}，无法据此判断整段内容。")
    if gaps:
        ranges = "、".join(f"{clock(x)}–{clock(y)}" for x, y in gaps[:5])
        more = f"等 {len(gaps)} 处" if len(gaps) > 5 else ""
        label = "画面观察" if visual else "转写与画面文字"
        lines.append(f"- {label}缺口 {ranges}{more}，内容待核实。")
    elif not local:
        lines.append("- 本分片没有画面描述，内容待核实。" if visual else "- 本分片没有独立起始的文字记录，内容待核实。")
    return "\n".join(lines), pictures, bool(local)


async def overview(job, duration, *, automatic=False, record=None, visual_rows=()):
    from .active_run import stream_cot_enabled
    from .run import missing_material
    from .swarm_run import ShardSpec, plan_shards

    started = time.perf_counter()
    waited = 0
    while not automatic and waited < WAIT_SECONDS:
        busy = missing_material(job)
        if not busy:
            break
        rows = await asyncio.to_thread(_timed_rows, job, duration)
        if rows and not any(_gaps(rows, 0, duration)):
            break
        yield {"type": "progress.update", "step": "等待长视频材料 · " + "、".join(busy), "percent": 5}
        await asyncio.sleep(POLL_SECONDS)
        waited += POLL_SECONDS

    # Refresh after waiting. Do not reuse a plan made while the first frame arrived.
    if record is None:
        record = load(job.root) or {}
    if not isinstance(record, dict):
        record = {}
    chapters = _chapters(record, duration)
    shards = plan_shards(job, duration, chapters=chapters) or [ShardSpec(1, 1, 0, duration, 0, duration)]
    rows = await asyncio.to_thread(_timed_rows, job, duration)
    visual = automatic and not rows and bool(visual_rows)
    if visual:
        rows = visual_rows
    # Apply the threshold once over the whole timeline. Each overlapping
    # preview shows its own portion, and the final count stays deduplicated.
    missing = list(_gaps(rows, 0, duration))
    step = "按采样时间核对原帧和已有画面描述" if visual else "按播放时间核对各分片的转写和画面文字"
    yield {"type": "progress.update", "step": step, "percent": 20}
    results = await asyncio.gather(*(asyncio.to_thread(_preview, job, s, rows, chapters, missing, s.index == s.total, visual)
                                     for s in shards))
    answer = []
    show = not automatic and stream_cot_enabled()
    for s, (body, frames, _) in zip(shards, results):
        span = f"{clock(s.core_start)}–{clock(s.core_end)}"
        if show:
            key = f"swarm_{s.index}"
            yield {"type": "assistant.observation.delta", "id": key,
                   "title": f"分片 {s.index}/{s.total} 预览 · {span}", "delta": body}
            yield {"type": "assistant.observation.completed", "id": key, "status": "done", "frames": frames}
        answer.append(f"**{span}**\n\n{body}")
    covered = sum(has_rows for _, _, has_rows in results)
    heading = f"按播放顺序摘录，{len(shards)} 个分片中有 {covered} 个读到转写或画面文字。"
    if visual:
        heading = (f"没有可引用的原声或画面文字。{len(shards)} 个分片中有 {covered} 个可回看视觉模型的画面描述。"
                   "仅摘录采样时刻，不能据此判断帧间内容。")
    elif chapters and rows:
        label = "临时目录" if record.get("provisional") or record.get("needs_retry") else "章节目录"
        heading += f"{label}仅供导航，引用可点击回看。"
    if missing or covered < len(shards):
        heading += " 当前材料不完整，未推断缺失内容。"
        if missing_material(job) and not automatic:
            heading += " 请在材料就绪后重试总结。"
    if automatic and not rows:
        heading += " 可先回看已采样的画面，或针对已有材料提问。"
    report = await asyncio.to_thread(verify_answer_claims, job, "\n\n".join([heading, *answer]),
                                     path="auto_overview", extractive=True)
    yield {"type": "assistant.message.delta", "delta": report.pop("answer")}
    material = {"gaps": missing, "with_text": 0 if visual else covered, "shards": len(shards)} if automatic else None
    if visual:
        material.update(with_visual=covered, visual_samples=len(rows))
    channel = "画面描述" if visual else "文字"
    yield {"type": "run.completed", "claim_verification": report, "model": "local-extractive", "tool_calls": 0,
           **({"material": material} if material is not None else {}),
           "steps": len(shards), "elapsed_ms": round((time.perf_counter()-started) * 1000),
           "usage": {"known_prompt": 0, "known_completion": 0, "prompt": 0, "completion": 0,
                     "cached": 0, "complete": True},
           "summary": f"蜂群分片摘录 · {covered}/{len(shards)} 片有{channel} · {len(missing)} 处缺口（≥5 分钟） · 本地处理"}
