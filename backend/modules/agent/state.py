"""State container, POHUR belief tracker, budget guardrails, and anti-anchoring serializers.

Combines three complementary designs across the Online Pass and Offline Two-Stage Review:
  - ReViSe `POHUR` Summary-as-State:
      * `P` (`seen_spans`): merged timeline intervals where visual frames were actually inspected;
      * `O` (`memory_chain`): monotonically ordered objective visual/audio/screen observations;
      * `H` (`global_impression`): rolling working hypothesis / impression summary;
      * `U` (`open_uncertainties`): explicit unresolved visual/audio unknowns driving tool selection & early stop;
      * `R` (`next_action_reason`): explicit rationale linking `U` to the next playback or calibration call;
  - `evidence_pool`: high-value keyframes, crops, paused HD stills, and calibrated instrument readings;
  - Stage 2A Clean-Room Isolation: `format_blind_timeline()` and `pruned_evidence()` deliberately exclude
    `global_impression`, `open_uncertainties`, `stage1_reasoning`, and `stage1_draft_answer`.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypedDict

MAX_IMPRESSION_CHARS = 360
MAX_OBSERVATION_CHARS = 280
MAX_EVIDENCE_NOTE_CHARS = 320
MAX_UNCERTAINTY_CHARS = 140
MAX_REASON_CHARS = 160
MAX_OPEN_UNCERTAINTIES = 5
DEFAULT_MAX_EVIDENCE_ITEMS = 6
DEFAULT_MAX_EVIDENCE_IMAGES = 8
DEFAULT_EARLY_STOP_MIN_DURATION = 15.0

# Strip premature option-letter verdicts ("因此选 B", "答案：C", "排除 A") from objective memory/evidence
# so Stage 2A's clean-room review cannot be anchored by option labels smuggled into notes.
ANCHOR_PATTERNS = (
    re.compile(r"(?:因此|所以|故|综上|倾向于?|最终|初版)?\s*(?:答案|选项|结论)?\s*(?:应?该?是|选|选择|定为|为|[:：])\s*\**[A-F]\**(?![a-zA-Z0-9])", re.IGNORECASE),
    re.compile(r"(?:排除|不是|不选)\s*选项?\s*[A-F](?![a-zA-Z0-9])", re.IGNORECASE),
)

# Questions asking about counts, full-video sequences, endings, or whole-tutorial summaries must watch to the end.
GLOBAL_QUERY_RE = re.compile(
    r"(一共|总共|共计|几次|多少次|多少个|几个|频率|先后|顺序|全片|全程|整个视频|通篇|"
    r"所有步骤|全部步骤|完整步骤|最后|结尾|最终|总结|概括|概述|"
    r"how\s+many|count|total|times|in\s+order|sequence|throughout|entire\s+video|whole\s+video|"
    r"at\s+the\s+end|finally|summarize|overview)",
    re.IGNORECASE,
)

CLEAR_UNCERTAINTY_TOKENS = frozenset({
    "", "无", "没有", "暂无", "无盲点", "已全部确认", "全部确认", "已确认", "已清零",
    "none", "null", "nil", "clear", "cleared", "resolved", "empty", "[]",
})


def clock(seconds: float) -> str:
    t = max(0, int(seconds))
    return f"{t // 60:02d}:{t % 60:02d}"


def fine_clock(seconds: float) -> str:
    t = max(0.0, float(seconds))
    return f"{int(t // 60):02d}:{t % 60:05.2f}"


def sanitize_objective_text(text: str, limit: int = MAX_OBSERVATION_CHARS, *, preserve_lines: bool = False) -> str:
    """Keep factual observations while removing explicit option-letter anchoring."""
    cleaned = (text or "").strip()
    for pat in ANCHOR_PATTERNS:
        cleaned = pat.sub("", cleaned)
    if preserve_lines:
        # Stripping a verdict may leave an empty list item. Keep actual paragraph breaks.
        lines = (" ".join(line.split()) for line in cleaned.splitlines())
        cleaned = "\n".join(line for line in lines if line not in {"-", "*", "•"}).strip()
    else:
        cleaned = re.sub(r"\s+", " ", cleaned).strip(" ，,；;。-")
    if len(cleaned) > limit:
        cleaned = cleaned[:limit].rstrip() + "…"
    return cleaned


# clock() counts total minutes. A search must never read 395:25 as 95:25.
CLOCK_BASE = r"(?<!\d)\d{1,4}:\d{2}(?::\d{2})?"
CLOCK_STAMP = CLOCK_BASE + r"(?:\.\d+)?"
OBSERVATION_TS_NOISE_RE = re.compile(
    r"\[?(?:画面文字|画面|原声|顺序观看发现|边看边想|边看边记)?\s*"
    rf"{CLOCK_STAMP}(?:\s*[-–—~～至到]\s*{CLOCK_STAMP})?\]?",
)
OBSERVATION_META_NOISE_RE = re.compile(r"(?:顺序观看发现|边看边想|边看边记|当前印象|待确认盲点)")
OBSERVATION_PUNCT_RE = re.compile(r"[\s,，。：:；;！!？?\-–—~～“”\"'‘’（）()\[\]【】·>]+")


def normalize_observation_fingerprint(text: str) -> str:
    """Strip timestamps, CoT headers, and punctuation to compare semantic content across steps."""
    s = OBSERVATION_TS_NOISE_RE.sub(" ", text or "")
    s = OBSERVATION_META_NOISE_RE.sub(" ", s)
    return OBSERVATION_PUNCT_RE.sub("", s).lower()


def observation_similarity(text_a: str, text_b: str) -> float:
    """Character 2-gram Dice similarity on timestamp-stripped observations (0.0 to 1.0)."""
    fa = normalize_observation_fingerprint(text_a)
    fb = normalize_observation_fingerprint(text_b)
    if not fa or not fb:
        return 0.0
    if fa == fb:
        return 1.0
    if len(fa) < 4 or len(fb) < 4:
        return 1.0 if fa == fb else 0.0
    from collections import Counter

    ca = Counter(fa[i:i + 2] for i in range(len(fa) - 1))
    cb = Counter(fb[i:i + 2] for i in range(len(fb) - 1))
    inter = sum((ca & cb).values())
    total = sum(ca.values()) + sum(cb.values())
    return (2.0 * inter / total) if total > 0 else 0.0


def span_iou(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    """1D temporal Intersection-over-Union for duplicate tool window detection."""
    inter = max(0.0, min(a_end, b_end) - max(a_start, b_start))
    if inter <= 0:
        return 0.0
    union = max(a_end, b_end) - min(a_start, b_start)
    return inter / union if union > 1e-6 else 1.0


def requires_full_video_pass(question: str) -> bool:
    """Return True when the question requires global counting, ordering, ending, or full-video coverage."""
    return bool(GLOBAL_QUERY_RE.search(question or ""))


@dataclass
class MemoryNode:
    seq_id: int
    start_sec: float
    end_sec: float
    observation: str
    confidence: float = 0.8
    source_tool: str = "step_forward"
    revised: bool = False
    frames: list[ObservationFrame] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "seq_id": self.seq_id,
            "start_sec": round(self.start_sec, 2),
            "end_sec": round(self.end_sec, 2),
            "observation": self.observation,
            "confidence": round(self.confidence, 2),
            "source_tool": self.source_tool,
            "revised": self.revised,
        }


class ObservationFrame(TypedDict):
    src: str
    time: float


@dataclass(frozen=True)
class VisualRead:
    start_sec: float
    end_sec: float
    label: str
    path: Path
    url: str
    time: float | None


@dataclass
class EvidenceRecord:
    evidence_id: str
    start_sec: float
    end_sec: float
    note: str
    images: list[tuple[str, Path]] = field(default_factory=list)
    public_urls: list[str] = field(default_factory=list)
    calibration: dict[str, Any] | None = None
    confidence: float = 0.85
    frames: list[ObservationFrame] = field(default_factory=list)

    def priority_key(self) -> tuple[int, float, float]:
        """Rank calibrated evidence and higher confidence first when pruning."""
        has_calib = 1 if self.calibration else 0
        return (has_calib, self.confidence, -(self.end_sec - self.start_sec))

    def as_dict(self) -> dict[str, Any]:
        return {
            "evidence_id": self.evidence_id,
            "start_sec": round(self.start_sec, 2),
            "end_sec": round(self.end_sec, 2),
            "note": self.note,
            "images": [label for label, _ in self.images],
            "public_urls": list(self.public_urls),
            "has_calibration": self.calibration is not None,
            "calibration": self.calibration,
            "confidence": round(self.confidence, 2),
        }


@dataclass
class VisitedWindow:
    tool: str
    start_sec: float
    end_sec: float
    param_key: str = ""
    fps: float = 0.0
    cached_summary: str = ""


@dataclass
class ToolBudget:
    max_online_rounds: int = 12
    max_total_calls: int = 16
    max_inspect_calls: int = 8
    max_scout_calls: int = 6
    max_stagnant_turns: int = 2
    iou_dedup_threshold: float = 0.70
    dynamic_steps: bool = True
    used_total_calls: int = 0
    used_inspect_calls: int = 0
    used_scout_calls: int = 0
    stagnant_turns: int = 0
    visited_windows: list[VisitedWindow] = field(default_factory=list)
    scouted_keys: set[str] = field(default_factory=set)

    def check_scout(self, key: str) -> str | None:
        if self.used_scout_calls >= self.max_scout_calls:
            return (
                f"语音/字幕时间轴探路次数已达上限（{self.max_scout_calls}/{self.max_scout_calls} 次）。"
                f"请根据已获线索调用 fast_forward 或 step_forward 查看画面。"
            )
        if key in self.scouted_keys:
            return "相同的关键词与区间已经探路检索过，请直接根据已有时间锚点推进或快进查看画面。"
        return None

    def record_scout(self, key: str) -> None:
        self.used_total_calls += 1
        self.used_scout_calls += 1
        self.stagnant_turns += 1
        self.scouted_keys.add(key)

    def check_inspect(self, tool: str, start_sec: float, end_sec: float, *,
                      param_key: str = "", fps: float = 0.0) -> str | None:
        """Return a rejection reason if budget is exhausted or the window is redundant, else None."""
        if self.used_inspect_calls >= self.max_inspect_calls:
            return (f"精细回看与感知校准预算已达上限（{self.max_inspect_calls}/{self.max_inspect_calls} 次）。"
                    f"请基于已有证据继续调用 step_forward 推进观看或进入总结。")
        for prev in self.visited_windows:
            if prev.tool != tool:
                continue
            overlap = span_iou(start_sec, end_sec, prev.start_sec, prev.end_sec)
            if overlap >= self.iou_dedup_threshold and prev.param_key == param_key:
                if fps > 0 and prev.fps > 0 and fps >= prev.fps * 1.45:
                    continue  # Significantly higher frame rate slow-motion is allowed once
                hint = f"（上次结果摘要：{prev.cached_summary}）" if prev.cached_summary else ""
                return (f"区间 {fine_clock(start_sec)}–{fine_clock(end_sec)} 与已执行的 {tool} "
                        f"（{fine_clock(prev.start_sec)}–{fine_clock(prev.end_sec)}）高度重叠（IoU={overlap:.2f}），"
                        f"无需重复调用{hint}。请调用 save_evidence 保存证据或用 step_forward 继续向后观看。")
        return None

    def record_inspect(self, tool: str, start_sec: float, end_sec: float, *,
                       param_key: str = "", fps: float = 0.0, summary: str = "") -> None:
        self.used_total_calls += 1
        self.used_inspect_calls += 1
        self.stagnant_turns += 1
        self.visited_windows.append(VisitedWindow(tool, start_sec, end_sec, param_key, fps, summary[:200]))

    def record_step(self) -> None:
        self.used_total_calls += 1
        self.stagnant_turns = 0

    def record_auxiliary(self) -> None:
        self.used_total_calls += 1
        self.stagnant_turns += 1

    def needs_forced_advance(self, cursor_sec: float, duration: float) -> bool:
        return cursor_sec < duration - 0.5 and self.stagnant_turns >= self.max_stagnant_turns


@dataclass
class VideoAgentState:
    video_id: str
    video_duration: float
    cursor_sec: float = 0.0
    watched_until_sec: float = 0.0
    last_step_window: tuple[float, float] | None = None
    last_step_visuals: list[VisualRead] = field(default_factory=list)

    # ReViSe POHUR belief-state slots (`O` lives in `memory_chain`, `H` in `global_impression`)
    seen_spans: list[tuple[float, float]] = field(default_factory=list)       # P: visually inspected spans
    global_impression: str = ""                                                # H: rolling belief / impression
    open_uncertainties: list[str] = field(default_factory=list)                # U: unresolved unknowns
    resolved_uncertainties: list[str] = field(default_factory=list)            # audit trail of cleared U items
    uncertainties_initialized: bool = False
    next_action_reason: str = ""                                               # R: rationale for next action
    early_stopped: bool = False
    early_stop_reason: str = ""

    memory_chain: list[MemoryNode] = field(default_factory=list)
    evidence_pool: list[EvidenceRecord] = field(default_factory=list)
    budget: ToolBudget = field(default_factory=ToolBudget)

    # Ephemeral buffers populated by inspection/scout tools
    recent_visuals: list[VisualRead] = field(default_factory=list)
    recent_calibrations: list[tuple[float, float, dict[str, Any]]] = field(default_factory=list)
    scout_candidates: list[dict[str, Any]] = field(default_factory=list)

    # Offline Two-Stage Review outputs
    stage1_reasoning: str = ""
    stage1_draft_answer: str = ""
    stage2_blind_reasoning: str = ""
    stage2_blind_answer: str = ""
    stages_agreed: bool | None = None
    conflict_window: tuple[float, float] | None = None
    conflict_reason: str = ""
    final_answer: str = ""

    @property
    def finished_watching(self) -> bool:
        if self.video_duration <= 0:
            return True
        return self.cursor_sec >= max(0.0, self.video_duration - 0.5)

    def record_seen_span(self, start_sec: float, end_sec: float) -> None:
        """Record and merge visually inspected interval `P` in ascending order."""
        cap = self.video_duration if self.video_duration > 0 else max(float(start_sec), float(end_sec))
        a = round(max(0.0, min(float(start_sec), cap)), 2)
        b = round(max(a, min(float(end_sec), cap)), 2)
        merged: list[tuple[float, float]] = []
        for s, e in sorted([*self.seen_spans, (a, b)]):
            if merged and s <= merged[-1][1] + 0.15:
                merged[-1] = (merged[-1][0], round(max(merged[-1][1], e), 2))
            else:
                merged.append((s, e))
        self.seen_spans = merged

    def update_impression(self, impression: str) -> None:
        cleaned = sanitize_objective_text(impression, limit=MAX_IMPRESSION_CHARS)
        if cleaned:
            self.global_impression = cleaned

    def update_next_reason(self, reason: str) -> None:
        cleaned = sanitize_objective_text(reason, limit=MAX_REASON_CHARS)
        if cleaned:
            self.next_action_reason = cleaned

    def update_uncertainties(self, uncertainties: list[str] | str | None) -> None:
        """Update `U` (`open_uncertainties`). Passing `None` leaves `U` untouched; passing `[]` or `'无'` clears `U`."""
        if uncertainties is None:
            return
        self.uncertainties_initialized = True
        raw_items: list[str]
        if isinstance(uncertainties, str):
            stripped = uncertainties.strip()
            if stripped.lower() in CLEAR_UNCERTAINTY_TOKENS:
                raw_items = []
            else:
                raw_items = [p.strip() for p in re.split(r"[；;\n]+", stripped) if p.strip()]
        elif isinstance(uncertainties, (list, tuple)):
            raw_items = [str(x).strip() for x in uncertainties if str(x).strip()]
        else:
            return

        cleaned_items: list[str] = []
        for item in raw_items:
            if item.lower() in CLEAR_UNCERTAINTY_TOKENS:
                continue
            c = sanitize_objective_text(item, limit=MAX_UNCERTAINTY_CHARS)
            if c and c not in cleaned_items:
                cleaned_items.append(c)
            if len(cleaned_items) >= MAX_OPEN_UNCERTAINTIES:
                break

        # Track items that were previously open and are now resolved
        for prev in self.open_uncertainties:
            if prev not in cleaned_items and prev not in self.resolved_uncertainties:
                self.resolved_uncertainties.append(prev)
        self.open_uncertainties = cleaned_items

    def resolve_uncertainty(self, item: str) -> None:
        """Mark one or all (`'*'` / `'全部'`) open uncertainties as resolved."""
        target = (item or "").strip()
        if not target:
            return
        self.uncertainties_initialized = True
        if target.lower() in ("*", "all", "全部", "全部已确认") or target.lower() in CLEAR_UNCERTAINTY_TOKENS:
            for prev in self.open_uncertainties:
                if prev not in self.resolved_uncertainties:
                    self.resolved_uncertainties.append(prev)
            self.open_uncertainties = []
            return

        cleaned_target = sanitize_objective_text(target, limit=MAX_UNCERTAINTY_CHARS)
        remaining: list[str] = []
        matched_any = False
        for u in self.open_uncertainties:
            if u == cleaned_target or cleaned_target in u or u in cleaned_target:
                matched_any = True
                if u not in self.resolved_uncertainties:
                    self.resolved_uncertainties.append(u)
            else:
                remaining.append(u)
        self.open_uncertainties = remaining
        if not matched_any and cleaned_target and cleaned_target not in self.resolved_uncertainties:
            self.resolved_uncertainties.append(cleaned_target)

    def can_early_stop(
        self,
        question: str,
        *,
        min_duration: float = DEFAULT_EARLY_STOP_MIN_DURATION,
        min_confidence: float = 0.85,
    ) -> tuple[bool, str]:
        """ReViSe confidence-gated early-stop criterion:
        Allow stopping before `video_duration` ONLY when:
          1. Video is longer than `min_duration` (short clips finish naturally in 1–2 steps anyway);
          2. Question is NOT a global count / sequence / ending / summary query;
          3. `U` (`open_uncertainties`) was explicitly tracked and cleared to `[]`;
          4. At least one objective `O` node exists in `memory_chain` AND at least one high-confidence
             (`>= min_confidence`) `EvidenceRecord` has been anchored into `evidence_pool`.
        """
        if self.finished_watching:
            return False, "已观看至视频结尾"
        if self.video_duration < min_duration:
            return False, f"短视频（时长小于 {min_duration:.0f}s）保持全片看完"
        if requires_full_video_pass(question):
            return False, "全局计数/先后顺序/结尾总结类问题需看完整个视频"
        if not self.uncertainties_initialized or self.open_uncertainties:
            return False, "尚有未消解的待确认盲点 U"
        if not self.memory_chain:
            return False, "尚未归档客观画面观察记录 O"
        strong = [ev for ev in self.evidence_pool if ev.confidence >= min_confidence]
        if not strong:
            return False, f"证据池尚无置信度不低于 {min_confidence:.2f} 的确凿证据"
        best = strong[-1]
        return (
            True,
            f"已在 {fine_clock(best.start_sec)}–{fine_clock(best.end_sec)} 锁定高置信度证据 [{best.evidence_id}] "
            f"（置信度 {best.confidence:.2f}），且 POHUR 待确认盲点 U 已清零",
        )

    def has_distilled_record_for(self, start_sec: float, end_sec: float, *, kind: str = "step") -> bool:
        """Check whether transient raw visuals in `[start_sec, end_sec]` have been distilled into
        persistent textual memory (`memory_chain` or `evidence_pool`), per OmniAgent's OTA lifecycle.
        Fine-grained `inspect` visuals require `evidence_pool` or a non-coarse observation node."""
        a, b = float(start_sec), max(float(start_sec), float(end_sec))
        for ev in self.evidence_pool:
            if span_iou(a, b, ev.start_sec, ev.end_sec) >= 0.25 or (ev.start_sec - 0.4 <= a and b <= ev.end_sec + 0.4):
                return True
        for node in self.memory_chain:
            if node.source_tool == "fast_forward":
                continue
            if kind == "inspect" and node.source_tool == "step_forward":
                continue
            if span_iou(a, b, node.start_sec, node.end_sec) >= 0.25 or (node.start_sec - 0.4 <= a and b <= node.end_sec + 0.4):
                return True
        return False

    def append_memory(self, start_sec: float, end_sec: float, observation: str, *,
                      confidence: float = 0.8, source_tool: str = "step_forward",
                      frames: list[ObservationFrame] | None = None) -> MemoryNode | None:
        cleaned = sanitize_objective_text(observation, limit=MAX_OBSERVATION_CHARS)
        if not cleaned:
            return None
        conf = max(0.0, min(1.0, float(confidence)))
        start_sec = max(0.0, min(float(start_sec), self.video_duration or float(start_sec)))
        end_sec = max(start_sec, min(float(end_sec), self.video_duration or float(end_sec)))

        # Enforce non-decreasing progression across consecutive forward steps (step_forward / fast_forward)
        if source_tool in ("step_forward", "fast_forward"):
            forward_nodes = [n for n in self.memory_chain if n.source_tool in ("step_forward", "fast_forward")]
            if forward_nodes and start_sec < forward_nodes[-1].end_sec - 0.05:
                raise ValueError(
                    f"{source_tool} timestamp must be monotonic: {start_sec:.2f} < {forward_nodes[-1].end_sec:.2f}"
                )
            if (
                source_tool == "step_forward"
                and forward_nodes
                and forward_nodes[-1].source_tool == "step_forward"
                and start_sec <= forward_nodes[-1].end_sec + 0.5
                and observation_similarity(cleaned, forward_nodes[-1].observation) >= 0.80
            ):
                self.record_seen_span(start_sec, end_sec)
                forward_nodes[-1].end_sec = round(max(forward_nodes[-1].end_sec, end_sec), 2)
                forward_nodes[-1].confidence = round(max(forward_nodes[-1].confidence, conf), 2)
                return forward_nodes[-1]

        if source_tool != "fast_forward":
            self.record_seen_span(start_sec, end_sec)

        node = MemoryNode(
            seq_id=len(self.memory_chain) + 1,
            start_sec=round(start_sec, 2),
            end_sec=round(end_sec, 2),
            observation=cleaned,
            confidence=conf,
            source_tool=source_tool,
            revised=(source_tool != "step_forward"),
            frames=frames or [],
        )
        self.memory_chain.append(node)
        self.memory_chain.sort(key=lambda n: (n.start_sec, n.end_sec, n.seq_id))
        return node

    def remember_visuals(self, start_sec: float, end_sec: float,
                         images: list[tuple[str, Path]], urls: list[str] | None = None,
                         times: list[float] | None = None) -> list[VisualRead]:
        pub = list(urls or [])
        timeline = times or []
        reads = []
        for idx, (label, path) in enumerate(images):
            if path.is_file():
                u = pub[idx] if idx < len(pub) else ""
                timestamp = timeline[idx] if idx < len(timeline) else None
                reads.append(VisualRead(start_sec, end_sec, label, path, u, timestamp))
        if reads:
            self.recent_visuals.extend(reads)
            self.record_seen_span(start_sec, end_sec)
        if len(self.recent_visuals) > 32:
            self.recent_visuals = self.recent_visuals[-32:]
        return reads

    def observation_frames(self, start_sec: float, end_sec: float, reads: list[VisualRead]) -> list[ObservationFrame]:
        """Keep at most two cached video frames consumed within an observation's time span."""
        prefix = f"/api/link-jobs/{self.video_id}/"
        routes = r"(?:frames/\d+|extra/\d{8}(?:-hd)?|replay/\d{7}-\d{7}-\d{3}/\d{2})\.jpg"
        entries: dict[str, ObservationFrame] = {}
        for read in reads:
            if (read.time is not None and start_sec <= read.time <= end_sec
                    and read.url.startswith(prefix) and re.fullmatch(routes, read.url[len(prefix):])
                    and read.path.is_file()):
                entries.setdefault(read.url, {"src": read.url, "time": read.time})
        ordered = sorted(entries.values(), key=lambda frame: frame["time"])
        return [ordered[0], ordered[-1]] if len(ordered) > 2 else ordered

    def remember_calibration(self, start_sec: float, end_sec: float, payload: dict[str, Any]) -> None:
        self.record_seen_span(start_sec, end_sec)
        self.recent_calibrations.append((start_sec, end_sec, payload))
        if len(self.recent_calibrations) > 16:
            self.recent_calibrations = self.recent_calibrations[-16:]

    def add_evidence(self, start_sec: float, end_sec: float, note: str, *,
                     confidence: float = 0.85, attach_visual: bool = True, max_per_item: int = 2) -> EvidenceRecord:
        a = max(0.0, min(float(start_sec), self.video_duration or float(start_sec)))
        b = max(a, min(float(end_sec), self.video_duration or float(end_sec)))
        cleaned = sanitize_objective_text(note, limit=MAX_EVIDENCE_NOTE_CHARS) or f"{fine_clock(a)}–{fine_clock(b)} 关键片段"

        picked_imgs: list[tuple[str, Path]] = []
        picked_urls: list[str] = []
        picked_reads: list[VisualRead] = []
        if attach_visual:
            matching = [
                read for read in reversed(self.recent_visuals)
                if read.end_sec >= a - 1.0 and read.start_sec <= b + 1.0 and read.path.is_file()
            ]
            seen_paths: set[Path] = set()
            for read in matching:
                if read.path in seen_paths:
                    continue
                seen_paths.add(read.path)
                picked_reads.append(read)
                picked_imgs.append((read.label, read.path))
                if read.url:
                    picked_urls.append(read.url)
                if len(picked_imgs) >= max_per_item:
                    break
            picked_imgs.reverse()
            picked_urls.reverse()

        calib = None
        for s, e, payload in reversed(self.recent_calibrations):
            if span_iou(a, b, s, e) >= 0.25 or (s <= b + 0.5 and e >= a - 0.5):
                calib = payload
                break

        ev = EvidenceRecord(
            evidence_id=f"EV{len(self.evidence_pool) + 1:02d}",
            start_sec=round(a, 2),
            end_sec=round(b, 2),
            note=cleaned,
            images=picked_imgs,
            public_urls=picked_urls,
            calibration=calib,
            confidence=max(0.0, min(1.0, float(confidence))),
            frames=self.observation_frames(a, b, picked_reads),
        )
        self.evidence_pool.append(ev)
        return ev

    def pruned_evidence(self, max_items: int = DEFAULT_MAX_EVIDENCE_ITEMS,
                        max_images: int = DEFAULT_MAX_EVIDENCE_IMAGES) -> list[EvidenceRecord]:
        """Select top high-value evidence items sorted back into chronological order, capping images."""
        if not self.evidence_pool:
            return []
        ranked = sorted(self.evidence_pool, key=lambda e: e.priority_key(), reverse=True)[:max_items]
        chronological = sorted(ranked, key=lambda e: (e.start_sec, e.end_sec, e.evidence_id))
        out: list[EvidenceRecord] = []
        img_budget = max_images
        for ev in chronological:
            allowed_imgs = ev.images[:max(0, min(len(ev.images), img_budget))]
            img_budget -= len(allowed_imgs)
            out.append(EvidenceRecord(
                evidence_id=ev.evidence_id,
                start_sec=ev.start_sec,
                end_sec=ev.end_sec,
                note=ev.note,
                images=allowed_imgs,
                public_urls=ev.public_urls[:len(allowed_imgs)],
                calibration=ev.calibration,
                confidence=ev.confidence,
            ))
        return out

    def format_online_status(self) -> str:
        """Compact POHUR state header injected into tool outputs for recurrent belief tracking."""
        pct = min(100, round(self.cursor_sec / max(0.1, self.video_duration) * 100))
        seen_txt = (
            "、".join(f"{fine_clock(s)}–{fine_clock(e)}" for s, e in self.seen_spans[-6:])
            if self.seen_spans else "（尚无）"
        )
        imp = self.global_impression or "（尚未建立，请在下次推进时更新 impression）"
        if not self.uncertainties_initialized:
            u_txt = "（尚未登记；若有看不清或待核实的疑问请填入 uncertainties，已全部确认则传 []）"
        elif self.open_uncertainties:
            u_txt = "；".join(f"{i + 1}) {u}" for i, u in enumerate(self.open_uncertainties))
        else:
            u_txt = "已全部清零（若核心证据已调用 save_evidence 入池，局部问题可直接收尾作答）"

        lines = [
            f"【POHUR 状态面板】游标：{fine_clock(self.cursor_sec)} / {fine_clock(self.video_duration)}（{pct}%）"
            f" | 记忆链 O：{len(self.memory_chain)} 条 | 证据池：{len(self.evidence_pool)} 条"
            f" | 剩余精细工具预算：{self.budget.max_inspect_calls - self.budget.used_inspect_calls} 次",
            f"- P（已看画面区间）：{seen_txt}",
            f"- H（当前全局印象）：{imp}",
            f"- U（待确认盲点）：{u_txt}",
        ]
        if self.next_action_reason:
            lines.append(f"- R（最近取证理由）：{self.next_action_reason}")
        return "\n".join(lines)

    def format_blind_timeline(self, pruned: list[EvidenceRecord] | None = None) -> str:
        """Strictly objective chronological facts for Stage 2A Clean-Room Blind Review.

        Deliberately omits `global_impression` (`H`), `open_uncertainties` (`U`),
        `stage1_reasoning`, and `stage1_draft_answer`.
        """
        sections: list[str] = []
        if self.memory_chain:
            lines = [
                f"- [{fine_clock(n.start_sec)}–{fine_clock(n.end_sec)}] "
                f"（来源：{n.source_tool}，置信度 {n.confidence:.2f}）{n.observation}"
                for n in self.memory_chain
            ]
            sections.append("一、按时间轴递增记录的客观画面观察链（memory_chain）：\n" + "\n".join(lines))
        else:
            sections.append("一、按时间轴递增记录的客观画面观察链：（无显式分段记录）")

        items = self.pruned_evidence() if pruned is None else pruned
        if items:
            ev_lines = []
            for ev in items:
                line = f"- [{ev.evidence_id} | {fine_clock(ev.start_sec)}–{fine_clock(ev.end_sec)}] 事实记录：{ev.note}"
                if ev.calibration:
                    c = ev.calibration
                    calib_parts = []
                    if c.get("camera"):
                        calib_parts.append(f"镜头测量={c['camera']}" + (f"（{c['camera_calibration']}）" if c.get("camera_calibration") else ""))
                    if c.get("peak_count") is not None:
                        calib_parts.append(f"运动峰值数={c['peak_count']}，能量曲线={c.get('energy_bar', '')}")
                    if c.get("count_calibration"):
                        calib_parts.append(f"校准计数估计={c['count_calibration']}")
                    if c.get("ocr_lines"):
                        calib_parts.append(f"局部高精度OCR={' | '.join(c['ocr_lines'][:8])}")
                    if calib_parts:
                        line += "\n  仪器量化读数：" + "；".join(calib_parts)
                ev_lines.append(line)
            sections.append("二、证据池结构化记录与感知校准数据（evidence_pool）：\n" + "\n".join(ev_lines))
        else:
            sections.append("二、证据池结构化记录：（未单独入池额外证据，请依据上方时间线观察与附带关键帧独立判断）")
        return "\n\n".join(sections)

    def as_summary_dict(self) -> dict[str, Any]:
        return {
            "video_id": self.video_id,
            "video_duration": round(self.video_duration, 2),
            "cursor_sec": round(self.cursor_sec, 2),
            "watched_until_sec": round(self.watched_until_sec, 2),
            "early_stopped": self.early_stopped,
            "early_stop_reason": self.early_stop_reason,
            "global_impression": self.global_impression,
            "pohur": {
                "seen_spans": [[s, e] for s, e in self.seen_spans],
                "open_uncertainties": list(self.open_uncertainties),
                "resolved_uncertainties": list(self.resolved_uncertainties),
                "uncertainties_initialized": self.uncertainties_initialized,
                "next_action_reason": self.next_action_reason,
            },
            "memory_count": len(self.memory_chain),
            "memory_chain": [n.as_dict() for n in self.memory_chain],
            "evidence_count": len(self.evidence_pool),
            "evidence_pool": [e.as_dict() for e in self.evidence_pool],
            "budget": {
                "max_online_rounds": self.budget.max_online_rounds,
                "dynamic_steps": self.budget.dynamic_steps,
                "used_total_calls": self.budget.used_total_calls,
                "max_total_calls": self.budget.max_total_calls,
                "used_inspect_calls": self.budget.used_inspect_calls,
                "max_inspect_calls": self.budget.max_inspect_calls,
                "used_scout_calls": self.budget.used_scout_calls,
            },
            "scout_candidates": list(self.scout_candidates[:16]),
            "stage1_draft_answer": self.stage1_draft_answer,
            "stage2_blind_answer": self.stage2_blind_answer,
            "stages_agreed": self.stages_agreed,
            "conflict_window": list(self.conflict_window) if self.conflict_window else None,
            "conflict_reason": self.conflict_reason,
        }
