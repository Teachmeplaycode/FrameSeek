from __future__ import annotations

import re
from typing import Any

from .ocr_core import OcrLine, box_to_dict, union_boxes
from .formula_check import question_math_issues

QUESTION_ANCHOR_RE = re.compile(
    r"^\s*(?P<label>(?:\d{1,4}|[一二三四五六七八九十]{1,3})(?:[)）、．。]|\.(?!\d))"
    r"|[（(]\d{1,3}[)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*(?P<body>.+?)\s*$"
)
OPTION_RE = re.compile(r"(?<![a-zA-Z])([A-H])[ \t]*[.)）、．。](?![.])", re.I)
_KEY = (r"(?:[【\[]\s*)?(?:(?P<answer>(?:参考|正确|标准)?答案|答|answers?(?:\s*&\s*explanation)?)"
        r"|(?P<explanation>解析|解答|solution|explanation))"
        r"(?:\s*[】\]]\s*[:：]?|\s*[:：]|\s*$|(?=\s*[A-H√×对错]\s*$))\s*")
KEY_LINE = re.compile(r"^\s*" + _KEY, re.I)
INLINE_KEY = re.compile(r"(?<![a-zA-Z])" + _KEY, re.I)
# Mirror maskPromptReferences in the web crop and Word figure checks. Only
# protect instructions ending in a heading, a blank or the first option.
_ANSWER_INSTRUCTION = re.compile(
    r"(?:\b(?:choose|select|pick|mark|circle|write|give|enter|state|provide)\s+"
    r"(?:(?:the|your|an?|one|all)\s+)?"
    r"(?:(?:correct|incorrect|best|right|wrong|final|(?:most\s+)?appropriate)\s+)?answers?"
    r"|(?:选择|选出|圈出|找出|写出|给出|填写|填入)\s*(?:(?:你的|您的|正确的?|错误的?|最佳的?)\s*)?答案)"
    r"(?=\s*(?:$|[:：]\s*(?:$|_{2,}|A\s*[.)）、．。]\s*\S)))", re.I,
)
_LITERALS = re.compile(
    r'(?<!\\)"(?:\\.|[^"\\])*"'
    r"|(?<![a-zA-Z0-9\\])[furbFURB]{0,2}'(?:\\.|[^'\\])*'"
    r"|(?<!\\)`(?:\\.|[^`\\])*`|“[^“”]*”|‘[^‘’]*’"
)
QUESTION_SECTION_RE = re.compile(r"(?:[一二三四五六七八九十]+[、．。]\s*)?(?:单选|选择|判断|填空|简答|编程|程序|阅读).*题|本大题|每小题|共\s*\d+\s*分")
INSTRUCTION_RE = re.compile(r"注意事项|考试提交|提交文件|文件夹|命名为|考生文件|评分标准|题号|得分|流水评卷人|审核人")
PAGE_FOOTER_RE = re.compile(r"第\s*\d+\s*页|共\s*\d+\s*页")
BLANK_RE = re.compile(r"_{2,}|\(\s*\)|（\s*）")


def build_question_candidates(
    lines: list[OcrLine],
    page_number: int,
    asset_id: str,
    width: int,
    height: int,
    engine: str,
) -> list[dict[str, Any]]:
    content_lines = [line for line in lines if is_content_line(line)]
    if not content_lines:
        return []
    if all(INSTRUCTION_RE.search(line.text) for line in content_lines):
        return []

    # Preserve the reading order supplied by the PDF / OCR layout pass.
    # A section heading half-way down the page must not discard earlier rows.
    anchors = [i for i, line in enumerate(content_lines) if is_question_anchor(line.text)]

    if not anchors:
        return []

    candidates: list[dict[str, Any]] = []
    for ordinal, start in enumerate(anchors, start=1):
        end = anchors[ordinal] if ordinal < len(anchors) else len(content_lines)
        block = content_lines[start:end]
        while len(block) > 1 and QUESTION_SECTION_RE.fullmatch(block[-1].text.strip()):
            block.pop()
        candidate = candidate_from_lines(block, page_number, ordinal, asset_id, width, height, engine)
        if candidate:
            candidates.append(candidate)
    return candidates


def candidate_from_lines(
    lines: list[OcrLine],
    page_number: int,
    ordinal: int,
    asset_id: str,
    width: int,
    height: int,
    engine: str,
) -> dict[str, Any] | None:
    raw_lines = [line.text.strip() for line in lines if line.text.strip()]
    if not raw_lines:
        return None

    raw_text = "\n".join(raw_lines)
    stem, options, answer, explanation, key_count = _split_parts(raw_lines)
    question_type = infer_candidate_type(stem, options, answer)
    confidence = candidate_confidence(lines, options, answer)
    ignored = is_instruction_candidate(raw_text)
    warnings = candidate_warnings(question_type, options, answer, confidence)
    if key_count > 1:
        warnings.append("有多个答案标记，请对照原页。")
    if question_math_issues(dict(stem=stem, options=options, answer=answer, explanation=explanation, type=question_type)):
        warnings.append("公式结构异常，请对照原页。")
    if engine not in {"pdf_text", "manual"} or any(line.confidence < .65 for line in lines):
        warnings.append("请对照原页核对识别内容。")
    review_state = "ignored" if ignored else ("needs_review" if warnings else "confirmed")

    return {
        "id": f"p{page_number}_q{ordinal}",
        "pageNumber": page_number,
        "type": question_type,
        "stem": stem,
        "options": options,
        "answer": answer,
        "explanation": explanation,
        "raw": raw_text,
        "confidence": confidence,
        "warnings": warnings,
        "ignored": ignored,
        "reviewState": review_state,
        "visual": {
            "source": "ocr",
            "assetId": asset_id,
            "pageNumber": page_number,
            "pageWidth": width,
            "pageHeight": height,
            "box": box_to_dict(union_boxes([line.box for line in lines])),
            "lineIds": [line.id for line in lines],
            "confidence": confidence,
            "engine": engine,
        },
        "engine": engine,
    }


def page_review_state(candidates: list[dict[str, Any]], engine: str, error: str) -> str:
    if error or engine == "failed":
        return "needs_review"
    active = [candidate for candidate in candidates if not candidate["ignored"]]
    if not active:
        return "ignored"
    if any(candidate["reviewState"] == "needs_review" for candidate in active):
        return "needs_review"
    return "confirmed"


def is_content_line(line: OcrLine) -> bool:
    text = line.text.strip()
    if not text:
        return False
    if (line.box.y < 0.015 or line.box.y > 0.98) and text.isdigit():
        return False
    if PAGE_FOOTER_RE.search(text):
        return False
    return True


def is_question_anchor(text: str) -> bool:
    clean = text.strip()
    match = QUESTION_ANCHOR_RE.match(clean)
    if not match:
        return False
    body = (match.group("body") or "").strip()
    if len(body) < 2:
        return False
    if looks_like_score_table_line(clean):
        return False
    if re.match(r"^[一二三四五六七八九十]+[、．。]\s*(?:单选|选择|判断|填空|简答|编程|程序|阅读).*题", clean):
        return False
    return True


def looks_like_score_table_line(text: str) -> bool:
    return bool(re.search(r"题号|得分|总分|评卷人|审核人|流水", text))


def is_instruction_candidate(text: str) -> bool:
    compact = re.sub(r"\s+", "", text)
    if INSTRUCTION_RE.search(compact):
        return True
    if len(compact) < 12 and not any(key_marker(line) for line in text.splitlines()) and not re.search(r"[?？]|_{2,}|（\s*）|\(\s*\)", compact):
        return True
    return False


def strip_question_anchor(text: str) -> str:
    match = QUESTION_ANCHOR_RE.match(text.strip())
    return (match.group("body") if match else text).strip()


def _mask_literals(line: str) -> str:
    """Keep source offsets intact and leave real labels after quoted text visible."""
    return _LITERALS.sub(lambda m: "\ufffc" * len(m[0]), line)


def key_marker(line: str):
    """A bare heading may start a line, but prose ending in 'answer' is not a key."""
    if match := KEY_LINE.match(line):
        return match
    masked = _ANSWER_INSTRUCTION.sub(lambda m: "\ufffc" * len(m[0]), _mask_literals(line))
    return next((m for m in INLINE_KEY.finditer(masked) if re.search(r"[:：】\]]", m[0])), None)


def _split_parts(lines: list[str]):
    stem, options, answer, explanation = [], [], [], []
    target = stem
    count = 0
    for i, raw in enumerate(lines):
        line = raw if i else strip_question_anchor(raw)
        marker = key_marker(line)
        body = line[:marker.start()].strip() if marker else line
        if body and target is stem and not body.startswith("|"):
            choices = list(OPTION_RE.finditer(_mask_literals(body)))
            if choices and (not choices[0].start() or len(choices) >= 2):
                prefix = body[:choices[0].start()].strip()
                if prefix:
                    stem.append(prefix)
                for j, match in enumerate(choices):
                    end = choices[j+1].start() if j+1 < len(choices) else len(body)
                    options.append({"label": match[1].upper(), "text": body[match.end():end].strip()})
                body = ""
            elif options:
                options[-1]["text"] += "\n" + body
                body = ""
        if body:
            target.append(body)
        while marker:
            target = answer if marker["answer"] else explanation
            count += int(target is answer)
            line = line[marker.end():]
            marker = key_marker(line)
            value = line[:marker.start()].strip() if marker else line.strip()
            if value:
                target.append(value)
    return "\n".join(stem), options, "\n".join(answer), "\n".join(explanation), count


def infer_candidate_type(stem: str, options: list[dict[str, str]], answer: str) -> str:
    answer_token = re.sub(r"\s+", "", answer).upper()
    if options:
        return "choice"
    if answer_token in {"T", "F", "TRUE", "FALSE", "对", "错", "正确", "错误", "√", "×"}:
        return "true_false"
    if BLANK_RE.search(stem):
        return "blank"
    return "short"


def candidate_confidence(lines: list[OcrLine], options: list[dict[str, str]], answer: str) -> float:
    average = sum(line.confidence for line in lines) / max(1, len(lines))
    score = average
    if len(options) >= 2:
        score += 0.04
    if answer:
        score += 0.06
    return round(min(0.99, max(0.35, score)), 2)


def candidate_warnings(question_type: str, options: list[dict[str, str]], answer: str, confidence: float) -> list[str]:
    warnings: list[str] = []
    if confidence < 0.65:
        warnings.append("低置信度")
    if not answer:
        warnings.append("未识别到标准答案")
    if question_type == "choice":
        labels = "".join(o["label"] for o in options)
        if len(labels) < 2 or labels != "ABCDEFGH"[:len(labels)] or any(not o["text"] for o in options):
            warnings.append("选择题选项缺失、重复或顺序异常。")
        if answer and any(token not in labels for token in re.sub(r"[\s,，、]+", "", answer.upper())):
            warnings.append("标答与选项不匹配。")
    return warnings
