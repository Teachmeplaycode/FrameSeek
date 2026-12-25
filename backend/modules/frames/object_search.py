"""Coarse-to-fine visual search in existing keyframes, with no model or network.

An appearance match is a cue to look at a frame, never proof of the identity,
arrival or disappearance of a physical object. Coordinates are fractions of
the whole frame even for a portrait clip.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path

import cv2
import numpy as np

from modules.media import cv_compat
from . import object_index as index
from .object_color import Cue

Box = tuple[float, float, float, float]
REFINE_LIMIT = 12
MIN_DETAIL = 5.0
MIN_COARSE = .49
MIN_MATCH = .71


@dataclass(frozen=True)
class Hit:
    position: int
    score: float
    box: Box
    by_color: bool = False


def crop(frame: np.ndarray, box: Box) -> np.ndarray:
    h, w = frame.shape[:2]
    x, y, right, bottom = (round(a * d) for a, d in zip(box, (w, h, w, h)))
    return frame[y:bottom, x:right]


def useful(image) -> bool:
    if image is None or min(image.shape[:2]) < 10:
        return False
    # A blank wall or letterbox bar can correlate with almost every frame.
    return cv2.meanStdDev(image)[1].max() >= MIN_DETAIL


def _templates(query, width, height, scales, max_width, max_height):
    templates = []
    seen = set()
    for scale in scales:
        w, h = round(width * scale), round(height * scale)
        if (w, h) in seen or min(w, h) < 5 or w > max_width or h > max_height:
            continue
        seen.add((w, h))
        tile = cv2.resize(query, (w, h), interpolation=cv2.INTER_AREA)
        grey = cv2.cvtColor(tile, cv2.COLOR_BGR2GRAY)
        if cv2.meanStdDev(grey)[1][0, 0] >= 2:
            templates.append((grey, tile))
    return templates


def _appearance(patch, template, correlation):
    difference = cv2.absdiff(patch, template)
    error = sum(cv2.mean(difference)[:3]) / 3
    return .62 * min(1., correlation) + .38 * math.exp(-error / 34)


def _peak(image, templates, *, use_core=False):
    """Check both the selection and its core. A move can change the entire rim."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    best, bounds = 0., None
    for template, color in templates:
        h, w = template.shape
        if w > gray.shape[1] or h > gray.shape[0]:
            continue
        response = cv2.matchTemplate(gray, template, cv2.TM_CCOEFF_NORMED)
        _, corr, _, (x, y) = cv2.minMaxLoc(response)
        if corr >= .30:
            value = _appearance(image[y:y + h, x:x + w], color, corr)
            if value > best:
                best, bounds = value, (x, y, x + w, y + h)
        if not use_core or min(w, h) < 10 or best >= .9:
            continue
        mx, my = w // 5, h // 5
        core = np.s_[my:-my, mx:-mx]
        if cv2.meanStdDev(template[core])[1][0, 0] < 12:
            continue
        # Trim both arrays so that locations still denote full box origins.
        inner = cv2.matchTemplate(gray[core], template[core], cv2.TM_CCOEFF_NORMED)
        _, corr, _, (x, y) = cv2.minMaxLoc(inner)
        outer = float(response[y, x])
        if corr < .62 or outer < .30:
            continue
        patch = image[y:y + h, x:x + w]
        value = .8 * _appearance(patch[core], color[core], corr) + .2 * _appearance(patch, color, outer)
        if value > best:
            best, bounds = value, (x, y, x + w, y + h)
    return best, bounds


def _center_agrees(query, patch):
    """A stable background can dominate NCC while the object in the centre is gone."""
    h, w = query.shape[:2]
    if min(h, w) < 48:
        return True
    region = np.s_[h // 3:h - h // 3, w // 3:w - w // 3]
    candidate = cv2.resize(patch, (w, h), interpolation=cv2.INTER_AREA)
    difference = cv2.absdiff(candidate, query)
    central = float(difference[region].mean())
    return central <= max(16., 2 * float(difference.mean()))


def _shortlist(hits: list[Hit], slots, *, from_video=False) -> list[Hit]:
    """Reserve some verification work for the edges of runs, not just adjacent duplicates."""
    by_score = sorted(hits, key=lambda hit: -hit.score)
    if len(by_score) <= REFINE_LIMIT:
        return by_score
    strong = [h for h in hits if h.score >= max(.59, by_score[0].score - .14)]
    chosen = by_score[:REFINE_LIMIT // 2]
    if strong:
        for hit in (strong[0], strong[-1]):
            if hit not in chosen:
                chosen.append(hit)
    while len(chosen) < REFINE_LIMIT:
        remaining = [h for h in by_score if h not in chosen]
        def priority(h):
            time = slots[h.position].time
            distance = min(abs(time - slots[x.position].time) for x in chosen)
            shift = min(math.dist(h.box[:2], x.box[:2]) for x in chosen) if from_video else 0.
            return h.score + .12 * min(1., distance / 6) + .18 * min(1., shift / .2)
        chosen.append(max(remaining, key=priority))
    return chosen


def _refine(frame, query, hit: Hit, cue, threshold, *, use_core=False):
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = hit.box
    bw, bh = (x2 - x1) * w, (y2 - y1) * h
    # Only inspect this neighbourhood of a shortlisted frame at sample resolution.
    mx = max(8, round(.35 * bw))
    my = max(8, round(.35 * bh))
    left, top = max(0, int(x1 * w) - mx), max(0, int(y1 * h) - my)
    area = frame[top:math.ceil(y2 * h) + my, left:math.ceil(x2 * w) + mx]
    templates = _templates(query, bw, bh, (.78, .88, .95, 1., 1.06, 1.15, 1.28), w, h)
    if not use_core and min(query.shape[:2]) >= 96 and min(bw, bh) < 72:
        # A single rounded index pixel shifts the restored crop by several
        # source pixels. Refine around the original aspect ratio as well.
        qh, qw = query.shape[:2]
        scale = min(bw / qw, bh / qh)
        templates += _templates(query, qw, qh, (scale + delta / qw for delta in (-2, -1, 0, 1, 2)), w, h)
    score, bounds = _peak(area, templates, use_core=use_core)
    if hit.by_color:
        patch = crop(frame, hit.box)
        layout = cue.compare(cv2.cvtColor(patch, cv2.COLOR_BGR2HSV))
        if layout >= .67 and layout > score:
            return Hit(hit.position, layout, hit.box, True)
    if not bounds or score < threshold:
        return None
    x, y, right, bottom = bounds
    if not _center_agrees(query, area[y:bottom, x:right]):
        return None
    box = ((left + x) / w, (top + y) / h, (left + right) / w, (top + bottom) / h)
    return Hit(hit.position, score, box)


def search(query, source_size, sheet, slots, frame_path, positions, *, from_video=False, hints=None):
    """Return verified candidate regions and the actual number of refined frames."""
    if not useful(query):
        return [], 0
    width, height = source_size
    scales = (.76, 1., 1.30) if from_video else (.60, .88, 1., 1.36, 1.85)
    if not from_video and min(query.shape[:2]) >= 96:
        # An enlarged screen crop may occupy only a few dozen pixels in video.
        scales += (.18, .25, .34, .46)
    w, h = query.shape[1] / width * index.WIDTH, query.shape[0] / height * index.HEIGHT
    templates = _templates(query, w, h, scales, index.WIDTH, index.HEIGHT)
    cue = Cue.from_crop(query)
    # A hand-drawn box on the video has a known scale. For an unrelated
    # attachment or very small crop the central patch is too ambiguous alone.
    use_core = from_video and min(w, h) >= 10
    # Tiny monochrome patches often match unrelated edges with a high correlation.
    threshold = .80 if min(query.shape[:2]) < 48 and not cue else MIN_MATCH
    hits = []
    for i in positions:
        tile = sheet.tile(i)
        score, rect = _peak(tile, templates, use_core=use_core)
        color_score, component = cue.proposal(tile, w, h) if cue else (0., None)
        by_color = color_score > max(.53, score)
        if by_color:
            score, rect = color_score, component
        if rect and score >= MIN_COARSE:
            box = tuple(a / b for a, b in zip(rect, (index.WIDTH, index.HEIGHT) * 2))
            hits.append(Hit(i, score, box, by_color))
    shortlist = _shortlist(hits, slots, from_video=from_video)
    results = []
    for hit in shortlist:
        frame = cv_compat.imread(frame_path(slots[hit.position].index))
        if frame is not None:
            verified = _refine(frame, query, hit, cue, .56 if hints is not None else threshold, use_core=use_core)
            if verified:
                if verified.score >= threshold or verified.by_color:
                    results.append(verified)
                elif hints is not None:
                    # A weak lead may guide more sampling, never a reported hit.
                    hints.append((verified.score, slots[hit.position].time))
    return sorted(results, key=lambda h: -h.score), len(shortlist)


def small_attachment(query, slots, frame_path, cache_dir: Path | None, *, hints=None):
    """Look for a small attached crop without requiring an OCR or ORB feature."""
    if not useful(query) or not slots or len(slots) > index.MAX_FRAMES:
        return []
    try:
        first = cv_compat.imread(frame_path(slots[0].index))
        if first is None:
            return []
        signature = index.fingerprint(slots, frame_path)
        sheet = index.read_cached(cache_dir, signature, len(slots)) if cache_dir else None
        if sheet is None:
            sheet = index.build(signature, slots, frame_path)
            if cache_dir:
                try:
                    cache_dir.mkdir(parents=True, exist_ok=True)
                except OSError:
                    pass
                else:
                    index.cache(cache_dir, sheet)
        return search(query, first.shape[1::-1], sheet, slots, frame_path, range(len(slots)), hints=hints)[0]
    except (OSError, ValueError, cv2.error):
        # Keep the existing general-purpose locator available for partial sessions.
        return []
