"""Tests for per-feature Cloud vs. Local Ollama model routing and fallback."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules.config import settings as settings_module
from modules.llm import ChatClient, LLMError, OllamaClient, Usage
from modules.llm.routing import FallbackClient, client_for_task, effective_target, routing_summary
from modules.llm.vision import VisionRouter


@pytest.fixture
def isolated_env(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    accounts_file = tmp_path / ".env.accounts"
    local = tmp_path / ".env.local"
    monkeypatch.setattr(settings_module, "ENV_FILE", env)
    monkeypatch.setattr(settings_module, "ACCOUNTS_FILE", accounts_file)
    monkeypatch.setattr(settings_module, "LOCAL_FILE", local)
    from modules import accounts
    monkeypatch.setattr(accounts, "ENV_FILE", env)
    monkeypatch.setattr(accounts, "ACCOUNTS_FILE", accounts_file)
    for key in (
        "LLM_API_KEY", "DEEPSEEK_API_KEY", "LLM_PROVIDER", "LLM_MODEL", "LLM_PRESET", "LLM_BASE_URL",
        "VISION_MODE", "VISION_PROVIDER", "VISION_MODEL", "VISION_API_KEY", "PUBLIC_DEMO",
        "ROUTE_CHAT", "ROUTE_NOTES", "ROUTE_QUIZ", "ROUTE_VISION", "ROUTE_LIGHT",
        "LOCAL_LLM_URL", "LOCAL_LLM_MODEL", "ROUTE_FALLBACK_CLOUD",
    ):
        monkeypatch.delenv(key, raising=False)
    import app
    app.reset_llm()
    return env, accounts_file, local


def _test_client():
    import app
    return TestClient(app.app, base_url="http://127.0.0.1", client=("127.0.0.1", 45123))


def test_effective_target_follows_base_when_auto():
    cloud_env = {"LLM_PROVIDER": "deepseek", "DEEPSEEK_API_KEY": "sk-test", "VISION_MODE": "same"}
    assert effective_target(cloud_env, "chat") == "cloud"
    assert effective_target(cloud_env, "notes") == "cloud"
    assert effective_target(cloud_env, "vision") == "cloud"

    local_env = {"LLM_PROVIDER": "ollama", "VISION_MODE": "same"}
    assert effective_target(local_env, "chat") == "local"
    assert effective_target(local_env, "vision") == "local"

    off_vision_env = {**cloud_env, "VISION_MODE": "off"}
    assert effective_target(off_vision_env, "vision") == "off"
    assert effective_target({**off_vision_env, "ROUTE_VISION": "local"}, "vision") == "local"


def test_client_for_task_hybrid_routing_and_cross_vision():
    env = {
        "LLM_PROVIDER": "deepseek",
        "DEEPSEEK_API_KEY": "sk-cloud-test",
        "VISION_MODE": "same",
        "ROUTE_CHAT": "cloud",
        "ROUTE_NOTES": "local",
        "ROUTE_LIGHT": "local",
        "ROUTE_VISION": "cloud",
        "LOCAL_LLM_URL": "http://127.0.0.1:11434",
        "LOCAL_LLM_MODEL": "qwen3.5:9b",
        "ROUTE_FALLBACK_CLOUD": "on",
    }
    chat = client_for_task(env, "chat")
    assert isinstance(chat, ChatClient)
    assert chat.config.provider == "openai"

    notes = client_for_task(env, "notes")
    assert isinstance(notes, VisionRouter)
    assert isinstance(notes.text, FallbackClient)
    assert isinstance(notes.text.primary, OllamaClient)
    assert notes.text.primary.config.model == "qwen3.5:9b"
    assert notes.text.primary.config.base_url == "http://127.0.0.1:11434"
    assert isinstance(notes.text.fallback, ChatClient)
    assert isinstance(notes.vision, ChatClient)

    light_env = {**env, "ROUTE_VISION": "local", "ROUTE_FALLBACK_CLOUD": "off"}
    light = client_for_task(light_env, "light")
    assert isinstance(light, OllamaClient)
    assert light.config.model == "qwen3.5:9b"


def test_local_route_works_without_cloud_key():
    env = {
        "LLM_PROVIDER": "deepseek",
        "ROUTE_CHAT": "local",
        "ROUTE_VISION": "local",
        "LOCAL_LLM_MODEL": "qwen3.5:9b",
        "ROUTE_FALLBACK_CLOUD": "on",
    }
    client = client_for_task(env, "chat")
    assert isinstance(client, OllamaClient)
    assert client.config.model == "qwen3.5:9b"


def test_fallback_client_behavior():
    async def scenario():
        class PrimaryFail:
            config = SimpleNamespace(model="local-test")
            closed = False

            async def aclose(self):
                self.closed = True

            async def stream(self, messages, usage, max_tokens=2048, tools=None):
                if False:
                    yield ""
                raise LLMError("network", "无法连接本地 Ollama", True)

        class PrimaryPartialFail(PrimaryFail):
            async def stream(self, messages, usage, max_tokens=2048, tools=None):
                yield "partial "
                raise LLMError("network", "连接中断", True)

        class CloudOk:
            config = SimpleNamespace(model="cloud-test")
            closed = False
            calls = 0

            async def aclose(self):
                self.closed = True

            async def stream(self, messages, usage, max_tokens=2048, tools=None):
                self.calls += 1
                yield "from-"
                yield "cloud"

        cloud = CloudOk()
        fc = FallbackClient(PrimaryFail(), cloud)
        usage = Usage()
        chunks = [c async for c in fc.stream([], usage)]
        assert chunks == ["from-", "cloud"]
        assert cloud.calls == 1
        assert usage.fallback_from == "local-test"
        assert usage.fallback_to == "cloud-test"
        await fc.aclose()
        assert fc.primary.closed and cloud.closed

        cloud2 = CloudOk()
        fc2 = FallbackClient(PrimaryPartialFail(), cloud2)
        usage2 = Usage()
        collected = []
        with pytest.raises(LLMError):
            async for chunk in fc2.stream([], usage2):
                collected.append(chunk)
        assert collected == ["partial "]
        assert cloud2.calls == 0
        assert usage2.fallback_from == ""
        assert usage2.fallback_to == ""

    asyncio.run(scenario())


def test_settings_api_persists_routing_and_resets_task_clients(isolated_env):
    import app

    client = _test_client()
    headers = {"Origin": "http://localhost:5173"}
    res = client.put(
        "/api/settings",
        headers=headers,
        json={
            "values": {
                "LLM_API_KEY": "sk-test-routing",
                "ROUTE_CHAT": "cloud",
                "ROUTE_NOTES": "local",
                "ROUTE_VISION": "cloud",
                "LOCAL_LLM_URL": "http://127.0.0.1:11434/",
                "LOCAL_LLM_MODEL": "qwen3.5:9b",
                "ROUTE_FALLBACK_CLOUD": "on",
            },
            "clear": [],
        },
    )
    assert res.status_code == 200
    assert res.json()["vision"] is True

    notes_client = app.get_task_llm("notes")
    chat_client = app.get_task_llm("chat")
    assert isinstance(chat_client, ChatClient)
    assert isinstance(notes_client, VisionRouter)
    assert isinstance(notes_client.text, FallbackClient)
    assert notes_client.text.primary.config.base_url == "http://127.0.0.1:11434"
    assert "notes" in app.llm_clients and "chat" in app.llm_clients

    listing = client.get("/api/settings", headers=headers).json()
    groups = {g["id"]: {f["name"] for f in g["fields"]} for g in listing["groups"]}
    assert "routing" in groups
    assert {"ROUTE_CHAT", "ROUTE_NOTES", "ROUTE_QUIZ", "ROUTE_VISION", "ROUTE_LIGHT",
            "LOCAL_LLM_URL", "LOCAL_LLM_MODEL", "ROUTE_FALLBACK_CLOUD"} <= groups["routing"]
    assert groups["routing"].isdisjoint(groups["model"])
    assert groups["routing"].isdisjoint(groups["runtime"])

    res2 = client.put("/api/settings", headers=headers, json={"values": {"ROUTE_NOTES": "cloud"}, "clear": []})
    assert res2.status_code == 200
    assert app.llm_clients == {}
    assert isinstance(app.get_task_llm("notes"), ChatClient)

    health = client.get("/api/health").json()
    assert health["routing"]["chat"] == "cloud"
    assert health["routing"]["notes"] == "cloud"
    assert health["routing"]["vision"] == "cloud"
    assert health["routing"]["fallback_cloud"] is True
    assert set(health["routing"]["custom"]) == {"chat", "notes", "vision"}


def test_routing_summary_reports_targets_without_secrets():
    summary = routing_summary({
        "LLM_PROVIDER": "deepseek",
        "LLM_API_KEY": "sk-secret",
        "ROUTE_NOTES": "local",
        "ROUTE_VISION": "cloud",
        "ROUTE_FALLBACK_CLOUD": "off",
    })
    assert summary == {
        "chat": "cloud",
        "notes": "local",
        "quiz": "cloud",
        "light": "cloud",
        "vision": "cloud",
        "fallback_cloud": False,
        "custom": ["notes", "vision"],
    }
