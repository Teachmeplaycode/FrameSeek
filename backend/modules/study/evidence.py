"""Take a bounded snapshot of the learning material already available in a conversation."""
from __future__ import annotations

import base64
import math
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from modules.agent.run import clock, pick_frames
from modules.chapters.task import fallback_summary, load as load_chapters
from modules.frames import FrameJob

MAX_SOURCES = 8
MAX_VIDEO_TEXT = 18000
MAX_DISCUSSION_TEXT = 5000
MAX_MATERIAL_TEXT = 36000
MAX_MATERIAL_UPLOAD_TEXT = 120000
MAX_VIDEO_IMAGES = 8
MAX_FRAME_BYTES = 2 * 1024 * 1024
MAX_STUDY_IMAGE_BYTES = 6 * 1024 * 1024
MAX_FRAME_PIXELS = 12_000_000
NEAR_EVIDENCE_SECONDS = 3.0
EMPTY_CHAPTER_SUMMARIES = {fallback_summary(""), fallback_summary("", pictures=True)}


@dataclass(frozen=True)
class VideoFrame:
    root: Path
    path: Path
    time: float
    index: int


@dataclass(frozen=True)
class FrameImage:
    data_url: str
    width: int
    height: int
    size: int


@dataclass(frozen=True)
class Evidence:
    label: str
    text: str
    url: str = ""
    video_id: str = ""
    frame: VideoFrame | None = None
    shown_image: FrameImage | None = None
    material_section: int | None = None


def jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    """Read the width and height from a bounded JPEG frame's start-of-frame marker."""
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        return None
    offset = 2
    while offset + 3 < len(data) and data[offset] == 0xff:
        while offset < len(data) and data[offset] == 0xff:
            offset += 1
        if offset + 2 >= len(data):
            break
        marker = data[offset]
        if marker in {0x00, 0xd8, 0xd9, 0xda}:  # Before the scan, a dimensions marker must already exist.
            break
        offset += 1
        length = int.from_bytes(data[offset:offset + 2], "big")
        if length < 2 or length > len(data) - offset:
            break
        if 0xc0 <= marker <= 0xcf and marker not in {0xc4, 0xc8, 0xcc}:
            if length < 8:
                break
            height = int.from_bytes(data[offset + 3:offset + 5], "big")
            width = int.from_bytes(data[offset + 5:offset + 7], "big")
            return (width, height) if 0 < width * height <= MAX_FRAME_PIXELS else None
        offset += length
    return None


def read_frame_image(frame: VideoFrame) -> FrameImage | None:
    """Read only a bounded JPEG from the captured frame cache."""
    try:
        path = frame.path
        if path.is_symlink() or path.resolve().parent != frame.root.resolve():
            return None
        with open(path, "rb", opener=lambda name, flags: os.open(name, flags | getattr(os, "O_NOFOLLOW", 0))) as file:
            data = file.read(MAX_FRAME_BYTES + 1)
    except (OSError, RuntimeError, ValueError):
        return None
    dimensions = jpeg_dimensions(data) if 0 < len(data) <= MAX_FRAME_BYTES else None
    if not dimensions:
        return None
    width, height = dimensions
    return FrameImage("data:image/jpeg;base64," + base64.b64encode(data).decode("ascii"), width, height, len(data))


def nearby_frame(frames: list[VideoFrame], start: float, end: float) -> VideoFrame | None:
    # A text citation can carry supporting imagery only close to its cited time.
    if not frames or not (math.isfinite(start) and math.isfinite(end)):
        return None
    target = (start + min(max(start, end), start + 8)) / 2
    candidate = min(frames, key=lambda frame: abs(frame.time - target))
    return candidate if abs(candidate.time - target) <= NEAR_EVIDENCE_SECONDS else None


def safe_url(value: str) -> str:
    try:
        url = urlsplit(value)
        if url.scheme in {"http", "https"} and url.hostname and not url.username and not url.password:
            return value
    except ValueError:
        pass
    return ""


def _select_balanced_video_rows(
    rows: list[tuple[float, float, str, str]],
    budget: int,
    chapter_starts: list[float] | None = None,
) -> list[tuple[float, float, str, str]]:
    """Select video transcript/screentext rows across the full timeline without front-bias.

    When total length fits inside ``budget``, every row is returned unchanged. When truncation is
    needed, rows are partitioned by chapter boundaries (if available) or equal time windows so late
    sections of long videos receive proportional representation.
    """
    if budget <= 0 or not rows:
        return []
    if sum(min(650, len(line)) for _, _, _, line in rows) <= budget:
        out: list[tuple[float, float, str, str]] = []
        size = 0
        for start, end, label, line in rows:
            if size >= budget:
                break
            trimmed = line[:min(650, budget - size)]
            size += len(trimmed)
            out.append((start, end, label, trimmed))
        return out

    starts = sorted({float(s) for s in (chapter_starts or []) if math.isfinite(s)})
    buckets: list[list[int]] = []
    if len(starts) >= 2:
        buckets = [[] for _ in starts]
        for idx, (seg_start, _, _, _) in enumerate(rows):
            pos = 0
            for c_idx, c_start in enumerate(starts):
                if seg_start >= c_start:
                    pos = c_idx
                else:
                    break
            buckets[pos].append(idx)
    else:
        min_t = rows[0][0]
        max_t = max(row[1] for row in rows)
        num_buckets = min(8, max(4, len(rows) // 4))
        buckets = [[] for _ in range(num_buckets)]
        span = max_t - min_t
        if span > 1e-6:
            for idx, (seg_start, _, _, _) in enumerate(rows):
                slot = min(num_buckets - 1, max(0, int(((seg_start - min_t) / span) * num_buckets)))
                buckets[slot].append(idx)
        else:
            for idx in range(len(rows)):
                slot = min(num_buckets - 1, (idx * num_buckets) // len(rows))
                buckets[slot].append(idx)

    non_empty = [b for b in buckets if b]
    if not non_empty:
        return []

    selected: dict[int, tuple[float, float, str, str]] = {}
    used_total = 0
    cursors = [0] * len(non_empty)

    # First pass: guarantee every active timeline window a fair share of the text budget.
    # Subsequent passes redistribute unused budget from short windows across remaining windows.
    while used_total < budget:
        active = [b_idx for b_idx, bucket in enumerate(non_empty) if cursors[b_idx] < len(bucket)]
        if not active:
            break
        remaining = budget - used_total
        per_bucket = max(1, remaining // len(active))
        progressed = False
        for b_idx in active:
            if used_total >= budget:
                break
            bucket = non_empty[b_idx]
            bucket_used = 0
            while cursors[b_idx] < len(bucket) and bucket_used < per_bucket and used_total < budget:
                row_idx = bucket[cursors[b_idx]]
                cursors[b_idx] += 1
                start, end, label, line = rows[row_idx]
                allow = min(650, budget - used_total, max(1, per_bucket - bucket_used))
                trimmed = line[:allow]
                if not trimmed:
                    continue
                selected[row_idx] = (start, end, label, trimmed)
                bucket_used += len(trimmed)
                used_total += len(trimmed)
                progressed = True
        if not progressed:
            break

    return [selected[idx] for idx in sorted(selected)]


def video_evidence(job: FrameJob, *, budget: int, picture_limit: int, picture_bytes: int) -> list[Evidence]:
    title = (job.video.title or "视频")[:100]
    url = safe_url(job.video.canonical_url)
    rows = []
    for field, label in (("transcript", "原声"), ("screentext", "画面文字")):
        for segment in getattr(getattr(job, field, None), "segments", ()):
            if segment.text.strip():
                rows.append((segment.start, segment.end, label, segment.text.strip()))
    rows.sort(key=lambda row: row[0])
    available = [
        VideoFrame(job.root, job.frame_path(slot.index), slot.time, slot.index)
        for slot in job.in_time_order()
        if slot.status == "ok" and math.isfinite(slot.time) and job.frame_path(slot.index).is_file()
    ]

    # Reserve chapter outline budget first so long videos never starve chapter coverage,
    # then reuse any unspent transcript budget for remaining chapters.
    chapters = load_chapters(job.root)
    chapter_rows = chapters.get("chapters") if isinstance(chapters, dict) else None
    chapter_candidates: list[tuple[float, str]] = []
    chapter_starts: list[float] = []
    for chapter in chapter_rows or []:
        if not isinstance(chapter, dict):
            continue
        start = chapter.get("start")
        if isinstance(start, (float, int)) and math.isfinite(start):
            chapter_starts.append(float(start))
            summary = str(chapter.get("summary") or "").strip()
            if summary and summary.rstrip("。.") not in EMPTY_CHAPTER_SUMMARIES:
                chapter_candidates.append((float(start), summary))

    chapter_evidence: list[Evidence] = []
    chapter_budget = min(2400, budget // 5) if budget > 0 else 0
    chapter_used = 0
    consumed_chapters = 0
    for start, summary in chapter_candidates:
        if chapter_used >= chapter_budget:
            break
        trimmed = summary[:min(300, chapter_budget - chapter_used)]
        chapter_used += len(trimmed)
        consumed_chapters += 1
        chapter_evidence.append(Evidence(f"{title} · {clock(start)} 章节", trimmed, url, job.id))

    text_budget = max(0, budget - chapter_used)
    chosen_rows = _select_balanced_video_rows(rows, text_budget, chapter_starts=chapter_starts)
    text_used = sum(len(line) for _, _, _, line in chosen_rows)
    extra_chapter_budget = max(0, budget - text_used - chapter_used)
    for start, summary in chapter_candidates[consumed_chapters:]:
        if extra_chapter_budget <= 0:
            break
        trimmed = summary[:min(300, extra_chapter_budget)]
        extra_chapter_budget -= len(trimmed)
        chapter_evidence.append(Evidence(f"{title} · {clock(start)} 章节", trimmed, url, job.id))

    text = [
        Evidence(f"{title} · {clock(start)} {label}", line, url, job.id, nearby_frame(available, start, end))
        for start, end, label, line in chosen_rows
    ]
    text.extend(chapter_evidence)

    if picture_limit:
        slots, _ = pick_frames(job, None, picture_limit)
        for slot in slots:
            frame = VideoFrame(job.root, job.frame_path(slot.index), slot.time, slot.index)
            image = read_frame_image(frame)
            if not image or image.size > picture_bytes:
                continue
            label = f"[画面 {slot.index + 1}] {title} · {clock(slot.time)}"
            text.append(Evidence(f"{title} · {clock(slot.time)} 画面", label, url, job.id, frame, image))
            picture_bytes -= image.size

    return text


def conversation_evidence(
    jobs: list[FrameJob], histories: list[tuple[str, list[dict]]], *, include_images: bool,
) -> tuple[str, list[Evidence]]:
    text: list[Evidence] = []
    pictures_left = MAX_VIDEO_IMAGES if include_images else 0
    picture_bytes = MAX_STUDY_IMAGE_BYTES
    per_source = MAX_VIDEO_TEXT // len(jobs)
    for index, item in enumerate(jobs):
        remaining_sources = len(jobs) - index
        picture_limit = (pictures_left + remaining_sources - 1) // remaining_sources
        source = video_evidence(item, budget=per_source, picture_limit=picture_limit, picture_bytes=picture_bytes)
        text.extend(source)
        for row in source:
            if row.shown_image:
                pictures_left -= 1
                picture_bytes -= row.shown_image.size

    for title, history in histories:
        remaining = MAX_DISCUSSION_TEXT // len(histories)
        label = f"{title[:100]} · 对话中的观察和回答" if len(histories) > 1 else "已有对话中的观察和回答"
        for message in reversed(history):
            if remaining <= 0:
                break
            if message.get("role") != "assistant":
                continue
            # Earlier generated exercises are derivative and cannot attest to the video's contents.
            if any(event.get("type") == "study.quiz" for event in message.get("events", [])):
                continue
            observations = [
                event.get("delta", "") for event in message.get("events", [])
                if event.get("type") == "assistant.observation.delta" and isinstance(event.get("delta"), str)
            ]
            values = [" ".join(observations), message.get("content")]
            context = "\n".join(value.strip() for value in values if isinstance(value, str) and value.strip())[:min(1600, remaining)]
            if context:
                text.append(Evidence(label, context))
                remaining -= len(context)
    title = jobs[0].video.title or "视频练习"
    if len(histories) > 1:
        title = f"{title[:140]}等 {len(histories)} 个对话"
    return title[:160], text


def material_evidence(title: str, text: str, section_lengths: list[int] | None = None) -> list[Evidence]:
    # Explicit boundaries refer to the exact request text, including whitespace.
    # Ordinary uploads cover the full document when longer than MAX_MATERIAL_TEXT
    # instead of dropping the trailing chapters.
    if section_lengths is None:
        stripped = text.strip()
        if len(stripped) > MAX_MATERIAL_TEXT:
            chunk_size = 3000
            window_count = max(2, MAX_MATERIAL_TEXT // chunk_size)
            max_start = len(stripped) - chunk_size
            rows: list[Evidence] = []
            prev_end = 0
            for idx in range(window_count):
                raw_start = round((idx * max_start) / (window_count - 1))
                start = raw_start
                if 0 < raw_start < max_start:
                    nl = stripped.rfind("\n", max(prev_end, raw_start - 180), raw_start + 1)
                    if nl >= prev_end:
                        start = nl + 1
                start = max(prev_end, start)
                end = min(len(stripped), start + chunk_size)
                snippet = stripped[start:end].strip()
                if snippet:
                    rows.append(Evidence(f"{title} · 第 {len(rows) + 1} 段", snippet))
                    prev_end = end
            return rows
        text = stripped
    rows = []
    offset = 0
    for section, length in enumerate(section_lengths or [len(text)]):
        end = offset + length
        for start in range(offset, end, 3000):
            label = f"{title} · 第 {len(rows) + 1} 段"
            if section_lengths is not None:
                label = f"{title} · 选段 {section + 1} · 第 {(start - offset) // 3000 + 1} 段"
            rows.append(Evidence(label, text[start:min(start + 3000, end)],
                                 material_section=section if section_lengths is not None else None))
        offset = end + 2
    return rows
