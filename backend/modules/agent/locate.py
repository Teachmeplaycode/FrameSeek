"""Which of the video's frames look most like the person's screenshot — "which step am I on?".

Works both with on-device OCR (shared rare words) and without OCR (`screentext=disabled`):
each keyframe is compressed once into a cached 32x18x6 normalized feature grid (LAB color +
Sobel gradient magnitude/orientation). A screenshot is matched across keyframes via multi-scale
aspect-preserving sliding-window patch cosine similarity, the coarse Top-8 candidates are
geometrically reranked with ORB + RANSAC homography (falling back cleanly to patch score when
keypoints are sparse), and Top-3 temporally separated hits (`APART = 6.0s`) are returned along
with their normalized peak region `bbox = (x1, y1, x2, y2)` in `[0, 1]`.

The model still decides: the matches (and paired high-res local crops for sub-frame hits) go to
it as hints alongside the full keyframes.
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, field
import base64
import hashlib
import math
import os
from pathlib import Path
import re
import threading

import cv2
import numpy as np

from modules.frames import object_search
from modules.media import cv_compat as cv_io

CJK = re.compile(r"[一-鿿]+")
LATIN = re.compile(r"[A-Za-z][A-Za-z0-9]+|\d{2,}")
AROUND = 2.0       # seconds of screen text either side of a frame
TOP = 3            # matches reported per screenshot
APART = 6.0        # seconds between two reported matches (neighbours of one moment look alike)
MIN_WORDS = 3      # fewer words on the screenshot: compare the pictures only
TEXT_WEIGHT = 0.75
GOOD_TEXT = 0.12   # below these the best match is no match at all
GOOD_PICTURE = 0.56
THUMB = (48, 27)

# Lightweight per-frame feature grid: 32x18 spatial cells x 6 channels (L, a, b, mag, gx, gy).
GRID_W = 32
GRID_H = 18
GRID_C = 6
GRID_VERSION = 1

# Multi-scale patch matching & geometric reranking constants.
PATCH_SCALES = (1.0, 0.82, 0.66, 0.52, 0.38, 0.28)
MIN_PATCH_W = 4
MIN_PATCH_H = 3
COARSE_TOP = 8
ORB_MAX_FEATURES = 800
ORB_RATIO = 0.78
ORB_MIN_MATCHES = 8
ORB_MIN_INLIERS = 8
ORB_QUERY_MAX_DIM = 640
ORB_FRAME_MAX_DIM = 960

# Deferred high-res local crop refinement defaults.
CROP_MIN_WIDTH = 480
CROP_MAX_DIM = 1280
CROP_PAD = 0.06
MAX_REFINEMENT_CROPS = 2
SUBFRAME_MAX_AREA = 0.85
# Small verified objects can cover just a few tenths of one percent.
# crop_region also enforces a minimum of eight source pixels on each axis.
SUBFRAME_MIN_AREA = 0.0004

BBox = tuple[float, float, float, float]


@dataclass(frozen=True)
class _GridEntry:
    grid: np.ndarray        # shape (GRID_H, GRID_W, GRID_C), float32
    aspect: float           # original frame width / height


_CACHE_LOCK = threading.Lock()
_GRID_CACHE_MAX = 2048
_GRID_CACHE: OrderedDict[tuple[str, int, int], _GridEntry] = OrderedDict()


def clear_cache() -> None:
    """Clear the in-memory per-frame feature grid cache."""
    with _CACHE_LOCK:
        _GRID_CACHE.clear()


def words(text: str) -> set[str]:
    """Chinese as character pairs (OCR splits and misreads whole words), Latin as lower-case words."""
    out = set()
    for run in CJK.findall(text):
        out.update(run[i:i + 2] for i in range(len(run) - 1)) if len(run) > 1 else out.add(run)
    out.update(w.lower() for w in LATIN.findall(text))
    return out


def thumb(path) -> np.ndarray | None:
    """Legacy greyscale thumbnail helper kept for compatibility."""
    image = cv_io.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return None
    small = cv2.resize(image, THUMB, interpolation=cv2.INTER_AREA).astype(np.float32)
    small -= small.mean()
    norm = float(np.linalg.norm(small))
    return small / norm if norm > 1e-6 else small


def picture_score(a: np.ndarray | None, b: np.ndarray | None) -> float:
    """Correlation of two thumbnails mapped to 0–1 (0.5: unrelated)."""
    if a is None or b is None:
        return 0.0
    return max(0.0, min(1.0, (float((a * b).sum()) + 1) / 2))


def compute_feature_grid(image_bgr: np.ndarray, width: int = GRID_W, height: int = GRID_H) -> np.ndarray:
    """Compute a normalized (height, width, 6) LAB + Sobel gradient feature grid."""
    if image_bgr.ndim == 2:
        image_bgr = cv2.cvtColor(image_bgr, cv2.COLOR_GRAY2BGR)
    small_bgr = cv2.resize(image_bgr, (width, height), interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(small_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    ch_l = lab[:, :, 0] / 255.0
    ch_a = (lab[:, :, 1] - 128.0) / 128.0
    ch_b = (lab[:, :, 2] - 128.0) / 128.0

    # Compute Sobel at 4x grid resolution so fine UI edges survive downsampling.
    hi_w, hi_h = max(width * 4, 16), max(height * 4, 12)
    gray_hi = cv2.cvtColor(
        cv2.resize(image_bgr, (hi_w, hi_h), interpolation=cv2.INTER_AREA),
        cv2.COLOR_BGR2GRAY,
    ).astype(np.float32) / 255.0
    gx_hi = cv2.Sobel(gray_hi, cv2.CV_32F, 1, 0, ksize=3)
    gy_hi = cv2.Sobel(gray_hi, cv2.CV_32F, 0, 1, ksize=3)
    mag_hi = np.hypot(gx_hi, gy_hi)

    ch_mag = cv2.resize(mag_hi, (width, height), interpolation=cv2.INTER_AREA) * 0.5
    ch_gx = cv2.resize(gx_hi, (width, height), interpolation=cv2.INTER_AREA) * 0.5
    ch_gy = cv2.resize(gy_hi, (width, height), interpolation=cv2.INTER_AREA) * 0.5

    return np.stack([ch_l, ch_a, ch_b, ch_mag, ch_gx, ch_gy], axis=-1).astype(np.float32)


def _disk_cache_file(cache_dir: Path, path_str: str, size: int, mtime_ns: int) -> Path:
    digest = hashlib.blake2b(f"v{GRID_VERSION}:{path_str}:{size}:{mtime_ns}".encode("utf-8"), digest_size=12).hexdigest()
    return cache_dir / f"grid_{digest}.npz"


def _load_frame_grid_entry(path: str | os.PathLike, cache_dir: Path | None = None) -> _GridEntry | None:
    p = Path(path)
    try:
        st = p.stat()
    except OSError:
        return None
    key = (str(p.resolve()), st.st_size, st.st_mtime_ns)
    with _CACHE_LOCK:
        cached = _GRID_CACHE.get(key)
        if cached is not None:
            _GRID_CACHE.move_to_end(key)
            return cached

    if cache_dir is not None:
        disk_path = _disk_cache_file(cache_dir, key[0], st.st_size, st.st_mtime_ns)
        if disk_path.is_file():
            try:
                with np.load(disk_path) as data:
                    grid = data["grid"].astype(np.float32)
                    aspect = float(data["aspect"])
                if grid.shape == (GRID_H, GRID_W, GRID_C) and aspect > 0:
                    entry = _GridEntry(grid=grid, aspect=aspect)
                    with _CACHE_LOCK:
                        _GRID_CACHE[key] = entry
                        if len(_GRID_CACHE) > _GRID_CACHE_MAX:
                            _GRID_CACHE.popitem(last=False)
                    return entry
            except Exception:
                pass

    image = cv_io.imread(str(p), cv2.IMREAD_COLOR)
    if image is None or image.size == 0:
        return None
    h, w = image.shape[:2]
    aspect = (w / h) if h > 0 else (GRID_W / GRID_H)
    grid = compute_feature_grid(image, GRID_W, GRID_H)
    entry = _GridEntry(grid=grid, aspect=aspect)

    with _CACHE_LOCK:
        _GRID_CACHE[key] = entry
        if len(_GRID_CACHE) > _GRID_CACHE_MAX:
            _GRID_CACHE.popitem(last=False)

    if cache_dir is not None:
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            disk_path = _disk_cache_file(cache_dir, key[0], st.st_size, st.st_mtime_ns)
            np.savez_compressed(disk_path, grid=grid.astype(np.float16), aspect=np.float32(aspect))
        except Exception:
            pass

    return entry


def frame_grid(path: str | os.PathLike, cache_dir: Path | None = None) -> np.ndarray | None:
    """Return the cached (18, 32, 6) LAB+Sobel feature grid for a keyframe path."""
    entry = _load_frame_grid_entry(path, cache_dir=cache_dir)
    return entry.grid if entry is not None else None


def _candidate_patch_sizes(query_aspect: float, frame_aspect: float) -> list[tuple[int, int]]:
    """Aspect-preserving (pw, ph) patch sizes in grid coordinates across PATCH_SCALES."""
    grid_ratio = (query_aspect / max(frame_aspect, 1e-4)) * (GRID_W / GRID_H)
    if grid_ratio >= (GRID_W / GRID_H):
        max_pw = float(GRID_W)
        max_ph = GRID_W / max(grid_ratio, 1e-4)
    else:
        max_ph = float(GRID_H)
        max_pw = GRID_H * grid_ratio

    sizes: list[tuple[int, int]] = []
    seen: set[tuple[int, int]] = set()
    for s in PATCH_SCALES:
        pw = max(MIN_PATCH_W, min(GRID_W, int(round(max_pw * s))))
        ph = max(MIN_PATCH_H, min(GRID_H, int(round(max_ph * s))))
        if (pw, ph) not in seen:
            seen.add((pw, ph))
            sizes.append((pw, ph))
    return sizes


def _prepare_query_patches(query_bgr: np.ndarray, sizes: list[tuple[int, int]]) -> list[tuple[int, int, np.ndarray]]:
    """Precompute zero-mean unit-norm query patches for each candidate (pw, ph)."""
    prepared: list[tuple[int, int, np.ndarray]] = []
    for pw, ph in sizes:
        q = compute_feature_grid(query_bgr, pw, ph)
        q = q - q.mean(axis=(0, 1), keepdims=True)
        norm = float(np.linalg.norm(q))
        if norm > 1e-6:
            prepared.append((pw, ph, (q / norm).astype(np.float32)))
    return prepared


def _match_patch_sliding(frame_g: np.ndarray, q_norm: np.ndarray, pw: int, ph: int) -> tuple[float, BBox]:
    """Best zero-mean cosine similarity and normalized bbox of (ph, pw) patch in (18, 32, 6) grid."""
    if pw == GRID_W and ph == GRID_H:
        f = frame_g - frame_g.mean(axis=(0, 1), keepdims=True)
        f_norm = float(np.linalg.norm(f))
        if f_norm <= 1e-6:
            return 0.0, (0.0, 0.0, 1.0, 1.0)
        cos = float((f * q_norm).sum()) / f_norm
        return cos, (0.0, 0.0, 1.0, 1.0)

    windows = np.lib.stride_tricks.sliding_window_view(frame_g, (ph, pw), axis=(0, 1))
    # windows shape: (GRID_H - ph + 1, GRID_W - pw + 1, GRID_C, ph, pw)
    dot = np.einsum("ijchw,hwc->ij", windows, q_norm)
    win_sum = windows.sum(axis=(3, 4))
    win_sq = np.einsum("ijchw,ijchw->ijc", windows, windows)
    n_cells = float(ph * pw)
    var = np.maximum(0.0, win_sq - (win_sum * win_sum) / n_cells).sum(axis=2)
    win_norm = np.sqrt(var)
    cos_map = np.where(win_norm > 1e-6, dot / np.maximum(win_norm, 1e-6), 0.0)

    idx = int(np.argmax(cos_map))
    oh, ow = cos_map.shape
    by, bx = divmod(idx, ow)
    best_cos = float(cos_map[by, bx])
    bbox: BBox = (bx / GRID_W, by / GRID_H, (bx + pw) / GRID_W, (by + ph) / GRID_H)
    return best_cos, bbox


def _multiscale_patch_match(
    frame_g: np.ndarray,
    query_patches: list[tuple[int, int, np.ndarray]],
) -> tuple[float, BBox]:
    """Return best (score in [0, 1], normalized bbox) across aspect-preserving scales."""
    best_score = 0.0
    best_bbox: BBox = (0.0, 0.0, 1.0, 1.0)
    total_cells = float(GRID_W * GRID_H)
    for pw, ph, q_norm in query_patches:
        raw_cos, bbox = _match_patch_sliding(frame_g, q_norm, pw, ph)
        area_ratio = (pw * ph) / total_cells
        # Mild correction for multiple-testing bias on smaller sliding windows.
        adj_cos = raw_cos - 0.12 * (1.0 - math.sqrt(area_ratio))
        score = max(0.0, min(1.0, adj_cos))
        if score > best_score:
            best_score = score
            best_bbox = bbox
    return best_score, best_bbox


def _resize_max_dim(gray: np.ndarray, max_dim: int) -> np.ndarray:
    h, w = gray.shape[:2]
    m = max(h, w)
    if m <= max_dim or m == 0:
        return gray
    scale = max_dim / float(m)
    return cv2.resize(gray, (max(1, int(round(w * scale))), max(1, int(round(h * scale)))), interpolation=cv2.INTER_AREA)


def _orb_ransac_rerank(
    query_kp: list,
    query_des: np.ndarray | None,
    query_shape: tuple[int, int],
    frame_path: str | os.PathLike,
    orb: cv2.ORB,
    matcher: cv2.BFMatcher,
) -> tuple[float, BBox, int] | None:
    """Geometrically verify a candidate frame via ORB + RANSAC homography.

    Returns (geo_score in [0, 1], normalized bbox, inlier_count) or None on fallback.
    """
    if query_des is None or len(query_kp) < ORB_MIN_MATCHES:
        return None
    frame_gray = cv_io.imread(str(frame_path), cv2.IMREAD_GRAYSCALE)
    if frame_gray is None or frame_gray.size == 0:
        return None
    frame_gray = _resize_max_dim(frame_gray, ORB_FRAME_MAX_DIM)
    fh, fw = frame_gray.shape[:2]
    if fh < 16 or fw < 16:
        return None
    try:
        frame_kp, frame_des = orb.detectAndCompute(frame_gray, None)
        if frame_des is None or len(frame_kp) < ORB_MIN_MATCHES:
            return None
        knn = matcher.knnMatch(query_des, frame_des, k=2)
    except cv2.error:
        return None

    good = [m for pair in knn if len(pair) == 2 for m, n in (pair,) if m.distance < ORB_RATIO * n.distance]
    if len(good) < ORB_MIN_MATCHES:
        return None

    src_pts = np.float32([query_kp[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
    dst_pts = np.float32([frame_kp[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
    try:
        H, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 5.0)
    except cv2.error:
        return None
    if H is None or mask is None or not np.all(np.isfinite(H)):
        return None

    inliers = int(mask.ravel().sum())
    if inliers < ORB_MIN_INLIERS:
        return None

    qh, qw = query_shape
    corners = np.float32([[0, 0], [qw, 0], [qw, qh], [0, qh]]).reshape(-1, 1, 2)
    try:
        proj = cv2.perspectiveTransform(corners, H).reshape(4, 2)
    except cv2.error:
        return None
    if not np.all(np.isfinite(proj)):
        return None

    # Validate convex quad and reasonable geometry.
    if not cv2.isContourConvex(proj.astype(np.float32)):
        return None
    poly_area = float(cv2.contourArea(proj.astype(np.float32)))
    frame_area = float(fw * fh)
    if poly_area < frame_area * 0.015 or poly_area > frame_area * 1.25:
        return None

    xs = proj[:, 0] / float(fw)
    ys = proj[:, 1] / float(fh)
    x1 = max(0.0, min(1.0, float(xs.min())))
    y1 = max(0.0, min(1.0, float(ys.min())))
    x2 = max(0.0, min(1.0, float(xs.max())))
    y2 = max(0.0, min(1.0, float(ys.max())))
    bw, bh = x2 - x1, y2 - y1
    if bw < 0.05 or bh < 0.05:
        return None

    # Aspect ratio sanity check against query.
    proj_aspect = (bw * fw) / max(bh * fh, 1e-4)
    q_aspect = qw / max(float(qh), 1e-4)
    ratio_err = proj_aspect / max(q_aspect, 1e-4)
    if ratio_err < 0.45 or ratio_err > 2.2:
        return None

    inlier_ratio = inliers / float(len(good))
    inlier_strength = min(1.0, inliers / 32.0)
    geo_score = max(0.0, min(1.0, 0.65 * inlier_strength + 0.35 * inlier_ratio))
    return geo_score, (x1, y1, x2, y2), inliers


def is_subframe_bbox(bbox: BBox | None) -> bool:
    """True when `bbox` is a valid normalized region meaningfully smaller than the full frame."""
    if bbox is None or len(bbox) != 4:
        return False
    x1, y1, x2, y2 = bbox
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in bbox):
        return False
    if x1 < 0.0 or y1 < 0.0 or x2 > 1.0 or y2 > 1.0 or x2 <= x1 or y2 <= y1:
        return False
    area = (x2 - x1) * (y2 - y1)
    return SUBFRAME_MIN_AREA <= area < SUBFRAME_MAX_AREA


def crop_region(
    frame_path: str | os.PathLike,
    bbox: BBox,
    *,
    min_width: int = CROP_MIN_WIDTH,
    pad: float = CROP_PAD,
    max_dim: int = CROP_MAX_DIM,
) -> np.ndarray | None:
    """Crop the localized bbox from a high-res keyframe, padding and upscaling to >= min_width."""
    if not is_subframe_bbox(bbox):
        return None
    image = cv_io.imread(str(frame_path), cv2.IMREAD_COLOR)
    if image is None or image.size == 0:
        return None
    h, w = image.shape[:2]
    x1, y1, x2, y2 = bbox
    bw, bh = x2 - x1, y2 - y1
    px1 = max(0, int(math.floor((x1 - bw * pad) * w)))
    py1 = max(0, int(math.floor((y1 - bh * pad) * h)))
    px2 = min(w, int(math.ceil((x2 + bw * pad) * w)))
    py2 = min(h, int(math.ceil((y2 + bh * pad) * h)))
    if px2 - px1 < 8 or py2 - py1 < 8:
        return None
    crop = image[py1:py2, px1:px2]
    ch, cw = crop.shape[:2]
    if cw < min_width:
        scale = min_width / float(cw)
        new_w = min_width
        new_h = max(1, int(round(ch * scale)))
        if max(new_w, new_h) > max_dim:
            clamp = max_dim / float(max(new_w, new_h))
            new_w = max(1, int(round(new_w * clamp)))
            new_h = max(1, int(round(new_h * clamp)))
        crop = cv2.resize(crop, (new_w, new_h), interpolation=cv2.INTER_CUBIC)
    elif max(cw, ch) > max_dim:
        clamp = max_dim / float(max(cw, ch))
        crop = cv2.resize(crop, (max(1, int(round(cw * clamp))), max(1, int(round(ch * clamp)))), interpolation=cv2.INTER_AREA)
    return crop


def encode_crop_jpeg(
    frame_path: str | os.PathLike,
    bbox: BBox,
    *,
    min_width: int = CROP_MIN_WIDTH,
    pad: float = CROP_PAD,
    quality: int = 85,
) -> str | None:
    """Crop and encode the localized region as base64 JPEG for paired VLM inspection."""
    crop = crop_region(frame_path, bbox, min_width=min_width, pad=pad)
    if crop is None:
        return None
    ok, buf = cv2.imencode(".jpg", crop, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not ok:
        return None
    return base64.b64encode(buf.tobytes()).decode("ascii")


def build_refinement_crops(
    matches: list["Match"],
    frame_path,
    *,
    max_crops: int = MAX_REFINEMENT_CROPS,
    min_width: int = CROP_MIN_WIDTH,
) -> list[tuple["Match", str]]:
    """Build bounded high-res local crops for Top hits with valid non-full-frame bboxes.

    These crops are meant to be sent ALONGSIDE the original full keyframes, never replacing them.
    """
    if not matches or frame_path is None or max_crops <= 0:
        return []
    out: list[tuple[Match, str]] = []
    seen_slots: set[int] = set()
    for m in matches:
        if len(out) >= max_crops:
            break
        if m.slot.index in seen_slots or not is_subframe_bbox(m.bbox):
            continue
        p = frame_path(m.slot.index)
        if not Path(p).is_file():
            continue
        encoded = encode_crop_jpeg(p, m.bbox, min_width=min_width)
        if encoded:
            seen_slots.add(m.slot.index)
            out.append((m, encoded))
    return out


@dataclass
class Match:
    slot: object
    score: float
    text: float
    picture: float
    shared: list[str] = field(default_factory=list)
    bbox: BBox | None = None


def frame_texts(slots: list, captions: list) -> list[str]:
    """The screen text read within AROUND seconds of each frame."""
    return [" ".join(c.text for c in captions if c.start - AROUND <= s.time <= c.end + AROUND) for s in slots]


def rank(
    shot_text: str,
    shot_path,
    slots: list,
    frame_path,
    captions: list,
    *,
    cache_dir: str | os.PathLike | None = None,
    review_hints: list[tuple[float, float]] | None = None,
    temporal: bool = False,
) -> list[Match]:
    """Frames best first, at most TOP and APART seconds from each other; [] when nothing is close."""
    if not slots:
        return []
    mine = words(shot_text)
    theirs = [words(t) for t in frame_texts(slots, captions)]
    use_text = len(mine) >= MIN_WORDS and any(theirs)
    weight = {}
    if use_text:
        n = len(slots)
        for w in mine:
            df = sum(1 for t in theirs if w in t)
            weight[w] = math.log((n + 1) / (df + 1)) + 0.1  # a word on every frame barely counts
    mine_total = math.sqrt(sum(weight.values())) if weight else 0.0

    cache_path = Path(cache_dir) if cache_dir is not None else None
    shot_bgr = cv_io.imread(str(shot_path), cv2.IMREAD_COLOR) if shot_path else None
    # Tiny crops often have no ORB keypoints and fall below the 32x18 grid's
    # search scales. Verify them on original pixels before trusting the grid.
    small_crop = not use_text and shot_bgr is not None and max(shot_bgr.shape[:2]) <= 224
    if small_crop:
        hits = object_search.small_attachment(shot_bgr, slots, frame_path, cache_path, hints=review_hints)
        if hits:
            if temporal:
                return [Match(slots[h.position], h.score, 0., h.score, bbox=h.box) for h in hits]
            picked = []
            for hit in hits:
                slot = slots[hit.position]
                if all(abs(slot.time - m.slot.time) >= APART for m in picked):
                    picked.append(Match(slot, hit.score, 0., hit.score, bbox=hit.box))
                    if len(picked) == TOP:
                        break
            return picked
        # Below the diameter of a single ORB patch there is no geometric
        # verification to distinguish a tiny object from an oversized grid hit.
        if min(shot_bgr.shape[:2]) < 32:
            return []
    query_aspect = (shot_bgr.shape[1] / shot_bgr.shape[0]) if (shot_bgr is not None and shot_bgr.shape[0] > 0) else (GRID_W / GRID_H)

    # Cache prepared query patches per rounded frame aspect ratio (usually just 1 aspect ratio per video).
    patches_by_aspect: dict[float, list[tuple[int, int, np.ndarray]]] = {}

    def patches_for(frame_aspect: float) -> list[tuple[int, int, np.ndarray]]:
        key = round(frame_aspect, 2)
        if key not in patches_by_aspect:
            sizes = _candidate_patch_sizes(query_aspect, frame_aspect)
            patches_by_aspect[key] = _prepare_query_patches(shot_bgr, sizes) if shot_bgr is not None else []
        return patches_by_aspect[key]

    # Stage 1: Coarse scoring across all keyframes using cached 32x18x6 feature grids.
    coarse: list[Match] = []
    for slot, their in zip(slots, theirs):
        text = 0.0
        shared: list[str] = []
        if use_text and their:
            shared = sorted(mine & their, key=lambda w: -weight[w])
            text = sum(weight[w] for w in shared) / (mine_total * math.sqrt(sum(weight.get(w, 0.1) for w in their)) or 1)
            text = min(1.0, text * 2)  # two different screens of one app rarely share more than half

        picture = 0.0
        bbox: BBox | None = None
        if shot_bgr is not None:
            entry = _load_frame_grid_entry(frame_path(slot.index), cache_dir=cache_path)
            if entry is not None:
                q_patches = patches_for(entry.aspect)
                if q_patches:
                    picture, bbox = _multiscale_patch_match(entry.grid, q_patches)

        score = TEXT_WEIGHT * text + (1 - TEXT_WEIGHT) * picture if use_text else picture
        coarse.append(Match(slot, score, text, picture, shared[:6], bbox))

    # Stage 2: ORB + RANSAC geometric reranking on coarse Top-8 visual candidates.
    if shot_bgr is not None and coarse:
        top_visual = sorted(range(len(coarse)), key=lambda idx: -coarse[idx].picture)[:COARSE_TOP]
        shot_gray = _resize_max_dim(cv2.cvtColor(shot_bgr, cv2.COLOR_BGR2GRAY), ORB_QUERY_MAX_DIM)
        try:
            orb = cv2.ORB_create(nfeatures=ORB_MAX_FEATURES)
            query_kp, query_des = orb.detectAndCompute(shot_gray, None)
            matcher = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)
        except cv2.error:
            orb, query_kp, query_des, matcher = None, [], None, None

        if orb is not None and query_des is not None and len(query_kp) >= ORB_MIN_MATCHES:
            for idx in top_visual:
                m = coarse[idx]
                geo = _orb_ransac_rerank(
                    query_kp,
                    query_des,
                    shot_gray.shape[:2],
                    frame_path(m.slot.index),
                    orb,
                    matcher,
                )
                if geo is not None:
                    geo_score, geo_bbox, _inliers = geo
                    # Blend coarse patch similarity with geometric verification, allowing strong
                    # RANSAC inliers to refine both confidence and bounding box.
                    m.picture = max(m.picture, 0.45 * m.picture + 0.55 * geo_score)
                    m.bbox = geo_bbox
                    m.score = TEXT_WEIGHT * m.text + (1 - TEXT_WEIGHT) * m.picture if use_text else m.picture

    coarse.sort(key=lambda m: -m.score)
    best = coarse[0]
    # A weak coarse grid match alone is especially unreliable for tiny crops.
    if (best.text if use_text else 0.0) < GOOD_TEXT and best.picture < (.65 if small_crop else GOOD_PICTURE):
        return []
    if temporal:
        # A top-k by similarity would discard later/earlier sightings of a
        # repeated object before a temporal investigation can compare them.
        return [m for m in coarse if m.picture >= (.65 if small_crop else GOOD_PICTURE)]
    picked: list[Match] = []
    for m in coarse:
        if m.score < best.score * 0.6 or len(picked) == TOP:
            break
        if all(abs(m.slot.time - p.slot.time) >= APART for p in picked):
            picked.append(m)
    return picked


def read_text(path) -> str:
    """The screenshot's text, or "" where there is no OCR here."""
    from modules.screentext import ocr

    if not ocr.available() or not Path(path).is_file():
        return ""
    try:
        return " ".join(line.text for line in ocr.recognize(str(path)) if line.confidence >= 0.5)
    except Exception:
        return ""
