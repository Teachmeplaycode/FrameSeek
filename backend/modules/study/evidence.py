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
    text = []
    size = 0
    for start, end, label, line in rows:
        if size >= budget:
            break
        line = line[:min(650, budget - size)]
        size += len(line)
        text.append(Evidence(f"{title} · {clock(start)} {label}", line, url, job.id, nearby_frame(available, start, end)))

    chapters = load_chapters(job.root)
    chapter_rows = chapters.get("chapters") if isinstance(chapters, dict) else None
    for chapter in chapter_rows or []:
        if not isinstance(chapter, dict):
            continue
        if size >= budget:
            break
        summary = str(chapter.get("summary") or "").strip()
        start = chapter.get("start")
        if summary and summary.rstrip("。.") not in EMPTY_CHAPTER_SUMMARIES and isinstance(start, (float, int)):
            summary = summary[:min(300, budget - size)]
            size += len(summary)
            text.append(Evidence(f"{title} · {clock(start)} 章节", summary, url, job.id))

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
    # Ordinary uploads keep their original trimming and global chunk numbering.
    if section_lengths is None:
        text = text.strip()[:MAX_MATERIAL_TEXT]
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
