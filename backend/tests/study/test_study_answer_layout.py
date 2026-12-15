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
