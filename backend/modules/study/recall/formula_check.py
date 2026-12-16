"""Structural checks for explicit math. Keep code, escaped punctuation and prices literal."""
import re

from .markdown_fences import fenced_code_lines
from .omml import REVIEW_MARKER

_INLINE = re.compile(r"`+")
_PRICE = re.compile(r"\$\d+(?:\.\d+)?(?=$|[\s，。！？;；、]|,(?!\d))")
_CLOSERS = {"$": "$", "$$": "$$", "\\(": "\\)", "\\[": "\\]"}


def _strip_code(text):
    lines = text.splitlines()
    fences = fenced_code_lines(lines)
    out = []
    for index, line in enumerate(lines):
        if index in fences:
            continue
        # Only spans closed by the same run length are opaque.
        cursor = 0
        ticks = 0
        start = 0
        for mark in _INLINE.finditer(line):
            if not ticks:
                ticks, start = len(mark[0]), mark.start()
            elif len(mark[0]) == ticks:
                out.append(line[cursor:start] + " ")
                cursor, ticks = mark.end(), 0
        out.append(line[cursor:] + "\n")
    return "".join(out)


def formula_issues(text: str) -> list[str]:
    src = _strip_code(text)
    issues = {"omml"} if REVIEW_MARKER in src else set()
    open_delim = ""
    depth = 0
    bad = False
    escaped = False
    i = 0
    n = len(src)
    while i < n:
        ch = src[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n and src[i + 1] in "()[]":
            token = "\\" + src[i + 1]
            i += 2
        elif ch == "\\":
            escaped = True
            i += 1
            continue
        elif ch == "$":
            price = _PRICE.match(src, i) if not open_delim else None
            if price and not re.match(r"\s*[+*/=^_-]", src[price.end():price.end() + 8]):
                i = price.end()
                continue
            token = "$$" if src.startswith("$$", i) else "$"
            i += len(token)
        else:
            if open_delim and ch in "{}":
                depth += 1 if ch == "{" else -1
                bad = bad or depth < 0
            i += 1
            continue
        if not open_delim:
            if token in _CLOSERS:
                open_delim = token
                depth, bad = 0, False
            else:
                issues.add("delimiter")
        elif token == _CLOSERS[open_delim]:
            if bad or depth:
                issues.add("braces")
            open_delim = ""
        else:
            issues.add("delimiter")
            open_delim = ""
    if open_delim:
        issues.add("delimiter")
    return [c for c in ("delimiter", "braces", "omml") if c in issues]


def question_math_issues(question: dict) -> list[str]:
    fields = [question["stem"], question.get("explanation", ""), *[o["text"] for o in question["options"]]]
    if question["type"] != "code":
        fields.append(question["answer"])
    return sorted({code for value in fields if value for code in formula_issues(value)})
