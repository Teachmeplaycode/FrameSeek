"""FrameSeek generates native Recall study sets using only available learning evidence."""
import asyncio
import base64
import json

import cv2
import numpy as np
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.llm import LLMError
from modules.screentext.task import ScreenText
from modules.study import router
from modules.transcript import Transcript
from modules.transcript.asr import Segment
from modules.video_source import ResolvedVideo


def cached_frame(job, index):
    pixels = np.full((8, 12, 3), (40 + 15 * index, 90, 150), dtype=np.uint8)
    ok, encoded = cv2.imencode(".jpg", pixels)
    assert ok
    data = encoded.tobytes()
    job.slots[index].status = "ok"
    job.frame_path(index).write_bytes(data)
    return f"data:image/jpeg;base64,{base64.b64encode(data).decode('ascii')}"


def generated(count=3):
    return {
        "knowledge": [
            {"id": "k1", "title": "线性方程", "summary": "先消去未知数后回代",
             "keyPoints": ["消元后再回代"], "terms": ["消元", "并不存在的术语"], "related": ["k2", "missing"]},
            {"id": "k2", "title": "回代", "summary": "把求出的值代回初始方程", "prerequisites": ["k1"]},
        ],
        "questions": [
            {"type": "choice", "stem": f"哪一步能消去未知数（练习 {index}）？",
             "options": [{"label": "A", "text": "消元"}, {"label": "B", "text": "检查结果"}],
             "answer": "A", "evidenceId": "E1", "knowledgeIds": ["k1", "missing"], "explanation": "先消元再回代"}
            for index in range(count)
        ],
    }


class FakeModel:
    def __init__(self, response):
        self.response = response
        self.calls = []
        self.closed = False

    async def stream(self, prompt, _usage, *, max_tokens):
        self.calls.append((prompt, max_tokens))
        response = json.dumps(self.response, ensure_ascii=False)
        yield response[:50]
        yield response[50:]

    async def aclose(self):
        self.closed = True


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setattr(router.visitors, "enabled", lambda: False)
    monkeypatch.setattr(router, "web_enabled", lambda: True)
    video = ResolvedVideo("bilibili", "test-video", "https://www.bilibili.com/video/test", "线性方程教程", 90, [])
    job = FrameJob("session-1", video, None, tmp_path / "session-1", count=2)
    job.transcript = Transcript("done", segments=[Segment(12, 20, "先消去未知数后回代")])

    def get_job(session_id):
        if session_id != job.id:
            raise HTTPException(404, "任务不存在")
        return job

    model = FakeModel(generated())
    api = FastAPI()
    api.include_router(router.create_router(
        get_job=get_job, conversation_id=lambda _: job.id, children=lambda _: (),
        messages=lambda _: [{"role": "assistant", "content": "之后可以检查结果。", "events": [
            {"type": "assistant.observation.delta", "delta": "回代时保留原式。"},
        ]}], get_client=lambda: model, vision_enabled=lambda: True,
    ))
    return TestClient(api), model, job


@pytest.mark.parametrize("kind", ["bank", "material"])
def test_inspection_routes_original_content_without_generating_questions(setup, kind):
    client, model, _ = setup
    model.response = kind
    request = {"material": {"title": "操作系统", "text": "一、简答题\n1.\n简述进程和线程的区别。"}}
    result = client.post("/api/study/documents/inspect", json=request)
    assert result.status_code == 200 and result.json() == {"kind": kind}
    assert len(model.calls) == 1
    assert json.loads(model.calls[0][0][1]["content"]) == request["material"]


def test_inspection_rejects_ambiguous_model_output_and_public_access(setup, monkeypatch):
    client, model, _ = setup
    request = {"material": {"text": "第一章 调度"}}
    assert client.post("/api/study/documents/inspect", json=request).status_code == 502
    monkeypatch.setattr(router.visitors, "enabled", lambda: True)
    assert client.post("/api/study/documents/inspect", json=request).status_code == 403
    assert len(model.calls) == 1


def test_video_and_material_produce_a_capped_native_learning_set(setup):
    client, model, _ = setup
    result = client.post("/api/study/questions", json={
        "session_id": "session-1", "question_count": 2, "instruction": "增加回代过程的理解题",
        "material": {"title": "补充讲义", "text": "代回原式能验证解的正确性。"},
        "previous_questions": ["上轮题干"],
    })
    assert result.status_code == 200
    data = result.json()
    assert data["title"] == "线性方程教程"
    assert data["sourceFile"] == "线性方程教程.txt"
    assert len(data["questions"]) == 2 and not data["importWarnings"]
    assert "00:12 原声" in data["text"] and "补充讲义" in data["text"] and "回代时保留原式" in data["text"]
    assert len(model.calls) == 1
    prompt = json.loads(model.calls[0][0][1]["content"][0]["text"])
    assert prompt["本轮出题要求"] == "增加回代过程的理解题"
    assert prompt["上轮题干（修订时参考）"] == ["上轮题干"]
    first, second = data["knowledge"]
    assert first["related"] == [second["id"]]
    assert second["prerequisites"] == [first["id"]]
    assert first["terms"] == ["消元"]
    assert data["questions"][0]["knowledgeIds"] == [first["id"]]
    assert data["questions"][0]["reference"]["url"] == "https://www.bilibili.com/video/test"


def test_accepts_material_only_and_explicitly_reports_partial_result(setup):
    client, model, _ = setup
    model.response["questions"] = model.response["questions"][:1] * 2
    result = client.post("/api/study/questions", json={
        "question_count": 3, "material": {"title": "习题讲义", "text": "先消元再回代。"},
    })
    assert result.status_code == 200
    data = result.json()
    assert data["title"] == "习题讲义"
    assert len(data["questions"]) == 1 and "1 道" in data["importWarnings"][0]
    assert "reference" not in data["questions"][0]


@pytest.mark.parametrize("transcript,screen_text", [("", ""), ("先消去未知数后回代。" * 20, "消元步骤")],
                         ids=["no-transcript", "long-transcript-and-screen-text"])
def test_video_transfers_sampled_frames_even_with_screen_text_and_long_transcript(setup, transcript, screen_text):
    client, model, job = setup
    job.transcript.segments = [Segment(12, 20, transcript)] if transcript else []
    if screen_text:
        job.screentext = ScreenText("done", segments=[Segment(12, 20, screen_text)])
    picture = cached_frame(job, 0)
    result = client.post("/api/study/questions", json={"session_id": job.id, "question_count": 1})
    assert result.status_code == 200
    parts = model.calls[0][0][1]["content"]
    refs = json.loads(parts[0]["text"])["已提供的画面证据"]
    ref = next(iter(refs))
    assert parts[1]["text"].startswith(f"{ref} [画面 1]")
    assert parts[2]["image_url"]["url"] == picture
    assert "画面" in result.json()["text"]


def test_model_figures_are_attached_to_the_appropriate_questions_and_reused(setup):
    client, model, job = setup
    first, second = cached_frame(job, 0), cached_frame(job, 1)
    model.response["questions"][0].update(
        stem="观察题图，哪一步能消去未知数？", evidenceId="E2",
        questionFigureEvidenceIds=["E2"], explanationFigureEvidenceIds=["E2", "E3"],
    )
    model.response["questions"][1].update(
        stem="根据上图，哪一步能验证解？", evidenceId="E3", questionFigureEvidenceIds=["E2"],
    )

    result = client.post("/api/study/questions", json={"session_id": job.id, "question_count": 2})
    assert result.status_code == 200
    data = result.json()
    one, two = data["questions"]
    question_asset, explanation_asset = data["figureAssets"]
    assert question_asset["dataUrl"] == first and explanation_asset["dataUrl"] == second
    assert (question_asset["mimeType"], question_asset["width"], question_asset["height"]) == ("image/jpeg", 12, 8)
    assert one["figureAssetIds"] == two["figureAssetIds"] == [question_asset["id"]]
    assert one["explanationFigureAssetIds"] == [explanation_asset["id"]]
    assert "explanationFigureAssetIds" not in two
    assert one["reference"]["title"].endswith("00:22 画面")


def test_cross_video_or_incomplete_figure_refs_do_not_create_broken_cards_or_orphan_images(conversation_setup):
    client, model, jobs, *_ = conversation_setup
    cached_frame(jobs["session-1"], 0)
    cached_frame(jobs["session-2"], 0)
    sample = model.response["questions"][0]
    model.response["questions"] = [
        {**sample, "stem": f"观察题图完成第 {index} 道题", "questionFigureEvidenceIds": refs}
        for index, refs in enumerate((["E2", "E4"], ["E2", "E999"], ["E2", "E3"], []))
    ] + [sample]
    result = client.post("/api/study/questions", json={"session_ids": ["session-1", "session-2"], "question_count": 2})
    assert result.status_code == 200
    data = result.json()
    assert [question["stem"] for question in data["questions"]] == [sample["stem"]]
    assert "1 道" in data["importWarnings"][0]
    assert "figureAssets" not in data


def test_failed_multi_image_registration_preserves_budget_for_valid_questions(setup, monkeypatch):
    client, model, job = setup
    cached_frame(job, 0)
    second = cached_frame(job, 1)
    monkeypatch.setattr(router, "MAX_STUDY_IMAGE_BYTES", job.frame_path(1).stat().st_size)
    model.response["questions"] = model.response["questions"][:2]
    model.response["questions"][0].update(stem="观察两幅题图", questionFigureEvidenceIds=["E2", "E3"])
    model.response["questions"][1].update(questionFigureEvidenceIds=["E3"])
    result = client.post("/api/study/questions", json={"session_id": job.id, "question_count": 2})
    assert result.status_code == 200
    data = result.json()
    assert len(data["questions"]) == len(data["figureAssets"]) == 1
    assert data["figureAssets"][0]["dataUrl"] == second
    assert data["questions"][0]["figureAssetIds"] == [data["figureAssets"][0]["id"]]


def test_material_generated_questions_keep_existing_text_handling(setup):
    client, model, _ = setup
    model.response["questions"][0]["stem"] = "如图所示是教材常见的提示词。读完说明后，哪一步应先执行？"
    result = client.post("/api/study/questions", json={"material": {"text": "先消元再回代。"}, "question_count": 1})
    assert result.status_code == 200
    assert "figureAssets" not in result.json()


@pytest.mark.parametrize("valid_picture", [True, False])
def test_nearby_narration_frame_is_only_explanation_material(setup, valid_picture):
    client, model, job = setup
    picture = cached_frame(job, 0)
    job.slots[0].time = 16.0
    if not valid_picture:
        job.frame_path(0).write_bytes(b"not a JPEG")
    result = client.post("/api/study/questions", json={"session_id": job.id, "question_count": 1})
    assert result.status_code == 200
    data = result.json()
    question = data["questions"][0]
    assert "figureAssetIds" not in question
    if valid_picture:
        asset, = data["figureAssets"]
        assert asset["dataUrl"] == picture and question["explanationFigureAssetIds"] == [asset["id"]]
    else:
        assert "figureAssets" not in data and "explanationFigureAssetIds" not in question
        assert not any(part["type"] == "image_url" for part in model.calls[0][0][1]["content"])


def test_rejects_unknown_evidence_and_invalid_counts(setup):
    client, model, job = setup
    assert client.post("/api/study/questions", json={"question_count": 31, "session_id": job.id}).status_code == 422
    assert client.post("/api/study/questions", json={"question_count": 0, "session_id": job.id}).status_code == 422
    assert client.post("/api/study/questions", json={"question_count": 4, "session_id": "missing"}).status_code == 404
    assert not model.calls
    for question in model.response["questions"]:
        question["evidenceId"] = "E999"
    result = client.post("/api/study/questions", json={"session_id": job.id, "question_count": 1})
    assert result.status_code == 422 and "没有生成可用" in result.json()["detail"]


def test_public_demo_does_not_expose_personal_study_generation(setup, monkeypatch):
    client, model, job = setup
    monkeypatch.setattr(router.visitors, "enabled", lambda: True)
    assert client.post("/api/study/questions", json={"question_count": 3, "session_id": job.id}).status_code == 403
    assert not model.calls


def test_explicit_web_topic_generates_questions_with_search_references(setup, monkeypatch):
    client, model, _ = setup
    calls = []

    async def search(query, *, limit):
        calls.append((query, limit))
        return [
            router.web.SearchResult("无效地址", "javascript:example()", "无效摘要"),
            router.web.SearchResult("空摘要", "https://example.org/empty", "   "),
            router.web.SearchResult("线性方程讲义", "https://example.org/equations", "先消元再回代。" + "字" * 1200),
            router.web.SearchResult("重复材料", "https://example.org/equations", "重复摘要"),
        ]

    monkeypatch.setattr(router.web, "search", search)
    result = client.post("/api/study/questions", json={
        "topic": "  线性方程  ", "web": True, "question_count": 1, "instruction": "生成一道选择题",
    })
    assert result.status_code == 200
    assert calls == [("线性方程", 6)]
    data = result.json()
    assert data["title"] == "线性方程" and not data["importWarnings"]
    assert data["questions"][0]["reference"] == {
        "title": "网页摘要 · 线性方程讲义", "url": "https://example.org/equations",
    }
    assert "重复摘要" not in data["text"] and "无效摘要" not in data["text"]
    assert len(data["text"].split("】", 1)[1]) == 1000
    assert json.loads(model.calls[0][0][1]["content"][0]["text"])["出题主题"] == "线性方程"


def test_web_search_is_opt_in_and_receives_only_explicit_topic(setup, monkeypatch):
    client, _, job = setup
    queries = []

    async def search(query, *, limit):
        queries.append(query)
        return [router.web.SearchResult("线性方程", "https://example.org/equations", "消元和回代")]

    monkeypatch.setattr(router.web, "search", search)
    request = {
        "session_id": job.id, "question_count": 1, "topic": "线性方程", "instruction": "本地出题要求",
        "previous_questions": ["本地题目"], "material": {"text": "本地资料"},
    }
    local = client.post("/api/study/questions", json=request)
    assert local.status_code == 200 and not queries
    assert "网页摘要" not in local.json()["text"]
    web = client.post("/api/study/questions", json={**request, "web": True})
    assert web.status_code == 200 and queries == ["线性方程"]
    assert "网页摘要" in web.json()["text"] and "本地资料" in web.json()["text"]


@pytest.mark.parametrize("fields", [
    {"topic": "线性方程"},
    {"web": True, "topic": "   "},
    {"web": True, "topic": "长" * 301},
    {"web": "true", "topic": "线性方程"},
])
def test_web_only_requests_require_valid_topic_and_explicit_opt_in(setup, monkeypatch, fields):
    client, model, _ = setup

    async def search(*args, **kwargs):
        pytest.fail("Invalid study input must not be sent to search providers")

    monkeypatch.setattr(router.web, "search", search)
    assert client.post("/api/study/questions", json=fields).status_code == 422
    assert not model.calls


@pytest.mark.parametrize("mode,status,detail", [
    ("empty", 422, "没有找到可用于出题的网页摘要"),
    ("provider error", 503, "网页搜索暂时不可用"),
    ("timeout", 503, "网页搜索暂时不可用"),
    ("disabled", 503, "网页搜索已在设置中关闭"),
])
def test_search_errors_are_actionable_and_fall_back_to_local_evidence(setup, monkeypatch, mode, status, detail):
    client, model, _ = setup

    async def search(query, *, limit):
        if mode == "empty":
            return []
        if mode == "timeout":
            await asyncio.sleep(1)
        if mode == "disabled":
            pytest.fail("The backend web switch disables provider calls")
        raise router.web.WebError("upstream private diagnostic")

    monkeypatch.setattr(router.web, "search", search)
    monkeypatch.setattr(router, "web_enabled", lambda: mode != "disabled")
    if mode == "timeout":
        monkeypatch.setattr(router, "WEB_SEARCH_TIMEOUT", 0)
    request = {"topic": "线性方程", "web": True, "question_count": 1}
    result = client.post("/api/study/questions", json=request)
    assert result.status_code == status and detail in result.json()["detail"]
    assert "upstream private diagnostic" not in result.text and not model.calls

    result = client.post("/api/study/questions", json={**request, "material": {"text": "先消元再回代。"}})
    assert result.status_code == 200 and len(model.calls) == 1
    assert detail in result.json()["importWarnings"][0]
    assert "本次使用已有学习资料" in result.json()["importWarnings"][0]


@pytest.fixture
def conversation_setup(setup, tmp_path):
    _, model, first = setup
    jobs = {first.id: first}
    for session_id, title, transcript in [
        ("session-2", "特征值讲义", "求行列式等于零"),
        ("child-1", "第一份补充视频", "检查线性方程解"),
        *[(f"child-{index}", f"补充视频 {index}", f"补充内容 {index}") for index in range(2, 9)],
    ]:
        video = ResolvedVideo("bilibili", session_id, f"https://www.bilibili.com/video/{session_id}", title, 90, [])
        job = FrameJob(session_id, video, None, tmp_path / session_id, count=2)
        job.transcript = Transcript("done", segments=[Segment(12, 20, transcript)])
        jobs[session_id] = job
    job_reads = []
    history_reads = []
    denied = set()

    def get_job(session_id):
        job_reads.append(session_id)
        if session_id in denied:
            raise HTTPException(403, "没有会话权限")
        if session_id not in jobs:
            raise HTTPException(404, "任务不存在")
        return jobs[session_id]

    def messages(session_id):
        history_reads.append(session_id)
        return [{"role": "assistant", "content": f"{session_id} 的历史发现。"}]

    model_calls = []
    alternate = FakeModel(generated())

    def resolve_model(source):
        model_calls.append(source)
        return alternate, source == "recall-ollama"

    api = FastAPI()
    api.include_router(router.create_router(
        get_job=get_job, conversation_id=lambda key: first.id if key.startswith("child-") else key,
        children=lambda key: [f"child-{index}" for index in range(1, 9)] if key == first.id else [],
        messages=messages, get_client=lambda: model, vision_enabled=lambda: True, resolve_model=resolve_model,
    ))
    return TestClient(api), model, jobs, job_reads, history_reads, denied, alternate, model_calls


def test_study_combines_selected_conversations_without_repeating_sources(conversation_setup):
    client, model, _, job_reads, history_reads, *_ = conversation_setup
    model.response["questions"][1]["evidenceId"] = "E3"
    result = client.post("/api/study/questions", json={
        "session_id": "session-1", "session_ids": ["session-1", "child-1", "session-2", "session-2"],
        "question_count": 2,
    })
    assert result.status_code == 200
    data = result.json()
    assert data["title"] == "线性方程教程等 2 个对话"
    assert history_reads == ["session-1", "session-2"]
    assert len(job_reads) == len(set(job_reads)) == router.MAX_SOURCES
    assert data["text"].count("检查线性方程解") == 1
    assert data["text"].count("求行列式等于零") == 1
    assert "session-1 的历史发现" in data["text"] and "session-2 的历史发现" in data["text"]
    assert data["questions"][1]["reference"]["url"] == "https://www.bilibili.com/video/session-2"


def test_grouped_videos_share_the_same_frame_budget(conversation_setup):
    client, model, jobs, job_reads, *_ = conversation_setup
    for job in jobs.values():
        for slot in job.slots:
            cached_frame(job, slot.index)

    result = client.post("/api/study/questions", json={
        "session_ids": ["session-1", "session-2"], "question_count": 1,
    })
    assert result.status_code == 200
    parts = model.calls[0][0][1]["content"]
    assert sum(part["type"] == "image_url" for part in parts) == router.MAX_SOURCES
    labels = [part["text"] for part in parts[1:] if part["type"] == "text"]
    for session_id in job_reads:
        assert sum(f" {jobs[session_id].video.title} · " in label for label in labels) == 1


def test_selected_and_root_conversation_permissions_are_required(conversation_setup):
    client, model, _, _, history_reads, denied, *_ = conversation_setup
    denied.add("session-1")
    for selected in (["session-2", "session-1"], ["child-1"]):
        result = client.post("/api/study/questions", json={"session_ids": selected})
        assert result.status_code == 403
    assert not history_reads and not model.calls


@pytest.mark.parametrize("fields", [
    {"session_ids": ["session-1"] * 9},
    {"session_ids": ["  "]},
    {"session_id": "session-1", "session_ids": [f"child-{index}" for index in range(1, 9)]},
    {"question_types": ["not_a_question_type"]},
    {"model_source": "implicit"},
])
def test_new_settings_reject_invalid_values_before_generation(conversation_setup, fields):
    client, model, _, job_reads, history_reads, _, alternate, model_calls = conversation_setup
    assert client.post("/api/study/questions", json=fields).status_code == 422
    assert not job_reads and not history_reads and not model.calls and not model_calls and not alternate.calls


@pytest.mark.parametrize("allowed,expected", [
    (["single_choice"], [("choice", "A"), ("choice", "B")]),
    (["multiple_choice"], [("choice", "AB")]),
    (["multiple_choice", "true_false"], [("choice", "AB"), ("true_false", "√")]),
    (["choice"], [("choice", "A"), ("choice", "AB"), ("choice", "B")]),
])
def test_validates_selected_question_types_and_choice_answer_cardinality(setup, allowed, expected):
    client, model, _ = setup
    sample = model.response["questions"][0]
    model.response["questions"] = [
        {**sample, "type": kind, "answer": answer, "stem": f"不同候选题干 {index}"}
        for index, (kind, answer) in enumerate([
            ("choice", "A"), ("choice", "B, A"), ("true_false", "√"),
            ("single_choice", "B"), ("multiple_choice", "A A"), ("single_choice", "AB"),
        ])
    ]
    result = client.post("/api/study/questions", json={
        "material": {"text": "线性方程讲义"}, "question_types": allowed, "question_count": 4,
        "instruction": "选错的题型也要生成",
    })
    assert result.status_code == 200
    data = result.json()
    assert [(question["type"], question["answer"]) for question in data["questions"]] == expected
    assert f"{len(expected)} 道" in data["importWarnings"][0]
    assert json.loads(model.calls[0][0][1]["content"][0]["text"])["允许题型"] == allowed


def test_rejects_output_when_none_of_the_selected_types_pass_validation(setup):
    client, _, job = setup
    result = client.post("/api/study/questions", json={"session_ids": [job.id], "question_types": ["drawing"]})
    assert result.status_code == 422 and "指定题型" in result.json()["detail"]


@pytest.mark.parametrize("source,has_images", [("frameseek", True), ("recall-api", False), ("recall-ollama", True)])
def test_model_selection_uses_selected_clients_vision_capability(conversation_setup, source, has_images):
    client, default, jobs, _, _, _, alternate, model_calls = conversation_setup
    frame_job = jobs["session-2"]
    cached_frame(frame_job, 0)
    result = client.post("/api/study/questions", json={
        "session_ids": [frame_job.id], "question_count": 1, "model_source": source,
    })
    assert result.status_code == 200
    active = default if source == "frameseek" else alternate
    assert model_calls == ([] if active is default else [source])
    assert not default.closed and alternate.closed == (active is alternate)
    assert len(active.calls) == 1
    parts = active.calls[0][0][1]["content"]
    assert any(part["type"] == "image_url" for part in parts) is has_images


def test_ollama_generation_redacts_upstream_response_and_closes_client(conversation_setup, monkeypatch):
    client, default, _, _, _, _, alternate, model_calls = conversation_setup

    async def stream(*args, **kwargs):
        if not alternate.closed:
            raise LLMError("upstream", "private upstream body")
        yield ""

    monkeypatch.setattr(alternate, "stream", stream)
    result = client.post("/api/study/questions", json={
        "material": {"text": "讲义"}, "model_source": "recall-ollama", "question_count": 1,
    })
    assert result.status_code == 422
    assert "Ollama 出题失败" in result.json()["detail"] and "private upstream body" not in result.text
    assert model_calls == ["recall-ollama"] and alternate.closed and not default.calls


def stream_events(response):
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    return [(packet.splitlines()[0].removeprefix("event: "), json.loads(packet.splitlines()[1].removeprefix("data: ")))
            for packet in response.text.strip().split("\n\n") if packet.startswith("event: ")]


def sequence(monkeypatch, model, replies):
    pending = iter(replies)
    prompts = []

    async def respond(messages, usage, *, max_tokens, **kwargs):
        prompts.append(messages)
        usage.reasoning = "PRIVATE-REASONING"
        value = next(pending)
        yield json.dumps(value, ensure_ascii=False)

    monkeypatch.setattr(model, "stream", respond)
    return prompts


def test_agent_reads_evidence_observes_checks_and_never_exposes_model_reasoning(setup, monkeypatch):
    client, model, _ = setup
    prompts = sequence(monkeypatch, model, [
        {"tool": "read_evidence", "refs": ["E1"]},
        {"tool": "write_questions", "focus": "重点检查回代过程"},
        {"questions": []}, generated(2),
    ])
    response = client.post("/api/study/questions/stream", json={
        "material": {"text": "先消元，再回代并检查等式"}, "question_count": 2,
    })
    events = stream_events(response)
    tools = [data["tool"] for event, data in events if event == "step" and data["status"] == "done"]
    assert tools == ["read_sources", "plan", "read_evidence", "plan", "write_questions",
                     "check_questions", "write_questions", "check_questions"]
    observations = [entry["text"] for event, entry in events if event == "observation"]
    assert any("先消元，再回代" in message for message in observations)
    assert any("重点检查回代过程" in message for message in observations)
    assert any("已通过校验" in message for message in observations)
    assert events.index(next(item for item in events if item[0] == "observation")) < next(
        i for i, (event, data) in enumerate(events) if event == "step" and data["tool"] == "write_questions")
    assert "PRIVATE-REASONING" not in response.text
    assert "先消元，再回代并检查等式" in json.loads(prompts[1][-1]["content"])["观察结果"][0]["E1"]
    assert "上次校验反馈，请修正" in json.loads(prompts[-1][-1]["content"][0]["text"])["本轮工作单"]
    assert events[-1][0] == "result" and len(events[-1][1]["questions"]) == 2


def test_agent_revises_only_selected_question_and_keeps_graph_and_figures(setup, monkeypatch):
    client, model, _ = setup
    original = {"id": "first", "type": "short", "stem": "请观察题图解题。", "answer": "消元",
                "figureAssetIds": ["old-frame"], "explanationFigureAssetIds": ["old-solution"], "knowledgeIds": ["old-k"]}
    old2 = {"id": "second", "type": "short", "stem": "第二个练习？", "answer": "回代"}
    plan = {"tool": "write_questions", "layout": ["keep:1", "revise:2"], "focus": "第二题改难一些"}
    bad = generated(1)
    bad["questions"][0]["slot"] = 1
    # A real provider numbers this single returned item from 1 although its destination is question 2.
    prompts = sequence(monkeypatch, model, [plan, bad])
    response = client.post("/api/study/questions/stream", json={
        "question_count": 2, "instruction": "只改第二题", "history": [{"role": "user", "content": "重视回代"}],
        "previous_bank": {"title": "第一次练习", "questions": [original, old2], "knowledge": [
            {"id": "old-k", "title": "消元", "summary": "消去未知数", "related": ["graph-neighbor"]},
            {"id": "graph-neighbor", "title": "回代", "summary": "把数值回代"}]},
    })
    events = stream_events(response)
    kind, result = events[-1]
    assert kind == "result" and result["questions"][0] == original
    assert len(result["questions"]) == 2 and result["questions"][1]["id"] != "second"
    assert result["revisionSummary"] == "已修订第 2 题，沿用 1 道原题。本版共 2 题。"
    assert result["revisionOps"] == [
        {"op": "keep", "sourceIndex": 1, "sourceId": "first", "targetIndex": 1},
        {"op": "revise", "sourceIndex": 2, "sourceId": "second", "targetIndex": 2},
    ]
    assert not result.get("figureAssets")
    assert {row["id"] for row in result["knowledge"]} >= {"old-k", "graph-neighbor"}
    new_prompt = json.loads(prompts[1][-1]["content"][0]["text"])["本轮工作单"]
    assert new_prompt["题位"][0]["待修订原题"]["stem"] == old2["stem"] and len(new_prompt["题位"]) == 1
    assert new_prompt["对话历史"][0]["content"] == "重视回代"
    assert len(prompts) == 2
    assert "已完成题干（避免重复）" not in new_prompt
    assert "上轮题干（修订时参考）" not in json.loads(prompts[1][-1]["content"][0]["text"])
    assert '"slot":2' in prompts[1][0]["content"]


def test_agent_stops_invalid_plan_and_rejects_public_and_denied_access(conversation_setup, monkeypatch):
    client, model, *rest = conversation_setup
    prompts = sequence(monkeypatch, model, [{"tool": "bogus"}] * 4)
    req = {"question_count": 1, "session_id": "session-1"}
    events = stream_events(client.post("/api/study/questions/stream", json=req))
    assert len(prompts) == 4 and events[-1][0] == "error" and events[-1][1]["status"] == 422
    assert not any(event == "result" for event, data in events)
    rest[3].add("session-1")
    assert client.post("/api/study/questions/stream", json=req).status_code == 403
    monkeypatch.setattr(router.visitors, "enabled", lambda: True)
    assert client.post("/api/study/questions/stream", json=req).status_code == 403
    assert len(prompts) == 4


def test_agent_closing_event_stream_cancels_inflight_work():
    from modules.study.question_agent import keepalive

    async def check():
        started, closed = asyncio.Event(), asyncio.Event()
        async def work():
            try:
                yield "first"
                started.set()
                await asyncio.Event().wait()
            finally:
                closed.set()
        events = keepalive(work())
        assert await anext(events) == "first"
        await asyncio.wait_for(started.wait(), 1)
        await events.aclose()
        assert closed.is_set()
    asyncio.run(check())


def test_stream_disconnect_cancels_open_model_call_without_finishing_bank(setup, monkeypatch):
    client, model, _ = setup

    async def simulate():
        request = json.dumps({"material": {"text": "线性方程组"}, "question_count": 2}).encode()
        started, closed = asyncio.Event(), asyncio.Event()
        packets = []
        async def slow(*args, **kwargs):
            try:
                started.set()
                await asyncio.Event().wait()
                yield "never"
            finally:
                closed.set()

        monkeypatch.setattr(model, "stream", slow)
        read = False
        async def receive():
            nonlocal read
            if not read:
                read = True
                return {"type": "http.request", "body": request, "more_body": False}
            await started.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            packets.append(message)
        scope = {"type": "http", "http_version": "1.1", "method": "POST", "scheme": "http",
                 "path": "/api/study/questions/stream", "query_string": b"",
                 "asgi": {"version": "3.0", "spec_version": "2.3"},
                 "headers": [(b"content-type", b"application/json")],
                 "server": ("localhost", 80), "client": ("127.0.0.1", 3000)}
        await asyncio.wait_for(client.app(scope, receive, send), 2)
        assert closed.is_set()
        assert not any(b"event: result" in p.get("body", b"") for p in packets)
    asyncio.run(simulate())


def test_stream_timeout_reports_terminal_error_without_publishing_a_partial_bank(setup, monkeypatch):
    client, model, _ = setup
    async def slow(*args, **kwargs):
        await asyncio.sleep(5)
        yield "{}"
    monkeypatch.setattr(model, "stream", slow)
    monkeypatch.setattr(router, "STUDY_AGENT_TIMEOUT", 0.05)
    events = stream_events(client.post("/api/study/questions/stream", json={"material": {"text": "方程"}}))
    assert events[-1][0] == "error" and events[-1][1]["status"] == 504
    assert not any(kind == "result" for kind, _ in events)


def test_explicit_edit_scope_rejects_model_attempt_to_replace_other_questions(setup, monkeypatch):
    client, model, _ = setup
    old = [{"id": str(i), "type": "short", "stem": f"原题{i}", "answer": "回代"} for i in range(1, 4)]
    prompts = sequence(monkeypatch, model, [
        {"tool": "write_questions", "layout": ["new", "new", "new"]},
        {"tool": "write_questions", "layout": ["keep:1", "revise:2", "keep:3"]}, generated(1),
    ])
    events = stream_events(client.post("/api/study/questions/stream", json={
        "previous_bank": {"questions": old}, "instruction": "只修改第二题的难度", "question_count": 3,
    }))
    assert "只允许修订第 2 题" in prompts[1][-1]["content"]
    assert events[-1][0] == "result" and events[-1][1]["questions"][::2] == old[::2]


def test_agent_merges_shared_graph_nodes_and_video_images_across_batches(setup, monkeypatch):
    client, model, job = setup
    cached_frame(job, 0)
    first, last = generated(6), generated(1)
    last["questions"][0]["stem"] = "独立的第七题"
    for item in [*first["questions"], *last["questions"]]:
        item.update(questionFigureEvidenceIds=["E2"], evidenceId="E2")
    sequence(monkeypatch, model, [{"tool": "write_questions"}, first, last])
    events = stream_events(client.post("/api/study/questions/stream", json={
        "question_count": 7, "session_id": job.id,
    }))
    kind, bank = events[-1]
    assert kind == "result" and len(bank["questions"]) == 7
    assert len(bank["knowledge"]) == 2 and len(bank["figureAssets"]) == 1
    assert len({item["figureAssetIds"][0] for item in bank["questions"]}) == 1
    assert len({item["knowledgeIds"][0] for item in bank["questions"]}) == 1


def test_unclear_multi_target_numbering_retries_individual_edits_without_swapping_them(setup, monkeypatch):
    client, model, _ = setup
    old = [{"id": str(i), "type": "short", "stem": f"原题{i}", "answer": "消元"} for i in range(1, 5)]
    plan = {"tool": "write_questions", "layout": ["keep:1", "revise:2", "keep:3", "revise:4"]}
    ambiguous = generated(2)
    for i, row in enumerate(ambiguous["questions"], 1):
        row["slot"] = i
    first, second = generated(1), generated(1)
    first["questions"][0].update(stem="消元的第一种应用？", slot="1")
    second["questions"][0].update(stem="消元的第二种应用？", slot=1)
    prompts = sequence(monkeypatch, model, [plan, ambiguous, first, second])
    events = stream_events(client.post("/api/study/questions/stream", json={
        "previous_bank": {"questions": old}, "instruction": "调整第二和第四题", "question_count": 4,
    }))
    assert any("按原题逐道修订" in d.get("text", "") for _, d in events)
    kind, bank = events[-1]
    assert kind == "result" and bank["questions"][::2] == old[::2]
    assert [q["stem"] for q in bank["questions"][1::2]] == ["消元的第一种应用？", "消元的第二种应用？"]
    assert [json.loads(p[-1]["content"][0]["text"])["本轮工作单"]["题位"][0]["待修订原题"]["stem"]
            for p in prompts[2:]] == ["原题2", "原题4"]


def test_progress_only_chapters_and_generated_quizzes_are_not_video_evidence(setup):
    from modules.chapters.task import write_record
    from modules.study.evidence import conversation_evidence

    _, _, job = setup
    write_record(job.root, {"chapters": [
        {"start": 1, "summary": "当前内容不足，待补充。"}, {"start": 2, "summary": "画面摘要暂未生成"},
        {"start": 3, "summary": "线性方程回代示范"},
    ]})
    history = [{"role": "assistant", "content": "已生成 1 道练习题。",
                "events": [{"type": "study.quiz"}, {"type": "assistant.observation.delta", "delta": "第 1 题已通过校验"}]}]
    _, evidence = conversation_evidence([job], [("视频", history)], include_images=False)
    assert [item.text for item in evidence] == ["先消去未知数后回代", "线性方程回代示范"]


def test_first_quiz_writes_from_sparse_evidence_if_planner_repeats_its_only_source(setup, monkeypatch):
    client, model, _ = setup
    repeated = {"tool": "read_evidence", "refs": ["E1"]}
    prompts = sequence(monkeypatch, model, [repeated, repeated, generated(1)])
    instruction = "出一道与消元相关的题"
    events = stream_events(client.post("/api/study/questions/stream", json={
        "material": {"text": "在方程组中用消元法消去未知数。"},
        "question_count": 1, "instruction": instruction,
    }))
    assert events[-1][0] == "result" and len(events[-1][1]["questions"]) == 1
    assert json.loads(prompts[1][-1]["content"])["可用工具"] == ["write_questions"]
    assert json.loads(prompts[2][-1]["content"][0]["text"])["本轮工作单"]["本轮要求"] == instruction
    assert any("工具反馈" in data.get("text", "") and "已读素材新出 1 题" in data["text"]
               for _, data in events)


def test_exhausting_sources_never_dispatches_a_fresh_bank_over_an_edit(setup, monkeypatch):
    client, model, _ = setup
    repeated = {"tool": "read_evidence", "refs": ["E1"]}
    prompts = sequence(monkeypatch, model, [repeated] * 4)
    events = stream_events(client.post("/api/study/questions/stream", json={
        "previous_bank": {"questions": [{"id": str(i), "type": "short", "stem": f"原题{i}", "answer": "消元"}
                                        for i in (1, 2)]},
        "material": {"text": "在方程组中用消元法消去未知数。"},
        "question_count": 2, "instruction": "只改第二题",
    }))
    assert len(prompts) == 4 and events[-1][0] == "error" and events[-1][1]["status"] == 422
    assert all(data.get("tool") != "write_questions" for _, data in events)


def test_frame_read_shows_time_stamped_observation_and_informs_next_action(setup, monkeypatch):
    client, model, job = setup
    jpeg = cached_frame(job, 0)
    detail = "图中可见一条向右上方延伸的直线。"
    prompts = sequence(monkeypatch, model, [
        {"tool": "read_evidence", "refs": ["E2"]}, {"E2": detail},
        {"tool": "write_questions", "focus": "读图"}, generated(1),
    ])
    items = stream_events(client.post("/api/study/questions/stream", json={
        "question_count": 1, "session_id": job.id,
    }))
    observed = next(data for kind, data in items if kind == "observation" and data.get("frame"))
    assert observed["frame"] == {"index": 0, "jobId": job.id, "time": job.slots[0].time}
    assert detail in observed["text"] and "data:image" not in str(observed)
    assert prompts[1][-1]["content"][1]["image_url"]["url"] == jpeg
    assert detail in json.loads(prompts[2][-1]["content"])["观察结果"][0]["E2"]
    assert items[-1][0] == "result"


def test_parse_answer_synthesizes_knowledge_and_recite_terms_when_omitted(setup):
    _, _, job = setup
    refs = {"E1": router.Evidence("视频 00:10", "圆盘法旋转体体积", "")}
    raw = json.dumps({
        "questions": [{
            "type": "calculation",
            "stem": "求 $y=x^2$ 绕 $x$ 轴旋转的体积 $V$。",
            "answer": "$V=\\dfrac{\\pi}{5}$",
            "explanation": "由「圆盘法」，微元体积 $dV=\\pi x^4\\,dx$。",
            "evidenceId": "E1",
        }]
    }, ensure_ascii=False)
    questions, points, _ = router.parse_answer(raw, refs, 1, set())
    assert len(points) == 1
    assert points[0]["id"] in questions[0]["knowledgeIds"]
    assert "圆盘法" in points[0]["summary"]
    assert points[0]["keyPoints"]
    assert "圆盘法" in points[0]["terms"]


def test_code_question_normalizes_programming_metadata_and_drops_invalid_tests(setup):
    client, model, _ = setup
    model.response = {
        "knowledge": [{"id": "k1", "title": "二分查找", "summary": "在有序数组上按中点缩小搜索区间"}],
        "questions": [
            {
                "type": "code",
                "stem": "实现整数二分查找函数，读入数组与目标值输出下标。",
                "answer": "def search(nums, target):\n    ...",
                "explanation": "注意左右闭区间终止条件。",
                "evidenceId": "E1",
                "knowledgeIds": ["k1"],
                "programming": {
                    "language": "python",
                    "tests": [
                        {"input": "3\n1 3 5\n3", "expected": "1", "public": True},
                        {"input": 123, "expected": "bad"},
                    ],
                },
            },
            {
                "type": "code",
                "stem": "用 C++ 实现 argmax(nums)，参数为非空整数数组，返回首个最大值的下标。",
                "answer": "int argmax(vector<int> nums) { return max_element(nums.begin(), nums.end()) - nums.begin(); }",
                "evidenceId": "E1",
                "knowledgeIds": ["k1"],
                "programming": {"language": "javascript", "tests": []},
            },
        ],
    }
    result = client.post("/api/study/questions", json={
        "material": {"title": "算法基础", "text": "二分查找时间复杂度 O(log n)。"},
        "question_types": ["code"],
        "question_count": 2,
    })
    assert result.status_code == 200
    one, two = result.json()["questions"]
    assert one["type"] == "code"
    assert one["programming"] == {"language": "python", "tests": [{"input": "3\n1 3 5\n3", "expected": "1", "public": True}]}
    assert two["type"] == "code"
    assert "programming" not in two
    prompt = json.loads(model.calls[0][0][1]["content"][0]["text"])
    assert "题型要求说明" not in prompt


@pytest.mark.parametrize("variant,base_type,extra", [
    ("code_debug", "code", {}),
    ("en_to_zh", "translation", {}),
    ("term_translation", "vocabulary", {"blankAnswers": [["梯度下降", "Gradient Descent"]]}),
    ("formula_derivation", "calculation", {}),
    ("case_analysis", "short", {}),
    ("essay", "writing", {"answerLanguage": "zh"}),
])
def test_domain_question_variants_inject_guidance_and_normalize_to_native_types(setup, variant, base_type, extra):
    client, model, _ = setup
    model.response = {
        "knowledge": [{"id": "k1", "title": "专业核心", "summary": "用于检验多专业题型生成的要点"}],
        "questions": [
            {
                "type": variant,
                "stem": "修复函数 double(x) 使其返回整数 x 的两倍：def double(x): return x" if base_type == "code" else f"测试变体输出 {variant}",
                "answer": "参考作答内容",
                "evidenceId": "E1",
                "knowledgeIds": ["k1"],
                **extra,
            },
            {
                "type": base_type,
                "stem": "修复函数 square(x) 使其返回整数 x 的平方：def square(x): return x" if base_type == "code" else f"测试基础映射输出 {base_type}",
                "answer": "标准作答内容",
                "evidenceId": "E1",
                "knowledgeIds": ["k1"],
                **extra,
            },
            {
                "type": "choice",
                "stem": "不应保留的不相关选择题",
                "options": [{"label": "A", "text": "一"}, {"label": "B", "text": "二"}],
                "answer": "A",
                "evidenceId": "E1",
                "knowledgeIds": ["k1"],
            },
        ],
    }
    result = client.post("/api/study/questions", json={
        "material": {"title": "专业讲义", "text": "专业课程内容材料。"},
        "question_types": [variant],
        "question_count": 3,
    })
    assert result.status_code == 200
    questions = result.json()["questions"]
    assert [q["type"] for q in questions] == [base_type, base_type]
    prompt = json.loads(model.calls[0][0][1]["content"][0]["text"])
    assert prompt["允许题型"] == [variant]
    assert variant in prompt["题型要求说明"]


def test_question_agent_composition_allows_keeping_matching_variant_base_type():
    from types import SimpleNamespace
    from modules.study.question_agent import PreviousBank, composition

    bank = PreviousBank(
        title="旧题库",
        questions=[
            {"id": "q1", "type": "code", "stem": "修复快排死循环问题。", "answer": "code"},
            {"id": "q2", "type": "choice", "stem": "单选旧题", "answer": "A"},
        ],
    )
    req_ok = SimpleNamespace(previous_bank=bank, question_count=2, instruction="", question_types=["code_debug"])
    assert len(composition(["keep:1", "revise:2"], req_ok)) == 2

    req_bad = SimpleNamespace(previous_bank=bank, question_count=2, instruction="", question_types=["en_to_zh"])
    with pytest.raises(ValueError, match="不在允许范围"):
        composition(["keep:2", "revise:1"], req_bad)


@pytest.mark.parametrize('fixture,extra,expected', [
    ('setup', {}, 'session-1'),
    ('setup', {'material': {'text': '另一份资料'}}, None),
    ('conversation_setup', {}, None),  # selected conversation includes children
])
def test_stream_only_marks_a_single_unmixed_video_as_current(request, fixture, extra, expected, monkeypatch):
    client, model, *_ = request.getfixturevalue(fixture)
    sequence(monkeypatch, model, [{"tool": "write_questions"}, generated(1)])
    kind, bank = stream_events(client.post("/api/study/questions/stream", json={
        "session_id": "session-1", "question_count": 1, **extra,
    }))[-1]
    assert kind == 'result'
    assert bank.get('sourceVideoId') == expected
