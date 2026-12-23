import json

import pytest

from modules.study import router
from modules.study.answer_layout import apply_answer_layout
from modules.study.evidence import Evidence, FrameImage, VideoFrame
from modules.study.recall.ai_import import SYSTEM_PROMPT, normalize_batch
from modules.study.recall.study_agent import QUESTION_PROMPT, parse_generated_questions


def row(**changes):
    return {
        "type": "calculation", "stem": "求平均周转时间。", "answer": "3.5",
        "answerSource": "source", "knowledgeIds": ["k1"], "evidenceId": "E1",
        "answerLayout": {"components": ["paper", "timeline"], "refs": ["stem"], "placement": "side"},
        **changes,
    }


def bank(item):
    return json.dumps({"knowledge": [{"id": "k1", "title": "调度", "summary": "调度计算"}],
                       "questions": [item], "hasMore": False})


def test_layout_is_optional_in_all_question_prompts_and_round_trips_three_paths():
    for prompt in (router.SYSTEM, SYSTEM_PROMPT, QUESTION_PROMPT):
        assert '"answerLayout"' in prompt and "figure:0" in prompt
    raw = bank(row())
    imported = normalize_batch(raw)["questions"][0]
    generated, skipped = parse_generated_questions(raw, {"k1": "point"}, {"calculation"})
    questions, _, _ = router.parse_answer(raw, {"E1": Evidence("来源", "调度")}, 1, {"calculation"})
    assert skipped == 0
    for item in (imported, generated[0], questions[0]):
        assert item["answerLayout"] == row()["answerLayout"]
        assert item["answer"] == "3.5"
        assert item["type"] == "calculation"


@pytest.mark.parametrize("bad", [
    None, 12, {}, {"components": [["table"]]}, {"components": ["script"]}, {"components": ["paper", "paper"]},
    {"components": ["paper"], "refs": ["answer"]}, {"components": ["table"], "refs": [{}]},
    {"components": ["timeline"], "placement": "hidden"}, {"components": ["table"], "answer": "secret"},
    {"components": ["table"], "refs": ["figure:0"]}, {"components": ["paper"], "refs": ["stem", "stem"]},
])
def test_invalid_hints_cannot_change_or_discard_the_exercise(bad):
    raw = bank(row(answerLayout=bad))
    imported = normalize_batch(raw)["questions"][0]
    questions, _, _ = router.parse_answer(raw, {"E1": Evidence("来源", "调度")}, 1, {"calculation"})
    for item in (imported, questions[0]):
        assert "answerLayout" not in item
        assert item["answer"] == "3.5"
        assert item["stem"] == row()["stem"]


def test_wrong_question_type_ignores_a_well_formed_hint():
    item = row(type="choice", answer="B", options=[{"label": "A", "text": "1"}, {"label": "B", "text": "2"}])
    q = normalize_batch(bank(item))["questions"][0]
    assert "answerLayout" not in q
    assert q["answer"] == "B" and q["options"] == item["options"]


def test_layout_cannot_refer_to_an_explanation_or_missing_word_figure(tmp_path):
    hint = {"components": ["drawing"], "refs": ["figure:0"]}
    refs = {"E1": Evidence("题图", "时序", video_id="v", frame=VideoFrame(tmp_path, tmp_path / "a.jpg", 0, 0),
                           shown_image=FrameImage("data:image/jpeg;base64,AA==", 1, 1, 1))}
    for field, accepted in [("questionFigureEvidenceIds", True), ("explanationFigureEvidenceIds", False)]:
        questions, _, _ = router.parse_answer(bank(row(answerLayout=hint, **{field: ["E1"]})), refs, 1, set())
        assert ("answerLayout" in questions[0]) is accepted
    docx = normalize_batch(bank(row(answerLayout=hint, figureRefs=["F1"])), allow_figures=True)["questions"][0]
    assert docx["answerLayout"] == hint
    docx["explanationFigureAssetIds"] = ["F1"]
    apply_answer_layout(docx, docx["answerLayout"])
    assert "answerLayout" not in docx


def test_ordinary_quiz_carries_tools_alongside_regular_questions():
    for prompt in (router.SYSTEM, SYSTEM_PROMPT, QUESTION_PROMPT):
        assert '"workbench"' in prompt and '"terminal"' in prompt and '"files"' in prompt
    sheet = {"title": "日志筛选", "layout": "side", "blocks": [
        {"kind": "terminal", "label": "查看日志", "files": [
            {"name": "app.log", "content": "ERROR 1", "editable": False}]}]}
    task = row(type="short", stem="从 app.log 中筛选 ERROR 行。", answer="grep ERROR app.log", workbench=sheet)
    data = json.loads(bank(task))
    data["questions"].append(row())
    raw = json.dumps(data)
    imported = normalize_batch(raw)["questions"]
    generated, skipped = parse_generated_questions(raw, {"k1": "point"}, {"short", "calculation"})
    questions, _, _ = router.parse_answer(raw, {"E1": Evidence("来源", "调度")}, 2, {"short", "calculation"})
    assert skipped == 0
    for first, second in (imported, generated, questions):
        assert first["workbench"] == {**sheet, "task": task["stem"]}
        assert first["answer"] == task["answer"] and first["type"] == "short"
        assert "workbench" not in second and second["answerLayout"] == row()["answerLayout"]


def test_original_stem_wins_and_invalid_tools_never_replace_native_answers():
    from modules.study.workbench import attach_to_question

    hint = {"title": "构树", "task": "另一个题干", "layout": "top",
            "blocks": [{"kind": "tree", "label": "插入", "values": [8, 2, 9]}]}
    question = row(type="short", stem="插入 8、2、9。")
    accepted = dict(question)
    attach_to_question(accepted, hint)
    assert accepted["workbench"]["task"] == question["stem"]
    for other in ({"type": "choice"}, {"type": "code"}, {"type": "proof"}, {"cloze": {"text": "..."}},
                  {"visual": {"assetId": "a"}}, {"figureAssetIds": ["a"]}, {"figureRefs": ["F1"]},
                  {"options": ["A"]}, {"programming": {"tests": [1]}}, {"passage": "材料"}):
        item = {**question, **other}
        attach_to_question(item, hint)
        assert item == {**question, **other}
    for bad in (None, [], {"blocks": []}, {**hint, "answer": "泄露"}, {**hint, "blocks": [{"kind": "html"}]},
                {**hint, "blocks": [{"kind": "text", "label": "答案", "placeholder": "回答"}]}):
        item = dict(question)
        attach_to_question(item, bad)
        assert item == question
