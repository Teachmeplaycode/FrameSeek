"""One place for model settings: cloud API, local Ollama address and which model does what.

Stored in the same local SQLite file as import jobs. The API key never leaves the backend;
``get()`` returns a masked preview unless ``secret=True``.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from pathlib import Path

import httpx

from .ocr_core import RUNTIME_ROOT

PROVIDERS = {"deepseek", "openai"}
GENERATORS = {"api", "ollama"}
ROLE_PROVIDERS = ("generator", "assistProvider", "completionProvider", "typeReviewProvider", "codeReviewer", "visionReviewer")
API_MODEL_OVERRIDES = ("assistApiModel", "completionApiModel", "typeReviewApiModel", "reviewApiModel", "visionReviewApiModel")
MODEL_FIELDS = ("model", "ollamaModel", "assistModel", "typeReviewModel", "completionModel",
                "codeReviewModel", "visionReviewModel", *API_MODEL_OVERRIDES)
MODEL_PATTERN = re.compile(r"^[\w./:@+-]{1,120}$")
URL_PATTERN = re.compile(r"^https?://[^\s/$.?#][^\s]*$")


def _frameseek_fallback() -> dict:
    """Inherit cloud/Ollama credentials from FrameSeek's main settings when Recall has no explicit key."""
    try:
        from modules.config import settings as frameseek_settings
        from ...llm.routing import local_ollama_config
        from modules.config.llm_protocol import PRESETS, preset_name
    except ImportError:
        return {}
    env = frameseek_settings.settings()
    out: dict = {}
    is_ollama_primary = env.get("LLM_PROVIDER", "").strip().lower() == "ollama"
    has_local_routing = bool(env.get("LOCAL_LLM_URL", "").strip() or env.get("LOCAL_LLM_MODEL", "").strip())
    if is_ollama_primary or has_local_routing:
        ollama_cfg = local_ollama_config(env)
        if ollama_cfg.base_url and URL_PATTERN.match(ollama_cfg.base_url):
            base_host = ollama_cfg.base_url.rstrip("/")
            for suffix in ("/v1/chat/completions", "/chat/completions", "/v1"):
                if base_host.endswith(suffix):
                    base_host = base_host.removesuffix(suffix).rstrip("/")
                    break
            out["ollamaUrl"] = base_host
        if ollama_cfg.model and MODEL_PATTERN.match(ollama_cfg.model):
            out["ollamaModel"] = ollama_cfg.model
    ollama_url = env.get("OLLAMA_HOST_URL", "").strip().rstrip("/")
    if ollama_url and URL_PATTERN.match(ollama_url) and "ollamaUrl" not in out:
        out["ollamaUrl"] = ollama_url
    ollama_model = env.get("OLLAMA_MODEL", "").strip()
    if ollama_model and MODEL_PATTERN.match(ollama_model) and "ollamaModel" not in out:
        out["ollamaModel"] = ollama_model
    preset = preset_name(env)
    api_key = env.get("LLM_API_KEY", "").strip()
    if not api_key and preset == "deepseek":
        api_key = env.get("DEEPSEEK_API_KEY", "").strip()
    if not api_key:
        if is_ollama_primary:
            out["generator"] = "ollama"
        return out
    preset_url, preset_model = PRESETS.get(preset, ("", "", ""))[1:3]
    base_url = (env.get("LLM_BASE_URL", "").strip() or preset_url or "https://api.deepseek.com").rstrip("/")
    if base_url.endswith("/chat/completions"):
        base_url = base_url.removesuffix("/chat/completions")
    model = env.get("LLM_MODEL", "").strip() or preset_model or "deepseek-flash"
    provider = "deepseek" if (preset == "deepseek" or "deepseek.com" in base_url.lower()) else "openai"
    out["apiKey"] = api_key
    out["provider"] = provider
    if URL_PATTERN.match(base_url):
        out["baseUrl"] = base_url
    if MODEL_PATTERN.match(model):
        out["model"] = model
    return out


def defaults() -> dict:
    base = {
        "provider": "deepseek",
        "apiKey": "",
        "baseUrl": "https://api.deepseek.com",
        "model": "deepseek-flash",
        "generator": "api",
        **dict.fromkeys(ROLE_PROVIDERS[1:], "api"),
        **dict.fromkeys(API_MODEL_OVERRIDES, ""),
        "localTypeReview": False,
        "ollamaUrl": "http://127.0.0.1:11434",
        "ollamaModel": "qwen3.5:9b",
        "assistModel": "qwen3.5:9b",
        "typeReviewModel": "qwen3.5:9b",
        "completionModel": "qwen2.5-coder:1.5b-base",
        "reasoningEffort": "none",
        "webSearch": False,
        "codeReviewModel": "qwen3.5:9b",
        "visionReviewModel": "qwen3.5:9b",
        # Exam answers are handwritten without imports; add the ones the code needs when running it.
        "autoImports": True,
    }
    base.update(_frameseek_fallback())
    # Explicit Recall-scoped environment variables override inherited FrameSeek defaults.
    env_overrides = {
        "apiKey": os.environ.get("REVIEW_DEEPSEEK_API_KEY", "").strip(),
        "baseUrl": os.environ.get("REVIEW_DEEPSEEK_BASE_URL", "").strip().rstrip("/"),
        "model": os.environ.get("REVIEW_DEEPSEEK_MODEL", "").strip(),
        "ollamaUrl": os.environ.get("REVIEW_OLLAMA_HOST_URL", "").strip().rstrip("/"),
        "ollamaModel": os.environ.get("REVIEW_OLLAMA_MODEL", "").strip(),
        "assistModel": os.environ.get("REVIEW_ASSIST_MODEL", "").strip(),
    }
    for key, value in env_overrides.items():
        if value:
            base[key] = value
    if env_overrides["baseUrl"] and "deepseek.com" in env_overrides["baseUrl"].lower():
        base["provider"] = "deepseek"
    return base


class SettingsStore:
    def __init__(self, db_path: Path | None = None):
        self.db_path = db_path or RUNTIME_ROOT / "ai.sqlite"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS ai_settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")

    def connect(self):
        return sqlite3.connect(self.db_path, timeout=10)

    def get(self, secret=False) -> dict:
        with self.connect() as db:
            row = db.execute("SELECT value FROM ai_settings WHERE id=1").fetchone()
        base = defaults()
        stored = json.loads(row[0]) if row else {}
        # If Recall saved non-credential preferences earlier without an API key, keep inheriting
        # FrameSeek's main API key/endpoint/model instead of masking it with an empty apiKey.
        if stored and not str(stored.get("apiKey") or "").strip() and base.get("apiKey"):
            stored = {k: v for k, v in stored.items() if k not in {"apiKey", "baseUrl", "model", "provider"}}
        settings = {**base, **stored}
        if settings["generator"] == "deepseek":  # Settings saved before providers were configurable.
            settings["generator"] = "api"
        if settings["provider"] not in PROVIDERS:
            settings["provider"] = "openai"
        if secret:
            return settings
        key = settings.pop("apiKey", "")
        preview = f"{key[:3]}••••{key[-4:]}" if len(key) > 8 else "••••" if key else ""
        return {**settings, "hasApiKey": bool(key), "apiKeyPreview": preview}

    def save(self, patch: dict) -> dict:
        current = self.get(secret=True)
        clean = {key: value for key, value in patch.items() if value is not None and key in current}
        for key in ("baseUrl", "ollamaUrl"):
            if key in clean:
                clean[key] = str(clean[key]).strip().rstrip("/")
                if not URL_PATTERN.match(clean[key]):
                    raise ValueError("地址必须是有效的 http:// 或 https:// 网址")
        if clean.get("generator") == "deepseek":
            clean["generator"] = "api"
        if any(key in clean and clean[key] not in GENERATORS for key in ROLE_PROVIDERS):
            raise ValueError("模型来源只能是云端 API 或本地 Ollama")
        for key in MODEL_FIELDS:
            if key in clean:
                clean[key] = str(clean[key]).strip()
                if key in API_MODEL_OVERRIDES and not clean[key]:
                    continue
                if not MODEL_PATTERN.match(clean[key]):
                    raise ValueError(f"模型名称无效：{clean[key] or '（空）'}")
        if "apiKey" in clean:
            clean["apiKey"] = str(clean["apiKey"]).strip()
        if "reasoningEffort" in clean and clean["reasoningEffort"] not in {"none", "low", "high", "max"}:
            raise ValueError("推理强度只能是 none、low、high 或 max")
        if "provider" in clean and clean["provider"] not in PROVIDERS:
            raise ValueError("未知的服务类型")
        with self.connect() as db:
            row = db.execute("SELECT value FROM ai_settings WHERE id=1").fetchone()
            stored = json.loads(row[0]) if row else {}
            merged = {**stored, **clean}
            db.execute("INSERT OR REPLACE INTO ai_settings VALUES (1, ?)", (json.dumps(merged, ensure_ascii=False),))
        return self.get()


_default: SettingsStore | None = None


def default_store() -> SettingsStore:
    global _default
    if _default is None:
        _default = SettingsStore()
    return _default


def set_default_store(store: SettingsStore) -> None:
    global _default
    _default = store


def role_model_settings(settings: dict, provider_key: str, api_model_key: str, local_model_key: str,
                        *, via: str | None = None) -> tuple[dict, str]:
    provider = via or settings.get(provider_key, "api")
    if provider == "ollama":
        model = settings[local_model_key]
        return {**settings, "generator": "ollama", "ollamaModel": model}, model
    model = settings.get(api_model_key) or settings["model"]
    return {**settings, "generator": "api", "model": model}, model


async def resolve_role_model(settings: dict, provider_key: str, api_model_key: str, local_model_key: str,
                             *, transport=None) -> tuple[dict, str]:
    selected, model = role_model_settings(settings, provider_key, api_model_key, local_model_key)
    if selected["generator"] == "ollama" and settings["apiKey"]:
        status = await ollama_status(settings["ollamaUrl"], transport=transport)
        installed = {item["name"].removesuffix(":latest") for item in status["models"]}
        if not status["available"] or model.removesuffix(":latest") not in installed:
            return role_model_settings(settings, provider_key, api_model_key, local_model_key, via="api")
    return selected, model


async def ollama_status(url: str, transport=None) -> dict:
    """Version and installed models of an Ollama server, or a readable reason it is unreachable."""
    started = time.perf_counter()
    try:
        async with httpx.AsyncClient(base_url=url, trust_env=False, timeout=httpx.Timeout(4, connect=1.5), transport=transport) as client:
            version = (await client.get("/api/version")).json().get("version", "")
            response = await client.get("/api/tags")
            response.raise_for_status()
            models = [{
                "name": item["name"],
                "size": item.get("size", 0),
                "parameterSize": (item.get("details") or {}).get("parameter_size", ""),
                "family": (item.get("details") or {}).get("family", ""),
            } for item in response.json().get("models", []) if isinstance(item.get("name"), str)]
    except httpx.ConnectError:
        return {"available": False, "url": url, "models": [], "error": f"连接不到 {url}，请确认 Ollama 已启动（ollama serve）"}
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
        return {"available": False, "url": url, "models": [], "error": f"{url} 不是可用的 Ollama 服务"}
    return {"available": True, "url": url, "version": version, "models": models, "latencyMs": round((time.perf_counter() - started) * 1000)}


async def api_status(base_url: str, api_key: str, model: str, transport=None) -> dict:
    """Check an OpenAI-compatible endpoint by listing models; no tokens are spent."""
    if not api_key:
        return {"ok": False, "error": "还没有填写 API Key"}
    started = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(12, connect=5), transport=transport) as client:
            response = await client.get(base_url.rstrip("/") + "/models", headers={"Authorization": f"Bearer {api_key}"})
    except httpx.TimeoutException:
        return {"ok": False, "error": "连接超时，请检查网络或 API 地址"}
    except httpx.HTTPError:
        return {"ok": False, "error": "无法连接到这个 API 地址"}
    latency = round((time.perf_counter() - started) * 1000)
    if response.status_code in (401, 403):
        return {"ok": False, "error": "API Key 无效或没有权限", "latencyMs": latency}
    try:
        payload = response.json()
    except ValueError:
        return {"ok": False, "error": f"地址返回的不是 API 响应（HTTP {response.status_code}），请检查是否少了 /v1", "latencyMs": latency}
    if response.is_error:
        message = (payload.get("error") or {}).get("message") if isinstance(payload.get("error"), dict) else payload.get("error")
        detail = str(message or "").replace(api_key, "[已隐藏]")[:300]
        return {"ok": False, "error": f"HTTP {response.status_code} {detail}".strip(), "latencyMs": latency}
    entries = [item for item in payload.get("data", []) if isinstance(item, dict) and isinstance(item.get("id"), str)]
    models = sorted(item["id"] for item in entries)
    # DeepSeek (and some others) describe each model; keep what helps pick one.
    details = [{
        "id": item["id"],
        "name": item.get("name") if isinstance(item.get("name"), str) else "",
        "contextWindow": item.get("context_window") if isinstance(item.get("context_window"), int) else None,
        "maxOutput": item.get("max_output_tokens") if isinstance(item.get("max_output_tokens"), int) else None,
        "inputModalities": [m for m in item.get("input_modalities") or [] if isinstance(m, str)],
        "effortLevels": [e for e in (item.get("effort") or {}).get("supported_levels") or [] if isinstance(e, str)],
    } for item in sorted(entries, key=lambda entry: entry["id"])[:300]]
    return {"ok": True, "models": models[:300], "details": details, "modelFound": (model in models) if models and model else None, "latencyMs": latency}
