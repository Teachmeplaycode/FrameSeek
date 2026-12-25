"""Swarm parallel video preview & verification (`AGENT_MODE=swarm`).

Adapts Antigravity's `/swarm` multi-agent architecture to long-video perception with strict token discipline:
  1. `@coordinator`: offers ready #316 chapters by question relevance to a bounded set of workers.
     Without a semantic index it retains the fixed chapter/shot-cut plan and local prefilter.
     Short clips fall back to sequential mode;
  2. `@worker_1..N` (`_run_shard_worker`): isolated-context subagents inspect active shards in parallel
     with a 1-round lean visual toolset (`pause_at` at 1280px, `crop_and_zoom` at 3840px,
     `rewind_and_slowmo`, and conditional `run_perception_calibration`), keeping `tools` prefix-constant
     via `tool_choice="none"` on summary turns to preserve Prompt Prefix Cache;
  3. `SwarmBoard`: append-only shared message board parsing `[全局线索 mm:ss]` / `[边界复核 mm:ss-mm:ss]`
     signals and auto-promoting tool visuals with `span_iou` overlap deduplication;
  4. `@verifier`: runs a zero-pixel, pure-text fast-path when shards agree, or a targeted boundary
     tie-breaker inspection when shards conflict. Both paths check the final claims before publication.
"""
from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator
from contextlib import aclosing
from dataclasses import replace
import math
from pathlib import Path
import re
import time

from modules.frames import FrameJob, cuts
from modules.frames import images as picture_sets
from modules.frames.grabber import PAUSE_WIDTH
from modules.llm import ChatClient, LLMError, OllamaClient, Usage, assistant_message, create_client, tool_message
from modules.llm.client import ANSWER_TIMEOUT, FIRST_TOKEN_TIMEOUT
from modules.llm.routing import effective_target
from modules.llm.vision import VisionRouter
from modules.config.settings import settings, settings_int

from .active_run import (
    ALL_TRACE_NAMES,
    extract_choice,
    run_active_agent,
    sanitize_live_cot,
    split_cot_and_answer,
    stream_cot_enabled,
)
from .active_tools import ACTIVE_VIDEO_DEFINITIONS, ActiveVideoTools, _shot_cuts_in_window, _window_text_slice
from .claim_verifier import tool_materials, verify_answer_claims
from .model_steps import stream_with_model_steps
from .state import (
    CLOCK_STAMP,
    EvidenceRecord,
    MemoryNode,
    VideoAgentState,
    clock,
    fine_clock,
    observation_similarity,
    requires_full_video_pass,
    sanitize_objective_text,
    span_iou,
)
from .tools import AgentTools, ToolResult, parse_time
from .request_scope import RequestScope, request_scope
from .swarm_chapters import ChapterSources, InspectionPool, ShardSpec, drive_chapters, indexed_plan, text_line

DEFAULT_SWARM_MIN_DURATION = 90.0
DEFAULT_SWARM_MAX_SHARDS = 4
DEFAULT_SWARM_CONCURRENCY = 4
DEFAULT_WORKER_ROUNDS = 1
SHARD_INIT_FRAMES = 4
SHARD_STATIC_FRAMES = 2
OVERLAP_PAD = 2.5

CORE_WORKER_TOOLS = ("pause_at", "crop_and_zoom", "rewind_and_slowmo")
CALIBRATION_TOOL = "run_perception_calibration"
SLIM_DROP_PARAMS = frozenset({"observation", "target_uncertainty"})

ANCHOR_TAG_RE = re.compile(
    rf"\[(?:全局线索|ANCHOR)\s+({CLOCK_STAMP})\]\s*(.+)",
    re.IGNORECASE,
)
CONFLICT_TAG_RE = re.compile(
    rf"\[(?:边界复核|CONFLICT)\s+({CLOCK_STAMP})"
    rf"(?:\s*[-–—~～至到]\s*({CLOCK_STAMP}))?\]\s*(.+)",
    re.IGNORECASE,
)

QUERY_STOPWORDS = (
    "请问", "视频", "里面", "这个", "那个", "什么", "怎么", "如何", "哪里", "哪一步",
    "为什么", "多少", "一下", "告诉", "帮我", "看看", "解释", "介绍", "出现", "提到",
    "讲了", "地方", "时候", "部分", "内容", "问题",
)

WORKER_SYSTEM_PROMPT = """你是帧寻蜂群预览子代理（Swarm Shard Worker）。你只负责并行预览分配给你的视频时间分片，上下文与主协调器隔离。

工作纪律（高信噪比、省流优先）：
1. 先通读本分片的初始关键帧、同步语音与画面文字，以及看板上其他分片已发布的全局线索。
2. 若初始画面与字幕已足以回答本分片相关事实，**禁止调用任何工具**，直接输出精炼观察摘要。
3. 仅当本分片存在与问题直接相关、但初始帧看不清的细节或动作时，才在本分片时间窗内调用一次工具：
   - 常规画面定格用 `pause_at`；极小菜单文字用 `crop_and_zoom` 局部原画放大；快速连续动作用 `rewind_and_slowmo`。
4. 收尾输出规范（仅陈述本分片客观事实，严禁猜测其他分片或提前写“答案：X”）：
   - 用 1 至 3 条要点输出本分片与问题相关的发现，每条标明 `[画面 mm:ss]`、`[原声 mm:ss]` 或 `[画面文字 mm:ss]`；
   - 若发现可供其他分片复用的全局前提（软件版本、变量定义、目标特征），附加一行 `- [全局线索 mm:ss] 线索内容`；
   - 若关键动作恰好在分片边界处被截断或存疑，附加一行 `- [边界复核 mm:ss-mm:ss] 待复核原因`。"""

VERIFIER_SYSTEM_PROMPT = """你是帧寻蜂群模式的独立验证与汇总代理（Swarm Verifier & Synthesizer）。
多个并行子代理已完成各自时间分片的隔离预览，并将带时间戳的客观观察链、取证结果与全局线索汇总至共享看板（重叠区已去重）。

请对照全片看板记录完成跨片时间线对齐并输出最终回答：
- 每条结论单独成句，尽量引用该段原话。分片一致不代表有证据，热图和轨迹不能支持对白或细节，推断必须标明；
- 严格对齐全局时间先后顺序；涉及重复计数或镜头运动时，优先采信感知校准读数并剔除分片交界处的重复记录；
- 每个关键结论后必须标明依据：`[画面 mm:ss]`、`[画面 mm:ss-mm:ss]`、`[原声 mm:ss]`、`[画面文字 mm:ss]`、`[知识]` 或 `[推断]`（时间统一写 `mm:ss`，不使用 emoji）；
- 若部分时间片未取到画面或取证失败，明确说明未核实的区间；
- 若用户问题要求在末尾单独一行写 `答案：X`，必须在回答最后一行严格写出。"""


def swarm_min_duration() -> float:
    raw = (settings().get("SWARM_MIN_DURATION") or "").strip()
    if raw:
        try:
            return max(8.0, float(raw))
        except ValueError:
            pass
    return DEFAULT_SWARM_MIN_DURATION


def swarm_max_shards() -> int:
    return min(6, settings_int("SWARM_SHARDS", DEFAULT_SWARM_MAX_SHARDS, minimum=2))


class SwarmShardProgress:
    """Track active swarm shard task completions separately from visual sub-calls and material coverage."""

    def __init__(
        self,
        active_call_ids: list[str] | set[str],
        *,
        total_shards: int | None = None,
        skipped_shards: int = 0,
    ) -> None:
        self._active_ids: frozenset[str] = frozenset(str(cid) for cid in active_call_ids if cid)
        self._completed_ids: set[str] = set()
        self.total_shards: int = total_shards if total_shards is not None else len(self._active_ids)
        self.skipped_shards: int = max(0, int(skipped_shards))

    @property
    def total(self) -> int:
        return len(self._active_ids)

    @property
    def completed(self) -> int:
        return len(self._completed_ids)

    def observe(self, ev: dict) -> dict | None:
        if ev.get("type") != "tool_call.completed":
            return None
        call_id = str(ev.get("call_id", ""))
        if call_id not in self._active_ids or call_id in self._completed_ids:
            return None
        self._completed_ids.add(call_id)
        done = len(self._completed_ids)
        total = max(1, len(self._active_ids))
        pct = min(72, 18 + round(done / total * 52))
        step = f"蜂群分片任务已完成 {done}/{len(self._active_ids)}（有效材料覆盖待汇总）"
        return {
            "type": "progress.update",
            "step": step,
            "percent": pct,
            "task_progress": {
                "completed_shards": done,
                "active_shards": len(self._active_ids),
                "skipped_shards": self.skipped_shards,
                "total_shards": self.total_shards,
            },
            "coverage_status": "pending_consolidation",
        }


def _shard_call_id(shard_index: int) -> str:
    return f"swarm_w{shard_index}"


def swarm_worker_rounds() -> int:
    return min(4, settings_int("SWARM_WORKER_ROUNDS", DEFAULT_WORKER_ROUNDS, minimum=1))


def resolve_swarm_concurrency(client, shard_count: int) -> tuple[int, bool]:
    """Bound parallel workers; clamp to 1 on local Ollama unless explicitly overridden."""
    env = settings()
    underlying = client.vision if isinstance(client, VisionRouter) and client.vision is not None else client
    is_local = (
        isinstance(client, OllamaClient)
        or isinstance(underlying, OllamaClient)
        or effective_target(env, "chat") == "local"
        or effective_target(env, "vision") == "local"
    )
    explicit = (env.get("SWARM_CONCURRENCY") or "").strip()
    if explicit:
        try:
            return max(1, min(shard_count, 6, int(explicit))), is_local
        except ValueError:
            pass
    if is_local:
        return 1, True
    return max(1, min(shard_count, DEFAULT_SWARM_CONCURRENCY)), False


def build_worker_client(client):
    """Optionally bind parallel shard workers to a faster/lighter `SWARM_WORKER_MODEL`."""
    worker_model = (settings().get("SWARM_WORKER_MODEL") or "").strip()
    if not worker_model:
        return client, False
    if isinstance(client, VisionRouter):
        if client.text.config.model == worker_model:
            return client, False
        text_copy = create_client(replace(client.text.config, model=worker_model))
        return VisionRouter(text_copy, client.vision, cache=client.cache, cache_dir=client.cache_dir), True
    if client.config.model == worker_model:
        return client, False
    return create_client(replace(client.config, model=worker_model)), True


def build_worker_tool_defs(*, include_calibration: bool = False) -> list[dict]:
    """Build a compact worker tool schema without POHUR bookkeeping fields."""
    allowed = set(CORE_WORKER_TOOLS)
    if include_calibration:
        allowed.add(CALIBRATION_TOOL)
    slimmed: list[dict] = []
    for item in ACTIVE_VIDEO_DEFINITIONS:
        fn = item["function"]
        if fn["name"] not in allowed:
            continue
        params = fn.get("parameters") or {}
        props = {k: v for k, v in (params.get("properties") or {}).items() if k not in SLIM_DROP_PARAMS}
        req = [k for k in (params.get("required") or []) if k not in SLIM_DROP_PARAMS]
        slimmed.append({
            "type": "function",
            "function": {
                "name": fn["name"],
                "description": fn["description"],
                "parameters": {
                    "type": "object",
                    "properties": props,
                    **({"required": req} if req else {}),
                },
            },
        })
    return slimmed


def plan_shards(job: FrameJob, duration: float, *, max_shards: int | None = None, by_chapter: bool = False,
                chapters: list[tuple] | None = None) -> list[ShardSpec]:
    """Use semantic tasks for swarm Q&A. Other consumers keep the bounded legacy slice plan."""
    from modules.chapters import load as load_chapters

    min_dur = swarm_min_duration()
    cap = max_shards or swarm_max_shards()
    if duration < min_dur or cap < 2:
        return []

    explicit = (settings().get("SWARM_SHARDS") or "").strip()
    if explicit:
        target_n = min(cap, max(2, int(duration // 4.0)))
    else:
        target_n = min(cap, max(2, math.ceil(duration / 120.0)))
    if target_n < 2:
        return []

    core_spans: list[tuple[float, float, str]] = []
    ch_rec = (load_chapters(job.root) or {}) if chapters is None else {}
    raw_chapters = ch_rec.get("chapters") if isinstance(ch_rec, dict) and ch_rec.get("status") == "done" else None
    if chapters is not None:
        raw_chapters = [dict(start=a, end=b, title=title) for a, b, title, _ in chapters]
    if isinstance(raw_chapters, list) and len(raw_chapters) >= 2:
        if by_chapter and (indexed := indexed_plan(raw_chapters, duration)):
            return indexed
        try:
            valid = [(float(c["start"]), float(c["end"]), str(c.get("title", "")).strip()) for c in raw_chapters]
        except (KeyError, ValueError, TypeError, OverflowError):
            valid = []
        # Group intact legacy chapters only. Dropping a broken row and extending its
        # neighbor's title over the uncovered material would mislabel that window.
        if any(not 0 <= a < b <= duration + .01 or (i and a < valid[i-1][1] - .01)
               for i, (a, b, _) in enumerate(valid)):
            valid = []
        if len(valid) >= 2:
            group_n = min(target_n, len(valid))
            for i in range(group_n):
                lo = i * len(valid) // group_n
                hi = (i + 1) * len(valid) // group_n
                c_start = 0.0 if i == 0 else valid[lo][0]
                c_end = duration if i == group_n - 1 else valid[hi - 1][1]
                titles = " / ".join(t for _, _, t in valid[lo:hi] if t)[:48]
                core_spans.append((round(c_start, 2), round(c_end, 2), titles))

    if len(core_spans) < 2:
        cut_rec = cuts.load(job.root) or {}
        shot_cuts = sorted(float(c) for c in (cut_rec.get("cuts") or []) if 0.5 < float(c) < duration - 0.5)
        snap_tol = min(6.0, duration / (target_n * 4.0))
        boundaries = [0.0]
        for k in range(1, target_n):
            ideal = duration * k / target_n
            nearest = min(shot_cuts, key=lambda c: abs(c - ideal), default=None)
            point = nearest if nearest is not None and abs(nearest - ideal) <= snap_tol else ideal
            if point > boundaries[-1] + 2.0 and point < duration - 2.0:
                boundaries.append(round(point, 2))
        boundaries.append(round(duration, 2))
        if len(boundaries) < 3:
            return []
        core_spans = [(boundaries[i], boundaries[i + 1], "") for i in range(len(boundaries) - 1)]

    total = len(core_spans)
    shards: list[ShardSpec] = []
    for idx, (c_a, c_b, title) in enumerate(core_spans, 1):
        pad = min(OVERLAP_PAD, round((c_b - c_a) * 0.15, 2))
        w_a = 0.0 if idx == 1 else round(max(0.0, c_a - pad), 2)
        w_b = round(duration, 2) if idx == total else round(min(duration, c_b + pad), 2)
        shards.append(ShardSpec(idx, total, w_a, w_b, c_a, c_b, title))
    return shards


def _query_terms(question: str) -> tuple[list[str], list[str]]:
    """Extract ASCII tokens and CJK phrases/bigrams for zero-cost local shard pre-filtering."""
    cleaned = question.lower()
    for sw in QUERY_STOPWORDS:
        cleaned = cleaned.replace(sw, " ")
    ascii_terms = list(dict.fromkeys(
        tok for tok in re.findall(r"[a-z0-9_.\-+]{2,}", cleaned)
        if not tok.isdigit()
    ))
    cjk_phrases: list[str] = []
    for chunk in re.findall(r"[\u4e00-\u9fff]{2,}", cleaned):
        if len(chunk) <= 4:
            cjk_phrases.append(chunk)
        for i in range(len(chunk) - 1):
            cjk_phrases.append(chunk[i:i + 2])
    return ascii_terms, list(dict.fromkeys(cjk_phrases))


def select_active_shards(
    job: FrameJob,
    shards: list[ShardSpec],
    question: str,
    *,
    command: str | None = None,
    has_images: bool = False,
) -> tuple[list[ShardSpec], list[tuple[ShardSpec, str]]]:
    """Skip text-rich irrelevant shards on localized queries while preserving silent visual segments."""
    from . import response_plan

    if (
        len(shards) < 2
        or has_images
        or any(getattr(ch, "status", "") in ("running", "pending") for ch in (job.transcript, job.screentext))
        or command in ("总结", "时间线", "卡点", "科普核查")
        or response_plan.is_summary(question)
        or requires_full_video_pass(question)
        or "答案：" in question
        or "答案:" in question
    ):
        return shards, []

    ascii_terms, cjk_terms = _query_terms(question)
    if not ascii_terms and not cjk_terms:
        return shards, []

    base = AgentTools(job)
    all_texts = base._texts()
    scored: list[tuple[ShardSpec, float, int, str]] = []
    for shard in shards:
        lines = [x[2] for x in all_texts if x[1] >= shard.start_sec - 0.3 and x[0] <= shard.end_sec + 0.3]
        raw_blob = " ".join(lines).strip()
        title_low = shard.title.lower()
        hay_low = f"{title_low} {raw_blob.lower()}"

        score = 0.0
        for tok in ascii_terms:
            if tok in hay_low:
                score += 2.6 + (0.8 if tok in title_low else 0.0)
        for phrase in cjk_terms:
            if phrase in hay_low:
                weight = 2.4 if len(phrase) >= 3 else 1.2
                score += weight + (0.6 if phrase in title_low else 0.0)

        preview = sanitize_objective_text(shard.title or (lines[0] if lines else ""), limit=80)
        scored.append((shard, score, len(raw_blob), preview))

    best_score = max((s for _, s, _, _ in scored), default=0.0)
    if best_score < 2.2:
        return shards, []

    threshold = max(1.2, best_score * 0.35)
    # A local answer may depend on the preceding definition or following correction.
    neighbors = {s.index + d for s, score, _, _ in scored if s.chapter_id and score >= threshold for d in (-1, 1)}
    active: list[ShardSpec] = []
    skipped: list[tuple[ShardSpec, str]] = []
    for shard, score, char_len, preview in scored:
        # Never skip a silent/captionless shard (< 24 chars): visual-only demos have no text to match.
        if score >= threshold or char_len < 24 or shard.index in neighbors:
            active.append(shard)
        else:
            skipped.append((shard, preview))

    return (active, skipped) if active else (shards, [])


class SwarmBoard:
    """Append-only shared message board across isolated shard workers and `@verifier`."""

    def __init__(self, video_id: str, video_duration: float) -> None:
        self.state = VideoAgentState(video_id=video_id, video_duration=video_duration)
        self.anchors: list[tuple[int, float, str]] = []
        self.conflicts: list[tuple[int, float, float, str]] = []
        self.shard_notes: dict[int, str] = {}
        self.shard_choices: dict[int, str] = {}
        self.skipped_notes: list[tuple[ShardSpec, str]] = []
        self.failed_shards: list[ShardSpec] = []
        self.deduped_count = 0

    def post_anchor(self, shard_idx: int, timestamp: float, text: str) -> bool:
        cleaned = sanitize_objective_text(text, limit=120)
        if not cleaned:
            return False
        if any(observation_similarity(cleaned, prev) >= 0.75 for _, _, prev in self.anchors):
            return False
        if len(self.anchors) < 12:
            self.anchors.append((shard_idx, round(max(0.0, timestamp), 2), cleaned))
            return True
        return False

    def flag_conflict(self, shard_idx: int, start_sec: float, end_sec: float, reason: str) -> None:
        cleaned = sanitize_objective_text(reason, limit=140)
        if not cleaned:
            return
        a = round(max(0.0, min(start_sec, end_sec)), 2)
        b = round(min(self.state.video_duration, max(a + 1.0, max(start_sec, end_sec))), 2)
        if not any(abs(a - pa) <= 2.0 and abs(b - pb) <= 2.0 for _, pa, pb, _ in self.conflicts):
            self.conflicts.append((shard_idx, a, b, cleaned))

    def ingest_signals(self, shard: ShardSpec, text: str) -> str:
        """Extract `[全局线索 mm:ss]` and `[边界复核 mm:ss-mm:ss]` lines without extra tool turns."""
        if not text:
            return ""
        kept_lines: list[str] = []
        for raw_line in text.splitlines():
            stripped = raw_line.lstrip("-*• \t").strip()
            m_anchor = ANCHOR_TAG_RE.match(stripped)
            if m_anchor:
                t_val = parse_time(m_anchor.group(1))
                if t_val is not None and shard.start_sec <= t_val <= shard.end_sec:
                    self.post_anchor(shard.index, t_val, m_anchor.group(2))
                continue
            m_conf = CONFLICT_TAG_RE.match(stripped)
            if m_conf:
                ca = parse_time(m_conf.group(1))
                cb = parse_time(m_conf.group(2)) if m_conf.group(2) else None
                if ca is None or not shard.start_sec <= ca <= shard.end_sec:
                    continue
                if cb is not None and not shard.start_sec <= cb <= shard.end_sec:
                    continue
                self.flag_conflict(
                    shard.index,
                    ca,
                    cb if cb is not None else min(shard.end_sec, ca + 2.0),
                    m_conf.group(3),
                )
                continue
            kept_lines.append(raw_line)
        return "\n".join(kept_lines).strip()

    def format_anchors(self, *, exclude_shard: int | None = None) -> str:
        visible = [
            f"- [分片{idx} · {clock(sec)}] {note}"
            for idx, sec, note in self.anchors
            if idx != exclude_shard
        ]
        if not visible:
            return ""
        return "【共享看板全局线索（来自其他分片的观察，须核对原片）】\n" + "\n".join(visible)

    def format_shard_digests(self) -> str:
        lines: list[str] = []
        for idx in sorted(self.shard_notes):
            lines.append(f"- 分片 {idx}：{self.shard_notes[idx]}")
        for shard, preview in self.skipped_notes:
            hint = f"（字幕主题：{preview}）" if preview else ""
            lines.append(f"- 分片 {shard.index}（{clock(shard.core_start)}–{clock(shard.core_end)}）：本地文本预筛与当前局部问题无关，已跳过视觉取证{hint}")
        return "【各时间片蒸馏纪要】\n" + "\n".join(lines) if lines else ""

    def merge_shard(
        self,
        shard: ShardSpec,
        shard_state: VideoAgentState,
        digest_text: str,
        *,
        initial_visual_count: int = 0,
    ) -> str:
        """Merge one worker's distilled observations & inspected visuals into the board with deduplication."""
        for s, e in shard_state.seen_spans:
            self.state.record_seen_span(s, e)
        self.state.cursor_sec = max(self.state.cursor_sec, shard_state.cursor_sec)
        self.state.watched_until_sec = max(self.state.watched_until_sec, shard_state.watched_until_sec)
        self.state.budget.used_total_calls += shard_state.budget.used_total_calls
        self.state.budget.used_inspect_calls += shard_state.budget.used_inspect_calls

        choice = extract_choice(digest_text)
        if choice:
            self.shard_choices[shard.index] = choice

        body_text = self.ingest_signals(shard, digest_text)
        cleaned_digest = sanitize_objective_text(body_text, limit=320, preserve_lines=True)
        if cleaned_digest:
            self.shard_notes[shard.index] = cleaned_digest

        from .evidence import parse as parse_citations

        nodes = list(shard_state.memory_chain)
        bullet_lines = [ln.lstrip("-*• \t").strip() for ln in (body_text or "").splitlines() if ln.strip()]
        for raw_line in bullet_lines:
            line_clean = sanitize_objective_text(raw_line, limit=280)
            if not line_clean:
                continue
            stamps = [
                (float(c["start"]), float(c["end"] if c.get("end") is not None else c["start"]))
                for c in parse_citations(raw_line)
                if c.get("start") is not None
            ]
            if stamps:
                a = max(shard.start_sec, min(s for s, _ in stamps))
                b = min(shard.end_sec, max(e for _, e in stamps))
                if b < a:
                    a, b = shard.core_start, shard.core_end
            else:
                a, b = shard.core_start, shard.core_end
            if any(
                (span_iou(a, b, local_n.start_sec, local_n.end_sec) >= 0.30 or abs(a - local_n.start_sec) <= 3.0)
                and observation_similarity(line_clean, local_n.observation) >= 0.72
                for local_n in nodes
            ):
                continue
            frames = shard_state.observation_frames(
                max(shard.start_sec, a - 1.5), min(shard.end_sec, b + 1.5), shard_state.recent_visuals,
            )
            nodes.append(MemoryNode(
                seq_id=1,
                start_sec=round(a, 2),
                end_sec=round(max(a, b), 2),
                observation=line_clean,
                confidence=0.82,
                source_tool="swarm_worker",
                frames=frames,
            ))

        # Auto-promote tool-inspected visuals (`pause_at`, `crop_and_zoom`, `rewind_and_slowmo`) without a `save_evidence` round
        for read in shard_state.recent_visuals[initial_visual_count:]:
            v_a, v_b = read.start_sec, read.end_sec
            if any(span_iou(v_a, v_b, ev.start_sec, ev.end_sec) >= 0.5 or abs(v_a - ev.start_sec) <= 1.0
                   for ev in shard_state.evidence_pool):
                continue
            matched_note = next(
                (n.observation for n in nodes if n.start_sec - 2.0 <= v_b and n.end_sec + 2.0 >= v_a),
                cleaned_digest or f"分片 {shard.index} 精细取证画面（{clock(v_a)}）",
            )
            shard_state.add_evidence(v_a, v_b, matched_note, confidence=0.86)

        for node in nodes:
            dup = next(
                (
                    existing for existing in self.state.memory_chain
                    if (span_iou(node.start_sec, node.end_sec, existing.start_sec, existing.end_sec) >= 0.30
                        or abs(node.start_sec - existing.start_sec) <= 3.5)
                    and observation_similarity(node.observation, existing.observation) >= 0.72
                ),
                None,
            )
            if dup is not None:
                self.deduped_count += 1
                dup.start_sec = round(min(dup.start_sec, node.start_sec), 2)
                dup.end_sec = round(max(dup.end_sec, node.end_sec), 2)
                if node.confidence > dup.confidence:
                    dup.observation = node.observation
                    dup.confidence = node.confidence
                if not dup.frames and node.frames:
                    dup.frames = list(node.frames)
                continue
            self.state.memory_chain.append(MemoryNode(
                seq_id=len(self.state.memory_chain) + 1,
                start_sec=node.start_sec,
                end_sec=node.end_sec,
                observation=node.observation,
                confidence=node.confidence,
                source_tool=node.source_tool,
                revised=node.revised,
                frames=list(node.frames),
            ))

        for ev in shard_state.evidence_pool:
            dup_ev = next(
                (
                    existing for existing in self.state.evidence_pool
                    if (span_iou(ev.start_sec, ev.end_sec, existing.start_sec, existing.end_sec) >= 0.35
                        or abs(ev.start_sec - existing.start_sec) <= 2.5)
                    and observation_similarity(ev.note, existing.note) >= 0.70
                ),
                None,
            )
            if dup_ev is not None:
                self.deduped_count += 1
                if ev.priority_key() > dup_ev.priority_key():
                    dup_ev.note = ev.note
                    dup_ev.confidence = ev.confidence
                    dup_ev.calibration = ev.calibration or dup_ev.calibration
                    if ev.images:
                        dup_ev.images = list(ev.images)
                        dup_ev.public_urls = list(ev.public_urls)
                continue
            self.state.evidence_pool.append(EvidenceRecord(
                evidence_id="",
                start_sec=ev.start_sec,
                end_sec=ev.end_sec,
                note=ev.note,
                images=list(ev.images),
                public_urls=list(ev.public_urls),
                calibration=ev.calibration,
                confidence=ev.confidence,
                frames=list(ev.frames),
            ))

        self.state.memory_chain.sort(key=lambda n: (n.start_sec, n.end_sec, n.seq_id))
        for i, n in enumerate(self.state.memory_chain, 1):
            n.seq_id = i
        self.state.evidence_pool.sort(key=lambda e: (e.start_sec, e.end_sec))
        for i, e in enumerate(self.state.evidence_pool, 1):
            e.evidence_id = f"EV{i:02d}"
        return cleaned_digest


class _AdaptiveThrottle:
    """Concurrency gate that halves active workers and backs off when upstream returns HTTP 429."""

    def __init__(self, limit: int) -> None:
        self.limit = max(1, limit)
        self._active = 0
        self._cooldown_until = 0.0
        self._cond = asyncio.Condition()

    async def acquire(self) -> None:
        async with self._cond:
            while True:
                now = time.monotonic()
                if now < self._cooldown_until:
                    # A backed-off worker must not keep the condition locked while siblings finish.
                    try:
                        async with asyncio.timeout(self._cooldown_until - now):
                            await self._cond.wait()
                    except TimeoutError:
                        pass
                    continue
                if self._active < self.limit:
                    self._active += 1
                    return
                await self._cond.wait()

    async def release(self) -> None:
        async with self._cond:
            self._active = max(0, self._active - 1)
            self._cond.notify_all()

    async def note_rate_limit(self, delay: float = 0.6) -> int:
        async with self._cond:
            self.limit = max(1, self.limit // 2)
            self._cooldown_until = max(self._cooldown_until, time.monotonic() + delay)
            self._cond.notify_all()
            return self.limit


async def run_swarm_agent(
    job: FrameJob,
    client: ChatClient | OllamaClient,
    question: str,
    *,
    frames: list[int] | None = None,
    history: list[dict] | None = None,
    decider=None,
    web: bool = True,
    papers: bool = True,
    framed: list[tuple[float, float]] | None = None,
    images: list | None = None,
    command: str | None = None,
    routing_usage: dict | None = None,
    recheck_fn=None,
    max_rechecks: int = 1,
) -> AsyncGenerator[dict, None]:
    """Execute parallel shard preview + shared board deduplication + zero-pixel/tie-breaker `@verifier`."""
    from .commands import ARCHIVED_HINT, archived_request
    if archived_request(question, command):
        yield {"type": "run.error", "code": "archived_command", "message": ARCHIVED_HINT}
        return
    scope = request_scope(question, web=web, papers=papers, command=command)
    if scope.device_only:
        yield {"type": "run.error", "code": "device_only", "message": "本轮只允许在设备内处理，未调用模型。"}
        return
    web, papers = scope.web, scope.papers
    # Shards and the tie breaker inspect local evidence only, even on a web-enabled turn.
    inspect_scope = RequestScope(web=False, papers=False, source_only=True)
    from .response_plan import balanced_lines, rows
    from .run import (
        CONTINUE,
        CONTINUATIONS,
        HISTORY_CHARS,
        HISTORY_MESSAGES,
        IMPORT_OVERVIEW_PROMPT,
        LEAKED,
        TOOL_MARKUP,
        attached_parts,
        frame_no,
        image_message,
        locate_shots,
        located_text,
        max_output,
        max_transcript_chars,
        speech_warning,
        spread,
        wait_for_material,
    )

    vid_dur = float(job.video.duration or 0.0)
    shards = plan_shards(job, vid_dur, by_chapter=True)
    if len(shards) < 2:
        fallback_events = run_active_agent(
            job, client, question, mode="sequential", frames=frames, history=history,
            decider=decider, web=web, papers=papers, framed=framed, images=images,
            command=command, routing_usage=routing_usage,
        )
        async with aclosing(fallback_events):
            async for ev in fallback_events:
                yield ev
        return

    if isinstance(client, VisionRouter) and getattr(job, "root", None) is not None:
        client.cache_dir = Path(job.root)
    started = time.perf_counter()
    steps = 0
    tool_calls = 0
    model = client.config.model
    output_limit = max_output()
    live_observations = stream_cot_enabled()
    is_global_q = requires_full_video_pass(question)
    readings = []

    prompt_tokens = completion_tokens = cached_tokens = 0
    usage_complete = {"prompt": True, "completion": True}
    fallback_from: str | None = None
    fallback_to: str | None = None

    def tool_ev(call_id: str, kind: str, **payload) -> dict:
        return {"type": f"tool_call.{kind}", "call_id": call_id, **payload}

    def add_usage(prompt, completion, cached=None, *, fb_from: str | None = None, fb_to: str | None = None) -> None:
        nonlocal prompt_tokens, completion_tokens, cached_tokens, fallback_from, fallback_to
        cached_tokens += cached or 0
        if prompt is None:
            usage_complete["prompt"] = False
        else:
            prompt_tokens += prompt
        if completion is None:
            usage_complete["completion"] = False
        else:
            completion_tokens += completion
        if fb_to:
            fallback_from = fb_from or fallback_from or model
            fallback_to = fb_to

    def record_usage(u: Usage) -> None:
        add_usage(
            u.prompt_tokens,
            u.completion_tokens,
            u.cached_tokens,
            fb_from=getattr(u, "fallback_from", None),
            fb_to=getattr(u, "fallback_to", None),
        )

    def total_usage() -> dict:
        return {
            "prompt": prompt_tokens if usage_complete["prompt"] else None,
            "completion": completion_tokens if usage_complete["completion"] else None,
            "cached": cached_tokens,
            "known_prompt": prompt_tokens,
            "known_completion": completion_tokens,
            "complete": all(usage_complete.values()),
        }

    if routing_usage is not None:
        add_usage(
            routing_usage.get("prompt_tokens"),
            routing_usage.get("completion_tokens"),
            fb_from=routing_usage.get("fallback_from"),
            fb_to=routing_usage.get("fallback_to"),
        )

    async for event in wait_for_material(job, requested=frames, images=images):
        yield event

    located = {}
    if images and not picture_sets.is_images(job.video):
        steps += 1
        yield {"type": "progress.update", "step": "比对用户截图", "percent": 8}
        yield tool_ev("locate", "started", tool_name="screenshot.locate")
        yield tool_ev("locate", "input", input={"kind": "params", "params": {"screenshots": len(images)}})
        located = await locate_shots(job, images)
        found = [m for ms in located.values() for m in ms]
        yield tool_ev(
            "locate",
            "output",
            exit_code=0,
            stdout="\n".join(
                located_text(i, located[str(p)])
                for i, p in enumerate([p for p in images if Path(p).is_file()], 1)
                if str(p) in located
            ) or "没有找到明显相像的画面",
        )
        yield tool_ev("locate", "completed", result_count=len(found))

    attachments = await asyncio.to_thread(attached_parts, images or [], located)
    past = [
        {"role": m["role"], "content": str(m["content"])[:HISTORY_CHARS]}
        for m in (history or [])[-HISTORY_MESSAGES:]
        if m.get("role") in ("user", "assistant") and m.get("content")
    ]

    semantic = bool(shards[0].chapter_id)
    active_shards, skipped_shards = select_active_shards(
        job, shards, question, command=command, has_images=bool(images),
    )
    concurrency_limit, is_local = resolve_swarm_concurrency(client, len(active_shards))
    worker_client, owns_worker_client = build_worker_client(client)
    worker_model_name = worker_client.config.model
    worker_rounds = swarm_worker_rounds()

    board = SwarmBoard(video_id=job.id, video_duration=vid_dur)
    board.skipped_notes = list(skipped_shards)
    throttle = _AdaptiveThrottle(concurrency_limit)
    terms, phrases = _query_terms(question)
    sources = ChapterSources(job, shards, terms + phrases)
    inspections = InspectionPool(sources)
    sources.statuses.update({s.index: "skipped" for s, _ in skipped_shards})

    # ── Phase 1: @coordinator emits shard plan & pre-filter status ─────────────────────────
    steps += 1
    skip_Set = {s.index for s, _ in skipped_shards}
    plan_step_msg = (
        f"蜂群切分 {len(shards)} 片（本地预筛唤醒 {len(active_shards)} 片）"
        if skipped_shards else f"蜂群切分 {len(shards)} 个时间片并行预览"
    )
    if semantic:
        plan_step_msg = f"蜂群按材料就绪情况领取 {len(active_shards)}/{len(shards)} 个章节，最多同时处理 {concurrency_limit} 章"
    yield {"type": "progress.update", "step": plan_step_msg, "percent": 14}
    yield tool_ev("swarm_plan", "started", tool_name="swarm.plan")
    yield tool_ev("swarm_plan", "input", input={"kind": "params", "params": {
        "shards": len(shards),
        "active_shards": len(active_shards),
        "skipped_shards": len(skipped_shards),
        "concurrency": concurrency_limit,
        "worker_model": worker_model_name,
        "local_guard": is_local,
        "semantic": semantic,
    }})
    yield tool_ev(
        "swarm_plan",
        "output",
        stdout="\n".join(
            f"分片 {s.index}/{s.total}：{fine_clock(s.start_sec)}–{fine_clock(s.end_sec)}"
            + (f"（{s.title}）" if s.title else "")
            + (" · 预筛跳过视觉取证" if s.index in skip_Set else "")
            for s in shards
        ),
        data={
            "task_id": sources.task_id, "media_id": job.id, "semantic": semantic,
            "shards": [
                {"index": s.index, "start": s.start_sec, "end": s.end_sec,
                 "core_start": s.core_start, "core_end": s.core_end, "title": s.title,
                 "chapter_id": s.chapter_id, "index_version": s.index_version,
                 "skipped": s.index in skip_Set}
                for s in shards
            ],
            "active_shards": len(active_shards),
            "skipped_shards": len(skipped_shards),
            "concurrency": concurrency_limit,
            "worker_model": worker_model_name,
        },
        exit_code=0,
    )
    yield tool_ev("swarm_plan", "completed", result_count=len(active_shards))

    # ── Phase 2: Parallel isolated @worker execution (1-round + prefix-cached summary) ─────
    event_queue: asyncio.Queue[dict | None] = asyncio.Queue()
    completed_observations: dict[int, tuple[str, str, list[dict]]] = {}
    worker_errors: dict[int, LLMError] = {}

    worker_tool_defs = build_worker_tool_defs(include_calibration=is_global_q)
    # Older workers may still return local board/evidence writes in the tool
    # channel. These two operations stay inside the current run.
    worker_names = {d["function"]["name"] for d in worker_tool_defs} | {"post_board_anchor", "save_evidence"}
    ctx_terms = getattr(job, "context_terms", None)
    ctx_block = ctx_terms.prompt_block() if ctx_terms is not None and hasattr(ctx_terms, "prompt_block") else ""
    worker_sys = f"{WORKER_SYSTEM_PROMPT}\n\n{ctx_block}" if ctx_block else WORKER_SYSTEM_PROMPT

    async def _call_worker_llm(
        messages: list[dict],
        call_id: str,
        *,
        tools: list[dict] | None,
        tool_choice: str | None = None,
    ) -> tuple[str, Usage]:
        await throttle.acquire()
        usage = Usage()
        chunks: list[str] = []
        try:
            async with aclosing(stream_with_model_steps(
                worker_client, messages, usage, call_id=call_id,
                max_tokens=min(900, output_limit), tools=tools, tool_choice=tool_choice,
            )) as stream:
                async for item in stream:
                    if isinstance(item, str):
                        chunks.append(item)
                    else:
                        event_queue.put_nowait(item)
            return "".join(chunks), usage
        except LLMError as err:
            if err.code == "rate_limited":
                new_lim = await throttle.note_rate_limit()
                event_queue.put_nowait({
                    "type": "progress.update",
                    "step": f"触发速率限制，蜂群并发自动退避至 {new_lim}",
                })
            raise
        finally:
            record_usage(usage)
            await throttle.release()

    opened = set()
    worker_outputs = {}

    def _start(shard: ShardSpec) -> None:
        nonlocal steps
        if shard.index in opened:
            return
        opened.add(shard.index)
        w_cid = _shard_call_id(shard.index)
        steps += 1
        event_queue.put_nowait(tool_ev(w_cid, "started", tool_name="swarm.worker"))
        event_queue.put_nowait(tool_ev(w_cid, "input", input={"kind": "params", "params": {
            "shard": f"{shard.index}/{shard.total}",
            "start_sec": shard.start_sec,
            "end_sec": shard.end_sec,
            "title": shard.title, "chapter_id": shard.chapter_id, "index_version": shard.index_version,
        }}))

    async def _run_shard_worker(shard: ShardSpec, attempt: int) -> str:
        nonlocal steps, tool_calls
        _start(shard)
        w_cid = _shard_call_id(shard.index)
        if attempt > 1:
            w_cid += f"_try{attempt}"
            event_queue.put_nowait({"type": "progress.update", "step": f"重新领取第 {shard.index} 章"})
        shard_base = AgentTools(job, decider=decider, llm=worker_client, scope=inspect_scope)
        shard_state = VideoAgentState(
            video_id=job.id,
            video_duration=shard.end_sec,
            cursor_sec=shard.end_sec,
            watched_until_sec=shard.end_sec,
        )
        shard_state.budget.max_inspect_calls = 3
        shard_tools = ActiveVideoTools(
            shard_base,
            shard_state,
            allow_unwatched=True,
            window_bounds=(shard.start_sec, shard.end_sec),
            pause_width=PAUSE_WIDTH,
        )

        raw_rows = sources.excerpt(shard)
        shard_texts = [text_line(m) for m in raw_rows]
        inspected = []
        shard_cuts = _shot_cuts_in_window(job.root, shard.start_sec, shard.end_sec)
        text_chars = sum(len(line) for line in shard_texts)

        ok_slots = sources.slots(shard)
        if not ok_slots and not raw_rows:
            return "pending"
        # Static speech-rich shards with zero shot cuts need only 2 overview frames instead of 4
        frame_budget = (
            SHARD_STATIC_FRAMES
            if not is_global_q and not shard_cuts and text_chars >= 180
            else SHARD_INIT_FRAMES
        )
        init_slots = spread(ok_slots, frame_budget)
        init_frames = [sources.frame(slot) for slot in init_slots]
        init_pairs: list[tuple[str, Path]] = []
        init_urls: list[str] = []
        init_secs: list[float] = []
        for s in init_slots:
            p = job.frame_path(s.index)
            t_s = round(s.time, 2)
            pair = (f"分片{shard.index}初始帧 {frame_no(s.index)} · {clock(s.time)}", p)
            url = f"/api/link-jobs/{job.id}/frames/{s.index}.jpg"
            init_pairs.append(pair)
            init_urls.append(url)
            init_secs.append(t_s)
            shard_state.remember_visuals(t_s, t_s, [pair], [url], [t_s])
        initial_visual_count = len(shard_state.recent_visuals)
        sent_paths = {p for _, p in init_pairs}
        for t in init_secs:
            shard_state.record_seen_span(t, t)

        header_lines = [
            f"视频标题：{job.video.title}（全长 {clock(vid_dur)}）",
            f"你负责的分片：{shard.index}/{shard.total}，区间 {fine_clock(shard.start_sec)}–{fine_clock(shard.end_sec)}"
            f"（核心负责区间 {fine_clock(shard.core_start)}–{fine_clock(shard.core_end)}）"
            + (f"，章节：{shard.title}" if shard.title else ""),
        ]
        if shard_cuts:
            header_lines.append("本分片镜头切点：" + "、".join(fine_clock(c) for c in shard_cuts[:16]))
        if shard_texts:
            header_lines.append("本分片同步语音与画面文字：\n" + "\n".join(shard_texts))
        else:
            header_lines.append("本分片无识别到的语音或画面文字。")
        anchors_blob = board.format_anchors(exclude_shard=shard.index)
        if anchors_blob:
            header_lines.append(anchors_blob)

        user_parts: list[dict] = [{"type": "text", "text": "\n".join(header_lines)}]
        if init_pairs:
            img_msg = await asyncio.to_thread(image_message, init_pairs)
            user_parts.extend(img_msg["content"])
        if attachments:
            user_parts.extend(attachments)
        user_parts.append({"type": "text", "text": f"用户问题：{question}\n请预览本分片；仅当初始帧与字幕无法确认关键画面细节时才调用一次工具。"})

        messages: list[dict] = [
            {"role": "system", "content": worker_sys},
            {"role": "user", "content": user_parts},
        ]

        digest = ""
        # An abandoned attempt may not leave hints or tie-break instructions for other chapters.
        provisional = SwarmBoard(video_id=job.id, video_duration=vid_dur)
        try:
            for r_idx in range(worker_rounds + 1):
                # Keep `tools=worker_tool_defs` constant across all rounds so cloud Prompt Prefix Cache hits!
                choice_mode = None if r_idx < worker_rounds else "none"
                reply_text, usage = await _call_worker_llm(
                    messages, f"{w_cid}_m{r_idx}", tools=worker_tool_defs, tool_choice=choice_mode,
                )
                asked = [c for c in usage.tool_calls if c.name in worker_names] if choice_mode is None else []
                if not asked:
                    digest = sanitize_live_cot(reply_text, TOOL_MARKUP)
                    break

                provisional.ingest_signals(shard, reply_text)
                messages.append(assistant_message(reply_text, asked, usage.reasoning))
                round_images: list[tuple[str, Path]] = []
                for call in asked:
                    c_args = dict(call.arguments or {})
                    if call.name == "post_board_anchor":
                        t_val = parse_time(c_args.get("timestamp")) or shard.core_start
                        posted = bool(c_args.get("anchor")) and provisional.post_anchor(shard.index, t_val, str(c_args["anchor"]))
                        if c_args.get("conflict_reason"):
                            ca = parse_time(c_args.get("conflict_start"))
                            cb = parse_time(c_args.get("conflict_end"))
                            provisional.flag_conflict(
                                shard.index,
                                ca if ca is not None else max(shard.start_sec, t_val - 1.5),
                                cb if cb is not None else min(shard.end_sec, t_val + 2.0),
                                str(c_args["conflict_reason"]),
                            )
                        res = ToolResult("已同步至蜂群共享看板。" if posted or c_args.get("conflict_reason") else "看板已有同类线索。", "看板更新", 1)
                    else:
                        tool_calls += 1
                        steps += 1
                        sub_tid = f"tool_s{shard.index}_{tool_calls}"
                        trace_name = ALL_TRACE_NAMES.get(call.name, call.name)
                        event_queue.put_nowait(tool_ev(sub_tid, "started", tool_name=trace_name))
                        visible_args = {k: v for k, v in c_args.items() if k not in {"note", "observation", "remaining_uncertainties"}}
                        event_queue.put_nowait(tool_ev(sub_tid, "input", input={"kind": "params", "params": visible_args}))
                        res, reused = await inspections.read(shard, shard_tools, call.name, c_args)
                        inspection = tool_ev(sub_tid, "output", stdout=res.text,
                                             data={**res.data, "reused": reused}, exit_code=int(res.error))
                        inspected.extend(tool_materials(trace_name, inspection))
                        event_queue.put_nowait(inspection)
                        event_queue.put_nowait(tool_ev(sub_tid, "completed", result_count=res.count))

                    peer_anchors = board.format_anchors(exclude_shard=shard.index)
                    reply_blob = f"{res.text}\n{peer_anchors}".strip() if peer_anchors else res.text
                    messages.append(tool_message(call, reply_blob))
                    for label, path in res.images:
                        if path not in sent_paths:
                            sent_paths.add(path)
                            round_images.append((label, path))

                if round_images:
                    messages.append(await asyncio.to_thread(image_message, round_images))
                if r_idx == worker_rounds - 1:
                    messages.append({
                        "role": "user",
                        "content": "本分片取证结束。请直接输出 1–3 条本分片客观发现摘要（带 [画面 mm:ss] / [原声 mm:ss] 引用）。",
                    })

            if not digest.strip():
                return "pending"
            for idx, when, note in provisional.anchors:
                if shard.start_sec <= when <= shard.end_sec:
                    board.post_anchor(idx, when, note)
            for idx, a, b, reason in provisional.conflicts:
                if shard.start_sec <= a <= b <= shard.end_sec:
                    board.flag_conflict(idx, a, b, reason)
            cleaned_digest = board.merge_shard(
                shard, shard_state, digest, initial_visual_count=initial_visual_count,
            )
            obs_frames = shard_state.observation_frames(shard.start_sec, shard.end_sec, shard_state.recent_visuals)
            if cleaned_digest:
                title = f"分片 {shard.index}/{shard.total} 预览 · {clock(shard.start_sec)}–{clock(shard.end_sec)}"
                if shard.title:
                    title += f" · {shard.title}"
                completed_observations[shard.index] = (title, cleaned_digest, obs_frames)

            worker_outputs[shard.index] = (
                cleaned_digest, {"frames": init_urls, "secs": init_secs, "evidences": len(shard_state.evidence_pool)},
                raw_rows + init_frames, inspected,
            )
            return "succeeded"
        finally:
            messages.clear()

    def _finish(shard: ShardSpec, status: str, error: LLMError | None) -> None:
        _start(shard)
        w_cid = _shard_call_id(shard.index)
        digest, data, materials, inspected = worker_outputs.pop(shard.index, ("", {}, [], []))
        if error:
            worker_errors[shard.index] = error
            board.failed_shards.append(shard)
        elif status == "succeeded":
            sources.commit(shard, materials)
            readings.extend(sources.inspections(shard, inspected))
        sources.statuses[shard.index] = status
        progress = sources.progress()
        data.update(shard=shard.index, start=shard.start_sec, end=shard.end_sec,
                    chapter_id=shard.chapter_id, index_version=shard.index_version,
                    chapter_status=status, swarm_progress=progress)
        note = "待补原片材料，未形成结论" if status == "pending" else "本分片无新增关键视觉变化"
        event_queue.put_nowait(tool_ev(w_cid, "output", data=data, stdout="" if error else digest or note,
                                      stderr=error.message if error else "", exit_code=int(bool(error))))
        event_queue.put_nowait(tool_ev(w_cid, "completed", result_count=len(sources.refs[shard.index]),
                                      swarm_progress=progress))

    async def _drive_workers() -> None:
        try:
            await drive_chapters(
                active_shards, concurrency_limit, sources.priority, _run_shard_worker, _finish,
                wait_for_change=lambda: job.wait_events(len(job.events), timeout=1.0),
                worker_timeout=min(ANSWER_TIMEOUT, getattr(worker_client.config, "first_token_timeout", FIRST_TOKEN_TIMEOUT)),
            )
        finally:
            event_queue.put_nowait(None)

    driver = asyncio.create_task(_drive_workers())
    shard_progress = SwarmShardProgress(
        [_shard_call_id(s.index) for s in active_shards],
        total_shards=len(shards),
        skipped_shards=len(skipped_shards),
    )
    try:
        while (ev := await event_queue.get()) is not None:
            progress_ev = shard_progress.observe(ev)
            if progress_ev is not None:
                packet = ev.pop("swarm_progress")
                counts = packet["task_progress"]
                progress_ev.update(packet)
                progress_ev["step"] = (
                    f"蜂群任务 {counts['completed_shards']}/{counts['active_shards']} · "
                    f"成功 {counts['succeeded_chapters']} · 待补 {counts['pending_chapters']} · "
                    f"失败 {counts['failed_chapters']} · 原片材料覆盖 {len(packet['coverage_ranges'])} 处"
                )
                yield progress_ev
            yield ev
        await driver

        _, snapshot, readings = await asyncio.to_thread(sources.publication, readings)
        # ActiveVideoTools tracks a requested viewing window, whereas a swarm receipt
        # records the actual returned frames. Keep both summary surfaces consistent.
        board.state.seen_spans = sorted({(m.start, m.end) for _, m in sources.receipts.values() if m.kind == "raw_frame"})
        tool_calls -= inspections.reused + inspections.blocked
        snapshot["reused_tool_calls"] = inspections.reused
        if live_observations:
            for shard in active_shards:
                if shard.index in completed_observations:
                    obs_title, obs_note, obs_frames = completed_observations[shard.index]
                    obs_id = f"swarm-observe-{shard.index}"
                    yield {"type": "assistant.observation.delta", "id": obs_id, "title": obs_title, "delta": obs_note}
                    done_ev: dict = {"type": "assistant.observation.completed", "id": obs_id, "status": "done"}
                    if obs_frames:
                        done_ev["frames"] = obs_frames
                    yield done_ev

        # ── Phase 3: Shared Board Consolidation & Zero-Pixel / Tie-Breaker @verifier ──────
        steps += 1
        yield {"type": "progress.update", "step": "汇总共享证据看板并去重重叠区间", "percent": 78}
        yield tool_ev("swarm_board", "started", tool_name="swarm.board")
        yield tool_ev("swarm_board", "input", input={"kind": "params", "params": {
            "shards": len(shards),
            "active_shards": len(active_shards),
        }})
        board_stdout = (
            f"归档观察 {len(board.state.memory_chain)} 条 · 精细证据 {len(board.state.evidence_pool)} 条"
            f" · 全局锚点 {len(board.anchors)} 条 · 重叠区去重 {board.deduped_count} 项"
        )
        if skipped_shards:
            board_stdout += f" · 预筛跳过 {len(skipped_shards)} 片"
        yield tool_ev("swarm_board", "output", stdout=board_stdout, data={
            "swarm": snapshot,
            "memories": len(board.state.memory_chain),
            "evidences": len(board.state.evidence_pool),
            "anchors": len(board.anchors),
            "deduped": board.deduped_count,
            "skipped": len(skipped_shards),
        }, exit_code=0)
        yield tool_ev("swarm_board", "completed", result_count=len(board.state.memory_chain))

        if len(worker_errors) == len(active_shards):
            first_err = next(iter(worker_errors.values()))
            yield {
                "type": "run.error",
                "code": first_err.code,
                "swarm": snapshot,
                "message": first_err.message,
                "retryable": first_err.retryable,
                "model": fallback_to or model,
                "usage": total_usage(),
            }
            return

        def missing_banner():
            pending = [s for s in active_shards if sources.statuses[s.index] == "pending"]
            banner = []
            for group, reason in ((pending, "待补原片材料"), (board.failed_shards, "预览失败")):
                if group:
                    windows = "、".join(f"{clock(s.core_start)}–{clock(s.core_end)}" for s in group)
                    banner.append(f"时间片 {windows} {reason}，未形成结论。")
            return "\n".join(banner)

        if not snapshot["materials"]:
            yield {"type": "assistant.message.delta", "delta": missing_banner()}
            report = verify_answer_claims(job, "", path="swarm")
            report.pop("answer")
            yield {"type": "run.completed", "steps": steps, "usage": total_usage(), "model": model,
                   "elapsed_ms": round((time.perf_counter() - started) * 1000), "tool_calls": tool_calls,
                   "summary": "尚无原片材料可供核验", "swarm": snapshot,
                   "claim_verification": report}
            return

        text_conflicts = sum(link["kind"] == "conflict" for link in snapshot["links"])
        distinct_choices = set(board.shard_choices.values())
        conflict_target: tuple[float, float, str] | None = None
        if board.conflicts:
            _, ca, cb, creason = board.conflicts[0]
            conflict_target = (ca, cb, creason)
        elif len(distinct_choices) >= 2:
            ordered_c = sorted(board.shard_choices)
            s_idx = ordered_c[0]
            boundary_t = shards[min(s_idx - 1, len(shards) - 1)].core_end
            ca = max(0.0, round(boundary_t - 2.0, 2))
            cb = min(vid_dur, round(boundary_t + 2.5, 2))
            conflict_target = (ca, cb, f"分片间初步判断存在差异（{' vs '.join(sorted(distinct_choices))}）")

        steps += 1
        yield {"type": "progress.update", "step": "独立验证代理（@verifier）跨片核验", "percent": 84}
        yield tool_ev("swarm_verify", "started", tool_name="swarm.verify")
        yield tool_ev("swarm_verify", "input", input={"kind": "params", "params": {
            "conflicts": len(board.conflicts) + text_conflicts,
            "failed_shards": len(board.failed_shards),
        }})

        tie_texts: list[str] = []
        tie_images: list[tuple[str, Path]] = []
        tie_readings = []
        if conflict_target is None:
            board.state.stages_agreed = not text_conflicts
            check_note = (f"有 {text_conflicts} 组原文说法可能矛盾，逐条核对两处来源"
                          if text_conflicts else "分片未报告边界争议，先汇总再逐条回原片核验")
            yield tool_ev(
                "swarm_verify",
                "output",
                stdout=check_note,
                data={"agree": not text_conflicts, "text_conflicts": text_conflicts, "zero_pixel": True},
                exit_code=0,
            )
            yield tool_ev("swarm_verify", "completed", result_count=1)
        else:
            c_start, c_end, c_reason = conflict_target
            board.state.stages_agreed = False
            board.state.conflict_window = (c_start, c_end)
            board.state.conflict_reason = c_reason
            use_calib = is_global_q
            verify_tool = "run_perception_calibration" if use_calib else "rewind_and_slowmo"
            yield tool_ev(
                "swarm_verify",
                "output",
                stdout=f"检测到边界疑点（{c_reason}），对 {fine_clock(c_start)}–{fine_clock(c_end)} 触发定点复核",
                data={"agree": False, "conflict_window": [c_start, c_end], "tool": verify_tool},
                exit_code=0,
            )
            yield tool_ev("swarm_verify", "completed", result_count=1)

            tie_state = VideoAgentState(video_id=job.id, video_duration=vid_dur, cursor_sec=vid_dur, watched_until_sec=vid_dur)
            tie_tools = ActiveVideoTools(
                AgentTools(job, decider=decider, llm=client, scope=inspect_scope), tie_state,
                allow_unwatched=True, pause_width=PAUSE_WIDTH,
            )
            tool_calls += 1
            steps += 1
            vcid = f"tool_verify_{tool_calls}"
            yield tool_ev(vcid, "started", tool_name=ALL_TRACE_NAMES[verify_tool])
            v_params = {"start_sec": c_start, "end_sec": c_end, "reason": c_reason}
            yield tool_ev(vcid, "input", input={"kind": "params", "params": v_params})
            if use_calib:
                vres = await tie_tools.run_perception_calibration(start_sec=c_start, end_sec=c_end, mode="auto")
            else:
                vres = await tie_tools.rewind_and_slowmo(start_sec=c_start, end_sec=c_end, fps=8.0)
            if vres.error:
                mid_t = round((c_start + c_end) / 2.0, 2)
                vres = await tie_tools.pause_at(timestamp=mid_t)
            inspection = tool_ev(vcid, "output", stdout=vres.text, data=vres.data, exit_code=int(vres.error))
            tie_readings = tool_materials(ALL_TRACE_NAMES[verify_tool], inspection)
            readings.extend(tie_readings)
            yield inspection
            yield tool_ev(vcid, "completed", result_count=vres.count)
            if not vres.error:
                tie_texts.append(vres.text)
                tie_images.extend(vres.images[:6])
                for m in tie_readings:
                    if m.kind == "raw_frame":
                        board.state.record_seen_span(m.start, m.end)

        # Build `@verifier` synthesis payload:
        #   - Zero-pixel & zero-full-transcript fast-path when `conflict_target is None`;
        #   - Targeted conflict-window frames + local 30s text slice only when a conflict exists.
        coverage = job.coverage()
        meta = [
            f"视频标题：{job.video.title}",
            f"视频总时长：{clock(vid_dur)}（{vid_dur:.1f}s） · 蜂群切片：{len(shards)} 片（活跃预览 {len(active_shards)} 片）",
        ]
        if job.video.description:
            meta.append(f"简介：{job.video.description[:400]}")
        if coverage["missing_ranges"]:
            gaps = "、".join(f"{clock(a)}–{clock(b)}" for a, b in coverage["missing_ranges"])
            meta.append(f"未取到画面的时段：{gaps}")
        if board.failed_shards:
            unverified = "、".join(f"{clock(s.core_start)}–{clock(s.core_end)}" for s in board.failed_shards)
            meta.append(f"预览未完成的分片时段（请勿编造该区间内容）：{unverified}")
        warn = speech_warning(job)
        if warn:
            meta.append(warn)
        meta.append(sources.timeline(snapshot))
        all_anchors = board.format_anchors()
        if all_anchors:
            meta.append(all_anchors)
        shard_digests = board.format_shard_digests()
        if shard_digests:
            meta.append(shard_digests)

        pruned = board.state.pruned_evidence(max_items=6, max_images=6)
        timeline_sheet = board.state.format_blind_timeline(pruned)

        synth_content: list[dict] = [{"type": "text", "text": "\n".join(meta)}]
        if not board.state.memory_chain and not board.shard_notes:
            # Safety fallback only when every active worker returned empty text
            t_lines = [f"[{fine_clock(st)}] {txt}" for st, _, txt in rows(job.transcript)]
            if t_lines:
                sampled = balanced_lines(t_lines, min(2400, max_transcript_chars()))
                synth_content.append({"type": "text", "text": "语音转写摘录：\n" + "\n".join(sampled)})
        elif conflict_target is not None:
            c_start, c_end, _ = conflict_target
            local_texts = _window_text_slice(
                AgentTools(job), max(0.0, c_start - 15.0), min(vid_dur, c_end + 15.0), max_chars=2400,
            )
            if local_texts:
                synth_content.append({"type": "text", "text": "争议边界前后同步语音与画面文字：\n" + "\n".join(local_texts)})

        synth_content.append({"type": "text", "text": timeline_sheet})
        if tie_texts:
            synth_content.append({"type": "text", "text": "【独立验证代理定点复核结果】：\n" + "\n\n".join(tie_texts)})

        if conflict_target is not None:
            c_start, c_end, _ = conflict_target
            seen_paths: set[Path] = set()
            conflict_pairs: list[tuple[str, Path]] = []
            for lbl, p in tie_images:
                if p.is_file() and p not in seen_paths:
                    seen_paths.add(p)
                    conflict_pairs.append((f"独立复核画面 · {lbl}", p))
            for ev in pruned:
                if ev.end_sec < c_start - 5.0 or ev.start_sec > c_end + 5.0:
                    continue
                for lbl, p in ev.images[:1]:
                    if p.is_file() and p not in seen_paths and len(conflict_pairs) < 6:
                        seen_paths.add(p)
                        conflict_pairs.append((f"争议区证据 [{ev.evidence_id}] {lbl}", p))
            if conflict_pairs:
                synth_content.extend((await asyncio.to_thread(image_message, conflict_pairs))["content"])

        if attachments:
            synth_content.extend(attachments)
        synth_content.append({"type": "text", "text": f"请综合核验以上蜂群看板证据并回答用户问题：\n{question}"})

        synth_messages: list[dict] = [
            {"role": "system", "content": VERIFIER_SYSTEM_PROMPT},
            *past,
            {"role": "user", "content": synth_content},
        ]

        yield {"type": "progress.update", "step": "汇总蜂群验证结论并生成回答", "percent": 92}
        steps += 1
        final_usage = Usage()
        raw_chunks: list[str] = []
        try:
            async with aclosing(stream_with_model_steps(
                client, synth_messages, final_usage, call_id="swarm_synth", max_tokens=output_limit, tools=None,
            )) as stream:
                async for item in stream:
                    if not isinstance(item, str):
                        yield item
                        continue
                    raw_chunks.append(item)
        except LLMError as err:
            record_usage(final_usage)
            yield {
                "type": "run.error",
                "code": err.code,
                "message": err.message,
                "retryable": err.retryable,
                "model": fallback_to or model,
                "usage": total_usage(),
            }
            return
        record_usage(final_usage)

        _, final_text = split_cot_and_answer("".join(raw_chunks))
        if TOOL_MARKUP.search(final_text):
            final_text = LEAKED

        board.state.final_answer = final_text
        previous = final_text
        for idx in range(CONTINUATIONS):
            if final_usage.finish_reason != "length" or not previous:
                break
            synth_messages.append({"role": "assistant", "content": previous})
            synth_messages.append({"role": "user", "content": CONTINUE})
            cont_u, cont_chunks = Usage(), []
            try:
                async with aclosing(stream_with_model_steps(
                    client, synth_messages, cont_u, call_id=f"swarm_continue_{idx}", max_tokens=output_limit,
                )) as stream:
                    async for item in stream:
                        if isinstance(item, str):
                            cont_chunks.append(item)
                        else:
                            yield item
            except LLMError:
                record_usage(cont_u)
                break
            record_usage(cont_u)
            previous = "".join(cont_chunks)
            board.state.final_answer += previous
            final_usage = cont_u

        # Agreement selects a synthesis strategy, never a publication verdict.
        path = "auto_overview" if question.strip() == IMPORT_OVERVIEW_PROMPT else "swarm"
        current_job, snapshot, readings = await asyncio.to_thread(sources.publication, readings)
        snapshot["reused_tool_calls"] = inspections.reused
        text_conflicts = sum(link["kind"] == "conflict" for link in snapshot["links"])
        board.state.seen_spans = sorted({(m.start, m.end) for _, m in sources.receipts.values() if m.kind == "raw_frame"})
        for m in tie_readings:
            if m.kind == "raw_frame" and m in readings:
                board.state.record_seen_span(m.start, m.end)
        report = await asyncio.to_thread(verify_answer_claims, current_job, board.state.final_answer,
                                         path=path, materials=readings, recheck_fn=recheck_fn,
                                         max_rechecks=max_rechecks)
        board.state.final_answer = report.pop("answer")
        if banner := missing_banner():
            board.state.final_answer = banner + "\n\n" + board.state.final_answer
        if board.state.final_answer:
            yield {"type": "assistant.message.delta", "delta": board.state.final_answer}

        totals = total_usage()
        shown_p = totals["prompt"] if totals["prompt"] is not None else prompt_tokens
        shown_c = totals["completion"] if totals["completion"] is not None else completion_tokens
        effective_model = fallback_to or model
        model_label = f"{fallback_from or model} → {fallback_to}（本地回退云端）" if fallback_to else model
        if worker_model_name != model:
            model_label = f"{model_label}（子代理 {worker_model_name}）"
        verdict_note = (
            f"冲突复核（{fine_clock(board.state.conflict_window[0])}–{fine_clock(board.state.conflict_window[1])}）"
            if board.state.conflict_window else f"原文疑似冲突 {text_conflicts} 组" if text_conflicts else "分片未报告冲突"
        )
        if report["blocked"]:
            verdict_note += " · 含未证实结论"
        completed_shards = snapshot["task_progress"]["succeeded_chapters"]
        shard_note = (
            f"蜂群并行 {completed_shards}/{len(active_shards)} 活跃片（总 {len(shards)} 片，预筛跳过 {len(skipped_shards)} 片，并发 {concurrency_limit}）"
            if skipped_shards else f"蜂群并行 {completed_shards}/{len(shards)} 片（并发 {concurrency_limit}）"
        )
        cache_note = f"（命中缓存 {cached_tokens}）" if cached_tokens else ""
        completed = {
            "type": "run.completed",
            "steps": steps,
            "elapsed_ms": round((time.perf_counter() - started) * 1000),
            "model": effective_model,
            "usage": totals,
            "tool_calls": tool_calls,
            "agent_state": board.state.as_summary_dict(),
            "claim_verification": report,
            "swarm": snapshot,
            "summary": (
                f"{shard_note} · 看板观察 {len(board.state.memory_chain)} 条 · 证据池 {len(board.state.evidence_pool)} 条"
                f" · {verdict_note} · {model_label} · 输入 {shown_p}{cache_note} · 输出 {shown_c} tokens"
            ),
        }
        if fallback_to:
            completed["fallback"] = {"from": fallback_from or model, "to": fallback_to}
        yield completed
    finally:
        if not driver.done():
            driver.cancel()
            await asyncio.gather(driver, return_exceptions=True)
        if owns_worker_client:
            await worker_client.aclose()
