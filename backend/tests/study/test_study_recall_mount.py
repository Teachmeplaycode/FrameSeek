from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from modules.config import settings
from modules.study import recall_mount
from modules.study.recall.settings_store import SettingsStore


@pytest.mark.parametrize(
    ("public", "host", "origin", "peer", "status"),
    [
        ("1", "localhost", None, "127.0.0.1", 404),
        ("", "external.example", None, "127.0.0.1", 403),
        ("", "localhost", "https://external.example", "127.0.0.1", 403),
        ("", "localhost", None, "192.0.2.1", 403),
    ],
)
def test_recall_blocks_public_and_nonlocal_requests_before_loading_dependencies(
    monkeypatch, tmp_path, public, host, origin, peer, status,
):
    monkeypatch.setenv("PUBLIC_DEMO", public)

    def unexpected_lookup(_):
        pytest.fail("A forbidden request reached the Recall loader")

    monkeypatch.setattr(recall_mount, "find_spec", unexpected_lookup)
    application = FastAPI()
    application.mount("/api/study/recall", recall_mount.recall_app(tmp_path))
    headers = {"origin": origin} if origin else {}
    client = TestClient(application, base_url=f"http://{host}", client=(peer, 50000))
    response = client.get("/api/study/recall/api/health", headers=headers)
    assert response.status_code == status


def test_recall_inherits_frameseek_settings_and_keeps_own_database_isolated(monkeypatch, tmp_path):
    for key in (
        "REVIEW_DEEPSEEK_API_KEY", "REVIEW_DEEPSEEK_BASE_URL", "REVIEW_DEEPSEEK_MODEL",
        "REVIEW_OLLAMA_HOST_URL", "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "LLM_PRESET",
        "LLM_PROVIDER", "DEEPSEEK_API_KEY", "OLLAMA_HOST_URL",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(settings, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(settings, "ACCOUNTS_FILE", tmp_path / ".env.accounts")
    local_config = tmp_path / ".env.local"
    local_config.write_text(
        "LLM_PRESET=qwen\n"
        "LLM_API_KEY=frame-layer-test-key\n"
        "LLM_BASE_URL=https://maas.qianwenaiapi.com/compatible-mode/v1\n"
        "LLM_MODEL=qwen3.5-plus\n"
        "OLLAMA_HOST_URL=http://127.0.0.1:11435\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "LOCAL_FILE", local_config)
    store = SettingsStore(tmp_path / "recall.sqlite")
    # Inherits FrameSeek's saved API key, endpoint, model and Ollama URL automatically
    assert store.get(secret=True)["apiKey"] == "frame-layer-test-key"
    assert store.get()["hasApiKey"] is True
    assert store.get()["provider"] == "openai"
    assert store.get()["baseUrl"] == "https://maas.qianwenaiapi.com/compatible-mode/v1"
    assert store.get()["model"] == "qwen3.5-plus"
    assert store.get()["ollamaUrl"] == "http://127.0.0.1:11435"

    # Saving non-key preferences in Recall keeps inheriting FrameSeek's key even after FrameSeek rotates it
    store.save({"webSearch": False})
    assert store.get(secret=True)["apiKey"] == "frame-layer-test-key"
    local_config.write_text(
        "LLM_PRESET=qwen\n"
        "LLM_API_KEY=frame-layer-rotated-key\n"
        "LLM_BASE_URL=https://maas.qianwenaiapi.com/compatible-mode/v1\n"
        "LLM_MODEL=qwen3.5-max\n"
        "OLLAMA_HOST_URL=http://127.0.0.1:11435\n",
        encoding="utf-8",
    )
    assert store.get(secret=True)["apiKey"] == "frame-layer-rotated-key"
    assert store.get()["model"] == "qwen3.5-max"

    # Explicit REVIEW_* env vars override inherited FrameSeek defaults
    monkeypatch.setenv("REVIEW_DEEPSEEK_API_KEY", "recall-process-test-key")
    monkeypatch.setenv("REVIEW_DEEPSEEK_BASE_URL", "https://recall.example")
    store_env = SettingsStore(tmp_path / "recall-env.sqlite")
    assert store_env.get(secret=True)["apiKey"] == "recall-process-test-key"
    assert store_env.get()["baseUrl"] == "https://recall.example"

    # Explicit key saved in Recall SQLite overrides both and never mutates FrameSeek's .env.local
    store_env.save({"apiKey": "recall-stored-test-key"})
    assert store_env.get(secret=True)["apiKey"] == "recall-stored-test-key"
    assert "apiKey" not in store_env.get()
    assert "LLM_API_KEY=frame-layer-rotated-key" in local_config.read_text(encoding="utf-8")


def test_recall_clearing_its_override_follows_maas_without_copying_a_key(monkeypatch, tmp_path):
    for key in (
        "REVIEW_DEEPSEEK_API_KEY", "REVIEW_DEEPSEEK_BASE_URL", "REVIEW_DEEPSEEK_MODEL",
        "LLM_API_KEY", "LLM_PRESET", "LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "LLM_KEY_FILE",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "legacy-fixture")
    settings.write_local({"LLM_PRESET": "huawei-maas"})
    store = SettingsStore(tmp_path / "recall.sqlite")
    assert not store.get()["hasApiKey"]

    store.save({"apiKey": "own-fixture", "baseUrl": "https://old.example/v1", "model": "old"})
    settings.write_local({"LLM_API_KEY": "primary-fixture"})
    assert store.get()["model"] == "old"
    public = store.save({"apiKey": "", "visionReviewApiModel": "custom-vision"})
    assert public["hasApiKey"] and "apiKey" not in public
    assert public["provider"] == "openai" and public["model"] == "DeepSeek-V3"
    assert public["baseUrl"] == "https://api.modelarts-maas.com/openai/v1"
    with store.connect() as db:
        assert "primary-fixture" not in db.execute("SELECT value FROM ai_settings").fetchone()[0]

    settings.write_local({"LLM_API_KEY": "rotated-fixture", "LLM_MODEL": "regional-text",
                          "LLM_BASE_URL": "https://regional.example/openai/v1/chat/completions/"})
    inherited = store.get(secret=True)
    assert inherited["apiKey"] == "rotated-fixture"
    assert inherited["baseUrl"] == "https://regional.example/openai/v1"
    assert inherited["model"] == "regional-text" and inherited["visionReviewApiModel"] == "custom-vision"
    settings.write_local({"LLM_API_KEY": None})
    assert not store.get()["hasApiKey"]
    settings.write_local({"LLM_PRESET": "deepseek", "LLM_BASE_URL": None, "LLM_MODEL": None})
    assert store.get(secret=True)["apiKey"] == "legacy-fixture"


def test_recall_inherits_frameseek_ollama_url_and_model_from_local_llm_config(monkeypatch, tmp_path):
    for key in (
        "REVIEW_DEEPSEEK_API_KEY", "REVIEW_DEEPSEEK_BASE_URL", "REVIEW_DEEPSEEK_MODEL",
        "REVIEW_OLLAMA_HOST_URL", "REVIEW_OLLAMA_MODEL", "LLM_API_KEY", "LLM_BASE_URL",
        "LLM_MODEL", "LLM_PRESET", "LLM_PROVIDER", "LOCAL_LLM_URL", "LOCAL_LLM_MODEL",
        "OLLAMA_HOST_URL", "OLLAMA_MODEL", "DEEPSEEK_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(settings, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(settings, "ACCOUNTS_FILE", tmp_path / ".env.accounts")
    local_config = tmp_path / ".env.local"
    local_config.write_text(
        "LLM_PROVIDER=ollama\n"
        "LLM_BASE_URL=http://127.0.0.1:11439/v1\n"
        "LLM_MODEL=qwen3:8b\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(settings, "LOCAL_FILE", local_config)
    store = SettingsStore(tmp_path / "recall-ollama.sqlite")
    data = store.get()
    assert data["generator"] == "ollama"
    assert data["ollamaUrl"] == "http://127.0.0.1:11439"
    assert data["ollamaModel"] == "qwen3:8b"
