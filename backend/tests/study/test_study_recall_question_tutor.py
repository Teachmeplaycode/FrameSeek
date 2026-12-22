import base64
import io
import json

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError
import pytest

from modules.study.recall import answer_assist, settings_store


@pytest.fixture
def tutor_client(tmp_path, monkeypatch):
    store = settings_store.SettingsStore(tmp_path / "ai.sqlite")
    store.save({
        "provider": "openai",
        "generator": "api",
        "assistProvider": "api",
        "baseUrl": "https://model.test/v1",
        "model": "fixture-model",
        "assistApiModel": "fixture-tutor-model",
        "apiKey": "fixture-key",
    })
    monkeypatch.setattr(answer_assist, "default_store", lambda: store)
    app = FastAPI()
    app.include_router(answer_assist.router)
    return TestClient(app), store


@pytest.mark.parametrize("ollama", [True, False])
def test_tutor_guided_mode_keeps_original_materials_separate_from_work(ollama):
    materials = "Main.java\n" + "a" * 6000 + "\nP1 | 0 | 4 | ___"
    data = answer_assist.TutorInput(
        stem="填写等待时间", materials=materials, question="如何开始？",
        reference="隐藏的标准答案", userAnswer="我填写的值", revealAnswer=False,
    )
    context = answer_assist.build_tutor_messages(data, for_ollama=ollama)[1]["content"]
    assert materials in context
    assert "学生当前作答：我填写的值" in context
    assert "隐藏的标准答案" not in context


def test_tutor_revealed_mode_includes_answer_and_preserves_markdown_table(tutor_client, monkeypatch):
    client, _ = tutor_client
    captured = {}

    async def fake_interactive_text(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        captured["messages"] = cloud_payload["messages"]
        captured["max_tokens"] = cloud_payload["max_tokens"]
        captured["cloud_timeout"] = cloud_timeout
        raw = "<think>step check</think>\n| 步骤 | 页号 | 是否缺页 |\n| --- | --- | --- |\n| 1 | 1 | 是 |\n\n公式：$N = 10$。"
        return raw, "api", "fixture-tutor-model"

    monkeypatch.setattr(answer_assist, "interactive_text", fake_interactive_text)

    response = client.post("/api/assist/ask", json={
        "type": "choice",
        "stem": "采用FIFO页面淘汰算法，访问序列1,2,3,4...将产生多少次缺页中断？",
        "options": ["A. 7", "B. 8", "C. 9", "D. 10"],
        "reference": "D",
        "explanation": "按FIFO模拟共10次缺页，故选D。",
        "userAnswer": "B. 8",
        "isCorrect": False,
        "revealAnswer": True,
        "context": "页面淘汰算法",
        "question": "为什么我选的 B 错了？",
        "history": [],
    })

    assert response.status_code == 200
    body = response.json()
    assert body["model"] == "fixture-tutor-model"
    assert body["provider"] == "api"
    assert "<think>" not in body["answer"]
    assert "| 步骤 | 页号 | 是否缺页 |" in body["answer"]
    assert "$N = 10$" in body["answer"]

    msgs = captured["messages"]
    assert msgs[0]["role"] == "system"
    assert "错在哪一步" in msgs[0]["content"]
    ctx_text = msgs[1]["content"]
    assert "标准答案：D" in ctx_text
    assert "作答状态：有误" in ctx_text
    assert "学生当前作答：B. 8" in ctx_text
    assert "B. 8" in ctx_text
    assert msgs[-1] == {"role": "user", "content": "为什么我选的 B 错了？"}


def test_tutor_guided_mode_uses_non_spoiler_prompt_and_forwards_recent_history(tutor_client, monkeypatch):
    client, _ = tutor_client
    captured = {}

    async def fake_interactive_text(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        captured["messages"] = cloud_payload["messages"]
        return "先用一个长度为 3 的队列按顺序模拟进出。", "ollama", "qwen3:8b"

    monkeypatch.setattr(answer_assist, "interactive_text", fake_interactive_text)

    history = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"turn-{i}"} for i in range(12)]
    response = client.post("/api/assist/ask", json={
        "type": "choice",
        "stem": "FIFO 页面淘汰缺页次数",
        "options": ["A. 7", "B. 8", "C. 9", "D. 10"],
        "reference": "D",
        "userAnswer": "",
        "revealAnswer": False,
        "question": "第 4 步访问 4 时怎么淘汰？",
        "history": history,
    })

    assert response.status_code == 200
    assert response.json()["answer"] == "先用一个长度为 3 的队列按顺序模拟进出。"
    msgs = captured["messages"]
    assert "绝对不要直接说出标准答案" in msgs[0]["content"]
    ctx_text = msgs[1]["content"]
    assert "\n标准答案：" not in ctx_text
    assert "内部参考答案" not in ctx_text
    # system + context + ack + 10 recent turns + latest question = 14
    assert len(msgs) == 14
    assert msgs[3]["content"] == "turn-2"
    assert msgs[-1]["content"] == "第 4 步访问 4 时怎么淘汰？"


def test_tutor_attaches_images_to_cloud_and_ollama_and_routes_to_vision_model(tutor_client, monkeypatch):
    client, _ = tutor_client
    captured = {}

    async def fake_interactive_text(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        captured["role"] = role
        captured["cloud_messages"] = cloud_payload["messages"]
        captured["ollama_result"] = await local_generate({"ollamaUrl": "http://127.0.0.1:11434", "ollamaModel": "qwen3.5:9b"})
        return "按表中作业1到达8:00、运行2小时计算。", "api", "vision-api-model"

    class DummyResp:
        def raise_for_status(self): pass
        def json(self): return {"message": {"content": "ollama-ok"}}

    class DummyAsyncClient:
        def __init__(self, *a, **kw): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, url, json=None):
            captured["ollama_body"] = json
            return DummyResp()

    monkeypatch.setattr(answer_assist, "interactive_text", fake_interactive_text)
    monkeypatch.setattr(answer_assist.httpx, "AsyncClient", DummyAsyncClient)

    sample_b64 = "aGVsbG8tdGFibGUtaW1hZ2U="
    response = client.post("/api/assist/ask", json={
        "type": "choice",
        "stem": "设有3个作业，它们的到达时间和运行时间如下表所示，则执行次序是____。",
        "options": ["A. J1,J2,J3", "B. J1,J3,J2"],
        "reference": "B",
        "userAnswer": "B. J1,J3,J2",
        "isCorrect": True,
        "revealAnswer": True,
        "question": "把表格里的数据一步步算给我看",
        "images": [{"label": "题干附图", "dataUrl": f"data:image/jpeg;base64,{sample_b64}"}],
    })

    assert response.status_code == 200
    assert captured["role"] == answer_assist.VISION_MODEL
    cloud_parts = captured["cloud_messages"][1]["content"]
    assert isinstance(cloud_parts, list)
    assert any(part.get("type") == "image_url" and part["image_url"]["url"] == f"data:image/jpeg;base64,{sample_b64}" for part in cloud_parts)
    ollama_ctx = captured["ollama_body"]["messages"][1]
    assert ollama_ctx["images"] == [sample_b64]

    bad_img = client.post("/api/assist/ask", json={
        "stem": "看图回答",
        "question": "这里写了什么",
        "images": [{"label": "附图", "dataUrl": "javascript:alert(1)"}],
    })
    assert bad_img.status_code == 422


def test_tutor_validation_and_missing_api_key_error(tutor_client):
    client, store = tutor_client

    blank_q = client.post("/api/assist/ask", json={"stem": "题干", "question": "   "})
    assert blank_q.status_code == 422

    bad_model = client.post("/api/assist/ask", json={"stem": "题干", "question": "怎么算", "model": "bad model!;"})
    assert bad_model.status_code == 422

    store.save({"provider": "openai", "generator": "api", "assistProvider": "api", "apiKey": ""})
    no_key = client.post("/api/assist/ask", json={"stem": "题干", "question": "怎么算"})
    assert no_key.status_code == 503
    assert "API Key" in no_key.json()["detail"]


def test_cloud_app_serves_html_entrypoints_without_store(tmp_path, monkeypatch):
    from fastapi import FastAPI

    # This test mounts its own routes. Importing with the real build directory
    # would register a catch-all on the shared API app before later tests.
    monkeypatch.setenv("FRAMESEEK_FRONT_DIST", str(tmp_path / "not-built"))
    import cloud_app

    (tmp_path / "index.html").write_text("<html>root</html>", encoding="utf-8")
    (tmp_path / "study").mkdir()
    (tmp_path / "study" / "index.html").write_text("<html>study</html>", encoding="utf-8")
    (tmp_path / "study" / "app.js").write_text("console.log(1)", encoding="utf-8")

    mini = FastAPI()

    @mini.get("/{path:path}", include_in_schema=False)
    async def frontend(path: str):
        dist_root = tmp_path.resolve()
        target = (dist_root / path).resolve()
        if target.is_file():
            return cloud_app._serve_file(target)
        index_in_dir = target / "index.html"
        if target.is_dir() and index_in_dir.is_file():
            return cloud_app._serve_file(index_in_dir)
        return cloud_app._serve_file(dist_root / "index.html")

    c = TestClient(mini)
    assert "no-store" in c.get("/").headers.get("cache-control", "")
    assert "no-store" in c.get("/study/").headers.get("cache-control", "")
    assert "no-store" in c.get("/study/index.html").headers.get("cache-control", "")
    assert "no-store" not in c.get("/study/app.js").headers.get("cache-control", "")


def _figure_png(index=0):
    buf = io.BytesIO()
    Image.new("RGB", (3, 2), (index, 0, 0)).save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


@pytest.mark.parametrize("count", [4, 8])
@pytest.mark.parametrize("local", [True, False])
def test_figure_explanation_accepts_one_prompt_and_all_picture_choices(count, local):
    labels = "ABCDEFGH"[:count]
    images = [_figure_png(i) for i in range(count + 1)]
    data = answer_assist.FigureExplanation(
        type="choice", stem="哪张图与题图 1 相同？", answer="B",
        options=[f"{label}. 见题图 {i + 2}" for i, label in enumerate(labels)],
        images=[{"label": f"题干附图 {i + 1}", "dataUrl": url} for i, url in enumerate(images)],
    )
    user = answer_assist.figure_messages(data, ollama=local)[1]
    if local:
        assert user["images"] == [url.partition(",")[2] for url in images]
        payload = json.loads(user["content"])
    else:
        parts = user["content"][1:]
        assert [part["image_url"]["url"] for part in parts[1::2]] == images
        assert [part["text"] for part in parts[::2]] == [
            "题图 1", *(f"题图 {i + 2}（选项 {label}）" for i, label in enumerate(labels))]
        payload = json.loads(user["content"][0]["text"])
    assert payload["options"] == data.options and "answer" not in payload
    assert payload["imageOrder"] == [f"题图 {i + 1}" for i in range(count + 1)]
    with pytest.raises(ValidationError):
        answer_assist.FigureExplanation(stem=data.stem, answer="B", images=data.images[:1] * 10)
    with pytest.raises(ValidationError):
        answer_assist.TutorInput(stem=data.stem, question="如何分析？", images=data.images[:1] * 7)


@pytest.mark.parametrize("name", ["MAX_FIGURE_BYTES", "MAX_FIGURE_PIXELS"])
def test_figure_explanation_bounds_combined_images_before_inference(name, monkeypatch):
    image = _figure_png(1)
    size = len(base64.b64decode(image.partition(",")[2])) if name == "MAX_FIGURE_BYTES" else 3 * 2
    monkeypatch.setattr(answer_assist, name, 4 * size)
    images = [{"dataUrl": image}] * 5
    data = answer_assist.FigureExplanation(stem="哪一张图？", answer="A", images=images)
    assert answer_assist.figure_messages(data.model_copy(update={"images": data.images[:4]}))
    with pytest.raises(HTTPException) as rejected:
        answer_assist.figure_messages(data)
    assert rejected.value.status_code == 413


def test_figure_numbering_ignores_prompt_crop_and_solution_and_rejects_bad_image():
    images = [{"label": label, "dataUrl": _figure_png(i)}
              for i, label in enumerate(["题干截图", "题干附图 1", "解析附图", "题干附图 2"])]
    data = answer_assist.FigureExplanation(stem="看图选择", answer="A", images=images)
    content = answer_assist.figure_messages(data)[1]["content"]
    assert json.loads(content[0]["text"])["imageOrder"] == ["题干截图", "题图 1", "题图 2"]
    assert [part["image_url"]["url"] for part in content[1:]] == [images[i]["dataUrl"] for i in (0, 1, 3)]
    data.images[1].dataUrl = "data:image/png;base64,bm90LWFuLWltYWdl"
    with pytest.raises(HTTPException) as rejected:
        answer_assist.figure_messages(data)
    assert rejected.value.status_code == 422


def test_full_figure_explanation_requires_vision_and_key(tutor_client, monkeypatch):
    from modules.study.recall import interactive_models
    client, store = tutor_client
    data = {"stem": "按下图选出正确值", "answer": "B", "options": ["A. 3", "B. 4"], "passage": "阅读材料",
            "images": [{"label": "题图", "dataUrl": _figure_png()}]}
    route = "/api/assist/explain-figure"
    assert client.post(route, json={**data, "images": []}).status_code == 422
    assert client.post(route, json=data).status_code == 400

    async def fake(selected, payload, timeout):
        assert selected["model"] == "mock-vision"
        parts = payload["messages"][1]["content"]
        assert parts[1]["image_url"]["url"] == data["images"][0]["dataUrl"]
        assert json.loads(parts[0]["text"]) == {key: data[key] for key in ("stem", "passage", "options")}
        return json.dumps({"observations": "两行各两列", "selfSufficient": True, "missingConditions": [],
                           "solvedAnswer": "B", "explanation": "A（错误）：只数三格会漏掉右下角。\nB（正确）：由图中两行各两列可知共有四格。"})
    monkeypatch.setattr(interactive_models, "cloud_text", fake)
    store.save({"visionReviewer": "api", "visionReviewApiModel": "mock-vision"})
    assert client.post(route, json=data).json()["explanation"].endswith("四格。")
    assert client.post(route, json={**data, "answer": "A"}).json() == {"explanation": ""}


@pytest.mark.parametrize("local", [True, False])
@pytest.mark.parametrize("kind", ["", "true_false"])
def test_figure_model_never_receives_answer_or_solution_images(local, kind):
    image = _figure_png(1)
    solution = _figure_png(2)
    data = answer_assist.FigureExplanation(type=kind, stem="根据图中两个数求和。", answer="secret-key-in-fixture", images=[
        {"label": "题干附图", "dataUrl": image}, {"label": "解析附图", "dataUrl": solution},
    ])
    messages = answer_assist.figure_messages(data, ollama=local)
    assert messages == answer_assist.figure_messages(data.model_copy(update={"answer": "different"}), ollama=local)
    user = messages[-1]
    if local:
        assert user["images"] == [image.partition(",")[2]]
        text = user["content"]
    else:
        assert user["content"][1:] == [{"type": "image_url", "image_url": {"url": image}}]
        text = user["content"][0]["text"]
    expected = {"stem": data.stem, "options": [], "passage": ""}
    if kind:
        expected["type"] = kind
    assert json.loads(text) == expected


@pytest.mark.parametrize("verdict,aliases,opposite", [
    ("√", ["√", "True", "T", "对", "正确", "（ＴＲＵＥ）。"], "×"),
    ("×", ["×", "false", "F", "错", "错误", "【Ｆ】"], "√"),
])
def test_figure_verdict_aliases_only_apply_to_true_false(verdict, aliases, opposite):
    result = {"observations": "图中有两行两列", "selfSufficient": True, "missingConditions": [],
              "solvedAnswer": verdict, "explanation": "根据图中行列数判断。"}
    data = answer_assist.FigureExplanation(type="true_false", stem="图中有四格。", answer=verdict,
                                           images=[{"dataUrl": "data:image/png;base64,aW1hZ2U="}])
    verify = answer_assist.checked_figure_explanation
    for alias in aliases:
        saved = data.model_copy(update={"answer": alias})
        assert verify(json.dumps(result), saved) == result["explanation"]
        assert verify(json.dumps({**result, "solvedAnswer": alias}), data) == result["explanation"]
        assert verify(json.dumps({**result, "solvedAnswer": opposite}), saved) == ""
    for invalid in ("不正确", "T/F", "无法判断", "√×"):
        assert verify(json.dumps({**result, "solvedAnswer": invalid}), data.model_copy(update={"answer": invalid})) == ""
    for kind in ("", "short", "calculation", "choice"):
        options = ["F. 4", "G. 5"] if kind == "choice" else []
        other = data.model_copy(update={"type": kind, "answer": aliases[2], "options": options})
        assert verify(json.dumps(result), other) == ""


@pytest.mark.parametrize("update", [
    {"selfSufficient": False}, {"selfSufficient": "true"}, {"missingConditions": ["B 是问号"]},
    {"missingConditions": None}, {"observations": ""}, {"solvedAnswer": "38"}, {"solvedAnswer": "3.7"},
    {"solvedAnswer": "-37"}, {"explanation": 37},
])
def test_figure_requires_visible_evidence_sufficient_conditions_and_matching_independent_answer(update):
    data = answer_assist.FigureExplanation(stem="读图求和。", answer="$37$",
                                           images=[{"dataUrl": "data:image/png;base64,aW1hZ2U="}])
    result = {"observations": "A 为 23，B 为 14", "selfSufficient": True, "missingConditions": [],
              "solvedAnswer": "37", "explanation": "23+14=37"}
    verify = answer_assist.checked_figure_explanation
    assert verify(json.dumps(result), data) == "23+14=37"
    assert verify(json.dumps({**result, **update}), data) == ""


@pytest.mark.parametrize("mode,enabled,system,question,expect", [
    ("local", True, True, "请查证 FIFO 的原理", "local"),
    ("auto", True, True, "第一步如何推导", "local"),
    ("verify", False, True, "请查证", "network_disabled"),
    ("verify", True, False, "请查证", "network_disabled"),
    ("auto", True, True, "能不能联网查证一下", "sources"),
    ("verify", True, True, "请讲讲这个概念", "sources"),
    ("verify", True, True, "请查一下原件，是不是缺图", "source_required"),
])
def test_verification_minimizes_search_data(tutor_client, monkeypatch, mode, enabled, system, question, expect):
    from modules.agent import web, tools

    client, store = tutor_client
    store.save({"webSearch": enabled})
    monkeypatch.setattr(tools, "web_enabled", lambda: system)
    queries = []

    async def search(query, **kw):
        queries.append(query)
        return [web.SearchResult("标准答案选B", "https://example.org/key", "FIFO 答案"),
                web.SearchResult("FIFO", "https://example.org/intro", "FIFO 是队列的先入先出规则。"),
                web.SearchResult("无关", "https://example.org/other", "无关资料")]
    monkeypatch.setattr(web, "search", search)

    async def fake(settings, role, local_generate, cloud_payload, *, cloud_timeout):
        payload = json.dumps(cloud_payload, ensure_ascii=False)
        assert all(word not in payload for word in ["保密参考", "解析隐私", "答案选B", "内部解析"])
        assert ("先入先出规则" in payload) == (expect == "sources")
        return "先按顺序观察队列。", "api", "test"
    monkeypatch.setattr(answer_assist, "interactive_text", fake)
    res = client.post("/api/assist/ask", json={
        "searchMode": mode, "question": question, "stem": "FIFO 页面置换。学号123456",
        "reference": "保密参考", "userAnswer": "作答", "context": "内部解析", "explanation": "解析隐私",
    }).json()
    assert res["evidence"]["status"] == expect
    if expect == "sources":
        assert queries == ["FIFO 页面置换 原理 官方文档"]
        assert res["evidence"]["sources"] == [{"url": "https://example.org/intro", "title": "example.org"}]
        assert res["skill"] == "study.verify"
    else:
        assert not queries


@pytest.mark.parametrize("outcome", ["empty_result", "timeout", "unavailable", "no_public_topic"])
def test_no_evidence_never_claims_verification(tutor_client, monkeypatch, outcome):
    from modules.agent import web, tools
    client, store = tutor_client
    store.save({"webSearch": True})
    monkeypatch.setattr(tools, "web_enabled", lambda: True)

    async def search(query, **kw):
        if outcome == "unavailable":
            raise web.WebError("provider failed")
        if outcome == "timeout":
            raise TimeoutError
        return []

    async def fake(*args, **kw):
        return "我已联网查证", "api", "mock"
    monkeypatch.setattr(web, "search", search)
    monkeypatch.setattr(answer_assist, "interactive_text", fake)
    body = client.post("/api/assist/ask", json={
        "searchMode": "verify", "question": "查证一下", "stem": "甲乙丙" if outcome == "no_public_topic" else "银行家算法",
    }).json()
    assert body["evidence"]["status"] == outcome
    assert "没有取得网页证据" in body["answer"]


def test_figure_multiple_choice_accepts_equivalent_unordered_keys_but_not_repeats():
    data = answer_assist.FigureExplanation(type="choice", stem="图中包含哪些数字？", answer="AC",
                                           options=["A. 1", "B. 2", "C. 3"],
                                           images=[{"dataUrl": "data:image/png;base64,aW1hZ2U="}])
    result = {"observations": "左一右三", "selfSufficient": True, "missingConditions": [],
              "solvedAnswer": "Ｃ、Ａ", "explanation": "A（正确）：左列有 1。\nB（错误）：两列均无 2。\nC（正确）：右列有 3。"}
    assert answer_assist.checked_figure_explanation(json.dumps(result), data) == result["explanation"]
    assert answer_assist.checked_figure_explanation(json.dumps({**result, "solvedAnswer": "ACA"}), data) == ""


def test_figure_explanation_keeps_verified_choice_lines_after_one_image_observation():
    data = answer_assist.FigureExplanation(
        type="choice", stem="哪个选项比题图 1 恰好多一个蓝色圆形？", answer="C",
        options=[f"{label}. 见题图 {i + 2}" for i, label in enumerate("ABCD")],
        images=[{"dataUrl": _figure_png(i)} for i in (2, 1, 2, 3, 4)],
    )
    observation = "题图1有2个蓝色圆形，恰好多一个应为3个。"
    lines = ["A（错误）：题图2有1个蓝色圆形，比题图1少1个。",
             "B（错误）：题图3有2个蓝色圆形，与题图1数量相同。",
             "C（正确）：题图4有3个蓝色圆形，比题图1的2个恰好多1个。",
             "D（错误）：题图5有4个蓝色圆形，比题图1多2个。"]

    def verify(prefix=observation, choices=lines, answer="C"):
        raw = json.dumps(dict(observations="题图1有2个。", selfSufficient=True, missingConditions=[],
                              solvedAnswer=answer, explanation="\n".join([prefix, *choices])))
        return answer_assist.checked_figure_explanation(raw, data)

    assert verify() == "\n".join(lines)
    assert verify(prefix="题图 1 有两个圆形，题目要求找出比它多一个的选项，即有三个。") == "\n".join(lines)
    assert verify(prefix="题图 1 有 2 个圆形，选项 D 当选。") == ""
    assert verify(answer="D") == ""
    assert verify(choices=lines[1:]) == ""
    assert verify(choices=[*lines[:-1], lines[-1].replace("错误", "正确")]) == ""
    assert verify(prefix="题图1有2个，答案是D。") == ""
    assert verify(prefix="D（正确）：题图5的4个圆应当选。") == ""
    assert verify(prefix="题图看不清，条件缺失。") == ""


def test_only_numbered_picture_choices_get_labels_and_never_an_answer():
    data = answer_assist.FigureExplanation(
        stem="看图选择", answer="B", type="choice", options=["A. 见题图 2", "B. 见题图 1"],
        images=[{"label": label, "dataUrl": _figure_png(i)}
                for i, label in enumerate(["题干截图", "随意标签", "答案图", "题干附图 2"])],
    )
    parts = answer_assist.figure_messages(data)[1]["content"]
    assert [part["text"] for part in parts[1::2]] == ["题干截图", "题图 1（选项 B）", "题图 2（选项 A）"]
    assert parts == answer_assist.figure_messages(data.model_copy(update={"answer": "A"}))[1]["content"]
    data.options = ["A. 见题图 2，注意文字", "B. 见题图 9"]
    assert all(part["type"] == "image_url" for part in answer_assist.figure_messages(data)[1]["content"][1:])
