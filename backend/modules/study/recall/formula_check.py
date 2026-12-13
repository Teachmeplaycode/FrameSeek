import re

_FENCE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
_INLINE = re.compile(r"(`+)(.*?)\1")
_PRICE = re.compile(r"\$\d+\.\d{2}(?!\d)")
_CLOSERS = {"$": "$", "$$": "$$", "\\(": "\\)", "\\[": "\\]"}


def _strip_code(text):
    out = []
    fence = ""
    for line in text.splitlines(keepends=True):
        m = _FENCE.match(line)
        if fence:
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) and not line[m.end():].strip():
                fence = ""
            out.append("\n" if line.endswith("\n") else "")
        elif m:
            fence = m.group(1)
            out.append("\n" if line.endswith("\n") else "")
        else:
            out.append(_INLINE.sub(lambda x: " " * len(x.group(0)), line))
    return "".join(out)


def formula_issues(text: str) -> list[str]:
    src = _strip_code(text)
    issues = set()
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
            if price and (price.end() >= n or src[price.end()] != "$"):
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
    return [c for c in ("delimiter", "braces") if c in issues]
