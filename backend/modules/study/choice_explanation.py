"""One format for choice rationales across generation, text backfill and blind vision."""
import re
import unicodedata


CHOICE_EXPLANATION_GUIDANCE = r"""
为有选项的题生成解析时，按原选项顺序逐项解释，单选、多选、带选项的阅读题都要覆盖所有选项。
每项独占一行，格式为“字母（正确）：具体依据”或“字母（错误）：具体原因”。仅写这些行，JSON 字符串中用 \n 分隔。
“正确”表示本题应选，“错误”表示本题不应选。问“不正确的是”时也以是否应选为准。
引用题干条件、原文事实、图中数值、概念或计算步骤，指出每个干扰项的具体错误。不要只给字母、复述选项或用“符合题意”等套话。
数字题先独立算出结果，逐项核对数据、算式、单位和选项数值。纯数字选项的理由必须明确写出本项的数字。说明数值不符时给出与计算结果的具体差异，不要猜测答题人的错误步骤或动机。
表格计算题中，若为单选且全部选项都是整数，在应选项列出取数、计算过程和结果，每个不选项直接比较“本项数值”和“算出的正确数值”，两个数都要写。不要为不选项编造算式。
例如两项中只有第二项是偶数时写“A（错误）：3 除以 2 余 1。\nB（正确）：4 能被 2 整除。”实际选项、正误和原因以本题为准。
①A ②B 这类分空选择题例外，按原圈号逐空解释各空依据，不能当成多选题。
"""

_HEADING = r"(?:选项\s*)?([A-HＡ-Ｈ])(?:\s*项)?(?:\s*[（(])?\s*(正确|错误)(?:\s*[）)])?\s*[:：,，]"
_OPTION = re.compile(_HEADING + r"\s*(.+)", re.I)
# Accept common punctuation variants without splitting math within a reason.
_BOUNDARY = re.compile(r"[；;](?=\s*" + _HEADING + ")", re.I)
_BOILERPLATE = re.compile(
    r"(?:因为|由于|所以|因此|故)?(?:该|此|本)?(?:选项|答案|说法|表述|项)?(?:[a-h]项?)?(?:是|为|不|并不)?"
    r"(?:正确|错误|对|错|符合(?:题意|要求|题目要求|题干|条件|题干条件)|应选|该选|选?[a-h]+|具体依据|具体原因|略|同上)(?:的)?"
)


def _compact(text: str) -> str:
    return re.sub(r"[\s，。！？、；：,.!?:;*]", "", unicodedata.normalize("NFKC", text)).casefold()


def checked_choice_explanation(text: str, key: str, options: list[dict], *, table=False) -> str:
    """Reject partial or contradictory model output. Preserve original math in the reasons."""
    text = text.strip()
    if not text or not key or len(text) > 3000:
        return ""
    if re.search(r"[①-⑳]", key):
        markers = re.findall(r"[①-⑳]", key)
        parts = re.split(r"([①-⑳])", text)
        return text if parts[1::2] == markers and all(len(_compact(p)) >= 3 for p in parts[2::2]) else ""

    choices = {o["label"]: o["text"] for o in options}
    if len(choices) < 2 or len(choices) != len(options) or not set(key) <= choices.keys():
        return ""
    # A rejected option must not be explained using only a different
    # distractor's number. Still allow reasoning by formula or by the answer.
    integers = {k: v.strip() for k, v in choices.items() if v.strip().isdecimal()}
    distractors = {v for k, v in integers.items() if k not in key}
    answers = {v for k, v in integers.items() if k in key}
    compare_numbers = table and len(key) == 1 and len(integers) == len(choices)
    reasons = {}
    seen_reasons = set()
    for line in _BOUNDARY.sub("\n", text).splitlines():
        if not line.strip():
            continue
        match = _OPTION.fullmatch(line.strip())
        if not match:
            return ""
        label = unicodedata.normalize("NFKC", match[1]).upper()
        if label in reasons or label not in choices or (label in key) != (match[2] == "正确"):
            return ""
        reason = _compact(match[3])
        if len(reason) < 3 or reason == _compact(choices[label]) or _BOILERPLATE.fullmatch(reason):
            return ""
        if reason in seen_reasons:
            return ""
        seen_reasons.add(reason)
        if label not in key and label in integers:
            numbers = set(re.findall(r"(?<![\d.])\d+(?!\d|\.\d)", unicodedata.normalize("NFKC", match[3])))
            if compare_numbers and not {integers[label], integers[key]} <= numbers:
                return ""
            if integers[label] not in numbers and numbers & distractors and not numbers & answers:
                return ""
        reasons[label] = f"{label}（{match[2]}）：{match[3].strip()}"
    return "\n".join(reasons[label] for label in choices) if reasons.keys() == choices.keys() else ""
