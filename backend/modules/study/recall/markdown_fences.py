"""Detect lines protected by Markdown backtick or tilde code fences."""


def fenced_code_lines(lines: list[str]) -> set[int]:
    protected: set[int] = set()
    fence_char = ""
    fence_len = 0
    for index, raw in enumerate(lines):
        line = raw.rstrip("\r\n")
        stripped = line.lstrip(" \t")
        if fence_char:
            protected.add(index)
            run = len(stripped) - len(stripped.lstrip(fence_char))
            if run >= fence_len and not stripped[run:].strip():
                fence_char = ""
                fence_len = 0
            continue
        if not stripped or stripped[0] not in "`~":
            continue
        char = stripped[0]
        run = len(stripped) - len(stripped.lstrip(char))
        if run < 3 or (char == "`" and char in stripped[run:]):
            continue
        fence_char = char
        fence_len = run
        protected.add(index)
    return protected
