"""Tests for Huawei Cloud ModelArts Studio (MaaS) preset, secret desensitization, routing, and probe."""
import asyncio
import json
from contextlib import aclosing

import httpx
import pytest
from fastapi.testclient import TestClient

from modules.config import settings as settings_module
from modules.llm import ChatClient, LLMConfig, OllamaClient, Usage
from modules.llm import probe as probe_module, routing
from modules.llm.routing import FallbackClient, client_for_task, routing_summary
from modules.llm.vision import VisionRouter

MAAS_URL = "https://api.modelarts-maas.com/openai/v1"
MAAS_TEXT_MODEL = "DeepSeek-V3"
MAAS_VISION_MODEL = "Qwen2.5-VL-72B-Instruct"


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
        "LLM_API_KEY", "DEEPSEEK_API_KEY", "LLM_PROVIDER", "LLM_PRESET", "LLM_BASE_URL", "LLM_MODEL",
        "VISION_MODE", "VISION_PROVIDER", "VISION_PRESET", "VISION_BASE_URL", "VISION_MODEL",
        "VISION_API_KEY", "VISION_REUSE_KEY", "PUBLIC_DEMO",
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


def test_huawei_maas_preset_exposed_and_defaults_resolved(isolated_env):
    body = _test_client().get("/api/settings", headers={"Origin": "http://localhost:5173"}).json()
    fields = {field["name"]: field for group in body["groups"] for field in group["fields"]}

    for role, model in (("LLM", MAAS_TEXT_MODEL), ("VISION", MAAS_VISION_MODEL)):
        preset_field = fields[f"{role}_PRESET"]
        option_values = [opt["value"] for opt in preset_field["options"]]
        assert "huawei-maas" in option_values
        assert preset_field["presets"]["huawei-maas"] == {"url": MAAS_URL, "model": model}

    config = LLMConfig.from_env({"LLM_PRESET": "huawei-maas", "LLM_API_KEY": "fixture-maas-token"})
    assert config.provider == "openai"
    assert config.preset == "huawei-maas"
    assert config.base_url == MAAS_URL
    assert config.model == MAAS_TEXT_MODEL

    client = ChatClient(config)
    try:
        body_no_think = client.body([{"role": "user", "content": "hi"}], 64, None, think=False)
        assert body_no_think.get("enable_thinking") is False
    finally:
        asyncio.run(client.aclose())


@pytest.mark.parametrize("mode", [None, "off", "separate"])
@pytest.mark.parametrize("route", ["auto", "cloud"])
def test_maas_routes_images_only_to_the_separate_vision_model(isolated_env, monkeypatch, mode, route):
    env = {"LLM_PRESET": "huawei-maas", "LLM_API_KEY": "fixture", "ROUTE_VISION": route}
    if mode:
        env["VISION_MODE"] = mode
    if mode == "separate":
        env.update(VISION_PRESET="huawei-maas", VISION_REUSE_KEY="on")
    seen = []

    def respond(request):
        body = json.loads(request.content)
        assert str(request.url) == MAAS_URL + "/chat/completions"
        seen.append((body["model"], "image_url" in json.dumps(body["messages"])))
        return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')

    def create(config):
        return ChatClient(config, transport=httpx.MockTransport(respond))

    monkeypatch.setattr(routing, "create_client", create)
    monkeypatch.setattr("modules.llm.client.create_client", create)

    async def ask():
        parts = [{"type": "text", "text": "画面内容"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]
        async with aclosing(client_for_task(env, "quiz")) as client:
            return [piece async for piece in client.stream([{"role": "user", "content": parts}], Usage())]

    assert asyncio.run(ask()) == ["OK"]
    expected = [(MAAS_VISION_MODEL, True)] if mode == "separate" else []
    assert seen == [*expected, (MAAS_TEXT_MODEL, False)]
    assert routing_summary(env)["vision"] == ("cloud" if mode == "separate" else "off")


def test_maas_respects_manual_model_and_vision_route_overrides(isolated_env):
    env = {"LLM_PRESET": "huawei-maas", "LLM_API_KEY": "fixture", "LLM_MODEL": "custom-vl",
           "VISION_PRESET": "huawei-maas", "VISION_MODEL": "custom-vision", "VISION_REUSE_KEY": "on"}
    assert LLMConfig.from_env(env, prefix="VISION").model == "custom-vision"
    assert routing_summary(env)["vision"] == "cloud"
    assert routing_summary({**env, "VISION_MODE": "off", "ROUTE_VISION": "local"})["vision"] == "local"
    assert routing_summary({"LLM_PRESET": "qwen"})["vision"] == "cloud"


def test_maas_vision_probe_uses_regional_endpoint_and_role_default(isolated_env, monkeypatch):
    url = "https://regional.example/openai/v1/chat/completions"
    calls = []

    def respond(request):
        assert str(request.url) == url
        body = json.loads(request.content)
        image = "image_url" in json.dumps(body["messages"])
        calls.append((body["model"], image))
        delta = {"content": "red" if image else "OK"}
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": delta}]}) + "\n\ndata: [DONE]\n\n")

    monkeypatch.setattr(probe_module, "create_client", lambda config: ChatClient(config, transport=httpx.MockTransport(respond)))
    draft = {
        "LLM_PRESET": "huawei-maas", "LLM_BASE_URL": url, "LLM_API_KEY": "fixture",
        "VISION_PRESET": "huawei-maas", "VISION_BASE_URL": url, "VISION_MODE": "separate", "VISION_REUSE_KEY": "on",
    }
    result = _test_client().post("/api/settings/llm/test?role=vision", json={"values": draft})
    assert result.status_code == 200 and result.json()["checks"]["vision"]["ok"]
    assert calls == [(MAAS_VISION_MODEL, False), (MAAS_VISION_MODEL, True)]


def test_huawei_maas_settings_write_and_secret_desensitization(isolated_env):
    client = _test_client()
    headers = {"Origin": "http://localhost:5173"}
    secret = "maas-secret-key-do-not-leak-987654"

    res = client.put(
        "/api/settings",
        headers=headers,
        json={
            "values": {
                "LLM_PROVIDER": "openai",
                "LLM_PRESET": "huawei-maas",
                "LLM_BASE_URL": f"{MAAS_URL}/chat/completions",
                "LLM_MODEL": MAAS_TEXT_MODEL,
                "LLM_API_KEY": secret,
                "VISION_MODE": "separate",
                "VISION_PROVIDER": "openai",
                "VISION_PRESET": "huawei-maas",
                "VISION_BASE_URL": MAAS_URL,
                "VISION_MODEL": MAAS_VISION_MODEL,
                "VISION_REUSE_KEY": "on",
            },
            "clear": [],
        },
    )
    assert res.status_code == 200
    assert secret not in res.text

    _, _, local = isolated_env
    local_text = local.read_text(encoding="utf-8")
    assert "LLM_PRESET=huawei-maas" in local_text
    assert f"LLM_API_KEY={secret}" in local_text

    get_res = client.get("/api/settings", headers=headers)
    assert get_res.status_code == 200
    assert secret not in get_res.text
    values = get_res.json()["values"]
    assert values["LLM_PRESET"]["value"] == "huawei-maas"
    assert values["LLM_MODEL"]["value"] == MAAS_TEXT_MODEL
    assert values["LLM_API_KEY"]["configured"] is True
    assert "value" not in values["LLM_API_KEY"]

    saved_env = settings_module.settings()
    text_cfg = LLMConfig.from_env(saved_env, prefix="LLM")
    assert text_cfg.base_url == MAAS_URL
    assert text_cfg.model == MAAS_TEXT_MODEL
    assert text_cfg.api_key == secret

    vision_cfg = LLMConfig.from_env(saved_env, prefix="VISION")
    assert vision_cfg.base_url == MAAS_URL
    assert vision_cfg.model == MAAS_VISION_MODEL
    assert vision_cfg.api_key == secret


def test_huawei_maas_feature_routing_and_fallback(isolated_env):
    env = {
        "LLM_PROVIDER": "openai",
        "LLM_PRESET": "huawei-maas",
        "LLM_API_KEY": "fixture-maas-route-key",
        "VISION_MODE": "separate",
        "VISION_PROVIDER": "openai",
        "VISION_PRESET": "huawei-maas",
        "VISION_REUSE_KEY": "on",
        "ROUTE_CHAT": "cloud",
        "ROUTE_NOTES": "local",
        "ROUTE_VISION": "auto",
        "LOCAL_LLM_URL": "http://127.0.0.1:11434",
        "LOCAL_LLM_MODEL": "qwen3.5:9b",
        "ROUTE_FALLBACK_CLOUD": "on",
    }

    chat = client_for_task(env, "chat")
    assert isinstance(chat, VisionRouter)
    assert isinstance(chat.text, ChatClient)
    assert chat.text.config.base_url == MAAS_URL
    assert chat.text.config.model == MAAS_TEXT_MODEL
    assert isinstance(chat.vision, ChatClient)
    assert chat.vision.config.model == MAAS_VISION_MODEL

    notes = client_for_task(env, "notes")
    assert isinstance(notes, VisionRouter)
    assert isinstance(notes.text, FallbackClient)
    assert isinstance(notes.text.primary, OllamaClient)
    assert isinstance(notes.text.fallback, ChatClient)
    assert notes.text.fallback.config.base_url == MAAS_URL
    assert notes.text.fallback.config.model == MAAS_TEXT_MODEL

    summary = routing_summary(env)
    assert summary["chat"] == "cloud"
    assert summary["notes"] == "local"
    assert summary["fallback_cloud"] is True
    assert "fixture-maas-route-key" not in json.dumps(summary)
    asyncio.run(chat.aclose())
    asyncio.run(notes.aclose())


def test_huawei_maas_probe_normal_401_and_timeout(isolated_env, monkeypatch):
    client = _test_client()
    headers = {"Origin": "http://localhost:5173"}
    draft_payload = {
        "values": {
            "LLM_PROVIDER": "openai",
            "LLM_PRESET": "huawei-maas",
            "LLM_BASE_URL": MAAS_URL,
            "LLM_MODEL": MAAS_TEXT_MODEL,
            "LLM_API_KEY": "fixture-maas-probe-key",
        },
        "clear": [],
    }

    def patch_transport(handler):
        def fake_create_client(config):
            return ChatClient(config, transport=httpx.MockTransport(handler))

        monkeypatch.setattr(probe_module, "create_client", fake_create_client)

    # 1. Normal SSE response + usage + tool call
    seen_auth = []

    def ok_handler(request: httpx.Request) -> httpx.Response:
        seen_auth.append(request.headers.get("authorization"))
        body = json.loads(request.content.decode("utf-8"))
        assert body["model"] == MAAS_TEXT_MODEL
        if body.get("tools"):
            tool_chunk = {
                "choices": [{
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_1",
                            "type": "function",
                            "function": {"name": "echo", "arguments": json.dumps({"value": "hello"})},
                        }]
                    }
                }]
            }
            sse = (
                f"data: {json.dumps(tool_chunk)}\n\n"
                'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
                "data: [DONE]\n\n"
            )
        else:
            sse = (
                'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n'
                'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n'
                "data: [DONE]\n\n"
            )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode("utf-8"))

    patch_transport(ok_handler)
    ok_res = client.post("/api/settings/llm/test?role=text", headers=headers, json=draft_payload)
    assert ok_res.status_code == 200
    ok_body = ok_res.json()
    assert seen_auth and all(h == "Bearer fixture-maas-probe-key" for h in seen_auth)
    assert ok_body["checks"]["connection"]["ok"] is True
    assert ok_body["checks"]["stream"]["ok"] is True
    assert ok_body["checks"]["usage"]["ok"] is True
    assert ok_body["checks"]["tools"]["ok"] is True
    assert ok_body["capabilities"] == "tools=1,usage=1"

    # 2. HTTP 401 unauthorized
    def auth_fail_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"message": "Invalid API Key"}})

    patch_transport(auth_fail_handler)
    unauth_res = client.post("/api/settings/llm/test?role=text", headers=headers, json=draft_payload)
    assert unauth_res.status_code == 200
    unauth_conn = unauth_res.json()["checks"]["connection"]
    assert unauth_conn["ok"] is False
    assert unauth_conn["code"] == "unauthorized"

    # 3. Network timeout
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("maas upstream timed out", request=request)

    patch_transport(timeout_handler)
    timeout_res = client.post("/api/settings/llm/test?role=text", headers=headers, json=draft_payload)
    assert timeout_res.status_code == 200
    timeout_conn = timeout_res.json()["checks"]["connection"]
    assert timeout_conn["ok"] is False
    assert timeout_conn["code"] == "timeout"


def test_huawei_maas_preserves_deepseek_qwen_custom_compat(isolated_env):
    deepseek_cfg = LLMConfig.from_env({"LLM_PRESET": "deepseek", "DEEPSEEK_API_KEY": "fixture-ds"})
    assert (deepseek_cfg.base_url, deepseek_cfg.model) == ("https://api.deepseek.com", "deepseek-flash")

    qwen_cfg = LLMConfig.from_env({"LLM_PRESET": "qwen", "LLM_API_KEY": "fixture-qwen"})
    assert (qwen_cfg.base_url, qwen_cfg.model) == ("https://maas.qianwenaiapi.com/compatible-mode/v1", "qwen3-vl-plus")

    custom_cfg = LLMConfig.from_env({
        "LLM_PRESET": "custom",
        "LLM_BASE_URL": "https://example.invalid/v1",
        "LLM_MODEL": "my-custom-model",
        "LLM_API_KEY": "fixture-custom",
    })
    assert (custom_cfg.base_url, custom_cfg.model, custom_cfg.preset) == (
        "https://example.invalid/v1",
        "my-custom-model",
        "custom",
    )
