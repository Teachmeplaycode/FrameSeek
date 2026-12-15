import asyncio
import json
from contextlib import aclosing

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from modules.llm import ChatClient, OllamaClient, Usage
from modules.study import model_settings
from modules.study.recall import settings_store


@pytest.fixture
def recall_store(tmp_path, monkeypatch):
    monkeypatch.setenv("REVIEW_RUNTIME_ROOT", str(tmp_path / "recall"))
    store = settings_store.SettingsStore(tmp_path / "recall" / ".runtime" / "ai.sqlite")
    monkeypatch.setattr(settings_store, "_default", store)
    store.save({
        "provider": "openai", "apiKey": "recall-fixture-key", "model": "gpt-5-mini",
        "baseUrl": "https://api.openai.com/v1/chat/completions", "ollamaModel": "qwen3.5:4b",
        "ollamaUrl": "http://127.0.0.1:11435", "generator": "ollama",
    })
    return store


@pytest.mark.parametrize("source", ["recall-api", "recall-ollama"])
def test_uses_the_selected_recall_model_and_real_client_protocol(source, recall_store, tmp_path, monkeypatch):
    requests = []

    def upstream(request):
        requests.append(request)
        if source == "recall-api":
            return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
        return httpx.Response(200, text='{"message":{"content":"OK"},"done":true}\n')

    def create(config):
        cls = ChatClient if source == "recall-api" else OllamaClient
        return cls(config, transport=httpx.MockTransport(upstream))

    monkeypatch.setattr(model_settings, "create_client", create)
    client, includes_images = model_settings.resolve_model(tmp_path, source)

    async def collect():
        async with aclosing(client):
            return [piece async for piece in client.stream([{"role": "user", "content": "出题"}], Usage(), max_tokens=900)]

    assert asyncio.run(collect()) == ["OK"]
    assert client.http.is_closed
    [request] = requests
    body = json.loads(request.content)
    if source == "recall-api":
        assert includes_images is False
        assert str(request.url) == "https://api.openai.com/v1/chat/completions"
        assert request.headers["Authorization"] == "Bearer recall-fixture-key"
        assert body["model"] == "gpt-5-mini" and body["max_completion_tokens"] == 900
        assert "temperature" not in body and "stream_options" not in body
    else:
        assert includes_images is True
        assert str(request.url) == "http://127.0.0.1:11435/api/chat"
        assert "Authorization" not in request.headers
        assert body["model"] == "qwen3.5:4b" and body["options"]["num_predict"] == 900


def test_reports_unconfigured_cloud_and_keeps_unverified_local_models_text_only(recall_store, tmp_path):
    recall_store.save({"apiKey": "", "ollamaModel": "llama3.1:8b"})
    with pytest.raises(HTTPException, match="API Key") as error:
        model_settings.resolve_model(tmp_path, "recall-api")
    assert error.value.status_code == 422
    client, includes_images = model_settings.resolve_model(tmp_path, "recall-ollama")
    try:
        assert client.config.model == "llama3.1:8b"
        assert includes_images is False
    finally:
        asyncio.run(client.aclose())


def test_metadata_reuses_saved_settings_and_only_exposes_safe_fields(recall_store, tmp_path):
    frame_env = {"DEEPSEEK_API_KEY": "frame-fixture-key"}
    first = model_settings.model_options(tmp_path, frame_env)["models"]
    assert [(row["id"], row["model"], row["configured"]) for row in first] == [
        ("frameseek", "deepseek-flash", True), ("recall-api", "gpt-5-mini", True), ("recall-ollama", "qwen3.5:4b", True),
    ]
    assert all(set(row) == {"id", "label", "model", "configured"} for row in first)
    assert "fixture-key" not in json.dumps(first) and "https://" not in json.dumps(first)

    recall_store.save({"model": "recall-fixture-key", "ollamaModel": "qwen3.5:2b"})
    _, cloud, local = model_settings.model_options(tmp_path, frame_env)["models"]
    assert cloud["model"] == "" and cloud["configured"] is False
    assert local["model"] == "qwen3.5:2b"


def test_models_route_is_local_only_and_uncached(recall_store, monkeypatch):
    import app as app_module

    monkeypatch.delenv("PUBLIC_DEMO", raising=False)
    monkeypatch.setattr(app_module, "all_settings", lambda: {})
    local = TestClient(app_module.app, base_url="http://localhost", client=("127.0.0.1", 3000))
    remote = TestClient(app_module.app, base_url="http://localhost", client=("192.0.2.1", 3000))
    response = local.get("/api/study/models")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["models"][1]["model"] == "gpt-5-mini"
    assert remote.get("/api/study/models").status_code == 403
    assert local.get("/api/study/models", headers={"origin": "https://example.org"}).status_code == 403

    monkeypatch.setenv("PUBLIC_DEMO", "1")
    assert local.get("/api/study/models").status_code == 403
