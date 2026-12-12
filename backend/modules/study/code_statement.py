"""Shared boundary between a programming task and a listing or an incomplete excerpt."""
from __future__ import annotations

import re

CODE_GUIDANCE = """编程题（code）必须能在本页独立完成。标准输入输出题的 stem 要写清题意、输入格式与约束、输出规则，programming 至少给一组可直接运行的公开样例，如 {"language":"python","tests":[{"input":"2 3","expected":"5","public":true}]}。函数题可不附测试，但须给出函数名、参数含义和明确的返回要求。排错题要给出待修复代码与正确行为。语言用 python 或 cpp，answer 给出完整参考代码，explanation 解释思路。只有标题、编号、标签或链接时不可猜测原题、冒充原题或要求打开链接。可根据材料中的知识点独立设计原创练习。"""

_LINK_ONLY = re.compile(
    r"(?:打开|点击|参见|详见|请见|前往|访问|查看|参考|阅读|见)\s*(?:下方|以下|对应|完整|该|所附)?\s*"
    r"(?:原题|原文链接|(?:题目|外部)?(?:链接|网址|题面页))"
    r"|(?:题面|题意|输入输出|样例)\s*(?:请)?(?:详见|参见|见|参考|在).{0,10}(?:原题|原文|链接|https?://)"
    r"|\b(?:open|follow|see|visit|read|refer to)\s+(?:the\s+)?(?:original\s+)?(?:problem\s+)?(?:link|page|statement)\b"
    r"|^\s*https?://\S+\s*$", re.I,
)
_CF_TITLE = re.compile(r"^\s*[【\[]?\s*(?:Codeforces|CF)\s*#?\d+[A-Z]\d?\b", re.I)
_SIGNATURE = re.compile(r"[a-z_][a-z_0-9]{0,80}\s*[(（][^()\n）]{1,250}[)）]|(?:函数|\bfunction\b)[^。\n]{0,80}(?:参数|接收|输入|给定|takes?|accepts?|input)", re.I)
_RETURN = re.compile(r"(?:返回(?:值为)?|\breturns?\b|->)\s*[:：]?\s*[\w$+\-]", re.I)
_TASK = re.compile(
    r"求|计算|找出|判断|给定|给出|编写|实现|返回|构造|排序|打印|最大|最小|统计|输出.{0,15}(?:和|差|积|值|数|结果)"
    r"|\b(?:given|find|print|compute|determine|calculate|write|return|construct|implement|sort|decide|output the)\b", re.I,
)
_INPUT = re.compile(r"(?:输入|读入|给定|\b(?:input|read|given)\b)(?:格式|描述|说明)?[\s:：*]*[\w$]", re.I)
_OUTPUT = re.compile(r"(?:输出|打印|\b(?:output|print)\b)(?:格式|描述|说明)?[\s:：*]*[\w$+\-]", re.I)
_SAMPLE = re.compile(r"样例|示例|\b(?:examples?|samples?)\b", re.I)
_SAMPLE_INPUT = re.compile(r"(?:输入|\binput\b)(?:样例|示例)?(?:[ \t]*#?\d+)?[ \t]*[:：]?", re.I)
_SAMPLE_OUTPUT = re.compile(r"(?:样例|示例|sample\s*)?(?:输出|\boutput\b)(?:样例|示例)?(?:[ \t]*#?\d+)?[ \t]*[:：]?", re.I)
_MISSING_VALUE = re.compile(r"[\s.…_?？*]*|(?:todo|tbd|null|none|略|待补充|同上)", re.I)


def is_listing(text: str) -> bool:
    """Recognize the legacy link instruction even when tagged as a short Anki card."""
    return bool(_LINK_ONLY.search(text) or (_CF_TITLE.search(text) and not (_OUTPUT.search(text) or _RETURN.search(text))))


def is_short_listing(text: str) -> bool:
    # Anki imports ordinary flashcards as short-answer questions. Leave genuine questions intact.
    if _LINK_ONLY.search(text):
        return bool(re.search(r"原题|题面|题意|codeforces|leetcode|^\s*https?://|problem\s+(?:page|link|statement)", text, re.I))
    return bool(_CF_TITLE.search(text) and not re.search(r"[?？]", text) and is_listing(text))


def code_stem(stem: str, passage: str = "") -> str:
    # The programming editor and judge receive only the stem.
    if not passage or passage in stem:
        return stem
    return passage if stem in passage else f"{stem}\n\n{passage}"


def _usable(value) -> bool:
    return isinstance(value, str) and not _MISSING_VALUE.fullmatch(value.strip())


def _has_inline_example(text: str) -> bool:
    # Accept "样例输入...", "输入样例..." and "Examples / Input / Output".
    marker = _SAMPLE.search(text)
    if not marker:
        return False
    start = _SAMPLE_INPUT.search(text, max(0, marker.start() - 2))
    if not start:
        return False
    end = _SAMPLE_OUTPUT.search(text, start.end())
    return bool(end and _usable(text[start.end():end.start()]) and _usable(text[end.end():]))


def complete_code_statement(text: str, programming: dict | None = None) -> bool:
    """Require an explicit function contract, or readable I/O and at least one visible sample."""
    if is_listing(text):
        return False
    if _RETURN.search(text) and _SIGNATURE.search(text):
        return True
    # A sample by itself does not describe the problem.
    description = _SAMPLE.split(text, maxsplit=1)[0]
    if not (_TASK.search(description) and _INPUT.search(description) and _OUTPUT.search(description)):
        return False
    if _has_inline_example(text):
        return True
    tests = programming.get("tests") if isinstance(programming, dict) else None
    return isinstance(tests, list) and any(
        isinstance(case, dict) and case.get("public", True) is True
        and _usable(case.get("input")) and _usable(case.get("expected"))
        for case in tests
    )
