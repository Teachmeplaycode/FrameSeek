"""Resolve the model already configured for FrameSeek or Recall study generation."""

from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit

from fastapi import HTTPException

from ..llm import ChatClient, LLMConfig, LLMError, OllamaClient, create_client
from ..llm.client import OLLAMA_FIRST_TOKEN_TIMEOUT, OLLAMA_MODEL
from modules.config.llm_protocol import DEFAULT_MODEL_PRESETS, configured_vision_mode, endpoint_parts, preset_model, preset_name
from .recall_mount import configure_runtime


def recall_settings(data_root: Path) -> dict:
    configure_runtime(data_root)
    from .recall.settings_store import default_store

    try:
        return default_store().get(secret=True)
    except (OSError, ValueError, sqlite3.Error) as exc:
        raise HTTPException(503, "无法读取 Recall 的模型设置，请重新打开学习模型设置后重试") from exc


def model_name(value: object, secret: str = "") -> str:
    if not isinstance(value, str):
        return ""
    name = value.strip()
    if "://" in name or name == secret or (len(secret) > 8 and secret in name):
        return ""
    return name if re.fullmatch(r"[\w./:@+-]{1,120}", name) else ""


def recall_config(data: dict, source: str) -> LLMConfig:
    if source == "recall-api":
        key = str(data.get("apiKey") or "").strip()
        model = model_name(data.get("model"), key)
        if not key or not model:
            raise HTTPException(422, "请在 Recall 的云端 API 设置中保存 API Key 和模型名称")
        try:
            url, params = endpoint_parts(str(data.get("baseUrl") or ""), allow_api_version=True)
        except ValueError as exc:
            raise HTTPException(422, "请检查 Recall 云端 API 设置中的服务地址") from exc
        deepseek = data.get("provider") == "deepseek"
        official_openai = urlsplit(url).hostname == "api.openai.com"
        restricted_temperature = official_openai and model.lower().startswith(("gpt-5", "o1", "o3", "o4"))
        thinking = deepseek and data.get("reasoningEffort") in {"low", "high", "max"}
        return LLMConfig(
            url, model, key, provider="openai", preset="deepseek" if deepseek else "custom",
            max_tokens_param="max_completion_tokens" if official_openai else "max_tokens",
            send_temperature=not (thinking or restricted_temperature),
            stream_usage=False, params=params, thinking=thinking,
        )

    if source == "recall-ollama":
        model = model_name(data.get("ollamaModel"), str(data.get("apiKey") or "").strip())
        if not model:
            raise HTTPException(422, "请在 Recall 的本地 Ollama 设置中选择出题模型")
        try:
            url, _ = endpoint_parts(str(data.get("ollamaUrl") or ""))
        except ValueError as exc:
            raise HTTPException(422, "请检查 Recall 本地 Ollama 设置中的服务地址") from exc
        return LLMConfig(url, model, "", provider="ollama", first_token_timeout=OLLAMA_FIRST_TOKEN_TIMEOUT)

    raise HTTPException(422, "请选择有效的学习出题模型")


def resolve_model(data_root: Path, source: str) -> tuple[ChatClient | OllamaClient, bool]:
    """Resolve a Recall source and give the caller ownership of one generation client."""
    config = recall_config(recall_settings(data_root), source)
    if source == "recall-ollama":
        from .recall.local_model_catalog import MODELS

        include_images = any(model.tag == config.model and "visionReviewer" in model.roles for model in MODELS)
    else:
        # Recall's cloud generator setting has no image capability declaration.
        include_images = False
    return create_client(config), include_images


def model_options(data_root: Path, frame_env: dict[str, str]) -> dict:
    try:
        frame = LLMConfig.from_env(frame_env)
    except (LLMError, ValueError):
        raw_name = frame_env.get("LLM_MODEL")
        if not raw_name:
            if frame_env.get("LLM_PROVIDER", "").strip().lower() == "ollama":
                raw_name = OLLAMA_MODEL
            elif (preset := preset_name(frame_env)) in DEFAULT_MODEL_PRESETS:
                raw_name = preset_model(preset)
        name = model_name(raw_name, frame_env.get("LLM_API_KEY") or frame_env.get("DEEPSEEK_API_KEY", ""))
        models = [{"id": "frameseek", "label": "帧寻默认模型", "model": name, "configured": False}]
    else:
        configured = True
        vision_mode = configured_vision_mode(frame_env)
        if vision_mode == "separate":
            try:
                LLMConfig.from_env(frame_env, prefix="VISION")
            except (LLMError, ValueError):
                configured = False
        models = [{"id": "frameseek", "label": "帧寻默认模型", "model": model_name(frame.model, frame.api_key),
                   "configured": configured and vision_mode in {"same", "off", "separate"}}]

    try:
        recall = recall_settings(data_root)
    except HTTPException:
        recall = {}
    for source, label, field in (
        ("recall-api", "Recall 云端 API", "model"),
        ("recall-ollama", "Recall 本地 Ollama", "ollamaModel"),
    ):
        try:
            recall_config(recall, source)
        except HTTPException:
            configured = False
        else:
            configured = True
        name = model_name(recall.get(field), str(recall.get("apiKey") or "").strip())
        models.append({"id": source, "label": label, "model": name, "configured": configured})
    return {"models": models}
