"""Shared, conservative reading order for native PDF lines and OCR rectangles."""
from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .pdf_text import PdfExtraction

Box = tuple[float, float, float, float]
_NUMBER = re.compile(r"^\s*(\d{1,4})[.．、)）]\s*(?=\D)")
_SECTION = re.compile(
    r"^(?:[一二三四五六七八九十]+[、.．]\s*\S*题|第[一二三四五六七八九十\d]+部分|(?:part|section)\s+\w+\b)", re.I,
)


@dataclass(eq=False)
class Line:
    text: str
    box: Box
    baseline: float
    size: float


def _cuts(lines: list[Line], width: float) -> list[float]:
    # A question column starts at a recurring left edge. Probe the whitespace
    # just before that edge, not the physical midpoint of a long question.
    starts = defaultdict(list)
    for row in lines:
        x = row.box[0]
        if .27 * width <= x <= .78 * width:
            starts[round(x * 50 / width)].append(x)
    edges = sorted(starts.values(), key=len, reverse=True)[:10]
    return [width / 2, *(min(xs) - width * .016 for xs in edges if len(xs) >= 2)]


def _same_level(a: Line, b: Line) -> bool:
    return abs(b.box[1] - a.box[1]) < .6 * min(a.box[3] - a.box[1], b.box[3] - b.box[1])


def _heading(lines: list[Line], i: int, width: float) -> bool:
    row = lines[i]
    # A short centred heading can sit entirely on one side of an off-centre cut.
    x0, _, x1, _ = row.box
    centered = x0 > width * .2 and abs(x0 + x1 - width) < width * .12
    return bool((centered or _SECTION.match(row.text))
                and (i == 0 or not _same_level(lines[i - 1], row))
                and (i + 1 == len(lines) or not _same_level(row, lines[i + 1])))


def _prose(line: Line) -> bool:
    return (line.size > 0 and len(line.text) >= 12 and sum(c.isalpha() for c in line.text) >= 6
            and not re.match(r"^[A-H][.．、)）]", line.text, re.I))


def _paired_questions(left: list[Line], right: list[Line]) -> list[Line] | None:
    """Keep the body of each question with its anchor in a row-numbered spread."""
    def blocks(side):
        starts = [i for i, line in enumerate(side) if _NUMBER.match(line.text)]
        return [side[i:j] for i, j in zip(starts, starts[1:] + [len(side)])]

    a, b = blocks(left), blocks(right)
    if not a or len(a) != len(b) or any(not _same_level(x[0], y[0]) for x, y in zip(a, b)):
        return None
    pairs = [group for pair in zip(a, b) for group in pair]
    numbers = [int(_NUMBER.match(group[0].text)[1]) for group in pairs]
    if numbers != sorted(set(numbers)) or not any(len(group) > 1 for group in pairs):
        return None  # Plain rows of numbered choices are already in order.
    leading = left[:left.index(a[0][0])] + right[:right.index(b[0][0])]
    return [*leading, *(row for group in pairs for row in group)]


def _column_band(band: list[Line], cut: float, width: float) -> tuple[list[Line] | None, bool]:
    left = [row for row in band if row.box[2] <= cut]
    right = [row for row in band if row.box[0] >= cut]
    if min(len(left), len(right)) < 2 or len(left) + len(right) != len(band):
        return None, False
    gap = min(r.box[0] for r in right) - max(l.box[2] for l in left)
    if gap < width * .03 or min(left[-1].box[3], right[-1].box[3]) <= max(left[0].box[1], right[0].box[1]):
        return None, False
    if any(_same_level(a, b) for side in (left, right) for a, b in zip(side, side[1:])):
        return None, False  # More than two columns, a table or a split line.
    nums = [[int(m[1]) for line in side if (m := _NUMBER.match(line.text))] for side in (left, right)]
    if all(nums):
        # A row-major sequence (1 2, 3 4) must not become 1 3 2 4.
        numbers = nums[0] + nums[1]
        if numbers != sorted(set(numbers)):
            return _paired_questions(left, right), len(numbers) != len(set(numbers))
    elif not all(sum(map(_prose, side)) >= 3 for side in (left, right)):
        return None, False  # Short labels, horizontal options, numeric data.
    return left + right, False


def _bands(lines: list[Line], cut: float, headings: set[int]) -> Iterator[tuple[int, list[Line]]]:
    start = 0
    for i, line in enumerate(lines):
        spanning = i in headings or line.box[0] < cut < line.box[2]
        gap = i > start and line.box[1] - lines[i - 1].box[3] > max(20, 2 * line.size)
        # A right-hand OCR box may start slightly higher than its left peer.
        peer = lines[i + 1] if i + 1 < len(lines) else None
        paired = peer and _same_level(line, peer) and (
            line.box[2] <= cut <= peer.box[0] or peer.box[2] <= cut <= line.box[0])
        if spanning or (gap and not paired):
            if i - start >= 4:
                yield start, lines[start:i]
            start = i + int(spanning)
    if len(lines) - start >= 4:
        yield start, lines[start:]


def reading_order(lines: list[Line], width: float, report: PdfExtraction, *, geometric: bool) -> list[Line]:
    ordered = sorted(lines, key=lambda row: (row.box[1], row.box[0]))
    result = (ordered if geometric else lines).copy()
    if len(lines) < 4 or width <= 0:
        return result
    headings = {i for i in range(len(ordered)) if _heading(ordered, i, width)}
    candidates = []
    repeated = False
    for cut in _cuts(ordered, width):
        for start, band in _bands(ordered, cut, headings):
            columns, duplicate = _column_band(band, cut, width)
            repeated |= duplicate
            if columns:
                candidates.append((start, columns))

    if repeated:
        report.warn("ambiguous_layout", "两栏题号重复，已保留原有顺序，请核对。")
    if not candidates:
        return result
    if not report.column_pages or report.column_pages[-1] != report.pages:
        report.column_pages.append(report.pages)
    # Prefer the longest supported band. Only rearrange its slots (including
    # section headings painted last), preserving unrelated native block order.
    slots: dict[int, Line] = {}
    for start, columns in sorted(candidates, key=lambda item: -len(item[1])):
        indices = range(start, start + len(columns))
        if not slots.keys().isdisjoint(indices):
            continue
        slots.update(zip(indices, columns, strict=True))
        if start - 1 in headings:
            slots[start - 1] = ordered[start - 1]
    positions = {line: index for index, line in enumerate(result)}
    destinations = sorted(positions[ordered[i]] for i in slots)
    for dest, i in zip(destinations, sorted(slots), strict=True):
        result[dest] = slots[i]
    return result
