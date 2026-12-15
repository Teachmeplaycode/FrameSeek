"""Where on a step card's picture the step's control is: 「点『数据』选项卡里的『数据验证』」 gets a box
around 数据验证, found with the on-device OCR (modules/screentext/ocr.py), no model call.

The step prompt (modules/tutorials/steps.py) puts control names in 「」, 『』 or “”. The last one is usually what
the viewer has to click, so names are tried from the last back, each first on the step's own sharper
picture (steps/NN.jpg) and then on its nearest keyframe; the first one found is the mark. Only pictures
already on disk are read.

A line reading exactly the name is a button or tab with that label. When none does, a line containing
the name as a word of its own counts: a ribbon read as one line (「设计 方方格子 DIY工具箱」), a label with
a shortcut (「编号之后（M）：」). Where the name runs into other letters or sits in quotes it is part of a
sentence about it — the tutorial's burned-in subtitle (also dropped outright when low and big, as
subtitles are; 「然后点这个下面 定义新的多级列表」 would otherwise pass as a word) (「这里有“标题 3”样式」, 「把“设置所有级别”点开」),
a window title (「…自动多级列表.docx」, read on a small keyframe as 「多级列表.docx」 alone: a name followed
by a file extension is a file), the dialog's prose — and doesn't count. The word is cut out of
the line by its characters' share of the line's width (a Chinese character counts twice a Latin one).
Among a few places the surest read wins; three or more can't be told apart and are left unmarked: no box
beats a wrong box.
The mark is {label, on: "shot" | "frame", x, y, w, h}, normalized 0–1 to that picture, top-left origin.
"""
from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from pathlib import Path

from . import steps as step_cards
from modules.screentext import ocr

QUOTED = re.compile(r"「([^」]+)」|『([^』]+)』|“([^”]+)”")
# macOS Vision reads Chinese UI text at 1.0, 0.5 or 0.3 and little else: on a WPS dialog (EX01, 2026-11-30)
# 数据透视表 came back right at 0.3. A line must also read as the name, so garbage at 0.3 doesn't match.
MIN_CONFIDENCE = 0.3
TOO_MANY = 3  # this many places with the name: can't tell which one is meant
MIN_PART = 2  # a name shorter than this (normalized) only matches a line reading exactly it
# Burned-in subtitles sit low and big: on WD02, EX01 and PP02 (2026-11-30) they were 0.049–0.069 of the
# picture's height at y 0.87–0.97, while a dialog's or status bar's text down there was 0.013–0.024 tall.
SUBTITLE_Y = 0.8
SUBTITLE_H = 0.035
QUOTES = set("“”‘’「」『』\"'")  # a name in quotes is being talked about, not shown as a control

Recognize = Callable[[str], list]  # path → [ocr.Line]


def labels(action: str) -> list[str]:
    """The quoted names in an action, in order."""
    return [next(g for g in m.groups() if g).strip() for m in QUOTED.finditer(action or "")]


def _kept(c: str) -> bool:
    return not unicodedata.category(c).startswith(("P", "Z", "S", "C"))


def normalize(text: str) -> str:
    """What is compared: no spaces or punctuation, full-width folded, lower case."""
    return "".join(c for c in unicodedata.normalize("NFKC", text or "").lower() if _kept(c))


def _width(c: str) -> int:
    return 2 if unicodedata.east_asian_width(c) in ("W", "F") else 1


def _apart(chars: list[str], i: int) -> bool:
    """Whether the character at i leaves a word before or after it alone: the line's edge, a space or a
    mark like 、 （ + — but not a quote, and not another letter or digit."""
    if not 0 <= i < len(chars):
        return True
    c = chars[i]
    return c not in QUOTES and (c.isspace() or unicodedata.category(c)[0] in "PSZ")


def _part(line, wanted: str) -> dict | None:
    """The box of `wanted` inside `line` when it stands there as a word of its own, cut by the characters'
    share of the line's width; None when it isn't there or runs into the words around it."""
    chars = [c for c in unicodedata.normalize("NFKC", line.text).lower()]
    kept = [i for i, c in enumerate(chars) if _kept(c)]
    text = "".join(chars[i] for i in kept)
    start = text.find(wanted)
    while start >= 0:
        first, last = kept[start], kept[start + len(wanted) - 1]
        named = "".join(chars[last + 1:last + 3])  # 「多级列表.docx」: a file's name, not a control
        if _apart(chars, first - 1) and _apart(chars, last + 1) and not re.fullmatch(r"\.[a-z]", named):
            break
        start = text.find(wanted, start + 1)
    if start < 0:
        return None
    widths = [_width(c) for c in chars]
    total = sum(widths) or 1
    before, inside = sum(widths[:first]), sum(widths[first:last + 1])
    return {"x": line.x + line.w * before / total, "y": line.y, "w": line.w * inside / total, "h": line.h}


def locate(lines: list, label: str) -> dict | None:
    """The box of `label` among OCR lines, or None when it isn't there or is in too many places."""
    wanted = normalize(label)
    if not wanted:
        return None
    usable = [ln for ln in lines if ln.confidence >= MIN_CONFIDENCE and ln.w > 0 and ln.h > 0
              and not (ln.center_y > SUBTITLE_Y and ln.h > SUBTITLE_H)]
    found = [ln for ln in usable if normalize(ln.text) == wanted]
    if not found and len(wanted) >= MIN_PART:
        found = [ln for ln in usable if _part(ln, wanted)]
    if not found or len(found) >= TOO_MANY:
        return None
    best = max(found, key=lambda ln: ln.confidence)
    if normalize(best.text) == wanted:
        return {"x": best.x, "y": best.y, "w": best.w, "h": best.h}
    return _part(best, wanted)


def pictures(job, step: dict) -> list[tuple[str, Path]]:
    """The step's pictures on disk, its own first."""
    out = []
    if step.get("shot") and (path := step_cards.shot_path(job.root, step["n"])).is_file():
        out.append(("shot", path))
    if step.get("frame") is not None and (path := job.frame_path(step["frame"])).is_file():
        out.append(("frame", path))
    return out


def _clip(box: dict) -> dict:
    x, y = min(max(box["x"], 0.0), 1.0), min(max(box["y"], 0.0), 1.0)
    return {"x": round(x, 4), "y": round(y, 4),
            "w": round(min(box["w"], 1.0 - x), 4), "h": round(min(box["h"], 1.0 - y), 4)}


def mark(job, step: dict, recognize: Recognize) -> dict | None:
    names = labels(step.get("action", ""))
    found = pictures(job, step) if names else []
    read: dict[Path, list] = {}
    for name in reversed(names):
        for on, path in found:
            if path not in read:
                try:
                    read[path] = recognize(str(path))
                except Exception:  # noqa: BLE001 — an unreadable picture is no mark, not a failed build
                    read[path] = []
            if box := locate(read[path], name):
                return {"label": name, "on": on, **_clip(box)}
    return None


def apply(job, steps: list[dict], recognize: Recognize | None = None) -> int:
    """Put a mark on each step whose control can be found; how many got one. Without OCR, none."""
    if recognize is None:
        if not ocr.available():
            return 0
        recognize = ocr.recognize
    count = 0
    for step in steps:
        step.pop("mark", None)
        if found := mark(job, step, recognize):
            step["mark"] = found
            count += 1
    return count
