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

from modules.chapters import load, split
from . import commands, response_plan
from .claim_verifier import verify_answer_claims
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
class Excerpt:
    start: float
    end: float
    text: str
    kind: str
    merged: bool = False

    def quote(self):
        span = clock(self.start)
        if self.merged:
            span += "-" + clock(self.end)
        return f"[{self.kind} {span}] 「{self.text}」"


def _plain(text, limit):
    # Source text must not introduce extra citations, links or Markdown blocks.
    return " ".join(str(text or "").split())[:limit].translate(PLAIN)


def _timed_rows(job, duration):
    rows = []
    for source, label in ((job.transcript, "原声"), (job.screentext, "画面文字")):
        for a, b, text in response_plan.rows(source):
            if 0 <= a < duration and a <= b and math.isfinite(b):
                rows.append(Excerpt(a, min(b, duration), _plain(text, 100), label))
    return sorted(rows, key=lambda r: r.start)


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
    if record.get("status") != "done":
        return chapters
    cursor = 0.
    for i, chapter in enumerate(record.get("chapters") or []):
        a, b = chapter["start"], chapter["end"]
        if not (abs(a - cursor) < .1 and a < b <= duration + .1):
            return []
        title = "" if i in record.get("incomplete_chapters", ()) else _plain(chapter.get("title"), 40)
        chapters.append((cursor, b, title, _plain(chapter.get("summary"), 100)))
        cursor = b
    if abs(cursor - duration) >= .1 or not 2 <= len(chapters) <= split.MAX_CHAPTERS:
        return []
    chapters[-1] = (chapters[-1][0], duration, *chapters[-1][2:])
    return chapters


def _grams(text):
    return {text[i:i+2] for i in range(len(text)-1)}


def _representative(rows, title, hint):
    # Rank actual quotes by topic overlap. Never let a chapter summary turn
    # into a direct quote, or a sentence from an adjacent period move here.
    topics, context = _grams(title), _grams(hint)
    def score(row):
        terms = _grams(row.text)
        return (3 * len(terms & topics) + len(terms & context), min(50, len(row.text)))
    best = max(rows, key=score)
    if best.kind != "原声":
        return best
    # ASR often splits a sentence across several short, adjacent segments.
    # Keep the original words in order, never bridge a pause or chapter boundary.
    first = last = rows.index(best)
    if first and rows[first-1].kind == best.kind and best.start - rows[first-1].end <= 1:
        if len(rows[first-1].text) + len(best.text) < 75:
            first -= 1
    while last + 1 < len(rows) and last - first < 3:
        following = rows[last+1]
        if following.kind != best.kind or following.start - rows[last].end > 1:
            break
        if sum(len(r.text) for r in rows[first:last+2]) > 80:
            break
        last += 1
    return Excerpt(rows[first].start, rows[last].end, " ".join(r.text for r in rows[first:last+1]), best.kind, first != last)


def _preview(job, shard, rows, chapters, missing, last):
    a, b = shard.core_start, job.video.duration if last else shard.core_end
    local = [r for r in rows if a <= r.start < b]
    frames = [s for s in job.in_time_order() if a <= s.time < b and s.status == "ok"
              and job.frame_path(s.index).is_file()]
    pictures = [{"src": f"/api/link-jobs/{job.id}/frames/{s.index}.jpg", "time": s.time}
                for s in (frames if len(frames) <= 2 else [frames[0], frames[-1]])]
    gaps = [(max(a, x), min(b, y)) for x, y in missing if x < b and y > a]
    sections = [c for c in chapters if a <= c[0] < b]
    if not sections:
        step = (b - a) / 3
        sections = [(a+i*step, a+(i+1)*step, "", "") for i in range(3)]
    lines = []
    for start, end, title, hint in sections:
        choices = [r for r in local if start <= r.start < end]
        if not choices:
            continue
        quote = _representative(choices, title, hint)
        heading = f"目录「{title}」 " if title else ""
        lines.append(f"- {heading}{quote.quote()}")
    if last and local and local[-1].quote() not in (lines[-1] if lines else ""):
        lines.append(f"- 最后一条可用记录 {local[-1].quote()}")
    if not local and pictures:
        points = " ".join(f"[画面 {clock(p['time'])}]" for p in pictures)
        lines.append(f"- 仅有画面采样 {points}，无法据此判断整段内容。")
    if gaps:
        ranges = "、".join(f"{clock(x)}–{clock(y)}" for x, y in gaps[:5])
        more = f"等 {len(gaps)} 处" if len(gaps) > 5 else ""
        lines.append(f"- 转写与画面文字缺口 {ranges}{more}，内容待核实。")
    elif not local:
        lines.append("- 本分片没有独立起始的文字记录，内容待核实。")
    return "\n".join(lines), pictures, bool(local)


async def overview(job, duration):
    from .active_run import stream_cot_enabled
    from .run import missing_material
    from .swarm_run import plan_shards

    started = time.perf_counter()
    waited = 0
    while waited < WAIT_SECONDS:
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
    record = load(job.root) or {}
    chapters = _chapters(record, duration)
    shards = plan_shards(job, duration, chapters=chapters)
    rows = await asyncio.to_thread(_timed_rows, job, duration)
    # Apply the threshold once over the whole timeline. Each overlapping
    # preview shows its own portion, and the final count stays deduplicated.
    missing = list(_gaps(rows, 0, duration))
    yield {"type": "progress.update", "step": "按播放时间核对各分片的转写和画面文字", "percent": 20}
    results = await asyncio.gather(*(asyncio.to_thread(_preview, job, s, rows, chapters, missing, s.index == s.total)
                                     for s in shards))
    answer = []
    show = stream_cot_enabled()
    for s, (body, frames, _) in zip(shards, results):
        span = f"{clock(s.core_start)}–{clock(s.core_end)}"
        if show:
            key = f"swarm_{s.index}"
            yield {"type": "assistant.observation.delta", "id": key,
                   "title": f"分片 {s.index}/{s.total} 预览 · {span}", "delta": body}
            yield {"type": "assistant.observation.completed", "id": key, "status": "done", "frames": frames}
        answer.append(f"**{span}**\n\n{body}")
    covered = sum(has_text for _, _, has_text in results)
    heading = f"按播放顺序摘录，{len(shards)} 个分片中有 {covered} 个读到转写或画面文字。"
    if chapters and rows:
        label = "临时目录" if record.get("provisional") or record.get("needs_retry") else "章节目录"
        heading += f"{label}仅供导航，引用可点击回看。"
    if missing or covered < len(shards):
        heading += " 当前材料不完整，未推断缺失内容。"
        if missing_material(job):
            heading += " 请在材料就绪后重试总结。"
    report = await asyncio.to_thread(verify_answer_claims, job, "\n\n".join([heading, *answer]),
                                     path="auto_overview", extractive=True)
    yield {"type": "assistant.message.delta", "delta": report.pop("answer")}
    yield {"type": "run.completed", "claim_verification": report, "model": "local-extractive", "tool_calls": 0,
           "steps": len(shards), "elapsed_ms": round((time.perf_counter()-started) * 1000),
           "usage": {"known_prompt": 0, "known_completion": 0, "prompt": 0, "completion": 0,
                     "cached": 0, "complete": True},
           "summary": f"蜂群分片摘录 · {covered}/{len(shards)} 片有文字 · {len(missing)} 处缺口（≥5 分钟） · 本地处理"}
