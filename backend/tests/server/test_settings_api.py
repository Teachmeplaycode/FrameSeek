"""Settings panel API: desensitising secrets, keep/clear, env override, validation, local-only,
public-demo lock, and rebuilding the LLM client on a model change."""
import pytest
from fastapi.testclient import TestClient

from modules.config import settings as settings_module


@pytest.fixture
def files(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    accounts_file = tmp_path / ".env.accounts"
    local = tmp_path / ".env.local"
    monkeypatch.setattr(settings_module, "ENV_FILE", env)
    monkeypatch.setattr(settings_module, "ACCOUNTS_FILE", accounts_file)
    monkeypatch.setattr(settings_module, "LOCAL_FILE", local)
    from modules import accounts
    monkeypatch.setattr(accounts, "ENV_FILE", env)
    monkeypatch.setattr(accounts, "ACCOUNTS_FILE", accounts_file)
    for key in ("LLM_API_KEY", "DEEPSEEK_API_KEY", "TAVILY_API_KEY", "LLM_PROVIDER", "LLM_MODEL",
                "OLLAMA_NUM_CTX", "KEEP_UPLOADS", "PUBLIC_DEMO", "ASR_BACKEND", "ASR_LOCAL_FALLBACK", "QWEN_ASR_MODEL",
                "QWEN_ASR_API_KEY", "GROQ_ASR_MODEL", "GROQ_ASR_API_KEY", "AGENT_MODE"):
        monkeypatch.delenv(key, raising=False)
    return env, accounts_file, local


def _client():
    import app
    return TestClient(app.app, base_url="http://127.0.0.1", client=("127.0.0.1", 45123))


def test_get_desensitises_secrets(files):
    settings_module.write_local({"LLM_API_KEY": "sk-secret-123"})
    client = _client()
    text = client.get("/api/settings", headers={"Origin": "http://localhost:5173"}).text
    assert "sk-secret-123" not in text
    body = client.get("/api/settings", headers={"Origin": "http://localhost:5173"}).json()
    assert body["values"]["LLM_API_KEY"]["configured"] is True
    assert "value" not in body["values"]["LLM_API_KEY"]


def test_put_writes_local_and_applies(files):
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"LLM_MODEL": "deepseek-chat"}, "clear": []})
    assert r.status_code == 200
    _, _, local = files
    assert "LLM_MODEL=deepseek-chat" in local.read_text(encoding="utf-8")
    assert settings_module.settings()["LLM_MODEL"] == "deepseek-chat"


def test_write_local_is_utf8(files):
    settings_module.write_local({"CN_PROXY": "http://中文代理:8080"})
    _, _, local = files
    assert "中文代理" in local.read_text(encoding="utf-8")
    assert settings_module.read_local()["CN_PROXY"] == "http://中文代理:8080"


def test_secret_empty_keeps_old(files):
    settings_module.write_local({"LLM_API_KEY": "sk-old"})
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"LLM_API_KEY": ""}, "clear": []})
    assert r.status_code == 200
    assert r.json()["values"]["LLM_API_KEY"]["configured"] is True
    assert settings_module.read_local()["LLM_API_KEY"] == "sk-old"


def test_secret_clear_removes(files):
    settings_module.write_local({"LLM_API_KEY": "sk-old"})
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {}, "clear": ["LLM_API_KEY"]})
    assert r.status_code == 200
    assert r.json()["values"]["LLM_API_KEY"]["configured"] is False
    assert "LLM_API_KEY" not in settings_module.read_local()


def test_env_override_reported(files, monkeypatch):
    settings_module.write_local({"LLM_MODEL": "from-file"})
    monkeypatch.setenv("LLM_MODEL", "from-env")
    client = _client()
    v = client.get("/api/settings", headers={"Origin": "http://localhost:5173"}).json()["values"]["LLM_MODEL"]
    assert v["value"] == "from-env" and v["overridden_by_env"] is True and v["source"] == "environment"


def test_source_local_reported(files):
    settings_module.write_local({"LLM_MODEL": "from-panel"})
    client = _client()
    v = client.get("/api/settings", headers={"Origin": "http://localhost:5173"}).json()["values"]["LLM_MODEL"]
    assert v["value"] == "from-panel" and v["source"] == "local" and v["overridden_by_env"] is False


def test_unknown_field_rejected(files):
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"NOPE": "x"}, "clear": []})
    assert r.status_code == 400


def test_number_validation(files):
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"OLLAMA_NUM_CTX": "not-a-number"}, "clear": []})
    assert r.status_code == 400


def test_select_validation(files):
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"LLM_PROVIDER": "bogus"}, "clear": []})
    assert r.status_code == 400


def test_cross_site_refused(files):
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "https://evil.example"},
                   json={"values": {}, "clear": []})
    assert r.status_code == 403


def test_public_demo_rejects_write(files, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    client = _client()
    r = client.put("/api/settings", json={"values": {"LLM_MODEL": "x"}, "clear": []})
    assert r.status_code in (401, 403)


def test_reset_llm_on_provider_change(files, monkeypatch):
    import app
    sentinel = object()
    monkeypatch.setattr(app, "llm", sentinel)
    monkeypatch.setattr(app, "_stale_llm", [])
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"LLM_PROVIDER": "ollama"}, "clear": []})
    assert r.status_code == 200
    assert app.llm is None
    assert sentinel in app._stale_llm


def test_non_llm_change_keeps_client(files, monkeypatch):
    import app
    sentinel = object()
    monkeypatch.setattr(app, "llm", sentinel)
    monkeypatch.setattr(app, "_stale_llm", [])
    client = _client()
    r = client.put("/api/settings", headers={"Origin": "http://localhost:5173"},
                   json={"values": {"BROWSER": "off"}, "clear": []})
    assert r.status_code == 200
    assert app.llm is sentinel


def test_video_mode_switch_keeps_model_roles_and_applies_to_next_run(files, monkeypatch):
    import app
    from modules.agent.active_run import active_mode

    sentinel = object()
    monkeypatch.setattr(app, "llm", sentinel)
    roles = {"LLM_MODEL": "deepseek-flash", "VISION_MODE": "separate", "VISION_MODEL": "qwen3-vl-plus",
             "ASR_BACKEND": "qwen-cloud"}
    settings_module.write_local(roles)
    client = _client()
    headers = {"Origin": "http://localhost:5173"}
    assert active_mode() == "classic"
    groups = client.get("/api/settings", headers=headers).json()["groups"]
    mode_field = next(f for group in groups for f in group["fields"] if f["name"] == "AGENT_MODE")
    assert mode_field["default"] == "classic"

    for mode in ("sequential", "two_stage", "swarm", "classic"):
        response = client.put("/api/settings", headers=headers, json={"values": {"AGENT_MODE": mode}})
        assert response.status_code == 200
        assert response.json()["values"]["AGENT_MODE"]["value"] == mode
        assert active_mode() == mode
        assert settings_module.read_local() == {**roles, "AGENT_MODE": mode}
        assert app.llm is sentinel


@pytest.mark.parametrize(("provider", "model_field", "model", "key_field"), [
    ("qwen-cloud", "QWEN_ASR_MODEL", "qwen-audio-3.0-asr-flash", "QWEN_ASR_API_KEY"),
    ("groq", "GROQ_ASR_MODEL", "whisper-large-v3", "GROQ_ASR_API_KEY"),
])
def test_asr_provider_and_secret_are_independent_of_chat(files, monkeypatch, provider, model_field, model, key_field):
    import app

    sentinel = object()
    monkeypatch.setattr(app, "llm", sentinel)
    client = _client()
    headers = {"Origin": "http://localhost:5173"}
    config = {"ASR_BACKEND": provider, "ASR_LOCAL_FALLBACK": "off",
              model_field: model, key_field: "fixture-asr-only"}
    response = client.put("/api/settings", headers=headers, json={"values": config})
    assert response.status_code == 200
    assert settings_module.read_local() == config
    assert app.llm is sentinel

    response = client.get("/api/settings", headers=headers)
    assert config[key_field] not in response.text
    body = response.json()
    values = body["values"]
    assert values["ASR_BACKEND"]["value"] == provider
    assert values["ASR_LOCAL_FALLBACK"]["value"] == "off"
    assert values[model_field]["value"] == model
    assert values[key_field]["configured"]
    assert "value" not in values[key_field]
    groups = {group["id"]: {field["name"] for field in group["fields"]} for group in body["groups"]}
    asr_fields = {"ASR_BACKEND", model_field, key_field}
    assert asr_fields <= groups["model"]
    assert asr_fields.isdisjoint(groups["runtime"])


def test_qwen_preset_is_default_and_legacy_deepseek_still_resolves(files):
    from modules.llm import LLMConfig

    body = _client().get("/api/settings", headers={"Origin": "http://localhost:5173"}).json()
    fields = {field["name"]: field for group in body["groups"] for field in group["fields"]}
    assert fields["LLM_PRESET"]["default"] == "qwen"
    assert fields["LLM_PRESET"]["presets"]["deepseek"]["model"] == "deepseek-flash"
    for role in ("LLM", "VISION"):
        profile = fields[f"{role}_PRESET"]["presets"]["qwen"]
        assert profile == {"url": "https://maas.qianwenaiapi.com/compatible-mode/v1", "model": "qwen3-vl-plus"}
        config = LLMConfig.from_env({f"{role}_PRESET": "qwen", f"{role}_MODEL": profile["model"],
                                     f"{role}_API_KEY": "fixture-qwen-only"}, prefix=role)
        assert (config.base_url, config.model, config.preset) == (profile["url"], profile["model"], "qwen")
    default_qwen = LLMConfig.from_env({"LLM_API_KEY": "fixture-qwen-first-run"})
    assert (default_qwen.base_url, default_qwen.model, default_qwen.preset) == (
        "https://maas.qianwenaiapi.com/compatible-mode/v1", "qwen3-vl-plus", "qwen",
    )
    default_text = LLMConfig.from_env({"DEEPSEEK_API_KEY": "fixture-deepseek-only"})
    assert (default_text.base_url, default_text.model) == ("https://api.deepseek.com", "deepseek-flash")
