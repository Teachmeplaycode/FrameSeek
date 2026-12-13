"""Shared question-type definitions, domain variant mappings, and validators for study generation."""
from __future__ import annotations

from typing import Literal, get_args

RecallQuestionType = Literal[
    "choice", "true_false", "blank", "short", "code", "calculation", "proof", "drawing",
    "reading", "passage_cloze", "vocabulary", "translation", "writing",
]

DomainQuestionVariant = Literal[
    "code_debug", "code_reading", "algorithm_design", "system_design", "sql_cli",
    "formula_derivation", "experiment_design",
    "en_to_zh", "zh_to_en", "term_translation",
    "case_analysis", "concept_compare", "workflow_steps", "material_analysis", "essay",
]

RequestedQuestionType = Literal[RecallQuestionType, "single_choice", "multiple_choice", DomainQuestionVariant]

QUESTION_TYPES = set(get_args(RecallQuestionType))
CHOICE_VARIANTS = {"single_choice", "multiple_choice"}

VARIANT_SPECS: dict[str, dict[str, str]] = {
    "code_debug": {
        "base": "code",
        "label": "代码排错",
        "instruction": "给出存在明确逻辑或语法缺陷的代码片段，要求定位问题并输出修复后的完整代码；输出 type 为 code。",
    },
    "code_reading": {
        "base": "short",
        "label": "代码阅读",
        "instruction": "给出自足的代码片段，要求分析输出结果、执行流程、边界行为或时空复杂度；输出 type 为 short。",
    },
    "algorithm_design": {
        "base": "short",
        "label": "算法设计",
        "instruction": "要求设计算法或数据结构方案，说明核心思路、伪代码与时间/空间复杂度；输出 type 为 short。",
    },
    "system_design": {
        "base": "short",
        "label": "系统与架构",
        "instruction": "要求完成系统模块划分、接口或数据模型设计，并分析并发、扩展性或容错权衡；输出 type 为 short。",
    },
    "sql_cli": {
        "base": "short",
        "label": "SQL 与命令",
        "instruction": "要求编写或解读 SQL 查询、Shell/Git/Docker/Linux 命令及执行效果；输出 type 为 short。",
    },
    "formula_derivation": {
        "base": "calculation",
        "label": "公式推导",
        "instruction": "要求给出完整的公式、定理或物理/统计推导步骤，数学式使用 LaTeX；输出 type 为 calculation。",
    },
    "experiment_design": {
        "base": "short",
        "label": "实验分析",
        "instruction": "要求设计实验对照方案、控制变量，或对给定实验数据与误差进行分析；输出 type 为 short。",
    },
    "en_to_zh": {
        "base": "translation",
        "label": "英译汉",
        "instruction": "给出完整英文原句或段落，明确要求翻译为准确自然的中文；输出 type 为 translation。",
    },
    "zh_to_en": {
        "base": "translation",
        "label": "汉译英",
        "instruction": "给出完整中文原句或段落，明确要求翻译为地道准确的英文；输出 type 为 translation。",
    },
    "term_translation": {
        "base": "vocabulary",
        "label": "术语互译",
        "instruction": "考查专业术语、缩略语或固定搭配的中英互译，blankAnswers 给出等价译法组；输出 type 为 vocabulary。",
    },
    "case_analysis": {
        "base": "short",
        "label": "案例分析",
        "instruction": "给出具体行业、法律、临床、商业或工程情境案例，要求诊断问题、给出依据与可执行方案；输出 type 为 short。",
    },
    "concept_compare": {
        "base": "short",
        "label": "概念辨析",
        "instruction": "要求对比两组及以上易混概念、方法或机制的核心差异、适用条件与边界；输出 type 为 short。",
    },
    "workflow_steps": {
        "base": "short",
        "label": "流程与实操",
        "instruction": "要求按顺序梳理标准操作流程（SOP）、排查步骤或关键注意事项；输出 type 为 short。",
    },
    "material_analysis": {
        "base": "short",
        "label": "材料分析",
        "instruction": "给出自足的文献摘录、图表数据或背景材料，要求提炼核心论点或结合依据评析；输出 type 为 short。",
    },
    "essay": {
        "base": "writing",
        "label": "论述题",
        "instruction": "给出明确论题与写作要求，要求结构化论述（观点、论据与结论），并标注 answerLanguage；输出 type 为 writing。",
    },
}


def choice_variant(answer: str) -> str:
    return "single_choice" if len(answer) == 1 else "multiple_choice"


def resolve_question_type(raw_type: str) -> tuple[str, str | None]:
    """Resolve an incoming raw question type into a native RecallQuestionType and optional requested variant."""
    if raw_type in CHOICE_VARIANTS:
        return "choice", raw_type
    if raw_type in VARIANT_SPECS:
        return VARIANT_SPECS[raw_type]["base"], raw_type
    return raw_type, None


def matches_allowed_types(kind: str, answer: str, allowed: set[str], requested_variant: str | None = None) -> bool:
    """Return whether a normalized question matches the requested allowed types or domain variants."""
    if not allowed:
        return True
    if kind == "choice":
        return "choice" in allowed or choice_variant(answer) in allowed
    if kind in allowed:
        return True
    if requested_variant and requested_variant in allowed:
        return True
    return any(VARIANT_SPECS[item]["base"] == kind for item in allowed if item in VARIANT_SPECS)


def variant_prompt_instructions(requested: list[str]) -> dict[str, str]:
    """Build generation guidance keyed by variant slug for any domain variants in ``requested``."""
    return {
        item: f"{VARIANT_SPECS[item]['label']}：{VARIANT_SPECS[item]['instruction']}"
        for item in dict.fromkeys(requested)
        if item in VARIANT_SPECS
    }


def normalize_programming(value) -> dict | None:
    """Validate optional programming metadata for ``code`` questions."""
    if not isinstance(value, dict):
        return None
    language = value.get("language")
    if language not in ("python", "cpp"):
        return None
    raw_tests = value.get("tests")
    tests = []
    if isinstance(raw_tests, list):
        for item in raw_tests[:8]:
            if not isinstance(item, dict):
                continue
            stdin = item.get("input")
            expected = item.get("expected")
            # Never truncate a test into a different input or expected output.
            public = item.get("public", True)
            if (isinstance(stdin, str) and len(stdin) <= 32768 and isinstance(expected, str)
                    and expected.strip() and len(expected) <= 32768 and isinstance(public, bool)):
                tests.append({"input": stdin, "expected": expected, "public": public})
    return {"language": language, "tests": tests}
