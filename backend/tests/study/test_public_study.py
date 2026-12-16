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
    correct = {"id": "even", "answer": "B", "note": "4 能被 2 整除。"}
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
