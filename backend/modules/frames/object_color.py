"""Optional colour proposals for small objects whose pose changes between shots."""
from __future__ import annotations

from dataclasses import dataclass
import math

import cv2
import numpy as np


def _mask(hsv, hue):
    # Hue wraps at 180 in OpenCV. Discard greys and deep shadows.
    h, s, v = cv2.split(hsv)
    delta = cv2.absdiff(h, int(hue))
    return ((s > 90) & (v > 45) & ((delta < 11) | (delta >= 170))).astype(np.uint8)


def _profile(hsv, mask):
    """Spatial occupancy plus the saturation and brightness of the coloured pixels."""
    shape = cv2.resize(mask.astype(np.float32), (5, 5), interpolation=cv2.INTER_AREA)
    sat = cv2.calcHist([hsv], [1, 2], mask, [5, 4], [0, 256, 0, 256])
    return shape, cv2.normalize(sat, None, norm_type=cv2.NORM_L1)


@dataclass(frozen=True)
class Cue:
    hue: int
    shape: np.ndarray
    histogram: np.ndarray

    @classmethod
    def from_crop(cls, query):
        hsv = cv2.cvtColor(query, cv2.COLOR_BGR2HSV)
        h, s, v = cv2.split(hsv)
        vivid = h[(s > 130) & (v > 50)]
        if vivid.size < .14 * h.size:
            return None
        hist = np.bincount(vivid, minlength=180)
        hue = int(np.argmax(sum(np.roll(hist, i) for i in range(-6, 7))))
        mask = _mask(hsv, hue)
        if mask.mean() < .25:
            return None
        return cls(hue, *_profile(hsv, mask))

    def proposal(self, image, width, height):
        """Find a compact component with a similar scale, aspect ratio and colour layout."""
        hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
        mask = _mask(hsv, self.hue)
        joined = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
        components = cv2.connectedComponentsWithStats(joined)[2][1:]
        best, bounds = 0., None
        for x, y, w, h, count in components:
            if min(w, h) < 4 or count < 15 or count < .2 * w * h:
                continue
            size_change = (w * h) / (width * height)
            ratio_change = (w * height) / (h * width)
            if not (.24 <= size_change <= 4 and .43 <= ratio_change <= 2.3):
                continue
            score = self.compare(hsv[y:y+h, x:x+w], mask[y:y+h, x:x+w])
            score -= .05 * abs(math.log(ratio_change)) + .035 * abs(math.log(size_change))
            if score > best:
                best, bounds = score, (int(x), int(y), int(x + w), int(y + h))
        return best, bounds

    def compare(self, hsv, mask=None):
        if mask is None:
            mask = _mask(hsv, self.hue)
        if mask.mean() < .18 or np.mean((hsv[:, :, 1] > 130) & (mask != 0)) < .12:
            return 0.
        shape, histogram = _profile(hsv, mask)
        spatial = float(np.mean(np.abs(shape - self.shape)))
        distance = cv2.compareHist(histogram, self.histogram, cv2.HISTCMP_BHATTACHARYYA)
        return 1 - .45 * spatial - .55 * distance
