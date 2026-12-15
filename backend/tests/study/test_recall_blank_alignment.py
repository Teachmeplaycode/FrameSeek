"""Conservative slot reconstruction, including explicit order keys and mismatched references."""
import pytest

from modules.study.cli import inspect_file
from modules.study.recall.ai_import import normalize_question_row
from modules.study.recall.blank_answers import (
    blank_answer_warning, count_blank_slots, normalize_blank_stem_and_answers, split_multi_blank_answers,
)


def imported(stem, answer, groups=None):
    return normalize_question_row({"type": "blank", "stem": stem, "answer": answer,
                                   "answerSource": "source", "blankAnswers": groups or []},
                                  0, generated=False, allow_figures=False)


@pytest.mark.parametrize(("stem", "key", "expected"), [
    ("两类为①和②。", "①甲②乙", "两类为①______和②______。"),
    ("两类为______①______和②。", "①甲；②乙", "两类为①______和②______。"),
    ("两类为①______和______②______。", "①：甲 ②：乙", "两类为①______和②______。"),
    ("两类为①和②______。", "①、甲\n②、乙", "两类为①______和②______。"),
    ("两类为①______②______。", "①甲，②乙", "两类为①______②______。"),
])
def test_exact_circled_key_proves_one_slot_per_marker(stem, key, expected):
    row = imported(stem, key)
    assert row["answer"] == key
    assert row["stem"] == expected
    assert row["blankAnswers"] == [["甲"], ["乙"]]
    assert not row.get("answerNeedsReview")
    assert normalize_blank_stem_and_answers(row["stem"], key, row["blankAnswers"]) == (expected, row["blankAnswers"])


def test_long_circled_key_and_synonyms_preserve_authoritative_groups():
    stem = "各项为①、②、③、④、⑤。"
    groups = [["甲", "甲类"], ["乙"], ["丙"], ["丁"], ["戊"]]
    row = imported(stem, "①甲 ②乙 ③丙 ④丁 ⑤戊", groups)
    assert row["blankAnswers"] == groups
    assert count_blank_slots(row["stem"]) == 5 and not row.get("answerNeedsReview")
    row = imported("两类为①和②。", "①甲 / 甲类②乙")
    assert row["blankAnswers"] == [["甲", "甲类"], ["乙"]]


@pytest.mark.parametrize(("stem", "key", "groups"), [
    ("两类为①和②。", "②乙；①甲", []),
    ("两类为②和①。", "②乙；①甲", []),
    ("两类为①和③。", "①甲；③乙", []),
    ("两类为①和②。", "①甲；①乙", []),
    ("两类为①和①。", "①甲", []),
    ("两类为①和②。", "①甲；②", []),
    ("两类为①和②。", "①甲；②______", []),
    ("两类为①和②。", "①甲；②乙；丙", []),
    ("两类为①和②。", "①甲；②乙", [["甲", "乙"], ["丙"]]),
    ("两类为①和②。", "①甲；②乙；③丙", []),
    ("两类为①和②。", "①甲；乙", []),
    ("两类为①和②。", "甲；乙", []),
    ("两类为①和②。", "①甲；②乙", [["乙"], ["甲"]]),
    ("两类为①和②。", "", []),
    ("两类为①和②。", "", [["甲"], ["乙"]]),
    ("两类为①和②，另有______。", "①甲；②乙", []),
    ("图中标注为①和②。", "①甲；②乙", []),
    ("〔DOCX 题图 F001〕标记为①和②。", "①甲；②乙", []),
])
def test_unproven_marker_order_never_invents_slots_or_reorders_keys(stem, key, groups):
    normalized, existing = normalize_blank_stem_and_answers(stem, key, groups)
    assert normalized == stem
    assert existing == groups
    assert blank_answer_warning(normalized, key, existing).startswith("填空答案待核对")
    row = imported(stem, key, groups)
    assert row.get("answerNeedsReview")
    if key:
        assert row["answer"] == key


@pytest.mark.parametrize("key", ["1、4、3、2", "1,4,3,2", "12，4，10，2", "1、 4、 3、 2"])
def test_single_order_key_cannot_be_interpreted_as_numbered_subanswers(key):
    row = imported("作业的执行顺序是______。", key)
    assert row["blankAnswers"] == [[key]] and not row.get("answerNeedsReview")
    assert row["answer"] == key
    assert split_multi_blank_answers(key, 4) == [[v.strip()] for v in key.replace("，", ",").replace("、", ",").split(",")]


def test_multiple_explicit_groups_never_replaced_by_inferred_single_sequence():
    groups = [["1"], ["4"], ["3"], ["2"]]
    row = imported("作业的执行顺序是______。", "1、4、3、2", groups)
    assert row["blankAnswers"] == groups and row.get("answerNeedsReview")
    assert split_multi_blank_answers("1、读 2、写", 2) == [["读"], ["写"]]
    assert split_multi_blank_answers("坐标(1,2)", 1) == []


@pytest.mark.parametrize("ending", ["。   ", "。\t", "。\u3000", "。  \n说明文字。", "。  后续说明。", ".  "])
def test_spacing_after_sentence_does_not_add_slots(ending):
    row = imported("调度方式是______" + ending, "抢占式")
    assert count_blank_slots(row["stem"]) == 1 and not row.get("answerNeedsReview")


def test_cli_reports_circled_mismatch_but_no_false_order_or_spacing_diagnostic(tmp_path):
    file = tmp_path / "fixture.txt"
    file.write_text("填空题\n1. 两类为______①______和②。\n答：①甲②乙\n"
                    "2. 顺序是______。  \n答：1、4、3、2\n"
                    "3. 两类为①和②。\n答：②乙；①甲\n", encoding="utf8")
    [warning] = inspect_file(file)["blankWarnings"]
    assert warning["question"] == "3" and warning["stemLine"] == 6 and warning["answerLine"] == 7


@pytest.mark.parametrize(("stem", "key", "count"), [
    ("功能有 ①______管理、②______管理、 ③ 管理、 ④ 管理。", "①甲  ②乙  ③ 丙  ④丁", 4),
    ("由______①、______②______ 、 ③ 三部分组成， ④ 是条件， ⑤ 还可共享。", "①甲 ②乙 ③丙 ④丁 ⑤戊", 5),
    ("分为：①  和  ②。", "①甲  ②乙", 2),
    ("条件为 ① ，结果为______②______。", "①甲\n②乙", 2),
    ("分为①和②。", "①甲 ②乙", 2),
])
def test_word_slot_shapes(stem, key, count):
    row = imported(stem, key)
    assert count_blank_slots(row["stem"]) == len(row["blankAnswers"]) == count
    assert not row.get("answerNeedsReview")


def test_only_the_first_numbered_run_is_a_form_later_labels_refer_to_it():
    stem = "由 ① 和 ② 两部分构成。 ① 记录总量。 ② 记录余量，结果可复用。"
    answer = "①甲  ②乙"
    row = imported(stem, answer)
    assert row["stem"] == "由 ①______ 和 ②______ 两部分构成。 ① 记录总量。 ② 记录余量，结果可复用。"
    assert row["blankAnswers"] == [["甲"], ["乙"]] and not row.get("answerNeedsReview")
    assert normalize_blank_stem_and_answers(row["stem"], answer, row["blankAnswers"]) == (row["stem"], row["blankAnswers"])


@pytest.mark.parametrize("stem", [
    "由 ① 和 ② 组成。 ①______ 是第三个空。",
    "由 ① 和 ② 组成。 ③ 为未知条件。",
    "选项①甲、②乙，选择______。",
    "选项①甲、②乙，以下说法正确的是谁？",
])
def test_additional_physical_slots_unknown_labels_and_choice_enumerations_require_review(stem):
    row = imported(stem, "①甲  ②乙")
    assert row["stem"] == stem and row.get("answerNeedsReview")


def test_explicit_single_order_does_not_turn_individual_numbers_into_synonyms():
    key = "1、4、3、2"
    row = imported("作业的执行顺序是______。", key, [["1", "4", "3", "2"]])
    assert row["blankAnswers"] == [[key]] and not row.get("answerNeedsReview")
    row = imported("作业的执行顺序是______。", key + "。")
    assert row["blankAnswers"] == [[key + "。"]] and not row.get("answerNeedsReview")
    aliases = [[key, "1,4,3,2"]]
    assert imported("执行顺序是______。", key, aliases)["blankAnswers"] == aliases
