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


def _diagram():
    import base64
    import io
    image = pytest.importorskip("PIL.Image")
    data = io.BytesIO()
    image.new("RGB", (20, 30), "blue").save(data, "PNG")
    return "data:image/png;base64," + base64.b64encode(data.getvalue()).decode()


def test_note_writer_uses_original_pixels_and_only_same_section_figures(monkeypatch):
    from types import SimpleNamespace
    from modules.llm.vision import VisionRouter

    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    diagram = _diagram()
    prompts = []

    class Vision:
        async def stream(self, messages, usage, *, max_tokens):
            prompts.append(messages)
            yield json.dumps({"questions": [
                {**question("E2"), "stem": "另一章不允许使用该图", "questionFigureEvidenceIds": ["E3"]},
                {**question("E1"), "stem": "观察题图，背景是什么颜色？"},
                {**question("E3"), "stem": "根据下图判断颜色", "explanationFigureEvidenceIds": ["E3"]},
                {**question("E1"), "stem": "根据下图判断颜色", "questionFigureEvidenceIds": ["E3"]},
                {**question("E2"), "stem": "独立问题", "explanationFigureEvidenceIds": ["E3"]},
            ]})

    client = VisionRouter(SimpleNamespace(config=SimpleNamespace()), Vision())
    app = FastAPI()
    app.include_router(router.create_router(get_job=None, conversation_id=None, children=None, messages=None,
                                            get_client=lambda: client, vision_enabled=lambda: True))
    sections = ["\n\u2601 $x=y$\n\n|甲|乙|\n|---|---|\n|1|2|\n", "```py\nif True:\n    print(1)\n```"]
    data = {"material": {"title": "private-title", "text": "\n\n".join(sections),
                         "section_lengths": list(map(len, sections)), "images": [
                             {"section": 0, "dataUrl": diagram, "alt": "蓝色图示"}]}}
    result = TestClient(app).post("/api/study/questions", json=data)
    assert result.status_code == 200
    content = prompts[0][-1]["content"]
    prompt = json.loads(content[0]["text"])
    assert all(s in prompt["可用证据"] for s in sections)
    assert "private-title" not in content[0]["text"]
    assert content[-1] == {"type": "image_url", "image_url": {"url": diagram}}
    body = result.json()
    [asset] = body["figureAssets"]
    assert (asset["mimeType"], asset["width"], asset["height"], asset["dataUrl"]) == ("image/png", 20, 30, diagram)
    first, second = body["questions"]
    assert first["materialSection"] == 0 and first["figureAssetIds"] == [asset["id"]]
    assert second["materialSection"] == 1 and "explanationFigureAssetIds" not in second


@pytest.mark.parametrize("wording", [
    {"passage": "如图所示，这是某次运行后的队列。"},
    {"options": [{"label": "A", "text": "下图中的队列"}, {"label": "B", "text": "空队列"}]},
])
def test_text_only_note_rejects_missing_question_figure_in_passage_or_option(wording):
    refs = {"E1": Evidence("选段 1", "队列具有先进先出的特点。", material_section=0)}
    row = {**question("E1"), "type": "reading", "passage": "阅读队列示例。", "answer": "A",
           "options": [{"label": "A", "text": "队列"}, {"label": "B", "text": "栈"}], **wording}
    with pytest.raises(router.HTTPException) as error:
        router.parse_answer(json.dumps({"questions": [row]}), refs, 1, set())
    assert error.value.status_code == 422


def test_unsupported_note_images_are_never_silently_discarded(client):
    data = {"material": {"text": "甲", "section_lengths": [1], "images": [{"section": 0, "dataUrl": _diagram()}]}}
    response = client.post("/api/study/questions", json=data)
    assert response.status_code == 422 and "视觉模型" in response.json()["detail"]
    response = client.post("/api/study/questions/stream", json=data)
    assert "event: error" in response.text and "视觉模型" in response.text and "event: result" not in response.text


def test_image_requires_a_real_section_and_boundaries(client):
    image = {"section": 1, "dataUrl": _diagram()}
    for bounds in ({"section_lengths": [1]}, {}):
        data = {"material": {"text": "甲", "images": [image], **bounds}}
        assert client.post("/api/study/questions", json=data).status_code == 422
