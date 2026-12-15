"""Per-feature Cloud vs. Local Ollama model routing with optional cloud fallback."""
from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import aclosing

from modules.runtime import log
from modules.config.llm_protocol import configured_vision_mode, maas_text_only
from .client import (
    ChatClient,
    LLMConfig,
    LLMError,
    OLLAMA_BASE_URL,
    OLLAMA_FIRST_TOKEN_TIMEOUT,
    OLLAMA_MODEL,
    OllamaClient,
    Usage,
    create_client,
)
from .vision import VisionRouter, answer_client

TASK_SETTING: dict[str, str] = {
    "chat": "ROUTE_CHAT",
    "notes": "ROUTE_NOTES",
    "quiz": "ROUTE_QUIZ",
    "light": "ROUTE_LIGHT",
}

DEFAULT_LOCAL_OLLAMA_URL = "http://127.0.0.1:11434"


def _base_is_local(env: dict[str, str]) -> bool:
    return env.get("LLM_PROVIDER", "deepseek").strip().lower() == "ollama"


def _parse_int(value: str, default: int) -> int:
    try:
        return int(value) if value.strip() else default
    except ValueError:
        return default


def _parse_float(value: str, default: float) -> float:
    try:
        return float(value) if value.strip() else default
    except ValueError:
        return default


def effective_target(env: dict[str, str], task: str = "chat") -> str:
    """Resolve the effective execution target ('cloud', 'local', or 'off' for vision) for a task."""
    if task == "vision":
        route = env.get("ROUTE_VISION", "auto").strip().lower()
        if route == "cloud" and not _has_separate_cloud_vision(env) and maas_text_only(_cloud_env(env)):
            return "off"
        if route in {"cloud", "local"}:
            return route
        mode = configured_vision_mode(env)
        if mode == "off":
            return "off"
        if mode == "separate":
            return "local" if env.get("VISION_PROVIDER", "openai").strip().lower() == "ollama" else "cloud"
        return "local" if _base_is_local(env) else "cloud"

    setting_key = TASK_SETTING.get(task, "ROUTE_CHAT")
    route = env.get(setting_key, "auto").strip().lower()
    if route in {"cloud", "local"}:
        return route
    return "local" if _base_is_local(env) else "cloud"


def local_ollama_config(env: dict[str, str], *, is_vision: bool = False) -> LLMConfig:
    """Build an Ollama LLMConfig using routing fields or existing Ollama settings."""
    configured_url = env.get("LOCAL_LLM_URL", "").strip()
    if not configured_url:
        configured_url = env.get("LLM_BASE_URL", "").strip() if _base_is_local(env) else ""
    base_url = (configured_url or DEFAULT_LOCAL_OLLAMA_URL or OLLAMA_BASE_URL).rstrip("/")

    configured_model = env.get("LOCAL_LLM_MODEL", "").strip()
    if not configured_model:
        configured_model = env.get("LLM_MODEL", "").strip() if _base_is_local(env) else ""
    model = configured_model or OLLAMA_MODEL

    num_ctx = _parse_int(env.get("OLLAMA_NUM_CTX", ""), 65536)
    timeout = _parse_float(env.get("LLM_FIRST_TOKEN_TIMEOUT", ""), float(OLLAMA_FIRST_TOKEN_TIMEOUT))
    return LLMConfig(
        base_url=base_url,
        model=model,
        api_key="",
        provider="ollama",
        num_ctx=num_ctx,
        first_token_timeout=timeout,
        tools_supported=True,
        is_vision=is_vision,
    )


def local_ollama_client(env: dict[str, str], *, is_vision: bool = False) -> OllamaClient:
    """Create a local Ollama client for routed tasks."""
    return OllamaClient(local_ollama_config(env, is_vision=is_vision))


def _cloud_env(env: dict[str, str]) -> dict[str, str]:
    if not _base_is_local(env):
        return env
    copy = dict(env)
    preset = env.get("LLM_PRESET", "").strip().lower() or "deepseek"
    copy["LLM_PROVIDER"] = "deepseek" if preset == "deepseek" else "openai"
    if preset != "custom":
        copy.pop("LLM_BASE_URL", None)
        copy.pop("LLM_MODEL", None)
    return copy


def _cloud_text_client(env: dict[str, str]) -> ChatClient | OllamaClient:
    return create_client(LLMConfig.from_env(_cloud_env(env), prefix="LLM"))


def _has_separate_cloud_vision(env: dict[str, str]) -> bool:
    return configured_vision_mode(env) == "separate" and env.get("VISION_PROVIDER", "openai").strip().lower() != "ollama"


def _cloud_vision_client(env: dict[str, str]) -> ChatClient | OllamaClient:
    if _has_separate_cloud_vision(env):
        return create_client(LLMConfig.from_env(env, prefix="VISION"))
    if maas_text_only(_cloud_env(env)):
        raise LLMError("no_vision_model", "请为华为云配置独立视觉模型")
    return _cloud_text_client(env)


def _optional_cloud_client(builder, env: dict[str, str]):
    try:
        return builder(env)
    except LLMError:
        return None


class FallbackClient:
    """Wrap a local primary client and fall back to cloud if it fails before yielding any output."""

    def __init__(self, primary: ChatClient | OllamaClient, fallback: ChatClient | OllamaClient):
        self.primary = primary
        self.fallback = fallback
        self.config = primary.config

    async def aclose(self) -> None:
        await self.primary.aclose()
        await self.fallback.aclose()

    async def stream(
        self,
        messages: list[dict],
        usage: Usage,
        max_tokens: int = 2048,
        tools: list[dict] | None = None,
        tool_choice: str | dict | None = None,
        *,
        think: bool | None = None,
    ) -> AsyncIterator[str]:
        extra: dict[str, object] = {}
        if tool_choice is not None:
            extra["tool_choice"] = tool_choice
        if think is not None:
            extra["think"] = think
        emitted = False
        try:
            async with aclosing(
                self.primary.stream(messages, usage, max_tokens=max_tokens, tools=tools, **extra)
            ) as deltas:
                async for delta in deltas:
                    emitted = True
                    yield delta
        except LLMError:
            if emitted or usage.tool_calls:
                raise
            log.event(
                "llm.fallback",
                primary=self.primary.config.model,
                fallback=self.fallback.config.model,
            )
            usage.fallback_from = self.primary.config.model
            usage.fallback_to = self.fallback.config.model
            async with aclosing(
                self.fallback.stream(messages, usage, max_tokens=max_tokens, tools=tools, **extra)
            ) as deltas:
                async for delta in deltas:
                    yield delta


def _with_fallback(env: dict[str, str], primary: OllamaClient, fallback_builder):
    if env.get("ROUTE_FALLBACK_CLOUD", "on").strip().lower() == "off":
        return primary
    fallback = _optional_cloud_client(fallback_builder, env)
    return FallbackClient(primary, fallback) if fallback is not None else primary


def routing_summary(env: dict[str, str]) -> dict[str, object]:
    """Secret-free summary of effective per-feature routing targets for health and diagnostics."""
    targets = {task: effective_target(env, task) for task in (*TASK_SETTING, "vision")}
    custom = [
        task
        for task, key in (*TASK_SETTING.items(), ("vision", "ROUTE_VISION"))
        if env.get(key, "auto").strip().lower() in {"cloud", "local"}
    ]
    return {
        **targets,
        "fallback_cloud": env.get("ROUTE_FALLBACK_CLOUD", "on").strip().lower() != "off",
        "custom": custom,
    }


def client_for_task(env: dict[str, str], task: str = "chat"):
    """Build the appropriate LLM client for a logical task according to feature routing settings."""
    setting_key = TASK_SETTING.get(task, "ROUTE_CHAT")
    text_route = env.get(setting_key, "auto").strip().lower()
    vision_route = env.get("ROUTE_VISION", "auto").strip().lower()
    if text_route == "auto" and vision_route == "auto":
        return answer_client(env)

    target_text = effective_target(env, task)
    target_vision = effective_target(env, "vision")

    text_client = (
        _with_fallback(env, local_ollama_client(env), _cloud_text_client)
        if target_text == "local"
        else _cloud_text_client(env)
    )

    if target_vision == "off":
        return VisionRouter(text_client, None)

    if target_vision == target_text:
        # Pinning vision to cloud still selects the configured cloud vision model.
        if ((vision_route == "auto" and configured_vision_mode(env) == "separate")
                or (vision_route == "cloud" and _has_separate_cloud_vision(env))):
            return VisionRouter(text_client, create_client(LLMConfig.from_env(env, prefix="VISION")))
        return text_client

    if target_vision == "local":
        vision_client = _with_fallback(
            env,
            local_ollama_client(env, is_vision=True),
            _cloud_vision_client,
        )
    else:
        vision_client = _cloud_vision_client(env)
    return VisionRouter(text_client, vision_client)
