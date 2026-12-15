"""Trace a question to a selected note section without using the note's local identity."""
import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.study import router
from modules.study.evidence import Evidence, material_evidence


def question(ref):
    return {"type": "short", "stem": f"说明 {ref} 中的算法。", "answer": "参考答案", "knowledgeIds": ["k1"],
            "evidenceId": ref, "materialSection": 99}


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)

    class Model:
        async def stream(self, prompt, usage, *, max_tokens):
            if isinstance(prompt[-1]["content"], str):
                yield '{"tool": "write_questions"}'
            else:
                yield json.dumps({"knowledge": [{"id": "k1", "title": "算法", "summary": "比较两种算法"}],
                                  "questions": [question("E2"), question("E1")]})

    app = FastAPI()
    app.include_router(router.create_router(get_job=None, conversation_id=None, children=None, messages=None,
                                            get_client=Model, vision_enabled=lambda: False))
    return TestClient(app)


def test_stream_maps_short_sections_by_evidence_instead_of_question_order_or_model_claim(client):
    sections = ["📚 FIFO\n\n先进先出", "LRU 最近最久未使用"]
    response = client.post("/api/study/questions/stream", json={
        "question_count": 2,
        "material": {"text": "\n\n".join(sections), "section_lengths": list(map(len, sections))},
    })
    assert response.status_code == 200
    assert "event: result\ndata: " in response.text
    result = response.text.split("event: result\ndata: ")[-1]
    assert [q["materialSection"] for q in json.loads(result)["questions"]] == [1, 0]


def test_long_sections_keep_their_original_index_across_unicode_chunk_boundaries():
    sections = [" " + "甲" * 2998 + "🧠乙", "丙\n"]
    refs = material_evidence("资料", "\n\n".join(sections), list(map(len, sections)))
    assert [(e.text, e.material_section) for e in refs] == [(sections[0][:-1], 0), ("乙", 0), ("丙\n", 1)]


def test_max_section_count_is_accepted_and_numbered_from_zero():
    material = router.StudyMaterial(text="\n\n".join(["甲"] * 128), section_lengths=[1] * 128)
    refs = material_evidence(material.title, material.text, material.section_lengths)
    assert [e.material_section for e in refs] == list(range(128))


def test_plain_material_and_non_material_evidence_never_receive_a_section_from_the_model():
    rows = material_evidence("讲义", "  " + "题" * 3000 + "尾\n")
    assert rows == [Evidence("讲义 · 第 1 段", "题" * 3000), Evidence("讲义 · 第 2 段", "尾")]
    for source in [*rows, Evidence("视频", "字幕", video_id="v"), Evidence("网页", "摘要", "https://example.com")]:
        normalized = router.normalize_question(question("E1"), {"E1": source}, {"k1": "k1"})
        assert normalized and "materialSection" not in normalized
    assert router.normalize_question(question("E2"), {"E1": rows[0]}, {"k1": "k1"}) is None


@pytest.mark.parametrize(("text", "lengths"), [
    ("甲", []), ("甲", [True]), ("甲", [1.0]), ("甲", ["1"]), ("甲", 1), ("甲", None),
    ("甲", [0]), ("甲", [-1]), ("甲\n\n乙", [2, 1]), ("甲\n\n乙", [1]), ("甲 \n乙", [1, 1]),
    ("😀\n\n乙", [2, 1]), pytest.param("\n\n".join(["甲"] * 129), [1] * 129, id="too-many-sections"),
])
def test_invalid_section_boundaries_fail_before_streaming(client, text, lengths):
    response = client.post("/api/study/questions/stream", json={"material": {"text": text, "section_lengths": lengths}})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"][:2] == ["body", "material"]
