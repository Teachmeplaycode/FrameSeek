"""Public study integration through the real host, member middleware and scoped API."""
import asyncio
import base64
import io
import json
import secrets
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules.accounts import members, visitors
from modules.llm import LLMError
from modules.store import SessionStore

Image = pytest.importorskip("PIL.Image")
BASE = "/api/study/recall/api"
HINT = {"mode": "hint", "stem": "长方形的面积如何计算？"}
REVIEW = {"type": "calculation", "stem": "计算 2 + 3", "answer": "5"}
SCORE = {"score": 100, "summary": "计算正确", "referenceAnswer": "5", "issues": []}


class StudyModel:
    config = SimpleNamespace(model="fixture")

    def __init__(self):
        self.calls = []
        self.reply = "先想想长和宽的关系。"

    async def stream(self, messages, usage, *, max_tokens):
        self.calls.append(messages)
        if isinstance(self.reply, Exception):
            raise self.reply
        yield self.reply if isinstance(self.reply, str) else json.dumps(self.reply, ensure_ascii=False)


@pytest.fixture
def api(tmp_path, monkeypatch):
    import app

    model = StudyModel()
    store = SessionStore(tmp_path / "sessions.sqlite3")
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("PUBLIC_PATH", "")
    monkeypatch.setenv("VISITOR_SECRET", secrets.token_hex(24))
    monkeypatch.setenv("OWNER_ACCOUNTS", "")
    monkeypatch.delenv("PLAN_LIMITS", raising=False)
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "store", store)
    monkeypatch.setattr(app, "get_llm", lambda: model)
    monkeypatch.setattr(app, "get_task_llm", lambda task: model)
    monkeypatch.setattr(app, "vision_enabled", lambda: True)
    monkeypatch.setattr(app.member_service, "_users", {})
    monkeypatch.setattr(app.member_service, "limiter", members.Limiter())
    monkeypatch.setattr(app.public_study, "app", None)
    monkeypatch.setattr(app.public_study, "documents", None)
    yield TestClient(app.app), model
    asyncio.run(app.public_study.shutdown())
    assert not app.public_study.active
    store.close()
    for users in app.member_service._users.values():
        users.db.close()


def _scope(client):
    return {"X-Study-Scope": client.get("/api/health").json()["study_scope"]}


def _register(client, name="reader"):
    credentials = {"name": name, "password": secrets.token_hex(12)}
    assert client.post("/api/auth/register", json=credentials).status_code == 200
    client.headers.update(_scope(client))
    return credentials


def _png():
    buffer = io.BytesIO()
    Image.new("RGB", (30, 20), "white").save(buffer, "PNG")
    return buffer.getvalue()


def test_anonymous_then_signed_in_sessions_have_distinct_scopes(api):
    client, model = api
    anonymous = _scope(client)
    assert client.get(BASE + "/health").json() == {"ok": True, "public": True}
    assert not client.get(BASE + "/assist/status").json()["available"]
    assert client.post(BASE + "/assist/hint", headers=anonymous, json=HINT).status_code == 401
    assert client.post(BASE + "/ocr/import", content=b"").status_code == 401

    credentials = _register(client)
    member = _scope(client)
    assert member != anonymous
    assert client.post(BASE + "/assist/hint", headers=anonymous, json=HINT).status_code == 409
    assert client.get(BASE + "/assist/status").json()["available"]
    assert client.post("/api/auth/logout").status_code == 200
    assert _scope(client) != member
    assert client.post(BASE + "/assist/hint", json=HINT).status_code == 401
    _register(client, "other-reader")
    assert client.post(BASE + "/assist/hint", headers=member, json=HINT).status_code == 409
    assert not model.calls

    other_browser = TestClient(client.app)
    assert other_browser.post("/api/auth/login", json=credentials).status_code == 200
    assert _scope(other_browser) == member
    assert other_browser.post(BASE + "/assist/hint", json=HINT).status_code == 409
    assert other_browser.post(BASE + "/assist/hint", headers=member, json=HINT).json()["text"] == model.reply


def test_only_public_routes_are_mounted_even_for_members(api):
    client, model = api
    _register(client)
    for path in ("/ai/settings", "/ai/imports/abc", "/ocr/jobs/abc", "/ocr/browser/manifest", "/local-models"):
        assert client.get(BASE + path).status_code == 404, path
    for path in ("/judge/runs", "/ai/imports", "/ai/settings/test-api", "/local-models/download"):
        assert client.post(BASE + path, json={}).status_code == 404, path
    assert client.get("/api/study/recall/openapi.json").status_code == 404
    assert not model.calls


def test_tutor_hides_unrevealed_answers_and_respects_question_quota(api, monkeypatch):
    client, model = api
    monkeypatch.setenv("PLAN_LIMITS", '{"free":{"questions":1}}')
    _register(client)
    data = {"stem": "长方形的面积如何计算？", "question": "应该从哪里开始？", "revealAnswer": False,
            "reference": "hidden-reference", "explanation": "hidden-explanation", "context": "hidden-context"}
    response = client.post(BASE + "/assist/ask", json=data)
    assert response.status_code == 200
    assert response.json()["answer"] == model.reply
    prompt = json.dumps(model.calls[0], ensure_ascii=False)
    assert "hidden-" not in prompt and data["question"] in prompt
    assert client.get("/api/health").json()["user"]["questions"] == {"used": 1, "limit": 1}
    denied = client.post(BASE + "/assist/hint", json=HINT)
    assert denied.status_code == 429 and isinstance(denied.json()["detail"], str)
    assert not client.get(BASE + "/assist/status").json()["available"]
    assert len(model.calls) == 1


def test_workbench_uses_scoped_public_model_and_question_quota(api, monkeypatch):
    client, model = api
    monkeypatch.setenv("PLAN_LIMITS", '{"free":{"questions":2}}')
    data = {"prompt": "构造二叉搜索树"}
    assert client.post(BASE + "/workbench", headers=_scope(client), json=data).status_code == 401
    _register(client)
    assert client.post("/api/study/workbench", json=data).status_code == 403
    assert client.post(BASE + "/workbench", headers={"X-Study-Scope": "expired"}, json=data).status_code == 409
    assert not model.calls
    model.reply = {"title": "二叉树", "task": "插入", "layout": "top",
                   "blocks": [{"kind": "tree", "label": "插入", "values": [8, 3]}]}
    sheet = client.post(BASE + "/workbench", json=data)
    assert sheet.status_code == 200 and sheet.json() == model.reply
    model.reply = SCORE
    review = client.post(BASE + "/workbench", json={"sheet": sheet.json(), "answer": "8 的左子节点为 3"})
    assert review.status_code == 200 and review.json()["model"] == "AI 静态评阅"
    assert client.post(BASE + "/workbench", json=data).status_code == 429
    assert len(model.calls) == 2


def test_static_review_does_not_start_a_code_runner(api, monkeypatch):
    from modules.study.recall import code_judge, code_review

    client, model = api
    _register(client)
    monkeypatch.setattr(code_review, "run_once", lambda *a: pytest.fail("ran local code"))
    monkeypatch.setattr(code_judge, "run_container", lambda *a: pytest.fail("ran a container"))
    model.reply = {"score": 60, "verdict": "partial", "summary": "只处理了整数。", "issues": []}
    submission = {"language": "python", "source": "print(int(input()))", "problem": "输出输入的实数。"}
    result = client.post(BASE + "/judge/review", json=submission)
    assert result.status_code == 200
    assert result.json()["score"] == 60 and "未实际运行" in result.json()["summary"]
    assert submission["source"] in model.calls[0][-1]["content"]


def test_submit_text_and_handwritten_work_to_the_site_model(api, monkeypatch):
    import app

    client, model = api
    _register(client)
    model.reply = SCORE
    result = client.post(BASE + "/language/review", json=REVIEW)
    assert result.status_code == 200
    assert result.json()["score"] == 100 and result.json()["referenceAnswer"] == "5"
    image = "data:image/png;base64," + base64.b64encode(_png()).decode("ascii")
    work = {**REVIEW, "answer": "", "image": image}
    assert client.post(BASE + "/language/review", json=work).status_code == 200
    parts = model.calls[-1][-1]["content"]
    assert any(part.get("image_url", {}).get("url") == image for part in parts)
    monkeypatch.setattr(app, "vision_enabled", lambda: False)
    assert client.post(BASE + "/language/review", json=work).status_code == 422
    assert len(model.calls) == 2


def test_invalid_requests_and_model_failures_never_expose_private_details(api):
    client, model = api
    _register(client)
    invalid = client.post(BASE + "/language/review", json={"type": "invalid", "answer": "private-input"})
    assert invalid.status_code == 422 and "private-input" not in invalid.text
    assert client.post(BASE + "/assist/hint", content=b"x" * ((256 << 10) + 1)).status_code == 413
    assert not model.calls
    for reply, status in [(LLMError("upstream", "private-model-detail"), 503),
                          (TimeoutError("private-timeout"), 504), ("private-invalid-json", 502)]:
        model.reply = reply
        response = client.post(BASE + "/language/review", json=REVIEW)
        assert response.status_code == status
        assert "private" not in response.text
    model.reply = SCORE
    assert client.post(BASE + "/language/review", json=REVIEW).status_code == 200


def test_document_upload_is_stateless_and_charged_separately(api, monkeypatch):
    client, model = api
    monkeypatch.setenv("PLAN_LIMITS", '{"free":{"uploads":1}}')
    _register(client)
    upload = BASE + "/ocr/import"
    file = ("file", ("one.png", _png(), "image/png"))
    assert client.post(upload, files=[file, file]).status_code == 400
    assert client.post(upload, files=[file], data={"extra": "field"}).status_code == 400
    assert client.post(upload, files={"wrong": file[1]}).status_code == 422
    assert client.post(upload, files={"file": ("bad.png", b"invalid")}).status_code == 422
    response = client.post(upload, files={"file": ("scan.png", _png(), "image/png")})
    assert response.status_code == 200
    ocr = response.json()["ocr"]
    assert ocr["status"] == "complete" and "jobId" not in ocr
    assert ocr["pages"][0]["assetId"] == ocr["assets"][0]["id"]
    assert client.post(upload, files={"file": ("again.png", _png())}).status_code == 429
    account = client.get("/api/health").json()["user"]
    assert account["uploads"] == {"used": 1, "limit": 1}
    assert account["questions"]["used"] == account["imports"]["used"] == 0
    assert not model.calls


def test_knowledge_links_only_the_submitted_questions_and_limits_one_batch(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/knowledge"
    questions = [{"id": "local-id", "stem": "长方形的面积如何计算？", "answer": "长乘宽"}]
    assert client.post(path, json={"questions": questions * 31}).status_code == 422
    assert not model.calls
    model.reply = {"points": [{"title": "面积", "summary": "长方形面积等于长乘宽。",
                               "questionIds": ["q1", "q99"]}]}
    response = client.post(path, json={"questions": questions})
    assert response.status_code == 200
    point, = response.json()["knowledge"]
    assert point["title"] == "面积" and "questionRefs" not in point
    assert response.json()["questionLinks"] == {"local-id": [point["id"]]}
    assert "local-id" not in json.dumps(model.calls[0])
    assert "titleLinks" not in response.json()


def test_knowledge_can_continue_with_prior_titles_and_keeps_cross_batch_edges(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/knowledge"
    rows = [{"id": f"local-{i}", "stem": "周长如何计算？"} for i in range(31)]
    for bad in ({"questions": rows}, {"questions": rows[:1] * 2},
                {"questions": rows[:1], "knownTitles": ["长" * 61]},
                {"questions": rows[:1], "knownTitles": ["标题"] * 81}):
        assert client.post(path, json=bad).status_code == 422
    assert not model.calls
    model.reply = {"points": [{"title": "边长", "summary": "边的长度。", "questionIds": [f"q{i + 1}" for i in range(30)],
                               "related": ["周长"]}]}
    first = client.post(path, json={"questions": rows[:30], "knownTitles": []}).json()
    assert len(first["questionLinks"]) == 30
    assert first["titleLinks"][first["knowledge"][0]["id"]]["related"] == ["周长"]
    model.reply = {"points": [{"title": "周长", "summary": "各条边的长度之和。", "questionIds": ["q1", "q2"],
                               "prerequisites": ["边长"]}]}
    second = client.post(path, json={"questions": rows[30:], "knownTitles": ["边长"]}).json()
    point, = second["knowledge"]
    assert second["questionLinks"] == {"local-30": [point["id"]]}
    assert second["titleLinks"][point["id"]]["prerequisites"] == ["边长"]
    assert "边长" not in model.calls[1][0]["content"]
    assert "边长" in model.calls[1][1]["content"][1]["text"]
    assert len(model.calls) == client.get("/api/health").json()["user"]["questions"]["used"] == 2


def test_organize_exercises_preserves_source_keys_and_labels_generated_answers(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/organize"
    question = {"type": "choice", "stem": "3 和 5 哪个大？", "answer": "B", "answerSource": "source",
                "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "5"}]}
    model.reply = {"questions": [question], "hasMore": False}
    for mode, source in (("questions", "source"), ("material", "ai")):
        response = client.post(path, json={"mode": mode, "text": "3 和 5 哪个大？ A. 3 B. 5 答案 B"})
        assert response.status_code == 200
        result, = response.json()["questions"]
        assert result["answer"] == "B" and result["answerSource"] == source
    model.reply["hasMore"] = True
    assert client.post(path, json={"mode": "questions", "text": "未完"}).status_code == 422


def test_unconfigured_site_never_charges_or_returns_configuration(api, monkeypatch):
    import app

    def unavailable(task):
        raise ValueError("private-site-details")

    client, model = api
    _register(client)
    monkeypatch.setattr(app, "get_task_llm", unavailable)
    status = client.get(BASE + "/assist/status")
    assert not status.json()["available"] and "private" not in status.text
    response = client.post(BASE + "/assist/hint", json=HINT)
    assert response.status_code == 503 and "private" not in response.text
    assert client.get("/api/health").json()["user"]["questions"]["used"] == 0
    assert not model.calls


def test_vision_grader_gets_the_original_image_without_frame_descriptions(api, monkeypatch):
    import app
    from modules.llm.vision import VisionRouter

    client, model = api
    _register(client)
    text = StudyModel()
    router = VisionRouter(text, model)
    monkeypatch.setattr(app, "get_task_llm", lambda task: router)
    model.reply = SCORE
    image = "data:image/png;base64," + base64.b64encode(_png()).decode()
    response = client.post(BASE + "/language/review", json={**REVIEW, "answer": "", "image": image})
    assert response.status_code == 200
    assert not text.calls and not router.cache
    assert model.calls[0][-1]["content"][-1]["image_url"]["url"] == image


def test_public_workbench_image_uses_vision_grader_and_large_photo_body_limit(api, monkeypatch):
    import app
    from modules.llm.vision import VisionRouter

    client, model = api
    _register(client)
    text = StudyModel()
    router = VisionRouter(text, model)
    monkeypatch.setattr(app, "get_task_llm", lambda task: router)
    model.reply = {"parts": [{"block": 1, "expected": "5", "observed": "5", "maxScore": 100,
                              "score": 100, "verdict": "correct", "reason": "计算正确"}], "referenceAnswer": "2+3=5"}
    image = io.BytesIO()
    Image.new("RGB", (380, 300), color="white").save(image, "PNG", compress_level=0)
    url = "data:image/png;base64," + base64.b64encode(image.getvalue()).decode()
    assert len(url) > 256 * 1024
    data = {"sheet": {"title": "运算", "task": "计算 2 + 3", "layout": "top",
                      "blocks": [{"kind": "text", "label": "解答", "placeholder": "过程"}]},
            "images": [{"block": 0, "image": url}]}
    response = client.post(BASE + "/workbench", json=data)
    assert response.status_code == 200 and response.json()["model"] == "AI 视觉评阅"
    assert not text.calls and not router.cache
    assert model.calls[0][-1]["content"][-1]["image_url"]["url"] == url


def test_material_chat_passes_bounded_instruction_as_user_data_only(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/organize"
    payload = {"text": "三角形的内角和为180度。", "mode": "material", "instruction": "只出一道简答题"}
    assert client.post(path, json={**payload, "instruction": "长" * 501}).status_code == 422
    assert not model.calls
    model.reply = {"questions": [{"type": "short", "stem": "内角和是多少？", "options": [], "answer": "180°"}], "hasMore": False}
    assert client.post(path, json=payload).status_code == 200
    system, user = model.calls[-1]
    assert payload["instruction"] not in system["content"]
    assert json.loads(user["content"]) == {"text": payload["text"], "instruction": payload["instruction"]}
    assert client.post(path, json={**payload, "mode": "questions"}).status_code == 200
    assert "instruction" not in json.loads(model.calls[-1][-1]["content"])


def test_public_repair_returns_only_valid_requested_ids(api):
    client, model = api
    _register(client)
    row = {"id": "even", "type": "choice", "stem": "哪个是偶数？",
           "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "4"}]}
    correct = {"id": "even", "answer": "B", "note": "A（错误）：3 除以 2 余 1。\nB（正确）：4 能被 2 整除。"}
    model.reply = {"repairs": [correct, {**correct, "id": "unknown"}]}
    response = client.post(BASE + "/ai/answers/suggest", json={"questions": [row]})
    assert response.status_code == 200
    assert response.json() == {"suggestions": {"even": {"suggestedAnswer": "B", "answerRepairNote": correct["note"]}}}
    model.reply = {"explanations": [{"id": "even", "explanation": correct["note"]},
                                    {"id": "unknown", "explanation": "unexpected"}]}
    response = client.post(BASE + "/ai/answers/explain/batch", json={"questions": [{**row, "answer": "B"}]})
    assert response.status_code == 200
    assert response.json() == {"explanations": {"even": correct["note"]}}
    assert len(model.calls) == 2


def test_public_figure_solves_blindly_and_charges_once_per_attempt(api):
    client, model = api
    _register(client)
    path = BASE + "/assist/explain-figure"
    image = "data:image/png;base64," + base64.b64encode(_png()).decode("ascii")
    data = {"stem": "根据题图计算数值之和。", "answer": "37", "images": [{"dataUrl": image}]}
    assert client.post(path, json={**data, "images": [{"label": "解析附图", "dataUrl": image}]}).status_code == 422
    assert not model.calls
    model.reply = {"observations": "23，14", "selfSufficient": True, "missingConditions": [],
                   "solvedAnswer": "37", "explanation": "23+14=37"}
    assert client.post(path, json=data).json() == {"explanation": "23+14=37"}
    assert client.post(path, json={**data, "answer": "38"}).json() == {"explanation": ""}
    assert model.calls[0] == model.calls[1]
    assert json.loads(model.calls[0][-1]["content"][0]["text"]) == {"stem": data["stem"], "options": [], "passage": ""}
    assert model.calls[0][-1]["content"][1]["image_url"]["url"] == image
    model.reply["missingConditions"] = ["B 的值不可读"]
    assert client.post(path, json=data).json() == {"explanation": ""}
    assert client.get("/api/health").json()["user"]["questions"]["used"] == len(model.calls) == 3


def test_public_figure_checks_the_verdict_only_after_solving(api):
    client, model = api
    _register(client)
    path = BASE + "/assist/explain-figure"
    image = "data:image/png;base64," + base64.b64encode(_png()).decode("ascii")
    data = {"type": "true_false", "stem": "图中标记的两个数相等。", "images": [{"dataUrl": image}]}
    model.reply = {"observations": "23，14", "selfSufficient": True, "missingConditions": [],
                   "solvedAnswer": "×", "explanation": "23 不等于 14。"}
    assert client.post(path, json={**data, "answer": "False"}).json() == {"explanation": "23 不等于 14。"}
    assert client.post(path, json={**data, "answer": "正确"}).json() == {"explanation": ""}
    assert model.calls[0] == model.calls[1]


def test_public_notes_share_the_desktop_writer_and_charge_one_scoped_completion(api):
    client, model = api
    path = BASE + "/ai/organize-notes"
    sections = [" 数学 $y=x$ 📔 ", "这里有图"]
    diagram = "data:image/png;base64," + base64.b64encode(_png()).decode("ascii")
    body = {"text": "\n\n".join(sections), "section_lengths": list(map(len, sections)),
            "images": [{"section": 1, "dataUrl": diagram}], "instruction": "两道题"}
    assert client.post(path, json=body).status_code == 401
    _register(client)
    assert client.post(path, json=body, headers={"X-Study-Scope": "another"}).status_code == 409
    for bad in ({**body, "rootId": "foreign"}, {**body, "section_lengths": [1]}, {**body, "images": [
            {"section": 0, "dataUrl": "https://example.org/figure.jpg"}]}, {**body, "images": [
            {"section": 1, "dataUrl": diagram.replace("image/png", "image/jpeg")}]}):
        assert client.post(path, json=bad).status_code == 422
    assert not model.calls
    model.reply = {"questions": [
        {"type": "short", "stem": "观察题图，背景是什么颜色？", "evidenceId": "E3", "answer": "白色"},
        {"type": "short", "stem": "根据下图判断颜色", "questionFigureEvidenceIds": ["E3"],
         "evidenceId": "E2", "materialSection": 0, "answer": "白色", "noteSource": "foreign"},
        {"type": "calculation", "stem": "当 $x=2$ 时 $y$ 是多少？", "answer": "2", "evidenceId": "E1"},
    ]}
    response = client.post(path, json=body)
    assert response.status_code == 200
    data = response.json()
    assert [row["materialSection"] for row in data["questions"]] == [1, 0]
    assert "foreign" not in response.text
    [asset] = data["figureAssets"]
    assert asset["dataUrl"] == diagram and data["questions"][0]["figureAssetIds"] == [asset["id"]]
    assert len(model.calls) == 1 and model.calls[0][-1]["content"][-1]["image_url"]["url"] == diagram
    assert client.get("/api/health").json()["user"]["questions"]["used"] == 1


DOC_PATH = BASE + "/ai/organize-document"
TABLE = "到场情况（人）\n| 组别 | 人数 |\n| --- | --- |\n| 甲 | 20 |\n| 乙 | 15 |"


def _document(*sections, **extra):
    return {"text": "\n\n".join(sections), "section_lengths": list(map(len, sections)), **extra}


def test_document_material_uses_real_pixels_and_the_original_table_section(api):
    client, model = api
    _register(client)
    diagram = "data:image/png;base64," + base64.b64encode(_png()).decode()
    body = _document("活动现场 📔", TABLE, table_sections=[1], images=[{"section": 0, "dataUrl": diagram}])
    model.reply = {"questions": [
        {"type": "short", "stem": "观察题图，背景是什么颜色？", "evidenceId": "E3", "answer": "白色",
         "questionFigureEvidenceIds": ["E3"], "figureAssetIds": ["untrusted"], "materialSection": 1},
        {"type": "short", "stem": "根据下表，哪组到场人数多？", "evidenceId": "E2", "answer": "甲组",
         "materialSection": 0, "noteSource": "untrusted"},
        {"type": "short", "stem": "根据下表，人数是多少？", "evidenceId": "E1", "answer": "20"},
        {"type": "short", "stem": "跨段图", "evidenceId": "E2", "questionFigureEvidenceIds": ["E3"], "answer": "甲"},
        {"type": "short", "stem": "另一张表\n" + TABLE.replace("20", "30"), "evidenceId": "E2", "answer": "乙"},
    ]}
    response = client.post(DOC_PATH, json=body)
    assert response.status_code == 200, response.text
    result = response.json()
    [picture, table] = result["questions"]
    [asset] = result["figureAssets"]
    assert [picture["materialSection"], table["materialSection"]] == [0, 1]
    assert asset["dataUrl"] == diagram and picture["figureAssetIds"] == [asset["id"]]
    assert "untrusted" not in response.text and "figureAssetIds" not in table and "|" not in table["stem"]
    [system, user] = model.calls[0]
    assert "questionFigureEvidenceIds" in system["content"] and "原表" in system["content"]
    evidence = json.loads(user["content"][0]["text"])["可用证据"]
    assert TABLE in evidence and "E2【" in evidence
    assert user["content"][-1]["image_url"]["url"] == diagram
    assert len(model.calls) == 1


def test_document_removes_only_bound_standalone_markdown_image_lines(api):
    client, model = api
    _register(client)
    image = "data:image/png;base64," + base64.b64encode(_png()).decode()
    body = _document("资料第 1 页", images=[{"section": 0, "dataUrl": image}])
    row = {"type": "short", "answer": "白色", "evidenceId": "E1", "questionFigureEvidenceIds": ["E2"]}
    literal = "观察背景，以下代码有何含义？\n~~~markdown\n![图1](E9)\n~~~\n请说明 E2 是什么。"
    model.reply = "```json\n" + json.dumps({"questions": [
        {**row, "stem": "观察图1，背景是什么颜色？\n   ![图1](E2)  "},
        {**row, "stem": "![图1](E2)\r\n根据图1，最浅的颜色是什么？", "evidenceId": "E2"},
        {**row, "stem": literal},
        {**row, "stem": "![图1](E2)"},
    ]}, ensure_ascii=False) + "\n```"
    response = client.post(DOC_PATH, json=body)
    assert response.status_code == 200, response.text
    data = response.json()
    [picture] = data["figureAssets"]
    assert [q["stem"] for q in data["questions"]] == ["观察图1，背景是什么颜色？", "根据图1，最浅的颜色是什么？", literal]
    assert all(q["raw"] == q["stem"] and q["figureAssetIds"] == [picture["id"]] for q in data["questions"])
    assert "![图1](E2)" not in response.text


def test_document_markdown_image_requires_exact_question_evidence(api):
    client, model = api
    _register(client)
    image = "data:image/png;base64," + base64.b64encode(_png()).decode()
    # Identical pixels are deliberately assigned three distinct evidence ids.
    body = _document("第一页", "第二页", images=[{"section": n, "dataUrl": image} for n in (0, 0, 1)])
    row = {"type": "short", "answer": "白色", "evidenceId": "E1", "questionFigureEvidenceIds": ["E3"]}
    model.reply = {"questions": [
        {**row, "stem": "同段另一图？\n![图1](E4)"},
        {**row, "stem": "另一段？\n![图1](E5)"},
        {**row, "stem": "伪造跨段绑定？\n![图1](E5)", "questionFigureEvidenceIds": ["E5"]},
        {**row, "stem": "未绑定？\n![图1](E3)", "questionFigureEvidenceIds": []},
        {**row, "stem": "引用正文？\n![图1](E1)"},
        {**row, "stem": "混合引用？\n![图1](E3)\n![图2](E9)"},
        {**row, "stem": "仅有解析图？\n![图1](E3)", "questionFigureEvidenceIds": [], "explanationFigureEvidenceIds": ["E3"]},
        {**row, "stem": "有效题目？\n![图1](E3)"},
    ]}
    response = client.post(DOC_PATH, json=body)
    assert response.status_code == 200
    assert [q["stem"] for q in response.json()["questions"]] == ["有效题目？"]
    model.reply["questions"].pop()
    assert client.post(DOC_PATH, json=body).status_code == 422


def test_document_replaces_only_the_bound_source_labels(api):
    client, model = api
    _register(client)
    image = "data:image/png;base64," + base64.b64encode(_png()).decode()
    body = _document("门店记录\n【资料表 1】", TABLE, table_sections=[1],
                     images=[{"section": 0, "alt": "资料图 1", "dataUrl": image}])
    picture = {"type": "short", "answer": "白色", "evidenceId": "E3", "questionFigureEvidenceIds": ["E3"]}
    table = {"type": "short", "answer": "15", "evidenceId": "E2"}
    model.reply = {"questions": [
        {**picture, "stem": "请观察资料图 1（E3），背景是什么颜色？"},
        {**picture, "stem": "资料图 1（E2）有什么？"},
        {**picture, "stem": "资料图 2（E3）有什么？"},
        {**table, "stem": "乙组人数是多少？", "explanation": "在【资料表 1】中，乙组的人数为15。"},
        {**table, "stem": "甲组人数是多少？", "explanation": "在【资料表 2】中，甲组的人数为20。"},
    ]}
    response = client.post(DOC_PATH, json=body)
    assert response.status_code == 200
    pic, tab = response.json()["questions"]
    assert pic["raw"] == pic["stem"] == "请观察题图，背景是什么颜色？"
    assert tab["materialSection"] == 1 and tab["explanation"] == "在原表中，乙组的人数为15。"


def test_document_drops_redundant_page_caption_only_if_bound(api):
    client, model = api
    _register(client)
    image = "data:image/png;base64," + base64.b64encode(_png()).decode()
    body = _document("观察材料", images=[{"section": 0, "alt": "资料第 1 页", "dataUrl": image}])
    picture = {"type": "short", "answer": "4", "evidenceId": "E2", "questionFigureEvidenceIds": ["E2"]}
    model.reply = {"questions": [
        {**picture, "stem": "有几个蓝色圆形？\n\n（图：资料第1页，上方为四个蓝色圆形）"},
        {**picture, "stem": "有几个图案？\n（图：资料第2页，图中有四个圆形）"},
        {**picture, "stem": "共有几个？\n（图：资料第1页，有四个圆形）", "questionFigureEvidenceIds": []},
        {**picture, "stem": "有多少个圆？\n（条件：只统计完整的蓝色圆形）"},
    ]}
    response = client.post(DOC_PATH, json=body)
    assert response.status_code == 200
    assert [q["stem"] for q in response.json()["questions"]] == [
        "有几个蓝色圆形？", "有多少个圆？\n（条件：只统计完整的蓝色圆形）"]


def test_document_table_is_one_evidence_even_across_text_chunk_boundaries(api, monkeypatch):
    import app

    client, model = api
    _register(client)
    monkeypatch.setattr(app, "vision_enabled", lambda: False)
    table = TABLE + "\n| 丙 | 12 |" * 320
    model.reply = {"questions": [{"type": "short", "stem": "从下表看，甲组有几人？", "evidenceId": "E1", "answer": "20"}]}
    response = client.post(DOC_PATH, json=_document(table, table_sections=[0]))
    assert response.status_code == 200, response.text
    [question] = response.json()["questions"]
    assert question["materialSection"] == 0 and not response.json()["figureAssets"]
    payload = json.loads(model.calls[0][-1]["content"][0]["text"])
    assert table in payload["可用证据"]


def test_document_no_text_only_fallback_or_explanation_only_photo(api):
    client, model = api
    _register(client)
    diagram = "data:image/png;base64," + base64.b64encode(_png()).decode()
    body = _document("现场", images=[{"section": 0, "dataUrl": diagram}])
    row = {"type": "short", "stem": "活动名称是什么？", "answer": "春游", "evidenceId": "E1"}
    with_image = {**row, "questionFigureEvidenceIds": ["E2"]}
    for source, proposal in [
        (body, row),
        (body, {**row, "explanationFigureEvidenceIds": ["E2"]}),
        (body, {**row, "evidenceId": "E2"}),
        (body, {**row, "questionFigureEvidenceIds": ["E999"]}),
        (_document("现场", TABLE, table_sections=[1]), {**row, "materialSection": 1}),
        (_document("现场", images=[{"section": 0, "dataUrl": diagram, "alt": "解析附图"}]), with_image),
        (body, {**with_image, "stem": "选段 1 对应的资料页码是多少？"}),
        (_document(TABLE, table_sections=[0]), {**row, "stem": "根据【资料表 1】求和。"}),
    ]:
        model.reply = {"questions": [proposal]}
        response = client.post(DOC_PATH, json=source)
        assert response.status_code == 422 and "图表" in response.json()["detail"]


def test_document_scope_geometry_and_payload_limit_before_generation(api, monkeypatch):
    import app

    client, model = api
    body = _document(TABLE, table_sections=[0])
    assert client.post(DOC_PATH, json=body).status_code == 401
    _register(client)
    assert client.post(DOC_PATH, json=body, headers={"X-Study-Scope": "elsewhere"}).status_code == 409
    for bad in [
        *({**body, "table_sections": ids} for ids in [[-1], [1], [True], ["0"], [], [0, 0]]),
        {**body, "section_lengths": [1]}, {**body, "path": "/not/a/local/file"},
        _document("不是表格", table_sections=[0]),
        _document("第 1 页", images=[{"section": 0, "dataUrl": "https://example.org/p.png"}]),
    ]:
        assert client.post(DOC_PATH, json=bad).status_code == 422
    assert client.post(DOC_PATH, content=b"x" * ((15 << 20) + 1)).status_code == 413
    assert client.post(BASE + "/ai/organize", content=b"x" * ((256 << 10) + 1)).status_code == 413
    assert client.post(BASE + "/ai/organize-notes", json=body).status_code == 422
    monkeypatch.setattr(app, "vision_enabled", lambda: False)
    diagram = "data:image/png;base64," + base64.b64encode(_png()).decode()
    image = _document("第 1 页", images=[{"section": 0, "dataUrl": diagram}])
    assert client.post(DOC_PATH, json=image).status_code == 422
    assert not model.calls


def test_document_accepts_large_valid_picture_request(api):
    client, model = api
    _register(client)
    buffer = io.BytesIO()
    Image.new("RGB", (400, 400), "white").save(buffer, "PNG", compress_level=0)
    diagram = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
    assert len(diagram) > 256 << 10
    model.reply = {"questions": [{"type": "short", "stem": "观察图中背景是什么颜色？", "evidenceId": "E1",
                                  "questionFigureEvidenceIds": ["E2"], "answer": "白色"}]}
    response = client.post(DOC_PATH, json=_document("第 1 页", images=[{"section": 0, "dataUrl": diagram}]))
    assert response.status_code == 200
    assert response.json()["figureAssets"][0]["dataUrl"] == diagram


def test_choice_explanations_require_grounds_for_every_option_without_losing_good_rows(api):
    client, model = api
    _register(client)
    row = {"type": "choice", "stem": "下列哪些是偶数？", "answer": "AC",
           "options": [{"label": label, "text": str(i)} for i, label in enumerate("ABC", 2)]}
    correct = "A（正确）：2 除以 2 商为 1。\nB（错误）：3 除以 2 余 1。\nC（正确）：4 可写成 2×2。"
    cases = {
        "good": correct,
        "key": "AC",
        "selected-only": "A 和 C 正确，因为它们都能被 2 整除。",
        "missing": correct.split("\n", 1)[1],
        "mismatch": correct.replace("B（错误）", "B（正确）"),
        "duplicate": correct + "\nB（错误）：3 是奇数。",
        "invented": correct + "\nD（错误）：7 是奇数。",
        "tautology": correct.replace("3 除以 2 余 1。", "因为该选项错误。"),
        "echo": correct.replace("3 除以 2 余 1。", "3"),
    }
    model.reply = {"explanations": [{"id": k, "explanation": note} for k, note in cases.items()]}
    response = client.post(BASE + "/ai/answers/explain/batch",
                           json={"questions": [{**row, "id": k} for k in cases]})
    assert response.status_code == 200
    assert response.json() == {"explanations": {"good": correct}}
    assert "逐项" in model.calls[-1][0]["content"]
    model.reply = {"explanation": "正确答案 AC。"}
    assert client.post(BASE + "/ai/answers/explain", json=row).json() == {"explanation": ""}
    model.reply = {"explanation": correct}
    assert client.post(BASE + "/ai/answers/explain", json=row).json() == {"explanation": correct}


def test_figure_explanation_needs_all_options_in_addition_to_blind_solution(api):
    client, model = api
    _register(client)
    path = BASE + "/assist/explain-figure"
    image = "data:image/png;base64," + base64.b64encode(_png()).decode("ascii")
    row = {"type": "choice", "stem": "图中共有多少个格子？", "options": ["A. 3", "B. 4"],
           "answer": "B", "images": [{"dataUrl": image}]}
    model.reply = {"observations": "两行两列", "selfSufficient": True, "missingConditions": [],
                   "solvedAnswer": "B", "explanation": "B（正确）：图中有 2×2 个格子。"}
    assert client.post(path, json=row).json() == {"explanation": ""}
    complete = "A（错误）：只数三格遗漏右下角一格。\nB（正确）：图中有 2×2 个格子。"
    model.reply["explanation"] = complete
    assert client.post(path, json=row).json() == {"explanation": complete}
    model.reply["solvedAnswer"] = "A"
    assert client.post(path, json=row).json() == {"explanation": ""}
    system, user = model.calls[-1]
    assert "逐项" in system["content"]
    assert "answer" not in json.loads(user["content"][0]["text"])


def test_public_material_never_uses_a_bare_key_as_an_explanation_and_preserves_source_notes(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/organize"
    source = {"type": "choice", "stem": "哪个是偶数？", "answer": "B", "answerSource": "source",
              "options": [{"label": "A", "text": "3"}, {"label": "B", "text": "4"}],
              "explanation": "原稿短评：4 是偶数。"}
    model.reply = {"questions": [source, {**source, "explanation": "B", "explanationSource": "ai"}], "hasMore": False}
    extracted, generated = client.post(path, json={"text": "示例练习", "mode": "questions"}).json()["questions"]
    assert extracted["explanation"] == source["explanation"] and "explanationSource" not in extracted
    assert generated["answer"] == "B" and not generated["explanation"]

    complete = "A（错误）：3 是奇数。\nB（正确）：4 能被 2 整除。"
    model.reply = {"questions": [{**source, "explanation": "B"}, {**source, "explanation": complete}], "hasMore": False}
    pending, ready = client.post(path, json={"text": "依据奇偶性出题", "mode": "material"}).json()["questions"]
    assert "逐项" in model.calls[-1][0]["content"]
    assert pending["answer"] == "B" and not pending["explanation"]
    assert ready["explanation"] == complete and ready["explanationSource"] == "ai"


def test_choice_explanation_does_not_assign_another_distractor_to_an_integer_option(api):
    client, model = api
    _register(client)
    row = {"type": "choice", "stem": "报名 40 人，缺席 5 人。实际到场多少人？", "answer": "B",
           "options": [{"label": label, "text": value} for label, value in zip("ABCD", ("36", "35", "39", "40"))]}
    correct = ("A（错误）：36 比到场人数 35 多一人。\nB（正确）：40 减去 5 得到 35。"
               "\nC（错误）：39 比实际人数多四人。\nD（错误）：40 是报名人数，未扣除缺席。")
    path = BASE + "/ai/answers/explain"
    for bad in ("23+17=40 是报名总人数，不是实际到场合计。", "39 比实际人数多四人。"):
        model.reply = {"explanation": correct.replace("36 比到场人数 35 多一人。", bad)}
        assert client.post(path, json=row).json() == {"explanation": ""}
    model.reply = {"explanation": correct}
    assert client.post(path, json=row).json() == {"explanation": correct}

    row["stem"] = "实际到场合计多少人？\n| 组 | 报名 | 缺席 |\n| --- | --- | --- |\n| 东 | 23 | 4 |\n| 西 | 17 | 1 |"
    model.reply = {"explanation": correct.replace("36 比到场人数 35 多一人。", "36 是两组合计报名人数 23+17。")}
    assert client.post(path, json=row).json() == {"explanation": ""}
    comparison = correct.replace("39 比实际人数", "39 比实际人数 35 ").replace("40 是报名人数，未扣除缺席。", "40 比实际到场 35 多了 5 人。")
    model.reply = {"explanation": comparison}
    assert client.post(path, json=row).json() == {"explanation": comparison}


def test_public_study_reserves_second_slot_for_grading_during_generation(api, monkeypatch):
    import app

    client, model = api
    _register(client)
    public_study = app.public_study
    assert public_study is not None
    real_owner = app.visitors.owner
    captured = {}

    def spy_owner():
        value = real_owner()
        captured["owner"] = value
        return value

    monkeypatch.setattr(app.visitors, "owner", spy_owner)
    model.reply = {"questions": [{"type": "short", "stem": "测试？", "options": [], "answer": "答"}], "hasMore": False}
    assert client.post(BASE + "/ai/organize", json={"text": "素材", "mode": "material"}).status_code == 200
    owner = captured["owner"]

    # Hold 1 heavy slot in flight -> a 2nd heavy organize is rejected with 429, while grading succeeds
    public_study.requests[owner] = 1
    public_study.heavy_requests[owner] = 1
    try:
        blocked = client.post(BASE + "/ai/organize", json={"text": "第二份素材", "mode": "material"})
        assert blocked.status_code == 429
        assert "仍可继续作答和判题" in blocked.json()["detail"]

        model.reply = SCORE
        graded = client.post(BASE + "/language/review", json=REVIEW)
        assert graded.status_code == 200
    finally:
        public_study.requests.pop(owner, None)
        public_study.heavy_requests.pop(owner, None)


def test_public_workbench_accepts_adapt_request(api):
    client, model = api
    _register(client)
    model.reply = {
        "title": "假脱机技术配对",
        "task": "将 SPOOLing 组成部分与作用一一配对。",
        "layout": "side",
        "blocks": [{
            "kind": "match",
            "label": "部件与作用",
            "left": ["输入井", "输出井"],
            "right": ["模拟脱机输入磁带", "模拟脱机输出磁带"],
        }],
    }
    response = client.post(BASE + "/workbench", json={
        "adapt": True,
        "stem": "采用假脱机技术，将磁盘的一部分作为公共缓冲区以代替打印机，用以代替打印机的部分是____。",
        "type": "blank",
        "answer": "输出井",
    })
    assert response.status_code == 200, response.text
    sheet = response.json()
    assert sheet["blocks"][0]["kind"] == "match"
    assert len(sheet["blocks"][0]["left"]) == len(sheet["blocks"][0]["right"]) == 2


def _events(response):
    assert response.status_code == 200 and response.headers["content-type"].startswith("text/event-stream")
    return [(name[7:], json.loads(data[6:])) for name, data in
            (part.split("\n") for part in response.text.strip().split("\n\n") if not part.startswith(":"))]


def test_sse_import_real_progress_legacy_json_and_early_errors(api, monkeypatch):
    from starlette.formparsers import SpooledTemporaryFile

    client, _ = api
    path = BASE + "/ocr/import"
    headers = {"Accept": "text/event-stream"}
    assert client.post(path, headers=headers).status_code == 401
    old = _scope(client)
    _register(client)
    assert client.post(path, headers={**headers, **old}).status_code == 409
    assert client.post(path, headers=headers).status_code == 422
    rejected = client.post(path, headers=headers, files={"file": ("photo.heic", b"heic")})
    assert rejected.status_code == 415 and "HEIC" in rejected.json()["detail"]
    rejected = client.post(path, headers=headers, files={"file": ("huge.png", b"x" * ((20 << 20) + 1))})
    assert rejected.status_code == 413 and "20 MiB" in rejected.json()["detail"]

    def no_disk(*args):
        pytest.fail("upload spooled to disk")

    monkeypatch.setattr(SpooledTemporaryFile, "rollover", no_disk)
    monkeypatch.setenv("REVIEW_OCR_ENGINE", "manual")
    files = {"file": ("large.png", _png() + bytes(9 << 20))}
    response = client.post(path, files=files, headers=headers)
    render, scan, result = _events(response)
    assert render == ("progress", {"stage": "render", "done": 1, "total": 1})
    assert scan == ("progress", {"stage": "scan", "done": 1, "total": 1})
    assert result[0] == "result" and result[1]["sourceFile"] == "large.png"
    legacy = client.post(path, files={"file": ("large.png", _png())})
    assert legacy.headers["content-type"].startswith("application/json")
    assert legacy.json().keys() == result[1].keys()
    assert legacy.json()["ocr"]["pages"][0]["engine"] == "manual"


def test_sse_keepalive_and_late_error_vs_json_status(api, monkeypatch):
    from fastapi import HTTPException
    from modules.study.recall import import_queue, public_documents

    async def fail(*args):
        await asyncio.sleep(.03)
        raise HTTPException(413, "请拆分文件")

    monkeypatch.setattr(import_queue, "KEEP_ALIVE_SECONDS", .005)
    monkeypatch.setattr(public_documents, "_convert", fail)
    client, _ = api
    _register(client)
    path = BASE + "/ocr/import"
    files = {"file": ("file.png", _png())}
    response = client.post(path, files=files, headers={"Accept": "text/event-stream"})
    assert ": keep-alive\n\n" in response.text
    assert _events(response) == [("error", {"status": 413, "detail": "请拆分文件"})]
    legacy = client.post(path, files=files)
    assert legacy.status_code == 413 and legacy.json() == {"detail": "请拆分文件"}


@pytest.mark.parametrize("suffix", ["/ocr/import", "/ask", "/language/review", "/workbench"])
def test_slow_active_uploads_have_independent_idle_and_total_timeouts(suffix, monkeypatch):
    from fastapi import HTTPException, Request
    from modules.study import public

    monkeypatch.setenv("STUDY_MAX_ACTIVE", "11")
    monkeypatch.setenv("STUDY_UPLOAD_CONCURRENCY", "3")
    service = public.PublicStudy(SimpleNamespace(require=lambda kind: None), lambda: b"key", None, None)
    assert service.max_active == 11 and service.max_receiving == 3
    assert public.UPLOAD_SECONDS == 600 and public.UPLOAD_IDLE_SECONDS == 30
    monkeypatch.setattr(public, "UPLOAD_IDLE_SECONDS", .08)
    scope = {"type": "http", "path": suffix, "headers": [(b"x-study-scope", service.scope().encode())]}

    async def incoming(delay):
        parts = iter([True, True, True, False])

        async def receive():
            await asyncio.sleep(delay)
            return {"type": "http.request", "body": b"a", "more_body": next(parts)}

        async def handle(request):
            assert service.active == (0 if suffix == "/ocr/import" else 1)
            assert not service.heavy_requests
            return await request.body()

        return await service.admit(Request(scope, receive), handle)

    assert asyncio.run(incoming(.03)) == b"aaaa"
    with pytest.raises(HTTPException) as idle:
        asyncio.run(incoming(.2))
    assert idle.value.status_code == 408
    monkeypatch.setattr(public, "UPLOAD_SECONDS", .05)
    with pytest.raises(HTTPException) as total:
        asyncio.run(incoming(.03))
    assert total.value.status_code == 408
    assert not service.active and not service.receiving


def test_upload_does_not_compete_with_ai_and_receiving_is_bounded(api, monkeypatch):
    import app
    from modules.study.recall import public_documents

    client, _ = api
    _register(client)
    service = app.public_study
    monkeypatch.setattr(visitors, "owner", lambda: "member")
    client.headers.update(_scope(client))
    monkeypatch.setattr(service, "max_active", 1)
    monkeypatch.setattr(service, "max_receiving", 1)
    service.requests["member"] = service.heavy_requests["member"] = 1

    async def convert(*args):
        assert not service.receiving
        return {"ocr": {"pages": []}}

    monkeypatch.setattr(public_documents, "_convert", convert)
    try:
        files = {"file": ("quiz.png", _png())}
        path = BASE + "/ocr/import"
        response = client.post(path, files=files, headers={"Accept": "text/event-stream"})
        assert _events(response)[0][0] == "result"
        assert service.active == 1 and service.heavy_requests["member"] == 1
        service.receiving["other"] = 1
        busy = client.post(path, files=files, headers={"Accept": "text/event-stream"})
        assert busy.status_code == 429 and busy.json()["detail"]
    finally:
        service.receiving.clear()
        service.requests.clear()
        service.heavy_requests.clear()


@pytest.mark.parametrize("mode", ["questions", "material"])
def test_public_organize_rejects_placeholder_without_real_source(api, mode):
    client, model = api
    _register(client)
    model.reply = {"questions": [{"type": "short", "stem": "（原题缺失/乱码，略）", "answer": "甲",
                                   "figureRefs": ["F001"]}], "hasMore": False}
    response = client.post(BASE + "/ai/organize", json={"mode": mode, "text": "资料不完整"})
    assert response.status_code == 422 and "题干" in response.json()["detail"]


def test_public_organize_preserves_source_table_math_and_only_source_prompt_refs(api):
    client, model = api
    _register(client)
    stem = "根据下表计算 $x+1$。\n" + TABLE
    text = "简答题\n59. " + stem + "\n〔DOCX 题图 F001〕\n答：21\n〔DOCX 参考图 F002〕"
    model.reply = {"questions": [{"type": "short", "stem": "根据下表计算。", "sourceLabel": "简答题 59",
                                   "figureRefs": ["F002", "F999"], "answer": "21"}], "hasMore": False}
    response = client.post(BASE + "/ai/organize", json={"mode": "questions", "text": text})
    assert response.status_code == 200, response.text
    [row] = response.json()["questions"]
    assert row["stem"] == row["raw"] == stem
    assert row["figureRefs"] == ["F001"] and row["answerNeedsReview"] and "figureAssetIds" not in row


def test_document_allows_exact_original_table_echo_only_and_rejects_placeholders(api):
    client, model = api
    _register(client)
    prompt = "根据下表求两组人数之差 $x-y$。"
    row = {"type": "short", "evidenceId": "E1", "answer": "5"}
    model.reply = {"questions": [
        {**row, "stem": "（原题缺失/乱码，略）"},
        {**row, "stem": "另一题\n" + TABLE.replace("20", "22")},
        {**row, "stem": prompt + "\n" + TABLE},
    ]}
    response = client.post(DOC_PATH, json=_document(TABLE, table_sections=[0]))
    assert response.status_code == 200, response.text
    [question] = response.json()["questions"]
    assert question["stem"] == question["raw"] == prompt and question["materialSection"] == 0


def test_public_material_rejects_dropped_or_changed_source_table(api):
    client, model = api
    _register(client)
    path = BASE + "/ai/organize"
    body = {"text": TABLE, "mode": "material"}
    prompt = "根据下表，甲组人数是多少？"
    for table in ("", TABLE.replace("20", "21"), TABLE):
        model.reply = {"questions": [{"type": "short", "stem": prompt + "\n" + table, "answer": "20"}],
                       "hasMore": False}
        response = client.post(path, json=body)
        if table == TABLE:
            assert response.status_code == 200 and response.json()["questions"][0]["stem"].endswith(TABLE)
        else:
            assert response.status_code == 422
