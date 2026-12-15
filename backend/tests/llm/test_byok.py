import asyncio
import json

import httpx
import pytest

from modules.llm import ChatClient, LLMConfig, LLMError, Usage
from modules.llm.vision import VisionRouter
from tests.server.test_settings_api import _client, files


def sse(*pieces):
    return httpx.Response(200, text="".join(
        "data: " + json.dumps({"choices": [{"delta": p}]}) + "\n\n" for p in pieces) + "data: [DONE]\n\n")


def config(**kwargs):
    return LLMConfig.from_env({"LLM_PROVIDER": "openai", "LLM_PRESET": "openai",
                               "LLM_API_KEY": "fixture-only", "LLM_MODEL": "gpt-x", **kwargs})


def test_legacy_and_preset_resolution():
    old = LLMConfig.from_env({"DEEPSEEK_API_KEY": "fixture-only"})
    assert (old.provider, old.preset, old.model) == ("openai", "deepseek", "deepseek-flash")
    assert config().base_url == "https://api.openai.com/v1"
    legacy_custom = LLMConfig.from_env({"LLM_BASE_URL": "https://legacy.test/v1", "LLM_API_KEY": "fixture-only"})
    assert legacy_custom.model == "deepseek-flash" and not legacy_custom.deepseek_protocol
    assert config(LLM_PRESET="deepseek", LLM_BASE_URL="https://trusted.test/v1").deepseek_protocol
    with pytest.raises(LLMError, match="模型名"):
        config(LLM_MODEL="")


@pytest.mark.parametrize(("role", "mode", "prefix", "expected"), [
    ("text", "same", "LLM", {"tools", "vision"}),
    ("text", "separate", "LLM", {"tools"}),
    ("text", "off", "LLM", {"tools"}),
    ("vision", "separate", "VISION", {"vision"}),
])
def test_settings_probe_checks_only_the_selected_role(files, monkeypatch, role, mode, prefix, expected):
    import app

    async def run_probe(draft, saved, selected, updates, *, checks):
        assert selected == prefix and draft["VISION_MODE"] == mode
        assert checks == expected
        return {name: {"ok": True} for name in checks}

    monkeypatch.setattr(app.llm_probe, "probe", run_probe)
    response = _client().post(f"/api/settings/llm/test?role={role}", json={"values": {"VISION_MODE": mode}})
    assert response.is_success
    assert set(response.json()["checks"]) == expected


def test_endpoint_auth_and_compatibility_flags():
    profile = config(LLM_BASE_URL="https://unit.test/deploy/q/chat/completions/?api-version=2025-01-01-preview",
                     LLM_AUTH_STYLE="api-key", LLM_MAX_TOKENS_PARAM="max_completion_tokens",
                     LLM_SEND_TEMPERATURE="off", LLM_STREAM_USAGE="off",
                     LLM_EXTRA_HEADERS='{"X-Title":"GongJing"}', LLM_PROXY="http://localhost:8118")

    def handle(request):
        assert request.url.path == "/deploy/q/chat/completions"
        assert dict(request.url.params) == {"api-version": "2025-01-01-preview"}
        assert request.headers["api-key"] == "fixture-only" and request.headers["X-Title"] == "GongJing"
        assert "authorization" not in request.headers
        body = json.loads(request.content)
        assert body["max_completion_tokens"] == 12
        assert not {"max_tokens", "temperature", "stream_options", "thinking"} & body.keys()
        return sse({"reasoning": "first"}, {"content": "<th"}, {"content": "ink>hidden</thi"}, {"content": "nk>answer"})

    async def run():
        client = ChatClient(profile, transport=httpx.MockTransport(handle))
        use = Usage()
        try:
            answer = "".join([x async for x in client.stream([{"role": "user", "content": "Hi"}], use, max_tokens=12)])
            assert answer == "answer" and use.reasoning == "firsthidden"
        finally:
            await client.aclose()

    asyncio.run(run())


@pytest.mark.parametrize(("status", "code"), [(400, "bad_request"), (401, "unauthorized"), (403, "forbidden"),
                                             (404, "not_found"), (429, "rate_limited")])
def test_http_errors_suppress_upstream_credentials(status, code):
    async def run():
        client = ChatClient(config(), transport=httpx.MockTransport(lambda _: httpx.Response(
            status, json={"error": {"message": "Bearer fixture-only"}})))
        try:
            with pytest.raises(LLMError) as exc:
                _ = [piece async for piece in client.stream([], Usage())]
            assert exc.value.code == code and "fixture-only" not in str(exc.value)
        finally:
            await client.aclose()

    asyncio.run(run())


def test_stream_error_is_reported_without_echoing_upstream_credentials():
    async def run():
        transport = httpx.MockTransport(lambda _: httpx.Response(
            200, text='event: error\ndata: {"error":{"message":"Bearer fixture-only"}}\n\n'))
        client = ChatClient(config(), transport=transport)
        try:
            with pytest.raises(LLMError, match="推理过程中断") as raised:
                _ = [piece async for piece in client.stream([], Usage())]
            assert raised.value.code == "upstream" and "fixture-only" not in str(raised.value)
        finally:
            await client.aclose()

    asyncio.run(run())


def test_independent_vision_routes_and_reuses_descriptions():
    seen = []

    def handle(role):
        def respond(request):
            body = json.loads(request.content)
            seen.append((role, body))
            return sse({"content": '画面文字：你好' if role == "vision" else "Answer"})
        return respond

    async def run():
        text = ChatClient(config(), transport=httpx.MockTransport(handle("text")))
        vision = ChatClient(config(), transport=httpx.MockTransport(handle("vision")))
        router = VisionRouter(text, vision)
        messages = [{"role": "user", "content": [
            {"type": "text", "text": "帧 F003 · 00:23"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,aW1hZ2U="}},
        ]}]
        try:
            for _ in range(2):
                assert [x async for x in router.stream(messages, Usage())] == ["Answer"]
            assert [role for role, _ in seen] == ["vision", "text", "text"]
            for _, body in seen[1:]:
                payload = json.dumps(body, ensure_ascii=False)
                assert "image_url" not in payload and "F003 · 00:23" in payload and "你好" in payload
        finally:
            await router.aclose()

    asyncio.run(run())


def test_local_probe_redirects_no_credentials_to_new_host(files, monkeypatch):
    import app
    from modules.config.settings import write_local

    write_local({"LLM_API_KEY": "saved-fixture", "LLM_MODEL": "m"})
    client = _client()
    upload = {"values": {"LLM_BASE_URL": "https://another.test/v1"}}
    denied = client.post("/api/settings/llm/test", json=upload).json()
    assert denied["checks"]["connection"]["code"] == "new_origin"
    blocked = client.post("/api/settings/llm/test", json=upload, headers={"Origin": "https://example.test"})
    assert blocked.status_code == 403
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    assert client.get("/api/settings/llm/models").status_code == 403
    assert client.post("/api/settings/llm/test", json=upload).status_code == 403


def test_service_change_needs_a_key_for_the_new_origin(files):
    from modules.config.settings import read_local, write_local

    write_local({"LLM_API_KEY": "saved-fixture", "LLM_BASE_URL": "https://first.test/v1", "LLM_MODEL": "m"})
    client = _client()
    response = client.put("/api/settings", json={"values": {"LLM_BASE_URL": "https://first.test/proxy/v1"}})
    assert response.status_code == 200

    destination = {"LLM_BASE_URL": "https://second.test/v1"}
    response = client.put("/api/settings", json={"values": destination})
    assert response.status_code == 400
    assert "API Key" in response.json()["detail"]
    assert read_local()["LLM_BASE_URL"] == "https://first.test/proxy/v1"

    response = client.put("/api/settings", json={"values": {**destination, "LLM_API_KEY": "new-fixture"}})
    assert response.status_code == 200
    assert read_local()["LLM_BASE_URL"] == "https://second.test/v1"


def test_separate_vision_key_needs_its_own_origin_even_when_reuse_is_on(files, monkeypatch):
    from modules.llm import probe
    from modules.config.settings import write_local

    write_local({"VISION_MODE": "separate", "VISION_PRESET": "openai",
                 "VISION_API_KEY": "vision-fixture", "VISION_MODEL": "vision-model",
                 "VISION_BASE_URL": "https://vision.test/v1", "VISION_REUSE_KEY": "on"})
    monkeypatch.setattr(probe, "create_client", lambda *_: pytest.fail("Blocked drafts must not contact the provider"))
    client = _client()
    draft = {"values": {"VISION_BASE_URL": "https://second.test/v1"}}
    assert client.put("/api/settings", json=draft).status_code == 400
    assert client.post("/api/settings/llm/test?role=vision", json=draft).json()["checks"]["connection"]["code"] == "new_origin"
    listing = client.post("/api/settings/llm/models?role=vision", json=draft).json()
    assert not listing["models"] and "API Key" in listing["message"]


def test_blank_quoted_key_is_normalized_before_origin_check(files, monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "saved-fixture")
    response = _client().put("/api/settings", json={"values": {
        "LLM_BASE_URL": "https://second.test/v1", "LLM_API_KEY": "''",
    }})
    assert response.status_code == 400


def test_new_key_does_not_go_to_an_environment_locked_origin(files, monkeypatch):
    monkeypatch.setenv("LLM_BASE_URL", "https://first.test/v1")
    client = _client()
    values = {"LLM_BASE_URL": "https://second.test/v1", "LLM_API_KEY": "new-fixture"}
    assert client.put("/api/settings", json={"values": values}).status_code == 400
    probe = client.post("/api/settings/llm/test", json={"values": values}).json()
    assert probe["checks"]["connection"]["code"] == "locked_origin"


@pytest.mark.parametrize(("prefix", "role"), [("LLM", "text"), ("VISION", "vision")])
def test_new_key_does_not_carry_saved_private_headers_to_another_origin(files, monkeypatch, prefix, role):
    from modules.llm import probe
    from modules.config.settings import read_local, write_local

    field = f"{prefix}_EXTRA_HEADERS"
    saved_header = '{"X-Service-Token":"fixture-old-header"}'
    base = f"{prefix}_BASE_URL"
    write_local({
        "VISION_MODE": "separate",
        f"{prefix}_PRESET": "openai",
        f"{prefix}_API_KEY": "fixture-old-key",
        f"{prefix}_MODEL": "fixture-model",
        base: "https://first.test/v1",
        field: saved_header,
    })
    monkeypatch.setattr(probe, "create_client", lambda *_: pytest.fail("Blocked drafts must not contact the provider"))
    client = _client()
    assert client.put("/api/settings", json={"values": {base: "https://first.test/subpath/v1"}}).status_code == 200

    destination = {base: "https://second.test/v1", f"{prefix}_API_KEY": "fixture-new-key"}
    draft = {"values": destination}
    response = client.put("/api/settings", json=draft)
    assert response.status_code == 400 and "自定义请求头" in response.json()["detail"]
    assert read_local()[base] == "https://first.test/subpath/v1"
    result = client.post(f"/api/settings/llm/test?role={role}", json=draft).json()
    assert result["checks"]["connection"]["code"] == "new_headers_origin"
    models = client.post(f"/api/settings/llm/models?role={role}", json=draft).json()
    assert not models["models"] and "自定义请求头" in models["message"]

    assert client.put("/api/settings", json={**draft, "clear": [field]}).status_code == 200
    assert field not in read_local()
    assert client.put("/api/settings", json={"values": {
        base: "https://third.test/v1", field: '{"X-Service-Token":"fixture-new-header"}',
    }}).status_code == 400
    assert client.put("/api/settings", json={"values": {
        base: "https://third.test/v1", f"{prefix}_API_KEY": "fixture-third-key",
        field: '{"X-Service-Token":"fixture-third-header"}',
    }}).status_code == 200


def test_headers_in_incomplete_profile_stay_at_their_origin(files):
    from modules.config.settings import read_local, write_local

    write_local({"LLM_BASE_URL": "https://first.test/v1",
                 "LLM_EXTRA_HEADERS": '{"X-Service-Token":"fixture-header"}'})
    response = _client().put("/api/settings", json={"values": {"LLM_BASE_URL": "https://second.test/v1"}})
    assert response.status_code == 400 and "自定义请求头" in response.json()["detail"]
    assert read_local()["LLM_BASE_URL"] == "https://first.test/v1"


def test_environment_overrides_protect_effective_private_headers(files, monkeypatch):
    from modules.config.settings import write_local

    write_local({"LLM_BASE_URL": "https://first.test/v1", "LLM_API_KEY": "fixture-key", "LLM_MODEL": "m"})
    monkeypatch.setenv("LLM_EXTRA_HEADERS", '{"X-Service-Token":"fixture-environment-header"}')
    client = _client()
    destination = {"LLM_BASE_URL": "https://second.test/v1", "LLM_API_KEY": "fixture-new-key"}
    for payload in (
        {"values": destination, "clear": ["LLM_EXTRA_HEADERS"]},
        {"values": {**destination, "LLM_EXTRA_HEADERS": '{"X-Service-Token":"fixture-new-header"}'}},
    ):
        response = client.put("/api/settings", json=payload)
        assert response.status_code == 400 and "自定义请求头" in response.json()["detail"]
        checks = client.post("/api/settings/llm/test", json=payload).json()["checks"]
        assert checks["connection"]["code"] == "new_headers_origin"

    monkeypatch.delenv("LLM_EXTRA_HEADERS")
    monkeypatch.setenv("LLM_BASE_URL", "https://first.test/v1")
    payload = {"values": {"LLM_BASE_URL": "https://second.test/v1",
                          "LLM_EXTRA_HEADERS": '{"X-Service-Token":"fixture-new-header"}'}}
    response = client.put("/api/settings", json=payload)
    assert response.status_code == 400 and "被环境变量覆盖" in response.json()["detail"]
    checks = client.post("/api/settings/llm/test", json=payload).json()["checks"]
    assert checks["connection"]["code"] == "locked_origin"
