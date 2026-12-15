import base64
import json
from io import BytesIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

Image = pytest.importorskip("PIL.Image", reason="study extra required for the Recall grading service")

from modules.study.recall import code_review, language_review
from modules.study.recall.settings_store import SettingsStore


@pytest.mark.parametrize(
    ("kind", "image_field", "overrides", "expected_model"),
    [
        ("calculation", "", {}, "text-grader"),
        ("proof", "", {}, "text-grader"),
        ("calculation", "", {"visionReviewApiModel": "selected-grader"}, "selected-grader"),
        ("proof", "", {"visionReviewer": "ollama", "visionReviewModel": "local-grader"}, "local-grader"),
        ("calculation", "image", {"visionReviewApiModel": "photo-grader"}, "photo-grader"),
        ("proof", "problemImage", {"visionReviewApiModel": "photo-grader"}, "photo-grader"),
    ],
)
def test_grades_one_working_with_the_configured_model(monkeypatch, tmp_path, kind, image_field, overrides, expected_model):
    store = SettingsStore(tmp_path / "settings.sqlite")
    store.save({"provider": "openai", "apiKey": "fixture", "reviewApiModel": "text-grader", **overrides})
    monkeypatch.setattr(language_review, "default_store", lambda: store)
    monkeypatch.setattr(code_review, "default_store", lambda: store)
    working = r"由条件可得 $x^2=4$。"
    payload = {"type": kind, "stem": "求 x 并说明依据。", "answer": working}
    if image_field:
        png = BytesIO()
        Image.new("RGB", (2, 2), "white").save(png, "PNG")
        payload[image_field] = "data:image/png;base64," + base64.b64encode(png.getvalue()).decode()
    summary = "平方等式成立，但还未求出两个根。"

    async def upstream(client, settings, system, parts, instruction, parse, **options):
        model = settings["ollamaModel"] if settings["generator"] == "ollama" else settings["model"]
        assert model == expected_model
        assert json.loads(parts[0]["text"])["answer"] == working
        assert ("依已完成的论证给部分分" if kind == "proof" else "按已经完成的步骤给分") in system
        if image_field:
            assert parts[-1]["image_url"]["url"] == payload[image_field]
        else:
            assert all(part["type"] == "text" for part in parts)
        return parse(json.dumps({"score": 65, "summary": summary, "referenceAnswer": "x = ±2", "issues": []}))

    monkeypatch.setattr(language_review.ai_import, "chat_json", upstream)
    application = FastAPI()
    application.include_router(language_review.router)
    response = TestClient(application).post("/api/language/review", json=payload)
    assert response.status_code == 200, response.text
    assert response.json() == {"model": expected_model, "score": 65, "summary": summary, "referenceAnswer": "x = ±2", "issues": []}
