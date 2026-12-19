"""Interactive playback control & perception calibration tools with ReViSe POHUR state binding.

Exposes seven peer tools to the agent so it watches video progressively like a human viewer:
  1. `step_forward(duration, fps, observation, confidence, impression, uncertainties, next_reason)`
  2. `pause_at(timestamp, run_ocr, observation, target_uncertainty)`
  3. `fast_forward(to_sec, skip_seconds, reason, observation, impression, uncertainties, next_reason)`
  4. `rewind_and_slowmo(start_sec, end_sec, fps, target_uncertainty)`
  5. `crop_and_zoom(timestamp, bbox, target_uncertainty)`
  6. `run_perception_calibration(start_sec, end_sec, mode, target_uncertainty)`
  7. `save_evidence(start_sec, end_sec, note, confidence, attach_visual, resolved_uncertainty, remaining_uncertainties)`

Wraps existing media & perception primitives (`frames/grabber.py`, `frames/replay.py`,
`frames/cuts.py`, `frames/instruments.py`, `screentext/ocr.py`, `chapters/`) while enforcing
causal playhead ordering, duplicate-interval IoU circuit breakers, and POHUR uncertainty tracking.
"""
from __future__ import annotations

import asyncio
import hashlib
import math
import re
from pathlib import Path
from typing import TYPE_CHECKING

from modules.frames import cuts
from modules.frames.grabber import DETAIL_WIDTH
from modules.frames import replay as slowmo

from .state import VideoAgentState, clock, fine_clock

if TYPE_CHECKING:
    from .tools import AgentTools, ToolResult

MAX_STEP_FRAMES = 6
MIN_STEP_DURATION = 1.0
MAX_STEP_DURATION = 30.0
MAX_FAST_FORWARD_SPAN = 180.0
MIN_STEP_FPS = 0.2
MAX_STEP_FPS = 3.0
MAX_EVIDENCE_POOL_CAP = 12
MIN_CROP_TARGET_WIDTH = 480
MAX_CROP_TARGET_WIDTH = 960
OBSERVATION_TIME = r"\d+:\d{2}(?::\d{2})?(?:\.\d+)?"
OBSERVATION_PREFIX = re.compile(
    rf"^\s*(?:[-*]\s+)?({OBSERVATION_TIME})(?:\s*[-–—~～至到]\s*({OBSERVATION_TIME}))?(?=\s|[：:]|$)"
)


def observation_in_window(text: str, start: float, end: float) -> bool:
    from .evidence import parse, seconds

    prefix = OBSERVATION_PREFIX.match(text)
    stamps = [seconds(stamp) for stamp in prefix.groups() if stamp] if prefix else []
    for citation in parse(text):
        if citation["kind"] in {"frame", "speech", "screentext", "moment"}:
            stamps.extend((citation["start"], citation["end"]))
    # Evidence labels can round a sample time to a whole second.
    return all(stamp is not None and start - 0.75 <= stamp <= end + 0.75 for stamp in stamps)


def default_step_duration(video_duration: float) -> float:
    """Adaptive step span: short clips (4–15s) advance in ~3 sequential steps,
    medium clips step in ~6–15s windows, and multi-minute tutorials scale up to 30s."""
    if video_duration <= 0:
        return 4.0
    if video_duration <= 15.0:
        return round(max(1.5, video_duration / 3.0), 2)
    if video_duration <= 60.0:
        return round(max(4.0, video_duration / 4.0), 2)
    if video_duration <= 180.0:
        return min(18.0, round(video_duration / 8.0, 1))
    return min(MAX_STEP_DURATION, round(video_duration / 12.0, 1))


def default_step_fps(span: float) -> float:
    """Default low-fps rate (~3–4 frames per forward window)."""
    if span <= 0:
        return 1.0
    return round(min(MAX_STEP_FPS, max(MIN_STEP_FPS, 3.0 / span)), 2)


ACTIVE_TRACE_NAMES = {
    "step_forward": "player.step_forward",
    "pause_at": "player.pause_at",
    "fast_forward": "player.fast_forward",
    "scout_timeline": "timeline.scout",
    "rewind_and_slowmo": "player.rewind_slowmo",
    "crop_and_zoom": "player.crop_zoom",
    "run_perception_calibration": "perception.calibrate",
    "save_evidence": "evidence.save",
}

ACTIVE_ARGS = {
    "step_forward": ("duration", "fps", "observation", "confidence", "impression", "uncertainties", "next_reason"),
    "pause_at": ("timestamp", "run_ocr", "observation", "target_uncertainty"),
    "fast_forward": ("to_sec", "skip_seconds", "reason", "observation", "impression", "uncertainties", "next_reason"),
    "scout_timeline": ("query", "start_sec", "end_sec", "top_k", "target_uncertainty"),
    "rewind_and_slowmo": ("start_sec", "end_sec", "fps", "target_uncertainty"),
    "crop_and_zoom": ("timestamp", "bbox", "target_uncertainty"),
    "run_perception_calibration": ("start_sec", "end_sec", "mode", "target_uncertainty"),
    "save_evidence": ("start_sec", "end_sec", "note", "confidence", "attach_visual", "resolved_uncertainty", "remaining_uncertainties"),
}

ACTIVE_VIDEO_DEFINITIONS = [
    {"type": "function", "function": {
        "name": "step_forward",
        "description": "从当前游标向后顺序观看一段视频（返回低帧率画面与同步语音/字幕），并提交上一段观察 O、全局印象 H、待确认盲点 U 与下一步意图 R（勿提前写选项字母）。",
        "parameters": {
            "type": "object",
            "properties": {
                "duration": {"type": "number", "description": "推进秒数（不填按时长自动选步长）"},
                "fps": {"type": "number", "description": f"每秒抽帧数（最高 {MAX_STEP_FPS:g}，每步最多 {MAX_STEP_FRAMES} 帧）"},
                "observation": {"type": "string", "description": "O：上一段已看画面的客观事实归档（首步留空，禁写选项字母）"},
                "confidence": {"type": "number", "description": "观察确定度 0.0–1.0"},
                "impression": {"type": "string", "description": "H：串联已看证据的全局印象摘要"},
                "uncertainties": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "U：待确认盲点列表；全部清零传 []",
                },
                "next_reason": {"type": "string", "description": "R：下一步要验证的线索"},
            },
        },
    }},
    {"type": "function", "function": {
        "name": "pause_at",
        "description": "在已看进度内的精确时刻暂停定格，拉取高清原帧并可选单帧文字与 bbox 检测。",
        "parameters": {
            "type": "object",
            "properties": {
                "timestamp": {"type": ["number", "string"], "description": "定格时间（秒数或 mm:ss，须在已看范围内）"},
                "run_ocr": {"type": "boolean", "description": "是否做本机文字与 bbox 识别，默认 false"},
                "observation": {"type": "string", "description": "可选：顺带归档上一段客观观察"},
                "target_uncertainty": {"type": "string", "description": "本次定格拟核实的盲点"},
            },
            "required": ["timestamp"],
        },
    }},
    {"type": "function", "function": {
        "name": "fast_forward",
        "description": f"快进跳过无关片段（单次最多 {int(MAX_FAST_FORWARD_SPAN)} 秒），返回跳过区间的章节/切镜/语音速览与落地帧。",
        "parameters": {
            "type": "object",
            "properties": {
                "to_sec": {"type": ["number", "string"], "description": "目标时间（秒数或 mm:ss，须大于当前游标）"},
                "skip_seconds": {"type": "number", "description": "或向后跳过的秒数"},
                "reason": {"type": "string", "description": "快进原因"},
                "observation": {"type": "string", "description": "O：快进前对上一段的客观观察归档"},
                "impression": {"type": "string", "description": "H：更新后的全局印象"},
                "uncertainties": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "U：待确认盲点列表；清零传 []",
                },
                "next_reason": {"type": "string", "description": "R：快进落地后拟核实的线索"},
            },
        },
    }},
    {"type": "function", "function": {
        "name": "scout_timeline",
        "description": "在全片或指定时段检索字幕、章节与已抽关键帧索引，返回候选时间窗。向量候选必须回看原画面核实。",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "关键词或原话短语（留空返回章节、切镜与语音路标概览）"},
                "start_sec": {"type": ["number", "string"], "description": "起始时间（默认 00:00，支持跨未来探路）"},
                "end_sec": {"type": ["number", "string"], "description": "结束时间（默认片尾）"},
                "top_k": {"type": "integer", "description": "返回候选锚点数（1–12，默认 8）"},
                "target_uncertainty": {"type": "string", "description": "拟定位的盲点 U"},
            },
        },
    }},
    {"type": "function", "function": {
        "name": "rewind_and_slowmo",
        "description": f"对已看片段提高帧率慢放回看（最长 {int(slowmo.MAX_SPAN)} 秒、最高 {int(slowmo.MAX_FPS)} fps、最多 {slowmo.MAX_FRAMES} 帧，按时间升序标精确秒数），核实快速动作先后与细节。",
        "parameters": {
            "type": "object",
            "properties": {
                "start_sec": {"type": ["number", "string"], "description": "起始时间（秒数或 mm:ss）"},
                "end_sec": {"type": ["number", "string"], "description": "结束时间（秒数或 mm:ss）"},
                "fps": {"type": "number", "description": "慢放帧率（默认自动加密）"},
                "target_uncertainty": {"type": "string", "description": "拟消解的盲点"},
            },
            "required": ["start_sec", "end_sec"],
        },
    }},
    {"type": "function", "function": {
        "name": "crop_and_zoom",
        "description": "对已看时刻的局部区域高清裁剪放大，确认小字参数、图标或接触细节。",
        "parameters": {
            "type": "object",
            "properties": {
                "timestamp": {"type": ["number", "string"], "description": "时间点（秒数或 mm:ss）"},
                "bbox": {
                    "type": "array",
                    "items": {"type": "number"},
                    "minItems": 4,
                    "maxItems": 4,
                    "description": "归一化裁剪框 [x1, y1, x2, y2]（0.0–1.0）",
                },
                "target_uncertainty": {"type": "string", "description": "拟确认的局部盲点"},
            },
            "required": ["timestamp", "bbox"],
        },
    }},
    {"type": "function", "function": {
        "name": "run_perception_calibration",
        "description": "对已看时段运行感知校准仪器：auto 完整运镜+峰值计数（附热力图与轨迹图）；motion_count 重复动作计数；camera_motion 镜头运动；screen_ocr 本机文字检测。",
        "parameters": {
            "type": "object",
            "properties": {
                "start_sec": {"type": ["number", "string"], "description": "起始时间（秒数或 mm:ss）"},
                "end_sec": {"type": ["number", "string"], "description": "结束时间（秒数或 mm:ss）"},
                "mode": {
                    "type": "string",
                    "enum": ["auto", "motion_count", "camera_motion", "screen_ocr"],
                    "description": "auto | motion_count | camera_motion | screen_ocr",
                },
                "target_uncertainty": {"type": "string", "description": "拟校准的计数/运镜/文字盲点"},
            },
            "required": ["start_sec", "end_sec"],
        },
    }},
    {"type": "function", "function": {
        "name": "save_evidence",
        "description": "将已确认的客观画面事实、关键帧/放大图及校准读数存入 evidence_pool，并更新盲点 U（note 禁写选项字母）。",
        "parameters": {
            "type": "object",
            "properties": {
                "start_sec": {"type": ["number", "string"], "description": "起始时间（秒数或 mm:ss）"},
                "end_sec": {"type": ["number", "string"], "description": "结束时间（秒数或 mm:ss）"},
                "note": {"type": "string", "description": "客观证据描述（带时间与量化读数）"},
                "confidence": {"type": "number", "description": "可靠度 0.0–1.0，默认 0.9"},
                "attach_visual": {"type": "boolean", "description": "是否关联该时段最近查看画面，默认 true"},
                "resolved_uncertainty": {"type": "string", "description": "已解决的盲点（全部解决可填 '全部'）"},
                "remaining_uncertainties": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "剩余待确认盲点 U（全部清零传 []）",
                },
            },
            "required": ["start_sec", "end_sec", "note"],
        },
    }},
]


def _normalize_bbox(bbox) -> tuple[float, float, float, float] | None:
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
        return None
    try:
        vals = [float(v) for v in bbox]
    except (TypeError, ValueError):
        return None
    if any(math.isnan(v) or math.isinf(v) for v in vals):
        return None
    scale = 1000.0 if max(abs(v) for v in vals) > 1.5 else 1.0
    x1, y1, x2, y2 = [max(0.0, min(1.0, v / scale)) for v in vals]
    if x2 < x1:
        x1, x2 = x2, x1
    if y2 < y1:
        y1, y2 = y2, y1
    if (x2 - x1) < 0.04 or (y2 - y1) < 0.04:
        cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
        half_w = max(0.05, (x2 - x1) / 2.0)
        half_h = max(0.05, (y2 - y1) / 2.0)
        x1, x2 = max(0.0, cx - half_w), min(1.0, cx + half_w)
        y1, y2 = max(0.0, cy - half_h), min(1.0, cy + half_h)
    return round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)


def _window_text_slice(tools: "AgentTools", a: float, b: float, *, max_chars: int = 1200) -> list[str]:
    """Timed speech & on-screen captions strictly overlapping [a, b] for causal online playback."""
    picked = [x for x in tools._texts() if x[1] >= a - 0.3 and x[0] <= b + 0.3]
    out: list[str] = []
    used = 0
    for start, _end, text, src in picked:
        prefix = "〔画面字〕" if src == "screen" else "〔原声〕"
        line = f"[{clock(start)}] {prefix}{text}"
        if used + len(line) > max_chars:
            out.append("…（本段其余字幕可按需用 pause_at 查看）")
            break
        out.append(line)
        used += len(line)
    return out


def _shot_cuts_in_window(root: Path, a: float, b: float) -> list[float]:
    record = cuts.load(root) or {}
    if record.get("status") != "done":
        return []
    return [round(float(c), 2) for c in (record.get("cuts") or []) if a < float(c) < b]


def _chapters_in_window(root: Path, a: float, b: float) -> list[str]:
    from modules.chapters import load as load_chapters

    record = load_chapters(root) or {}
    if record.get("status") != "done":
        return []
    out = []
    for ch in record.get("chapters") or []:
        cs, ce = float(ch.get("start", 0)), float(ch.get("end", 0))
        if ce >= a and cs <= b:
            out.append(f"[{clock(cs)}–{clock(ce)}] {ch.get('title', '')}")
    return out


class ActiveVideoTools:
    """Stateful wrapper binding `AgentTools` to a `VideoAgentState` instance."""

    def __init__(self, base: "AgentTools", state: VideoAgentState, *,
                 allow_unwatched: bool = False, window_bounds: tuple[float, float] | None = None,
                 pause_width: int = DETAIL_WIDTH):
        self.base = base
        self.job = base.job
        self.state = state
        self.allow_unwatched = allow_unwatched
        self.window_bounds = window_bounds
        self.pause_width = pause_width
        self._stream_unreachable = False

    def _window_end(self) -> float:
        vid_dur = float(self.job.video.duration or 0.0)
        if self.window_bounds is not None:
            return min(vid_dur, self.window_bounds[1]) if vid_dur > 0 else self.window_bounds[1]
        return vid_dur

    def definitions(self, *, include_transcript_search: bool = False, include_web: bool = False,
                    papers: bool = False, audience: tuple[str, ...] = ()) -> list[dict]:
        from modules.screentext import ocr
        from . import tools as base_tools
        from .run import job_has_chapters_tool, job_mentions_blender

        defs = list(ACTIVE_VIDEO_DEFINITIONS)
        if not base_tools.instruments_enabled():
            if not ocr.available():
                defs = [d for d in defs if d["function"]["name"] != "run_perception_calibration"]
            else:
                defs = [
                    d if d["function"]["name"] != "run_perception_calibration" else {
                        "type": "function",
                        "function": {
                            **d["function"],
                            "description": "对指定时间段高清帧运行本机文字检测识别（mode='screen_ocr'）。",
                            "parameters": {
                                **d["function"]["parameters"],
                                "properties": {
                                    **d["function"]["parameters"]["properties"],
                                    "mode": {"type": "string", "enum": ["screen_ocr"]},
                                },
                            },
                        },
                    }
                    for d in defs
                ]
        if include_transcript_search:
            extra_names: set[str] = set()
            if job_mentions_blender(self.job):
                extra_names.add("lookup_software")
            if job_has_chapters_tool(self.job):
                extra_names.add("read_chapters")
            if extra_names:
                defs += [d for d in base_tools.DEFINITIONS if d["function"]["name"] in extra_names]
        if audience:
            defs += [base_tools.AUDIENCE_DEFINITIONS[a] for a in audience if a in base_tools.AUDIENCE_DEFINITIONS]
        if (include_web or papers) and base_tools.web_enabled():
            defs += [d for d in base_tools.WEB_DEFINITIONS
                     if (papers if d["function"]["name"] in base_tools.PAPER_TOOLS else include_web)]
        return defs

    async def run(self, name: str, args: dict) -> "ToolResult":
        from .tools import ToolResult

        args = args or {}
        if name in ACTIVE_ARGS:
            filtered = {k: v for k, v in args.items() if k in ACTIVE_ARGS[name]}
            return await getattr(self, name)(**filtered)
        self.state.budget.record_auxiliary()
        res = await self.base.run(name, args)
        return res if isinstance(res, ToolResult) else ToolResult(str(res), "完成")

    def _check_causal_range(self, start_sec: float, end_sec: float, tool_label: str) -> str | None:
        if self.window_bounds is not None:
            w_a, w_b = self.window_bounds
            if end_sec < w_a - 0.75 or start_sec > w_b + 0.75:
                return (
                    f"无法在 {fine_clock(start_sec)}–{fine_clock(end_sec)} 调用 {tool_label}："
                    f"超出当前子代理负责的时间分片 {fine_clock(w_a)}–{fine_clock(w_b)}。"
                )
        if self.allow_unwatched:
            return None
        limit = self.state.watched_until_sec + 0.75
        if start_sec > limit:
            return (
                f"无法在 {fine_clock(start_sec)}–{fine_clock(end_sec)} 调用 {tool_label}："
                f"当前顺序观看仅推进到 {fine_clock(self.state.watched_until_sec)}，禁止直接跳看尚未播放的未来细节。"
                f"请先调用 step_forward 顺序观看，或用 fast_forward 快进推进游标。"
            )
        return None

    def _commit_previous_step_window(
        self,
        observation: str = "",
        confidence: float = 0.8,
        impression: str = "",
        uncertainties=None,
        next_reason: str = "",
    ) -> str:
        """Archive pending observation `O`, impression `H`, uncertainties `U`, and reason `R`."""
        committed_note = ""
        rejected = False
        if self.state.last_step_window is not None:
            prev_a, prev_b = self.state.last_step_window
            rejected = bool(observation and not observation_in_window(str(observation), prev_a, prev_b))
            if rejected:
                committed_note = f"观察的时间超出已读范围 {fine_clock(prev_a)}–{fine_clock(prev_b)}，未归档。"
            elif observation:
                try:
                    conf_val = float(confidence) if confidence is not None else 0.8
                except (TypeError, ValueError):
                    conf_val = 0.8
                frames = self.state.observation_frames(prev_a, prev_b, self.state.last_step_visuals)
                node = self.state.append_memory(prev_a, prev_b, str(observation), confidence=conf_val,
                                                source_tool="step_forward", frames=frames)
                if node:
                    committed_note = f"已蒸馏归档上一段 [{fine_clock(prev_a)}–{fine_clock(prev_b)}] 观察记录。"
            self.state.last_step_window = None
            self.state.last_step_visuals = []
        if impression and not rejected:
            self.state.update_impression(str(impression))
        if uncertainties is not None and not rejected:
            self.state.update_uncertainties(uncertainties)
        if next_reason:
            self.state.update_next_reason(str(next_reason))
        return committed_note

    async def _fetch_moments(
        self,
        times: list[float],
        label_prefix: str = "顺序画面",
        *,
        prefer_keyframes: bool = False,
        window: tuple[float, float] | None = None,
    ) -> tuple[list[tuple[str, Path]], list[str], list[float], str]:
        ok_slots = [s for s in self.job.in_time_order() if s.status == "ok" and self.job.frame_path(s.index).is_file()]
        if prefer_keyframes and ok_slots and times:
            if window is not None:
                w_a, w_b = window
                in_span = [s for s in ok_slots if w_a - 0.35 <= s.time <= w_b + 0.35]
                min_needed = 1 if (len(times) == 1 or (w_b - w_a) <= 5.0) else min(2, len(times))
                if len(in_span) >= min_needed:
                    k = min(len(times), len(in_span), MAX_STEP_FRAMES)
                    picked = (
                        in_span if len(in_span) <= k
                        else [in_span[round(i * (len(in_span) - 1) / max(1, k - 1))] for i in range(k)]
                    )
                    return (
                        [(f"{label_prefix} · {clock(s.time)}", self.job.frame_path(s.index)) for s in picked],
                        [f"/api/link-jobs/{self.job.id}/frames/{s.index}.jpg" for s in picked],
                        [round(s.time, 2) for s in picked],
                        "",
                    )

        slot_stride = (
            (ok_slots[-1].time - ok_slots[0].time) / max(1, len(ok_slots) - 1)
            if len(ok_slots) >= 2 else 2.5
        )
        reuse_tol = max(1.2, slot_stride * 0.70) if prefer_keyframes else 0.35

        extra_dir = self.job.root / "extra"
        extra_dir.mkdir(parents=True, exist_ok=True)

        async def _safe_grab(t: float, out_path: Path) -> bool:
            if self._stream_unreachable:
                return False
            try:
                return bool(await asyncio.wait_for(self.base._grab_at(t, out_path), timeout=10.0))
            except asyncio.TimeoutError:
                return False

        async def resolve_one(t: float) -> tuple[float, Path | None, str]:
            nearest = min(ok_slots, key=lambda s: abs(s.time - t), default=None)
            if nearest is not None and abs(nearest.time - t) <= reuse_tol:
                return round(nearest.time, 2), self.job.frame_path(nearest.index), f"/api/link-jobs/{self.job.id}/frames/{nearest.index}.jpg"
            out_path = extra_dir / f"{int(round(t * 100)):08d}.jpg"
            if out_path.is_file() or await _safe_grab(t, out_path):
                return t, out_path, f"/api/link-jobs/{self.job.id}/extra/{out_path.name}"
            return t, None, ""

        fetched = await asyncio.gather(*(resolve_one(t) for t in times))
        if not all(p is not None for _, p, _ in fetched) and not self._stream_unreachable:
            if await self.base._refresh():
                fetched = await asyncio.gather(*(resolve_one(t) for t in times))
            if not any(p is not None for _, p, _ in fetched):
                self._stream_unreachable = True

        chosen_images: list[tuple[str, Path]] = []
        chosen_urls: list[str] = []
        chosen_secs: list[float] = []
        seen_paths: set[Path] = set()
        for t_actual, path, url in sorted(fetched, key=lambda item: item[0]):
            if path is not None and path.is_file() and path not in seen_paths:
                seen_paths.add(path)
                stamp_lbl = clock(t_actual) if prefer_keyframes else fine_clock(t_actual)
                chosen_images.append((f"{label_prefix} · {stamp_lbl}", path))
                chosen_urls.append(url)
                chosen_secs.append(t_actual)

        fallback_note = ""
        if not chosen_images and times:
            a, b = window if window is not None else (min(times), max(times))
            pad = max(1.5, slot_stride)
            in_window = [s for s in ok_slots if a - pad <= s.time <= b + pad][:MAX_STEP_FRAMES]
            for s in in_window:
                chosen_images.append((f"{label_prefix} · {clock(s.time)}", self.job.frame_path(s.index)))
                chosen_urls.append(f"/api/link-jobs/{self.job.id}/frames/{s.index}.jpg")
                chosen_secs.append(round(s.time, 2))
            if chosen_images:
                fallback_note = "（原流不可重读，已使用该时段预抽关键帧）"
        return chosen_images, chosen_urls, chosen_secs, fallback_note

    async def step_forward(self, duration=None, fps=None, observation: str = "",
                           confidence: float = 0.8, impression: str = "",
                           uncertainties=None, next_reason: str = "") -> "ToolResult":
        from .tools import ToolResult

        vid_dur = self._window_end()
        committed_note = self._commit_previous_step_window(
            observation, confidence, impression, uncertainties=uncertainties, next_reason=next_reason
        )

        if self.state.finished_watching:
            return ToolResult(
                f"{committed_note}\n视频已播放至结尾（{fine_clock(vid_dur)} / {fine_clock(vid_dur)}）。"
                f"若待确认盲点 U 已清零，请停止调用工具并给出完整回答。\n{self.state.format_online_status()}".strip(),
                "已到结尾",
                0,
                data={"start": vid_dur, "end": vid_dur, "finished": True,
                      "impression": self.state.global_impression},
            )

        a = self.state.cursor_sec
        rec_dur = default_step_duration(vid_dur)
        try:
            step_dur = float(duration) if duration not in (None, "", 0) else rec_dur
        except (TypeError, ValueError):
            step_dur = rec_dur
        step_dur = max(MIN_STEP_DURATION, min(MAX_STEP_DURATION, step_dur))
        b = min(vid_dur, round(a + step_dur, 2)) if vid_dur > 0 else round(a + step_dur, 2)
        if vid_dur > 0 and (vid_dur - b) < 0.8:
            b = vid_dur
        span = max(0.2, b - a)

        rec_fps = default_step_fps(span)
        try:
            rate = float(fps) if fps not in (None, "", 0) else rec_fps
        except (TypeError, ValueError):
            rate = rec_fps
        rate = max(MIN_STEP_FPS, min(MAX_STEP_FPS, rate))
        n_frames = max(1, min(MAX_STEP_FRAMES, round(span * rate)))
        times = [round(a + span * (i + 0.5) / n_frames, 2) for i in range(n_frames)]

        chosen_images, chosen_urls, chosen_secs, fallback_note = await self._fetch_moments(
            times, "顺序画面", prefer_keyframes=(rate <= 1.05), window=(a, b)
        )

        self.state.cursor_sec = b
        self.state.watched_until_sec = max(self.state.watched_until_sec, b)
        self.state.last_step_window = (a, b)
        self.state.last_step_visuals = self.state.remember_visuals(a, b, chosen_images, chosen_urls, chosen_secs)
        self.state.budget.record_step()

        window_cuts = _shot_cuts_in_window(self.job.root, a, b)
        text_lines = _window_text_slice(self.base, a, b)
        lines = []
        if committed_note:
            lines.append(committed_note)
        lines.append(
            f"向前推进观看 {fine_clock(a)}–{fine_clock(b)}（步长 {span:.2f}s，共 {len(chosen_images)} 帧画面，见下一条消息）。{fallback_note}"
        )
        if window_cuts:
            lines.append("本段检测到镜头切换时刻：" + "、".join(fine_clock(c) for c in window_cuts))
        if text_lines:
            lines.append("本段同步语音与画面文字：\n" + "\n".join(text_lines))
        else:
            lines.append("本段无识别到的语音或字幕。")
        lines.append(self.state.format_online_status())
        if self.state.finished_watching:
            lines.append("提示：已顺序看完整个视频！请在核对并清零待确认盲点 U 后给出总结回答。")
        else:
            lines.append(
                "下一步指引：围绕待确认盲点 U 按需调用 pause_at、rewind_and_slowmo、crop_and_zoom、"
                "run_perception_calibration 或 save_evidence；确认局部问题盲点 U 清零且证据入池后可收尾，否则继续 step_forward / fast_forward。"
            )

        return ToolResult(
            "\n".join(lines),
            f"{fine_clock(a)}–{fine_clock(b)} · {len(chosen_images)} 帧",
            len(chosen_images),
            chosen_images,
            error=not chosen_images and not text_lines,
            data={
                "start": a,
                "end": b,
                "secs": chosen_secs,
                "frames": chosen_urls,
                "cursor_sec": self.state.cursor_sec,
                "finished": self.state.finished_watching,
                "impression": self.state.global_impression,
                "open_uncertainties": list(self.state.open_uncertainties),
            },
        )

    async def _cached_sharp(self, timestamp: float, path: Path, width: int = DETAIL_WIDTH) -> bool:
        if path.is_file():
            return True
        async with self.job.detail_lock:
            return path.is_file() or await self.base.sharp(timestamp, path, width)

    async def pause_at(self, timestamp=0, run_ocr: bool = False, observation: str = "",
                       target_uncertainty: str = "") -> "ToolResult":
        """Pause at an exact watched moment to inspect a full-resolution frame and optional OCR boxes."""
        from modules.screentext import ocr
        from .tools import ToolResult, parse_time

        t_raw = parse_time(timestamp)
        if t_raw is None:
            return ToolResult("timestamp 时间格式无效。", "参数错误", error=True)
        vid_dur = float(self.job.video.duration or 0.0)
        t = max(0.0, min(t_raw, vid_dur)) if vid_dur > 0 else max(0.0, t_raw)

        causal_err = self._check_causal_range(t, t, "pause_at")
        if causal_err:
            return ToolResult(causal_err, "越界暂停已拦截", error=True)

        pkey = "ocr" if run_ocr else "raw"
        budget_err = self.state.budget.check_inspect("pause_at", max(0.0, t - 0.25), t + 0.25, param_key=pkey)
        if budget_err:
            return ToolResult(budget_err, "重复或超预算已拦截", error=True)

        if target_uncertainty:
            self.state.update_next_reason(f"定格核实盲点：{target_uncertainty}")

        extra_dir = self.job.root / "extra"
        extra_dir.mkdir(parents=True, exist_ok=True)
        full_hd_name = f"{int(round(t * 100)):08d}-hd.jpg"
        full_hd_path = extra_dir / full_hd_name
        if self.pause_width < DETAIL_WIDTH and not full_hd_path.is_file():
            hd_name = f"{int(round(t * 100)):08d}-md.jpg"
        else:
            hd_name = full_hd_name
        hd_path = extra_dir / hd_name
        public_url = f"/api/link-jobs/{self.job.id}/extra/{hd_name}"
        frame_time = t
        cached_frame = False

        got_frame = await self._cached_sharp(t, hd_path, self.pause_width)
        if not got_frame:
            reg_name = f"{int(round(t * 100)):08d}.jpg"
            reg_path = extra_dir / reg_name
            if reg_path.is_file() or await self.base._grab_at(t, reg_path):
                hd_path, public_url, got_frame = reg_path, f"/api/link-jobs/{self.job.id}/extra/{reg_name}", True
            else:
                ok_slots = [s for s in self.job.in_time_order() if s.status == "ok"
                            and self.job.frame_path(s.index).is_file()
                            and not self._check_causal_range(s.time, s.time, "pause_at")]
                nearest = min(ok_slots, key=lambda s: abs(s.time - t), default=None)
                if nearest is not None and abs(nearest.time - t) <= 3.0:
                    hd_path = self.job.frame_path(nearest.index)
                    public_url = f"/api/link-jobs/{self.job.id}/frames/{nearest.index}.jpg"
                    frame_time = nearest.time
                    got_frame = cached_frame = True

        if not got_frame or not hd_path.is_file():
            return ToolResult(f"无法在 {fine_clock(t)} 定格读取画面。", "读取失败", error=True)

        if not cached_frame and observation and observation_in_window(str(observation), t - 1.5, t + 1.5):
            self.state.append_memory(frame_time, frame_time, str(observation), confidence=0.85, source_tool="pause_at")

        ocr_lines: list[str] = []
        if run_ocr and ocr.available():
            found = await asyncio.to_thread(ocr.recognize, str(hd_path))
            for ln in found:
                if ln.text.strip():
                    ocr_lines.append(
                        f"「{ln.text.strip()}」（置信度 {ln.confidence:.2f}，"
                        f"bbox=[{ln.x:.2f},{ln.y:.2f},{ln.x + ln.w:.2f},{ln.y + ln.h:.2f}]）"
                    )
            if ocr_lines:
                self.state.remember_calibration(frame_time, frame_time,
                                                {"start": frame_time, "end": frame_time, "mode": "pause_ocr", "ocr_lines": ocr_lines[:20]})

        nearby_speech = _window_text_slice(self.base, max(0.0, frame_time - 1.5), frame_time + 1.5, max_chars=600)
        kind = "缓存关键帧" if cached_frame else "定格帧"
        label = f"{kind} · {fine_clock(frame_time)}"
        self.state.budget.record_inspect("pause_at", max(0.0, t - 0.25), t + 0.25, param_key=pkey, summary=f"定格 {fine_clock(t)}")
        self.state.remember_visuals(frame_time, frame_time, [(label, hd_path)], [public_url], [frame_time])

        lines = ([f"请求在 {fine_clock(t)} 定格。未取到对应帧，返回 {fine_clock(frame_time)} 的附近缓存关键帧。"]
                 if cached_frame else [f"【已暂停在 {fine_clock(t)}】定格帧见下一条消息。"])
        if ocr_lines:
            lines.append(f"当前画面识别到 {len(ocr_lines)} 处文字（可据此直接读取或用 bbox 调 crop_and_zoom 放大）：\n" + "\n".join(ocr_lines[:18]))
        if nearby_speech:
            lines.append("暂停点前后 1.5 秒同步语音/字幕：\n" + "\n".join(nearby_speech))
        if self.pause_width < DETAIL_WIDTH:
            lines.append("提示：若局部小字仍需看清，可调用 crop_and_zoom 按原画分辨率放大指定区域。")
        else:
            lines.append("提示：确认关键信息后请调用 save_evidence 入池并消解对应盲点 U。")

        return ToolResult(
            "\n".join(lines),
            f"{kind} {fine_clock(frame_time)}" + (f" · {len(ocr_lines)} 处字" if ocr_lines else ""),
            1,
            [(label, hd_path)],
            data={"timestamp": frame_time, "start": frame_time, "end": frame_time,
                  "requested_timestamp": t, "cached_frame": cached_frame, "frames": [public_url], "ocr_lines": ocr_lines[:20]},
        )

    async def fast_forward(self, to_sec=None, skip_seconds=None, reason: str = "",
                           observation: str = "", impression: str = "",
                           uncertainties=None, next_reason: str = "") -> "ToolResult":
        """Fast-forward playhead past irrelevant stretches while returning a skim digest + landing frame."""
        from .tools import ToolResult, parse_time

        vid_dur = self._window_end()
        committed_note = self._commit_previous_step_window(
            observation, 0.8, impression, uncertainties=uncertainties, next_reason=next_reason or reason
        )

        if self.state.finished_watching:
            return ToolResult("视频已在结尾，无需继续快进。", "已在结尾", 0,
                              data={"start": vid_dur, "end": vid_dur, "finished": True})

        cur = self.state.cursor_sec
        target: float | None = parse_time(to_sec) if to_sec not in (None, "") else None
        if target is None and skip_seconds not in (None, ""):
            try:
                target = cur + float(skip_seconds)
            except (TypeError, ValueError):
                target = None
        if target is None:
            target = cur + max(12.0, default_step_duration(vid_dur) * 2.5)

        if target <= cur + 0.5:
            return ToolResult(
                f"fast_forward 目标时间（{fine_clock(target)}）必须大于当前游标（{fine_clock(cur)}）；"
                f"若需回看过去片段，请调用 rewind_and_slowmo 或 pause_at。",
                "快进方向错误",
                error=True,
            )

        capped_target = min(cur + MAX_FAST_FORWARD_SPAN, target)
        if vid_dur > 0:
            capped_target = min(vid_dur, capped_target)
            if (vid_dur - capped_target) < 0.8:
                capped_target = vid_dur
        capped_target = round(capped_target, 2)
        span = round(capped_target - cur, 2)

        crossed_chapters = _chapters_in_window(self.job.root, cur, capped_target)
        crossed_cuts = _shot_cuts_in_window(self.job.root, cur, capped_target)
        all_texts = [x for x in self.base._texts() if x[1] >= cur and x[0] <= capped_target]
        skim_step = max(1, len(all_texts) // 6) if all_texts else 1
        skim_lines = [
            f"[{clock(x[0])}] {'〔画面字〕' if x[3] == 'screen' else '〔原声〕'}{x[2]}"
            for x in all_texts[::skim_step][:6]
        ]

        landing_t = capped_target if vid_dur <= 0 or capped_target < vid_dur else max(cur, round(vid_dur - 0.5, 2))
        landing_imgs, landing_urls, landing_secs, fb_note = await self._fetch_moments(
            [landing_t], "快进落地画面", prefer_keyframes=True
        )

        why = reason.strip() or "快进略过中间过渡段"
        skim_brief = f"快进略过（{why}）；期间经过 {len(crossed_cuts)} 处切镜"
        if skim_lines:
            skim_brief += "，速览摘要：" + " / ".join(s[:40] for s in skim_lines[:3])
        self.state.append_memory(cur, capped_target, skim_brief, confidence=0.55, source_tool="fast_forward")

        self.state.cursor_sec = capped_target
        self.state.watched_until_sec = max(self.state.watched_until_sec, capped_target)
        self.state.last_step_window = None
        self.state.budget.record_step()
        if landing_imgs:
            # Record ONLY the landing instant in `P` (`seen_spans`), NOT the skipped interval!
            self.state.remember_visuals(landing_t, landing_t, landing_imgs, landing_urls, landing_secs)

        lines = []
        if committed_note:
            lines.append(committed_note)
        lines.append(f"【已快进 {span:.1f}s】游标从 {fine_clock(cur)} 推进至 {fine_clock(capped_target)}（原因：{why}）。{fb_note}")
        if crossed_chapters:
            lines.append("快进跨越的章节：" + "；".join(crossed_chapters))
        if crossed_cuts:
            lines.append(f"快进区间共检测到 {len(crossed_cuts)} 处镜头切换（如 {', '.join(fine_clock(c) for c in crossed_cuts[:6])}）。")
        if skim_lines:
            lines.append("快进区间语音/字幕速览（若发现其中有你要找的关键点，可立即调用 rewind_and_slowmo 回溯该秒数）：\n" + "\n".join(skim_lines))
        lines.append(self.state.format_online_status())

        return ToolResult(
            "\n".join(lines),
            f"快进 {fine_clock(cur)}→{fine_clock(capped_target)}",
            len(landing_imgs),
            landing_imgs,
            data={
                "start": cur,
                "end": capped_target,
                "landing_sec": landing_t,
                "secs": landing_secs,
                "frames": landing_urls,
                "cursor_sec": self.state.cursor_sec,
                "finished": self.state.finished_watching,
                "reason": why,
                "impression": self.state.global_impression,
            },
        )

    async def scout_timeline(self, query: str = "", start_sec=None, end_sec=None,
                             top_k: int = 8, target_uncertainty: str = "") -> "ToolResult":
        """Locate candidate windows without recording frames as viewed."""
        from modules.chapters import load as load_chapters
        from . import text_search
        from .tools import ToolResult, clamp, parse_time

        vid_dur = float(self.job.video.duration or 0.0)
        a = parse_time(start_sec) if start_sec not in (None, "") else 0.0
        b = parse_time(end_sec) if end_sec not in (None, "") else vid_dur
        a = max(0.0, float(a or 0.0))
        b = max(a, min(vid_dur, float(b if b is not None else vid_dur))) if vid_dur > 0 else max(a, float(b or 0.0))
        k = clamp(top_k, 1, 12, 8)
        q_clean = str(query or "").strip()
        scout_key = f"{q_clean.lower()}:{a:.1f}:{b:.1f}"

        scout_err = self.state.budget.check_scout(scout_key)
        if scout_err:
            return ToolResult(scout_err, "重复或超限探路已拦截", error=True)

        if target_uncertainty:
            self.state.update_next_reason(f"时间轴探路定位盲点：{target_uncertainty}")

        texts = [x for x in self.base._texts() if x[1] >= a - 0.2 and x[0] <= b + 0.2]
        ch_rec = load_chapters(self.job.root) or {}
        chapters = [
            ch for ch in (ch_rec.get("chapters") or [])
            if ch_rec.get("status") == "done" and float(ch.get("end", 0)) >= a and float(ch.get("start", 0)) <= b
        ]
        all_cuts = _shot_cuts_in_window(self.job.root, a, b)

        def _chapter_for(t_mid: float) -> str:
            for ch in chapters:
                cs, ce = float(ch.get("start", 0)), float(ch.get("end", 0))
                if cs - 0.5 <= t_mid <= ce + 0.5:
                    return str(ch.get("title", "")).strip()
            return ""

        self.state.budget.record_scout(scout_key)

        if not text_search.has_query_terms(q_clean):
            lines = [f"【零图像开销 · 时间轴结构探路】区间 {fine_clock(a)}–{fine_clock(b)}（消耗图像 0 帧）："]
            candidates: list[dict] = []
            if chapters:
                ch_lines = [
                    f"  · [{clock(float(c['start']))}–{clock(float(c['end']))}] {c.get('title', '')}：{str(c.get('summary', ''))[:60]}"
                    for c in chapters[:k]
                ]
                lines.append(f"章节路标（共 {len(chapters)} 章）：\n" + "\n".join(ch_lines))
                for c in chapters[:k]:
                    candidates.append({"start": round(float(c["start"]), 2), "end": round(float(c["end"]), 2), "kind": "chapter", "label": c.get("title", "")})
            if all_cuts:
                lines.append(f"镜头切换分布：区间内共 {len(all_cuts)} 处切镜（示例：{', '.join(fine_clock(c) for c in all_cuts[:8])}）")
            if texts:
                stride = max(1, len(texts) // k)
                sampled = texts[::stride][:k]
                ms_lines = [
                    f"  · [{fine_clock(x[0])}] {'〔画面字〕' if x[3] == 'screen' else '〔原声〕'}{x[2][:70]}"
                    for x in sampled
                ]
                lines.append("全片均匀语音/字幕路标：\n" + "\n".join(ms_lines))
                if not candidates:
                    candidates = [{"start": round(x[0], 2), "end": round(x[1], 2), "kind": x[3], "label": x[2][:40]} for x in sampled]
            if not chapters and not texts and not all_cuts:
                lines.append("该视频暂无可用的语音转写、屏幕字幕或切镜索引，请使用 step_forward 按画面顺序观看。")
            else:
                lines.append("提示：以上仅为零图像成本的声文探路索引（未查看实际画面）；定位目标秒数后请调用 fast_forward 或 step_forward 前往核实画面。")
            self.state.scout_candidates = candidates[:16]
            return ToolResult(
                "\n".join(lines),
                f"结构探路 {clock(a)}–{clock(b)} · {len(candidates)} 路标",
                len(candidates),
                images=[],
                data={"query": "", "start": a, "end": b, "candidates": candidates},
            )

        corpus: list[tuple[float, float, str, str, str]] = []
        for s_t, e_t, txt, src in texts:
            tag = "〔画面字〕" if src == "screen" else "〔原声〕"
            corpus.append((float(s_t), float(e_t), txt, src, f"[{fine_clock(float(s_t))}] {tag}{txt}"))
        for ch in chapters:
            cs, ce = float(ch.get("start", 0)), float(ch.get("end", 0))
            ch_blob = f"{ch.get('title', '')} {ch.get('summary', '')}".strip()
            if ch_blob:
                corpus.append((cs, min(ce, cs + 4.0), ch_blob, "chapter", f"[{clock(cs)}–{clock(ce)}] 〔章节〕{ch.get('title', '')}"))

        from .multimodal_embedding import vector_candidates
        from .search_engine import SparseKeyframeIndex, fuse_candidates

        left, right = self.window_bounds or (a, b)
        vectors = await vector_candidates(
            self.job, q_clean, texts, start=max(a, left), end=min(b, right),
            enable_multimodal_embedding=self.base.enable_multimodal_embedding,
        )

        kf_index_full = SparseKeyframeIndex.from_job(self.job)
        kf_entries_in_range = [e for e in kf_index_full.entries if a - 0.2 <= e.time <= b + 0.2]
        kf_index = SparseKeyframeIndex(kf_entries_in_range) if kf_entries_in_range else SparseKeyframeIndex([])

        ranked_hits = text_search.rank_timed_texts(
            corpus,
            q_clean,
            top_k=k * 2 if len(kf_index) > 0 else k,
            apart=text_search.DEFAULT_APART,
            source_boost={"chapter": 1.08},
        ) if corpus else []

        ranked_clusters: list[dict] = []
        if len(kf_index) > 0 or vectors:
            kf_hits = kf_index.search(q_clean, top_k=k * 2)
            fused_hits = fuse_candidates(ranked_hits, kf_hits, vectors, top_k=k)
            for hit in fused_hits:
                if hit.source == "vector_candidate":
                    snippets = ["〔向量候选〕须回看原画面核验，不能作为结论。"]
                    w_start, w_end = hit.start, hit.end
                elif hit.source == "keyframe":
                    snippets = [f"[{fine_clock(hit.start)}] 〔关键帧〕{hit.text}"]
                    w_start, w_end = hit.start, max(hit.start, hit.end)
                else:
                    snippets = [str(hit.meta.get("payload") or f"[{fine_clock(hit.start)}] {hit.text}")]
                    w_start, w_end = hit.start, max(hit.start, hit.end)
                    for nb in hit.meta.get("neighbors") or []:
                        if abs(nb.start - hit.start) <= 3.0 and len(snippets) < 4:
                            nb_snip = str(nb.payload)
                            if nb_snip not in snippets:
                                snippets.append(nb_snip)
                            w_start = min(w_start, nb.start)
                            w_end = max(w_end, nb.end)
                ranked_clusters.append({
                    "start": round(w_start, 2),
                    "end": round(w_end, 2),
                    "score": round(hit.score, 4),
                    "snippets": snippets,
                    "channels": list(hit.channels),
                    **({"source": hit.source, "requires_raw_verification": True}
                       if hit.source == "vector_candidate" else {}),
                })
        else:
            for hit in ranked_hits:
                snippets = [str(hit.payload)]
                w_start, w_end = hit.start, max(hit.start, hit.end)
                for nb in hit.suppressed_neighbors:
                    if abs(nb.start - hit.start) <= 3.0 and len(snippets) < 4:
                        nb_snip = str(nb.payload)
                        if nb_snip not in snippets:
                            snippets.append(nb_snip)
                        w_start = min(w_start, nb.start)
                        w_end = max(w_end, nb.end)
                ranked_clusters.append({
                    "start": round(w_start, 2),
                    "end": round(w_end, 2),
                    "score": round(hit.score, 2),
                    "snippets": snippets,
                })

        if not ranked_clusters:
            msg = (
                f"【时间轴探路】在 {fine_clock(a)}–{fine_clock(b)} 的语音转写、屏幕文字与章节中未找到「{q_clean}」。"
                f"（ASR/OCR 可能有同音异字，可换同义词重试，或直接用 step_forward 浏览画面。）"
            )
            return ToolResult(msg, f"探路「{q_clean[:12]}」· 0 处", 0, images=[], data={"query": q_clean, "start": a, "end": b, "candidates": []})

        top_clusters = sorted(ranked_clusters, key=lambda c: c["start"])

        out_lines = [
            f"【向量辅助 · 时间轴探路】检索「{q_clean}」命中 {len(top_clusters)} 个候选时间窗（未核验原画面）："
            if vectors else f"【时间轴探路】检索「{q_clean}」命中 {len(top_clusters)} 个候选时间窗（原画面核验消耗图像 0 帧）："
        ]
        for idx, cl in enumerate(top_clusters, 1):
            near_cuts = [c for c in all_cuts if cl["start"] - 1.5 <= c <= cl["end"] + 1.5]
            ch_title = _chapter_for((cl["start"] + cl["end"]) / 2.0)
            meta_bits = [f"相关度 {cl['score']:g}"]
            if ch_title:
                meta_bits.append(f"所属章节：{ch_title}")
            if near_cuts:
                meta_bits.append(f"邻近切镜 {len(near_cuts)} 处")
            rel_pos = (
                "已看进度内，可直接 pause_at / rewind_and_slowmo"
                if cl["end"] <= self.state.watched_until_sec + 0.5
                else f"未来时段，可用 fast_forward(to_sec={max(0.0, round(cl['start'] - 1.0, 2))}) 空降"
            )
            meta_bits.append(rel_pos)
            cl["chapter"] = ch_title
            cl["near_cuts"] = len(near_cuts)
            out_lines.append(
                f"{idx}. 候选窗 {fine_clock(cl['start'])}–{fine_clock(cl['end'])}（{' | '.join(meta_bits)}）：\n   "
                + "\n   ".join(cl["snippets"])
            )
        out_lines.append("注意：候选时间窗尚未核验原画面；若需引用 [画面 mm:ss] 或确认视觉细节，请先快进或回看该时段。")

        self.state.scout_candidates = [
            {"start": c["start"], "end": c["end"], "score": c["score"], "snippets": c["snippets"][:2],
             **({"source": c["source"], "requires_raw_verification": True} if c.get("requires_raw_verification") else {})}
            for c in ranked_clusters
        ][:16]
        return ToolResult(
            "\n".join(out_lines),
            f"探路「{q_clean[:12]}」· {len(top_clusters)} 窗",
            len(top_clusters),
            images=[],
            data={"query": q_clean, "start": a, "end": b, "candidates": top_clusters},
        )

    async def rewind_and_slowmo(self, start_sec=0, end_sec=None, fps=None,
                                target_uncertainty: str = "") -> "ToolResult":
        from .tools import ToolResult, parse_time

        raw_a = parse_time(start_sec)
        raw_b = parse_time(end_sec) if end_sec is not None else raw_a
        if raw_a is None:
            return ToolResult("start_sec 时间格式无效。", "参数错误", error=True)
        a, b = self.base._range(raw_a, raw_a if raw_b is None else raw_b)
        causal_err = self._check_causal_range(a, b, "rewind_and_slowmo")
        if causal_err:
            return ToolResult(causal_err, "越界跳看已拦截", error=True)
        if not self.allow_unwatched:
            b = min(b, max(a + 0.4, self.state.watched_until_sec + 0.75))

        try:
            rate = float(fps) if fps not in (None, "") else 8.0
        except (TypeError, ValueError):
            rate = 8.0

        budget_err = self.state.budget.check_inspect("rewind_and_slowmo", a, b, fps=rate)
        if budget_err:
            return ToolResult(budget_err, "重复或超预算已拦截", error=True)

        if target_uncertainty:
            self.state.update_next_reason(f"慢放核实盲点：{target_uncertainty}")

        res = await self.base.replay(start=a, end=b, fps=rate)
        if res.error:
            fallback = await self.base.view_frames(start=a, end=b, count=6)
            if not fallback.error:
                self.state.budget.record_inspect("rewind_and_slowmo", a, b, fps=rate, summary=fallback.summary)
                self.state.remember_visuals(a, b, fallback.images, fallback.data.get("frames"), fallback.data.get("secs"))
                return fallback
            return res

        actual_a = float(res.data.get("start", a))
        actual_b = float(res.data.get("end", b))
        actual_fps = float(res.data.get("fps", rate))
        self.state.budget.record_inspect("rewind_and_slowmo", actual_a, actual_b, fps=actual_fps, summary=res.summary)
        self.state.remember_visuals(actual_a, actual_b, res.images, res.data.get("frames"), res.data.get("times"))
        return ToolResult(
            res.text + "\n（若已看清关键事实，请调用 save_evidence 存入证据池并消解对应盲点 U。）",
            res.summary,
            res.count,
            res.images,
            data=res.data,
        )

    async def crop_and_zoom(self, timestamp=0, bbox=None, target_uncertainty: str = "") -> "ToolResult":
        from .tools import ToolResult, parse_time

        t_raw = parse_time(timestamp)
        if t_raw is None:
            return ToolResult("timestamp 时间格式无效。", "参数错误", error=True)
        vid_dur = float(self.job.video.duration or 0.0)
        t = max(0.0, min(t_raw, vid_dur)) if vid_dur > 0 else max(0.0, t_raw)

        causal_err = self._check_causal_range(t, t, "crop_and_zoom")
        if causal_err:
            return ToolResult(causal_err, "越界跳看已拦截", error=True)

        norm_box = _normalize_bbox(bbox)
        if norm_box is None:
            return ToolResult("bbox 参数无效：请提供 4 个数值 [x1, y1, x2, y2]，范围 0.0–1.0。", "参数错误", error=True)
        x1, y1, x2, y2 = norm_box
        box_key = f"{x1:.2f},{y1:.2f},{x2:.2f},{y2:.2f}"

        budget_err = self.state.budget.check_inspect("crop_and_zoom", max(0.0, t - 0.3), t + 0.3, param_key=box_key)
        if budget_err:
            return ToolResult(budget_err, "重复或超预算已拦截", error=True)

        if target_uncertainty:
            self.state.update_next_reason(f"放大核实盲点：{target_uncertainty}")

        crops_dir = self.job.root / "crops"
        crops_dir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha1(f"{t:.3f}:{box_key}".encode()).hexdigest()[:10]
        crop_name = f"{int(round(t * 100)):08d}-{digest}.jpg"
        crop_path = crops_dir / crop_name

        if not crop_path.is_file():
            # Share the same HD cache path as `pause_at` so pausing then cropping reuses one grab.
            extra_dir = self.job.root / "extra"
            extra_dir.mkdir(parents=True, exist_ok=True)
            src_path = extra_dir / f"{int(round(t * 100)):08d}-hd.jpg"
            legacy_path = self.job.root / "detail" / f"zoomsrc-{int(round(t * 1000)):09d}.jpg"
            if not src_path.is_file() and legacy_path.is_file():
                src_path = legacy_path
            got_hd = await self._cached_sharp(t, src_path)
            if not got_hd:
                ok_slots = [s for s in self.job.in_time_order() if s.status == "ok" and self.job.frame_path(s.index).is_file()]
                nearest = min(ok_slots, key=lambda s: abs(s.time - t), default=None)
                if nearest is None or abs(nearest.time - t) > 3.0:
                    return ToolResult(f"无法读取 {fine_clock(t)} 附近的画面进行局部放大。", "读取失败", error=True)
                src_path = self.job.frame_path(nearest.index)

            def _do_crop() -> tuple[int, int] | None:
                import cv2
                from modules.media import cv_compat as cv_io

                img = cv_io.imread(str(src_path))
                if img is None:
                    return None
                h, w = img.shape[:2]
                px1, py1 = max(0, min(w - 1, int(round(x1 * w)))), max(0, min(h - 1, int(round(y1 * h))))
                px2, py2 = max(px1 + 1, min(w, int(round(x2 * w)))), max(py1 + 1, min(h, int(round(y2 * h))))
                patch = img[py1:py2, px1:px2]
                ph, pw = patch.shape[:2]
                if pw < MIN_CROP_TARGET_WIDTH:
                    scale = min(3.0, MIN_CROP_TARGET_WIDTH / max(1, pw))
                    patch = cv2.resize(patch, (round(pw * scale), round(ph * scale)), interpolation=cv2.INTER_CUBIC)
                elif pw > MAX_CROP_TARGET_WIDTH:
                    scale = MAX_CROP_TARGET_WIDTH / pw
                    patch = cv2.resize(patch, (MAX_CROP_TARGET_WIDTH, round(ph * scale)), interpolation=cv2.INTER_AREA)
                cv_io.imwrite(str(crop_path), patch, [cv2.IMWRITE_JPEG_QUALITY, 92])
                return patch.shape[1], patch.shape[0]

            dims = await asyncio.to_thread(_do_crop)
            if dims is None or not crop_path.is_file():
                return ToolResult(f"裁剪 {fine_clock(t)} 局部区域失败。", "裁剪失败", error=True)

        public_url = f"/api/link-jobs/{self.job.id}/crops/{crop_name}"
        label = f"局部放大 · {fine_clock(t)} [{x1:.2f},{y1:.2f}–{x2:.2f},{y2:.2f}]"
        summary = f"{fine_clock(t)} · 区域 [{x1:.2f},{y1:.2f},{x2:.2f},{y2:.2f}]"
        self.state.budget.record_inspect("crop_and_zoom", max(0.0, t - 0.3), t + 0.3, param_key=box_key, summary=summary)
        self.state.remember_visuals(t, t, [(label, crop_path)], [public_url])
        return ToolResult(
            f"已对 {fine_clock(t)} 的局部区域 [{x1:.2f}, {y1:.2f}, {x2:.2f}, {y2:.2f}] 进行高清裁剪放大，见下一条消息。"
            f"确认细节后请用 save_evidence 记录客观结论并更新盲点 U。",
            summary,
            1,
            [(label, crop_path)],
            data={"timestamp": t, "start": t, "end": t, "bbox": [x1, y1, x2, y2], "frames": [public_url]},
        )

    async def run_perception_calibration(self, start_sec=0, end_sec=None, mode: str = "auto",
                                         target_uncertainty: str = "") -> "ToolResult":
        from .tools import ToolResult, instruments_enabled, parse_time

        mode_clean = str(mode or "auto").strip().lower()
        if mode_clean not in ("auto", "motion_count", "camera_motion", "screen_ocr"):
            mode_clean = "auto"

        raw_a = parse_time(start_sec)
        raw_b = parse_time(end_sec) if end_sec is not None else raw_a
        if raw_a is None:
            return ToolResult("start_sec 时间格式无效。", "参数错误", error=True)
        a, b = self.base._range(raw_a, raw_a + 2.0 if raw_b is None else raw_b)

        causal_err = self._check_causal_range(a, b, "run_perception_calibration")
        if causal_err:
            return ToolResult(causal_err, "越界跳看已拦截", error=True)
        if not self.allow_unwatched:
            b = min(b, max(a + 0.5, self.state.watched_until_sec + 0.75))

        budget_err = self.state.budget.check_inspect("run_perception_calibration", a, b, param_key=mode_clean)
        if budget_err:
            return ToolResult(budget_err, "重复或超预算已拦截", error=True)

        if target_uncertainty:
            self.state.update_next_reason(f"仪器校准盲点：{target_uncertainty}")

        if mode_clean == "screen_ocr":
            return await self._calibrate_screen_ocr(a, b)

        if not instruments_enabled():
            return ToolResult("当前配置已关闭运动感知仪器（INSTRUMENTS=off）。", "未开启", error=True)

        from modules.frames import instruments

        clipped = (b - a) > instruments.MAX_SPAN
        b = min(b, a + instruments.MAX_SPAN)
        if b - a < 0.3:
            vid_dur = float(self.job.video.duration or 0.0)
            a = max(0.0, a - 0.5)
            b = min(vid_dur, b + 0.5) if vid_dur > 0 else b + 0.5

        fps = min(instruments.MAX_FPS, instruments.MAX_FRAMES / max(0.5, b - a))
        key = f"{round(a * 100):07d}-{round(b * 100):07d}"
        folder = self.job.root / "motion" / key
        files = sorted(folder.glob("[0-9][0-9][0-9][0-9].jpg"))
        if len(files) < 3:
            for attempt in range(2):
                for stream in [s for s in self.job.video.streams if not s.expired()]:
                    files = await instruments.decode(stream, a, b, fps, folder)
                    if len(files) >= 3:
                        break
                if len(files) >= 3 or attempt or not await self.base._refresh():
                    break
        if len(files) < 3:
            why = "原视频已删除" if self.job.video.platform == "local" else "流媒体片段解码失败"
            return ToolResult(f"无法对 {fine_clock(a)}–{fine_clock(b)} 运行感知校准：{why}。", "读取失败", error=True)

        r = await asyncio.to_thread(instruments.analyze, files, a, fps, folder / "out")
        calib = instruments.structured_calibration(r) | {"mode": mode_clean}
        self.state.remember_calibration(r.start, r.end, calib)

        lines = [
            f"【感知校准仪器 · {mode_clean}】测量区间 {fine_clock(r.start)}–{fine_clock(r.end)}（{r.fps:.1f} fps，共 {r.frames} 帧密集分析）："
        ]
        if mode_clean in ("auto", "camera_motion"):
            cam_line = f"- 镜头运动读数：{r.camera}"
            if calib["camera_calibration"]:
                cam_line += f"（校准说明：{calib['camera_calibration']}）"
            lines.append(cam_line)
            lines.extend(f"  · {d}" for d in r.camera_detail)
        if mode_clean in ("auto", "motion_count"):
            lines.append(f"- 运动能量曲线（每格 {r.bucket:.2f}s）：{calib['energy_bar']}")
            lines.append(f"- 运动峰值时刻：{'、'.join(fine_clock(t) for t in r.peaks[:20]) or '无明显峰值'}（共 {len(r.peaks)} 个峰）")
            if r.period:
                lines.append(f"- 自相关周期：约 {r.period:.2f}s / 次（区间折合 {(r.end - r.start) / r.period:.1f} 个周期）")
            if calib["count_calibration"]:
                lines.append(f"- 校准后重复次数估计：{calib['count_calibration']}")
        lines.append(f"- 运动集中区域：{r.region}")
        if clipped:
            lines.append(f"（已截断至最长 {instruments.MAX_SPAN:.0f}s 测量上限）")

        out_imgs = list(r.images)
        if mode_clean == "camera_motion":
            out_imgs = [im for im in out_imgs if im[1].name == "trail.jpg"] or out_imgs
        elif mode_clean == "motion_count":
            out_imgs = [im for im in out_imgs if im[1].name == "heat.jpg"] or out_imgs

        pub_urls = [f"/api/link-jobs/{self.job.id}/motion/{key}/{p.name}" for _, p in out_imgs]
        if out_imgs:
            lines.append("示意图见下一条消息；请结合画面与校准置信度综合判断，并调用 save_evidence 保存关键读数。")
            self.state.remember_visuals(r.start, r.end, out_imgs, pub_urls)

        summary = f"{fine_clock(r.start)}–{fine_clock(r.end)} · {mode_clean} · {len(r.peaks)} 峰"
        self.state.budget.record_inspect("run_perception_calibration", r.start, r.end, param_key=mode_clean, summary=summary)
        return ToolResult(
            "\n".join(lines),
            summary,
            r.frames,
            out_imgs,
            data={**calib, "images": pub_urls},
        )

    async def _calibrate_screen_ocr(self, a: float, b: float) -> "ToolResult":
        from modules.screentext import ocr
        from .tools import ToolResult

        span = max(0.0, b - a)
        sample_times = [round(a, 2)] if span < 0.8 else [round(a + span * k / 2.0, 2) for k in range(3)]
        hd_dir = self.job.root / "detail"
        hd_dir.mkdir(parents=True, exist_ok=True)

        collected_lines: list[str] = []
        if ocr.available():
            for t in sample_times:
                target = hd_dir / f"ocr-{int(round(t * 1000)):09d}.jpg"
                ok = await self._cached_sharp(t, target)
                if not ok:
                    ok_slots = [s for s in self.job.in_time_order() if s.status == "ok" and self.job.frame_path(s.index).is_file()]
                    nearest = min(ok_slots, key=lambda s: abs(s.time - t), default=None)
                    if nearest is not None and abs(nearest.time - t) <= 2.0:
                        target = self.job.frame_path(nearest.index)
                        ok = True
                if ok and target.is_file():
                    found = await asyncio.to_thread(ocr.recognize, str(target))
                    for ln in found:
                        if ln.text.strip():
                            collected_lines.append(
                                f"[{fine_clock(t)}] 「{ln.text.strip()}」（置信度 {ln.confidence:.2f}，"
                                f"bbox=[{ln.x:.2f},{ln.y:.2f},{ln.x + ln.w:.2f},{ln.y + ln.h:.2f}]）"
                            )

        if not collected_lines:
            segs = [c for c in (self.job.screentext.segments if self.job.screentext else []) if c.end >= a - 0.5 and c.start <= b + 0.5]
            collected_lines = [f"[{fine_clock(c.start)}] 「{c.text}」（预识别字幕）" for c in segs]

        payload = {"start": a, "end": b, "mode": "screen_ocr", "ocr_lines": collected_lines[:25]}
        self.state.remember_calibration(a, b, payload)
        summary = f"{fine_clock(a)}–{fine_clock(b)} · OCR {len(collected_lines)} 行"
        self.state.budget.record_inspect("run_perception_calibration", a, b, param_key="screen_ocr", summary=summary)
        body = (
            f"【感知校准仪器 · screen_ocr】{fine_clock(a)}–{fine_clock(b)} 识别到 {len(collected_lines)} 条文字：\n"
            + "\n".join(collected_lines[:25])
            if collected_lines
            else f"【感知校准仪器 · screen_ocr】{fine_clock(a)}–{fine_clock(b)} 未识别到清晰文字。"
        )
        return ToolResult(body, summary, len(collected_lines), data=payload)

    async def save_evidence(self, start_sec=0, end_sec=None, note: str = "",
                            confidence: float = 0.85, attach_visual: bool = True,
                            resolved_uncertainty: str = "", remaining_uncertainties=None) -> "ToolResult":
        from .tools import ToolResult, parse_time

        if len(self.state.evidence_pool) >= MAX_EVIDENCE_POOL_CAP:
            return ToolResult(
                f"证据池已达容量上限（{MAX_EVIDENCE_POOL_CAP} 条），无需继续入池；请推进观看或准备回答。",
                "证据池已满",
                len(self.state.evidence_pool),
                data={"start": self.state.cursor_sec, "end": self.state.cursor_sec},
            )
        raw_a = parse_time(start_sec)
        raw_b = parse_time(end_sec) if end_sec is not None else raw_a
        if raw_a is None:
            return ToolResult("start_sec 时间格式无效。", "参数错误", error=True)
        a, b = self.base._range(raw_a, raw_a if raw_b is None else raw_b)
        causal_err = self._check_causal_range(a, b, "save_evidence")
        if causal_err:
            return ToolResult(causal_err, "越界入池已拦截", error=True)
        if note and not observation_in_window(str(note), a, b):
            return ToolResult("观察的时间超出申请归档的范围。", "证据时间不符", error=True)

        try:
            conf_val = float(confidence) if confidence is not None else 0.85
        except (TypeError, ValueError):
            conf_val = 0.85

        ev = self.state.add_evidence(a, b, str(note or ""), confidence=conf_val, attach_visual=bool(attach_visual))
        if note:
            self.state.append_memory(a, b, str(note), confidence=conf_val,
                                     source_tool="save_evidence", frames=ev.frames)
        if resolved_uncertainty:
            self.state.resolve_uncertainty(str(resolved_uncertainty))
        if remaining_uncertainties is not None:
            self.state.update_uncertainties(remaining_uncertainties)
        self.state.budget.used_total_calls += 1

        calib_tag = "（已自动关联感知校准数据）" if ev.calibration else ""
        img_tag = f"，关联关键画面 {len(ev.images)} 张" if ev.images else ""
        u_status = (
            f"；剩余盲点 U：{len(self.state.open_uncertainties)} 项"
            if self.state.uncertainties_initialized else ""
        )
        return ToolResult(
            f"已存入证据池 [{ev.evidence_id}]（{fine_clock(ev.start_sec)}–{fine_clock(ev.end_sec)}{img_tag}）"
            f"{calib_tag}{u_status}：{ev.note}",
            f"{ev.evidence_id} · {fine_clock(ev.start_sec)}–{fine_clock(ev.end_sec)}",
            1,
            data={
                "start": ev.start_sec,
                "end": ev.end_sec,
                "evidence": ev.as_dict(),
                "open_uncertainties": list(self.state.open_uncertainties),
            },
        )
