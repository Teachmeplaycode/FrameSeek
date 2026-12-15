"""Multiscale LAB+Sobel patch localization, ORB+RANSAC reranking, grid caching, and paired crop tests (#211)."""
from __future__ import annotations

import base64
from pathlib import Path

import cv2
import numpy as np

from modules.media import cv_compat as cv_io
from modules.agent import locate, run
from modules.frames import FrameJob
from modules.video_source import ResolvedVideo, Stream


class Slot:
    def __init__(self, index: int, time: float):
        self.index = index
        self.time = time
        self.status = "ok"


def _make_ui_frame(seed: int, width: int = 960, height: int = 540) -> np.ndarray:
    """Render a deterministic synthetic UI-like frame with distinct panels, colors, borders, and text."""
    rng = np.random.default_rng(seed)
    bg = tuple(int(c) for c in rng.integers(25, 70, size=3))
    img = np.full((height, width, 3), bg, dtype=np.uint8)

    # Top bar + sidebar
    top_col = tuple(int(c) for c in rng.integers(80, 160, size=3))
    side_col = tuple(int(c) for c in rng.integers(40, 110, size=3))
    cv2.rectangle(img, (0, 0), (width, 48), top_col, -1)
    cv2.rectangle(img, (0, 48), (180, height), side_col, -1)

    # Distinct UI widgets/cards with text and crisp corners for both LAB+Sobel and ORB.
    for k in range(12):
        x1 = int(rng.integers(20, width - 220))
        y1 = int(rng.integers(56, height - 110))
        bw = int(rng.integers(120, 210))
        bh = int(rng.integers(60, 105))
        fill = tuple(int(c) for c in rng.integers(60, 240, size=3))
        border = tuple(int(c) for c in rng.integers(0, 255, size=3))
        cv2.rectangle(img, (x1, y1), (x1 + bw, y1 + bh), fill, -1)
        cv2.rectangle(img, (x1, y1), (x1 + bw, y1 + bh), border, 2)
        cv2.circle(img, (x1 + 22, y1 + 22), 10, border, -1)
        cv2.line(img, (x1 + 40, y1 + 22), (x1 + bw - 14, y1 + 22), (255, 255, 255), 2)
        cv2.putText(
            img,
            f"S{seed}-W{k}",
            (x1 + 12, y1 + bh - 16),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.7,
            (20, 20, 20) if sum(fill) > 360 else (245, 245, 245),
            2,
            cv2.LINE_AA,
        )
    return img


def _bbox_iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    area_a = max(0.0, ax2 - ax1) * max(0.0, ay2 - ay1)
    area_b = max(0.0, bx2 - bx1) * max(0.0, by2 - by1)
    union = area_a + area_b - inter
    return inter / union if union > 1e-9 else 0.0


def _write_frames(tmp_path: Path, count: int = 12, step: float = 10.0) -> tuple[list[Slot], dict[int, np.ndarray]]:
    slots = [Slot(i, i * step) for i in range(count)]
    frames: dict[int, np.ndarray] = {}
    for s in slots:
        img = _make_ui_frame(100 + s.index)
        cv_io.imwrite(tmp_path / f"f{s.index}.jpg", img)
        frames[s.index] = img
    return slots, frames


def test_full_frame_and_multiscale_crops_without_ocr(tmp_path):
    locate.clear_cache()
    slots, frames = _write_frames(tmp_path, count=12)
    frame_path = lambda i: tmp_path / f"f{i}.jpg"
    target_idx = 7
    target_img = frames[target_idx]
    h, w = target_img.shape[:2]

    # 1. Full frame
    full_shot = tmp_path / "shot_full.jpg"
    cv_io.imwrite(full_shot, target_img)
    found_full = locate.rank("", full_shot, slots, frame_path, [])
    assert found_full and found_full[0].slot.index == target_idx
    assert found_full[0].bbox is not None
    assert _bbox_iou(found_full[0].bbox, (0.0, 0.0, 1.0, 1.0)) >= 0.85

    # 2. 60% crop
    gt60 = (0.20, 0.18, 0.80, 0.78)
    crop60 = target_img[int(gt60[1] * h):int(gt60[3] * h), int(gt60[0] * w):int(gt60[2] * w)]
    shot60 = tmp_path / "shot_60.jpg"
    cv_io.imwrite(shot60, crop60)
    found60 = locate.rank("", shot60, slots, frame_path, [])
    assert found60 and found60[0].slot.index == target_idx
    assert found60[0].bbox is not None
    assert _bbox_iou(found60[0].bbox, gt60) >= 0.75

    # 3. 35% crop
    gt35 = (0.35, 0.30, 0.70, 0.65)
    crop35 = target_img[int(gt35[1] * h):int(gt35[3] * h), int(gt35[0] * w):int(gt35[2] * w)]
    shot35 = tmp_path / "shot_35.jpg"
    cv_io.imwrite(shot35, crop35)
    found35 = locate.rank("", shot35, slots, frame_path, [])
    assert found35 and found35[0].slot.index == target_idx
    assert found35[0].bbox is not None
    assert _bbox_iou(found35[0].bbox, gt35) >= 0.65


def test_annotated_and_color_shifted_crop_localization(tmp_path):
    locate.clear_cache()
    slots, frames = _write_frames(tmp_path, count=10)
    frame_path = lambda i: tmp_path / f"f{i}.jpg"
    target_idx = 4
    target_img = frames[target_idx]
    h, w = target_img.shape[:2]

    gt = (0.15, 0.20, 0.70, 0.75)
    crop = target_img[int(gt[1] * h):int(gt[3] * h), int(gt[0] * w):int(gt[2] * w)].copy()
    # Apply warm color shift + brightness shift + red user annotation box & arrow.
    shifted = np.clip(crop.astype(np.float32) * np.array([0.88, 1.04, 1.15]) + 14.0, 0, 255).astype(np.uint8)
    ch, cw = shifted.shape[:2]
    cv2.rectangle(shifted, (int(cw * 0.1), int(ch * 0.12)), (int(cw * 0.45), int(ch * 0.42)), (0, 0, 255), 4)
    cv2.arrowedLine(shifted, (int(cw * 0.8), int(ch * 0.8)), (int(cw * 0.48), int(ch * 0.45)), (0, 0, 255), 4)

    shot = tmp_path / "shot_annotated.jpg"
    cv_io.imwrite(shot, shifted)
    found = locate.rank("", shot, slots, frame_path, [])
    assert found and found[0].slot.index == target_idx
    assert found[0].bbox is not None
    assert _bbox_iou(found[0].bbox, gt) >= 0.65


def test_feature_grid_shape_and_caching_avoids_redundant_disk_decode(tmp_path, monkeypatch):
    locate.clear_cache()
    slots, frames = _write_frames(tmp_path, count=12)
    frame_path = lambda i: tmp_path / f"f{i}.jpg"
    cache_dir = tmp_path / ".locate_cache"

    grid = locate.frame_grid(frame_path(0), cache_dir=cache_dir)
    assert grid is not None
    assert grid.shape == (locate.GRID_H, locate.GRID_W, locate.GRID_C)
    assert grid.shape == (18, 32, 6)

    # Clear memory cache and measure disk decodes on first vs second rank() call.
    locate.clear_cache()
    shot = tmp_path / "shot.jpg"
    cv_io.imwrite(shot, frames[5])

    decode_calls: list[str] = []
    real_imread = cv_io.imread

    def counting_imread(path, flags=cv2.IMREAD_COLOR):
        decode_calls.append(Path(path).name)
        return real_imread(path, flags)

    monkeypatch.setattr(cv_io, "imread", counting_imread)
    # Disable ORB rerank during this check so we measure pure feature-grid frame decodes.
    monkeypatch.setattr(locate, "_orb_ransac_rerank", lambda *a, **kw: None)

    # First query: frame 0 is already on disk cache; frames 1..11 decoded once.
    found1 = locate.rank("", shot, slots, frame_path, [], cache_dir=cache_dir)
    assert found1 and found1[0].slot.index == 5
    first_frame_decodes = [name for name in decode_calls if name.startswith("f")]
    assert len(first_frame_decodes) == 11

    # Second query: all 12 frames served from in-memory cache -> 0 frame decodes!
    decode_calls.clear()
    found2 = locate.rank("", shot, slots, frame_path, [], cache_dir=cache_dir)
    assert found2 and found2[0].slot.index == 5
    second_frame_decodes = [name for name in decode_calls if name.startswith("f")]
    assert second_frame_decodes == []

    # After clearing in-memory cache, disk cache still avoids all frame decodes!
    locate.clear_cache()
    decode_calls.clear()
    found3 = locate.rank("", shot, slots, frame_path, [], cache_dir=cache_dir)
    assert found3 and found3[0].slot.index == 5
    disk_cached_frame_decodes = [name for name in decode_calls if name.startswith("f")]
    assert disk_cached_frame_decodes == []


def test_temporal_nms_apart_and_top3_cap(tmp_path):
    locate.clear_cache()
    base = _make_ui_frame(202)
    other = _make_ui_frame(303)
    # Place identical target frames at t=10, 12, 14 (within APART=6s), 20, 28, 36.
    times = [0.0, 10.0, 12.0, 14.0, 20.0, 28.0, 36.0]
    slots = [Slot(i, t) for i, t in enumerate(times)]
    for i, t in enumerate(times):
        cv_io.imwrite(tmp_path / f"f{i}.jpg", other if i == 0 else base)

    shot = tmp_path / "shot.jpg"
    cv_io.imwrite(shot, base)
    found = locate.rank("", shot, slots, lambda i: tmp_path / f"f{i}.jpg", [])
    assert len(found) == locate.TOP == 3
    for i, a in enumerate(found):
        for b in found[i + 1:]:
            assert abs(a.slot.time - b.slot.time) >= locate.APART


def test_graceful_fallback_when_orb_fails(tmp_path, monkeypatch):
    locate.clear_cache()
    slots, frames = _write_frames(tmp_path, count=6)
    frame_path = lambda i: tmp_path / f"f{i}.jpg"
    target_img = frames[3]
    h, w = target_img.shape[:2]
    gt = (0.20, 0.20, 0.80, 0.80)
    shot = tmp_path / "shot_60.jpg"
    cv_io.imwrite(shot, target_img[int(gt[1] * h):int(gt[3] * h), int(gt[0] * w):int(gt[2] * w)])

    def broken_orb(*args, **kwargs):
        raise cv2.error("simulated ORB failure")

    monkeypatch.setattr(cv2, "ORB_create", broken_orb)
    found = locate.rank("", shot, slots, frame_path, [])
    assert found and found[0].slot.index == 3
    assert found[0].bbox is not None
    assert _bbox_iou(found[0].bbox, gt) >= 0.65


def test_paired_high_res_crop_is_passed_alongside_full_frame(tmp_path):
    locate.clear_cache()
    video = ResolvedVideo("test", "v1", "https://x/v1", "标题", 60.0, [Stream("https://a", {}, "s")])
    job = FrameJob("j", video, None, tmp_path / "job", count=3)
    job.root.mkdir(parents=True, exist_ok=True)
    for slot in job.slots:
        slot.status = "ok"
        cv_io.imwrite(job.frame_path(slot.index), _make_ui_frame(500 + slot.index, width=640, height=360))

    # Full-frame bbox should NOT trigger a redundant crop.
    assert not locate.is_subframe_bbox((0.0, 0.0, 1.0, 1.0))
    # Sub-frame bbox (30% width of 640px = 192px) must be upscaled to >= 480px.
    sub_bbox = (0.30, 0.25, 0.60, 0.60)
    assert locate.is_subframe_bbox(sub_bbox)
    crop = locate.crop_region(job.frame_path(1), sub_bbox)
    assert crop is not None
    assert crop.shape[1] >= locate.CROP_MIN_WIDTH

    shot = tmp_path / "user_shot.jpg"
    cv_io.imwrite(shot, _make_ui_frame(501, width=320, height=180))

    matches = [
        locate.Match(job.slots[1], 0.92, 0.0, 0.92, [], bbox=sub_bbox),
        locate.Match(job.slots[2], 0.80, 0.0, 0.80, [], bbox=(0.10, 0.10, 0.50, 0.50)),
        locate.Match(job.slots[0], 0.70, 0.0, 0.70, [], bbox=(0.20, 0.20, 0.60, 0.60)),
    ]
    # Bounded crop budget check.
    bounded = locate.build_refinement_crops(matches, job.frame_path, max_crops=2)
    assert len(bounded) == 2

    # build_messages must keep ALL original full frames in messages[1] AND include paired crops in messages[-1].
    msgs = run.build_messages(job, list(job.slots), "这一步怎么点？", [], scope_all=True,
                              images=[shot], located={str(shot): matches})
    full_frame_images = [p for p in msgs[1]["content"] if p.get("type") == "image_url"]
    assert len(full_frame_images) == len(job.slots)

    final_parts = msgs[-1]["content"]
    crop_labels = [p["text"] for p in final_parts if p.get("type") == "text" and p["text"].startswith("局部放大 · ")]
    assert len(crop_labels) == locate.MAX_REFINEMENT_CROPS
    # Verify the crop image immediately after the first crop label decodes to >= 480px wide JPEG.
    first_crop_idx = next(i for i, p in enumerate(final_parts) if p.get("type") == "text" and p["text"].startswith("局部放大 · "))
    crop_url = final_parts[first_crop_idx + 1]["image_url"]["url"]
    raw_bytes = base64.b64decode(crop_url.split(",", 1)[1])
    decoded = cv2.imdecode(np.frombuffer(raw_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert decoded is not None and decoded.shape[1] >= locate.CROP_MIN_WIDTH
