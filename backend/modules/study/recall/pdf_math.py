"""Recover only simple math with explicit geometry. Keep other glyphs for review."""
from __future__ import annotations

import re

from .pdf_layout import Line

Rule = tuple[float, float, float]
_INDEX = re.compile(r"[+-]?(?:[0-9]{1,3}|[A-Za-z])")
_TERM = r"(?:[0-9]+(?:\.[0-9]+)?|[A-Za-z])"
_EXPRESSION = re.compile(rf"[+-]?{_TERM}(?:\s*[-+*/]\s*{_TERM})*")


def restore_indices(spans: list[dict]) -> bool:
    """A short raised/lowered run next to an isolated variable in an equation."""
    detected = False
    for i in range(1, len(spans)):
        base, script = spans[i - 1], spans[i]
        size = base.get("size", 0)
        index = script.get("text", "")
        if (not size or not .45 <= script.get("size", 0) / size <= .82 or not _INDEX.fullmatch(index)
                or not base.get("origin") or not script.get("origin") or not base.get("bbox")):
            continue
        dx = script["origin"][0] - base["bbox"][2]
        dy = script["origin"][1] - base["origin"][1]
        if not (-.1 * size <= dx <= .25 * size and .2 * size <= abs(dy) <= .7 * size):
            continue
        detected = True
        text = base.get("text", "")
        tail = spans[i + 1].get("text", "") if i + 1 < len(spans) else ""
        # Do not turn a footnote, unit, or existing TeX into an exponent.
        if (not re.search(r"(?<![A-Za-z0-9_])[A-Za-z]$", text)
                or not (re.search(r"[=+*/−-]\s*[A-Za-z]$", text) or re.match(r"\s*[=+*/−-]", tail))
                or "$" in text or "\\" in text):
            continue
        symbol = "^" if dy < 0 else "_"
        base["text"] = text[:-1] + r"\(" + text[-1]
        script["text"] = symbol + "{" + index + r"}\)"
    return detected


def fraction_bar(rule: Rule, raw_lines: list[dict]) -> bool:
    """Any stroke with stacked text is unsafe to interpret as an empty answer."""
    x0, x1, y = rule
    above = below = False
    for line in raw_lines:
        box = line.get("bbox")
        if not box:
            continue
        if box[0] < x0 - 3 or box[2] > x1 + 3:
            # A shifted numerator still makes a poor blank, even if its stack
            # cannot be restored. Broad, unrelated lines should not veto a gap.
            overlap = min(x1, box[2]) - max(x0, box[0])
            if box[2] - box[0] > 1.25 * (x1 - x0) or overlap < .35 * (x1 - x0):
                continue
        center = (box[1] + box[3]) / 2
        height = box[3] - box[1]
        above |= .25 * height < y - center < 1.5 * height
        below |= .25 * height < center - y < 1.5 * height
        if above and below:
            return True
    return False


def restore_fraction(lines: list[Line], rule: Rule) -> None:
    """Require an equation immediately to the left and exactly two centred operands."""
    x0, x1, y = rule
    anchors = [line for line in lines if re.search(r"(?<![A-Za-z])[A-Za-z](?:\([A-Za-z]\))?\s*=$", line.text)
               and 0 <= x0 - line.box[2] <= 2 * line.size
               and .05 * line.size <= line.baseline - y <= .5 * line.size]
    if len(anchors) != 1:
        return
    anchor = anchors[0]
    parts = [line for line in lines if x0 < line.box[2] and line.box[0] < x1
             and abs((line.box[1] + line.box[3]) / 2 - y) < 1.5 * anchor.size]
    if len(parts) != 2 or any(
        not .55 * anchor.size <= line.size <= anchor.size or not _EXPRESSION.fullmatch(line.text)
        or abs(line.box[0] + line.box[2] - x0 - x1) > .45 * line.size
        or line.box[0] < x0 - 1 or line.box[2] > x1 + 1 for line in parts
    ):
        return
    top, bottom = sorted(parts, key=lambda line: line.baseline)
    if (abs(top.size - bottom.size) > 1 or not .12 * top.size <= y - top.baseline <= top.size
            or not .75 * bottom.size <= bottom.baseline - y <= 1.65 * bottom.size
            or max(line.box[2] - line.box[0] for line in parts) < .45 * (x1 - x0)):
        return
    anchor.text += r" \(\frac{" + top.text + "}{" + bottom.text + r"}\)"
    anchor.box = (anchor.box[0], min(anchor.box[1], top.box[1]), x1, max(anchor.box[3], bottom.box[3]))
    lines.remove(top)
    lines.remove(bottom)
