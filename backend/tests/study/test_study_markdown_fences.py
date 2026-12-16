"""A fenced example is part of the source, never another exam section or an answer key."""
import pytest

from modules.study.cli import inspect_file
from modules.study.recall.bank_intake import SourceInspection, set_source_sections
from modules.study.recall.bank_source import chunk_text


@pytest.mark.parametrize("opening,closing", [("~~~text", "~~~"), ("````md", "`````")])
def test_soft_batch_limit_does_not_split_example_or_inherit_fake_section(opening, closing):
    # A shorter backtick sequence inside a longer fence is literal.
    example = f"{opening}\n{'示例' * 32}\n```\n二、填空题\n9. 伪题\n答案：A\n{closing}"
    source = f"一、简答题\n1. 阅读下列程序。\n{example}\n2. 说明结果。"
    chunks = chunk_text(source, target=40)
    assert any(example in batch for batch in chunks)
    assert chunks[-1].startswith("一、简答题\n2. 说明结果。")
    assert sum(batch.count(example) for batch in chunks) == 1


def test_fenced_questions_cannot_enable_annotated_extraction_or_be_repaired():
    source = ("~~~text\n第八章 示例\n一、选择题\n1. 示例一\n(1) 甲 (2) 乙\n答案：(1)\n"
              "2. 示例二\n答案：\nB\n3.\n示例三\n~~~")
    inspection = SourceInspection(source, allow_annotated=True)
    assert inspection.apply(inspection.tools) == (source, [], [])
    assert inspection.preview()["章节"] == []
    assert "extract_annotated_bank" not in inspection.tools


def test_fake_answer_table_header_does_not_disable_real_repairs():
    example = "````md\n```\n参考答案\n1.A\n````"
    source = f"一、选择题\n1. 读示例。\n{example}\nA. 正确 B. 错误\n答案：\nB"
    text, changes, applied = SourceInspection(source).apply(["join_detached_keys"])
    assert text == source.replace("答案：\nB", "答案：B")
    assert applied == ["join_detached_keys"] and len(changes) == 1


def test_fenced_anchors_cannot_duplicate_or_reassign_real_source_labels():
    source = ("一、简答题\n1. 解释原理。\n```txt\n第三章 例题\n二、判断题\n"
              "5. 解释原理。\n6. 假题。\n```\n2. 写出结果。")
    questions = [{"stem": stem} for stem in ("解释原理。", "假题。", "写出结果。")]
    set_source_sections(questions, source)
    assert [q.get("sourceLabel") for q in questions] == ["简答题 1", None, "简答题 2"]
    assert questions[-1]["sourceSection"] == "简答题"


def test_real_answer_table_ignores_example_numbers_and_keys(tmp_path):
    example = "~~~text\n1. 示例题\n答案：C\n参考答案\n1.C 2.A\n~~~"
    body = f"一、选择题\n1. 读程序。\n{example}\nA. 对 B. 错\n2. 结果？\nA. 甲 B. 乙"
    source = body + "\n参考答案\n1.A 2.B"
    path = tmp_path / "choices.md"
    path.write_text(source, encoding="utf-8")
    text, _, applied = SourceInspection(source).apply(["link_answer_table"])
    assert applied == ["link_answer_table"]
    assert text == body.replace("A. 对 B. 错", "A. 对 B. 错\n答：A") + "\n答：B"
    assert inspect_file(path)["repairCandidates"] == [
        {"tool": "link_answer_table", "startLine": start, "endLine": end}
        for start, end in [(9, 9), (11, 11), (12, 13)]
    ]


def test_options_in_code_are_not_evidence_for_a_trailing_answer_table(tmp_path):
    source = "一、选择题\n1. 说明输出。\n```text\nA. 示例甲 B. 示例乙\n```\n参考答案\n1.B"
    path = tmp_path / "no-real-options.md"
    path.write_text(source, encoding="utf-8")
    assert SourceInspection(source).apply(["link_answer_table"]) == (source, [], [])
    assert inspect_file(path)["repairCandidates"] == []


def test_cli_counts_only_real_sections_and_keeps_original_crlf_line_numbers(tmp_path):
    source = ("一、填空题\n````txt\n```\n二、选择题\n9. 示例题\n答案：\nA\n````\n"
              "1. 读____写____。\n答案：甲\n三、选择题\n2. 选一项。\n答案：\n\nB")
    path = tmp_path / "numbering.markdown"
    original = source.replace("\n", "\r\n").encode("utf-8-sig")
    path.write_bytes(original)
    report = inspect_file(path)
    assert path.read_bytes() == original
    assert report["lines"] == 15 and report["sections"] == 2
    assert report["repairCandidates"] == [{"tool": "join_detached_keys", "startLine": 13, "endLine": 15}]
    assert [(w["stemLine"], w["answerLine"]) for w in report["blankWarnings"]] == [(9, 10)]


def test_detached_answer_cannot_be_joined_across_a_fenced_example():
    source = "选择题\n1. 题干\n答案：\n~~~text\n示例不能被吞掉\n~~~\nA"
    assert SourceInspection(source).apply(["join_detached_keys"]) == (source, [], [])


def test_unclosed_fence_protects_the_remainder():
    source = "一、简答题\n1. 读例子。\n~~~txt\n二、选择题\n2. 假题\n答案：\nA"
    assert SourceInspection(source).apply(["join_detached_keys"]) == (source, [], [])


def test_fence_inside_answer_table_keeps_the_whole_table_intact():
    source = ("选择题\n1. 甲？\nA. 是 B. 否\n2. 乙？\nA. 是 B. 否\n"
              "参考答案\n1.A\n~~~text\n2.B\n~~~")
    inspection = SourceInspection(source)
    assert "link_answer_table" not in inspection.tools
    assert inspection.apply(inspection.tools) == (source, [], [])


def test_answer_table_repairs_do_not_separate_a_trailing_example_from_its_stem():
    example = "~~~text\n参考答案\n1.A\n~~~"
    source = f"选择题\n1. 甲？\nA. 是 B. 否\n2. 确认输出。\nA. 是 B. 否\n{example}\n参考答案\n1.A 2.B"
    inspection = SourceInspection(source)
    assert "link_answer_table" not in inspection.tools
    assert inspection.apply(inspection.tools) == (source, [], [])


def test_fenced_example_disables_annotated_extraction_even_with_two_real_questions():
    real = "选择题\n1. 甲？\nA. 是 B. 否\n答：A\n2. 乙？\nA. 是 B. 否\n答：\nB"
    assert SourceInspection(real, allow_annotated=True).fast
    source = real + "\n~~~text\n3. 示例题\n答案：A\n~~~"
    inspection = SourceInspection(source, allow_annotated=True)
    assert not inspection.fast and "extract_annotated_bank" not in inspection.tools
    assert inspection.apply(inspection.tools)[0] == source.replace("答：\nB", "答：B")


def test_fences_interrupt_detached_stems_and_numeric_options_but_allow_later_repairs():
    example = "~~~text\n参考答案\n1.A\n~~~"
    prefix = f"选择题\n1.\n{example}\n读程序。\n(1) 是 (2) 否\n{example}\n答案：(1)"
    source = prefix + "\n2.\n选一项。\n(1) 甲 (2) 乙\n答案：(2)"
    inspection = SourceInspection(source)
    text, _, applied = inspection.apply(inspection.tools)
    assert applied == ["join_detached_stems", "normalize_numbered_options"]
    assert text == prefix + "\n2．选一项。\nA. 甲\nB. 乙\n答案：B"
