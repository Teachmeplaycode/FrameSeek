"""Optional, declarative hints for the native answer workspace."""
from __future__ import annotations

import re

ANSWER_LAYOUT_GUIDANCE = """
仅对需要特殊作答空间的 short、calculation、proof、drawing 题，可在题目对象中附加可选字段：
"answerLayout":{"components":["paper","table"],"refs":["stem"],"placement":"side"}
components 从 paper（自由书写）、table（表格）、timeline（时间轴）、drawing（画板）中选取，可组合，不重复。
refs 可省略，只能引用当前题干 stem 或当前题的题图 figure:0、figure:1 等，题图按顺序从 0 编号。placement 可省略，top 表示上下排列，side 表示左右排列。
仅按原题任务建议布局，不得增加必答要求。计算调度耗时可建议时间轴草稿，原题要求填表时建议作答表格。不得在布局内提供答案、数据、解析图、选项映射、网址、样式或代码。无合适建议时省略整个字段。"""

_ALLOWED_TYPES = {"short", "calculation", "proof", "drawing"}
_COMPONENTS = {"paper", "table", "timeline", "drawing"}
_KEYS = {"components", "refs", "placement"}


def apply_answer_layout(question: dict, hint: object, *, unbound_figures: bool = False) -> None:
    """Discard invalid suggestions without rejecting or altering the exercise.

    DOCX references first refer to local figure markers. Revalidate against
    bound prompt assets after resolving the document and excluding solutions.
    """
    question.pop("answerLayout", None)
    if (question.get("type") not in _ALLOWED_TYPES or question.get("cloze")
            or not isinstance(hint, dict) or hint.keys() - _KEYS):
        return
    components = hint.get("components")
    if (not isinstance(components, list) or not 1 <= len(components) <= len(_COMPONENTS)
            or any(not isinstance(item, str) or item not in _COMPONENTS for item in components)
            or len(set(components)) != len(components)):
        return
    if "placement" in hint and hint["placement"] not in ("top", "side"):
        return
    figures = question.get("figureRefs" if unbound_figures else "figureAssetIds") or []
    refs = hint.get("refs", [])
    if not isinstance(refs, list) or len(refs) > 1 + len(figures):
        return
    for ref in refs:
        if ref == "stem" and question.get("stem", "").strip():
            continue
        if (not isinstance(ref, str) or not re.fullmatch(r"figure:(0|[1-9][0-9]{0,4})", ref)
                or int(ref[7:]) >= len(figures)):
            return
    if len(set(refs)) == len(refs):
        question["answerLayout"] = dict(hint)
