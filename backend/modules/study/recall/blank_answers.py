"""Deterministic blank normalization and answer alignment for imported questions."""
import re

_UNICODE_BLANK_RE = re.compile(r"[＿─━]{2,}")
_INLINE_SPACE_BLANK_RE = re.compile(
    r"(?<=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:）)])(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])(?=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:（(])"
)
_LINE_END_SPACE_BLANK_RE = re.compile(
    r"(?<=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:）)])(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])(?=\n|$)"
)
_LINE_EDGE_SPACE_BLANK_RE = re.compile(
    r"(?:(?<=称为)|(?<=叫做)|(?<=叫作)|(?<=称作)|(?<=记为)|(?<=定义为)|(?<=为)|(?<=是)|(?<=的)|(?<=采用)|(?<=使用)|(?<=利用)|(?<=通过)|(?<=由)|(?<=在)|(?<=有)|(?<=分为)|(?<=包括))"
    r"(?:(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])\n[ \t\u00a0\u2000-\u200a\u3000]*|[ \t\u00a0\u2000-\u200a\u3000]*\n(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000]))"
    r"(?=系统|策略|算法|机制|结构|技术|方式|阶段|步骤|特点|指标|功能|管理|调度|状态|模式|操作|控制|队列|进程|线程|作业|内存|设备|文件|硬件|软件|[，。；：、])"
)
_EMPTY_PAREN_BLANK_RE = re.compile(r"（\s*）|(?<![A-Za-z0-9_])\(\s+\)|\(\s{2,}\)|【\s*】|\[\s{2,}\]")
_SINGLE_CJK_SPACE_BLANK_RE = re.compile(r"(?<=[\u4e00-\u9fff]) (?=[\u4e00-\u9fff，。；：、])")
_NUMBERED_ANSWER_SPLIT_RE = re.compile(
    r"(?:^|[\s;；,，、/]+)(?:第\s*[一二三四五六七八九十\d]+\s*空\s*[:：]?|空\s*\d+\s*[:：]?|[（(]\s*\d{1,2}\s*[)）]\s*[:：.]?|[①②③④⑤⑥⑦⑧⑨⑩]\s*[:：.]?|\d{1,2}\s*(?:\.(?!\d)|[．、)）])\s*)"
)


def _split_alias_group(part: str) -> list[str]:
    cleaned = part.strip().strip("；;、,，")
    if not cleaned:
        return []
    aliases = [a.strip() for a in re.split(r"\s*[|｜]\s*|\s+或\s+|\s+/\s+", cleaned) if a.strip()]
    return aliases or [cleaned]


def _has_unbalanced_brackets(parts: list[str]) -> bool:
    for part in parts:
        for open_ch, close_ch in (("(", ")"), ("（", "）"), ("[", "]"), ("{", "}")):
            if part.count(open_ch) != part.count(close_ch):
                return True
    return False


def split_multi_blank_answers(answer: str, slot_count: int = 0) -> list[list[str]]:
    """Split a multi-blank answer string into ordered alias groups, handling numbered markers and common delimiters."""
    trimmed = answer.strip()
    if not trimmed:
        return []

    # 1) Explicit numbered blank markers: (1)...(2)... / ①...②... / 1. ... 2. ... / 第一空：...第二空：...
    marker_matches = list(_NUMBERED_ANSWER_SPLIT_RE.finditer(trimmed))
    if len(marker_matches) >= 2:
        parts = []
        for idx, match in enumerate(marker_matches):
            end = marker_matches[idx + 1].start() if idx + 1 < len(marker_matches) else len(trimmed)
            segment = trimmed[match.end():end].strip().strip("；;、,，")
            if segment:
                parts.append(segment)
        if len(parts) >= 2:
            return [_split_alias_group(p) for p in parts]

    # 2) Explicit semicolon / newline separators (strongest blank delimiters in Chinese banks)
    semi_parts = [p.strip() for p in re.split(r"[;；\n]+", trimmed) if p.strip()]
    if len(semi_parts) >= 2 and not _has_unbalanced_brackets(semi_parts):
        return [_split_alias_group(p) for p in semi_parts]

    # 3) Chinese enumeration / comma / slash delimiters
    punct_parts = [p.strip() for p in re.split(r"[、,，;；\n]+", trimmed) if p.strip()]
    if slot_count >= 2 and len(punct_parts) == slot_count and not _has_unbalanced_brackets(punct_parts):
        return [_split_alias_group(p) for p in punct_parts]
    # A spaced slash separates synonyms in a single answer group.
    if re.search(r"\s+/\s+", trimmed):
        return []
    slash_parts = [p.strip() for p in re.split(r"[、,，;；/\n]+", trimmed) if p.strip()]
    if slot_count >= 2 and len(slash_parts) == slot_count and not _has_unbalanced_brackets(slash_parts):
        return [[p] for p in slash_parts]

    # 4) Whitespace-separated answers when count matches slots or clearly wide-space separated
    if slot_count >= 2:
        space_parts = [p.strip() for p in re.split(r"\s+", trimmed) if p.strip()]
        if len(space_parts) == slot_count and not _has_unbalanced_brackets(space_parts):
            return [[p] for p in space_parts]
    wide_parts = [p.strip() for p in re.split(r"(?:[ \t\u00a0\u3000]{2,}|[\t\u3000])", trimmed) if p.strip()]
    if len(wide_parts) >= 2 and not _has_unbalanced_brackets(wide_parts) and (slot_count == 0 or (slot_count >= 2 and len(wide_parts) >= slot_count)):
        return [_split_alias_group(p) for p in wide_parts]

    # 5) Split short Chinese enumeration lists when stem lost blank markers or under-counted multi-blank
    # Never split a valid single-blank structured answer like "(1,2)" or "[0, 1]" when slot_count == 1.
    if (
        slot_count != 1
        and len(punct_parts) >= 2
        and len(punct_parts) >= slot_count
        and not _has_unbalanced_brackets(punct_parts)
        and all(len(p) <= 32 and "。" not in p for p in punct_parts)
    ):
        return [_split_alias_group(p) for p in punct_parts]

    return []


def _tidy_blank_markers(text: str) -> str:
    text = re.sub(r"[ \t]*(_{2,})[ \t]*", r" \1 ", text)
    text = re.sub(r"(?<=_{2})[ \t]+([，。；：、,.!?;:])", r"\1", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    return text.strip()


def normalize_blank_stem_and_answers(stem: str, answer: str, blanks: list) -> tuple[str, list]:
    """Ensure multi-blank stems use visible ______ markers and align/uncollapse blankAnswers."""
    normalized_stem = _UNICODE_BLANK_RE.sub("______", stem)
    normalized_stem = _EMPTY_PAREN_BLANK_RE.sub("______", normalized_stem)
    normalized_stem = _INLINE_SPACE_BLANK_RE.sub(" ______ ", normalized_stem)
    normalized_stem = _LINE_END_SPACE_BLANK_RE.sub(" ______", normalized_stem)
    normalized_stem = _LINE_EDGE_SPACE_BLANK_RE.sub(" ______ ", normalized_stem)
    changed = normalized_stem != stem
    if changed and re.search(r"_{2,}", normalized_stem):
        normalized_stem = _tidy_blank_markers(normalized_stem)

    slot_count = count_blank_slots(normalized_stem)
    inferred_blanks = split_multi_blank_answers(answer, 0) if answer.strip() else []

    # Fallback: if the model collapsed wide blank spaces into single spaces between Chinese chars, recover them
    if (slot_count == 0 or (len(inferred_blanks) > slot_count)) and _SINGLE_CJK_SPACE_BLANK_RE.search(normalized_stem):
        candidate_stem = _tidy_blank_markers(_SINGLE_CJK_SPACE_BLANK_RE.sub(" ______ ", normalized_stem))
        candidate_slots = count_blank_slots(candidate_stem)
        if candidate_slots > slot_count:
            normalized_stem = candidate_stem
            slot_count = candidate_slots

    # Keep aliases together unless the answer text also supports multiple groups.
    # Existing multi-group keys are authoritative, including all synonyms per slot.
    if len(blanks) >= 2:
        return normalized_stem, blanks
    only_group = blanks[0] if blanks else []
    source = answer.strip() or (only_group[0] if len(only_group) == 1 else "")
    inferred = split_multi_blank_answers(source, slot_count)
    if len(only_group) >= 2:
        # The number of synonyms alone cannot establish separate answers or order.
        if slot_count != 1 and inferred == [[item.strip()] for item in only_group]:
            blanks = inferred
    elif len(inferred) >= 2:
        blanks = inferred
    return normalized_stem, blanks


def count_blank_slots(stem: str) -> int:
    """Count visible markers after normalizing spaces, parentheses and Unicode lines."""
    return len(re.findall(r"_{2,}", stem))


def blank_answer_warning(stem: str, answer: str, blanks: list[list[str]]) -> str:
    """An absent key stays on the existing missing-answer path. A partial key needs review."""
    slots = count_blank_slots(stem)
    groups = len(blanks) or int(bool(answer.strip()))
    if slots and groups and slots != groups:
        return f"填空答案待核对：题干有 {slots} 个空，答案有 {groups} 组。请按空位顺序用分号分隔答案。"
    return ""
