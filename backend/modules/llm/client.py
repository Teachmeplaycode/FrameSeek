"""Streaming chat clients: OpenAI-compatible (DeepSeek by default) or a local Ollama.

Configuration comes from the environment, falling back to `backend/.env` (real environment variables win):
  LLM_PROVIDER   deepseek (default; any OpenAI-compatible service) or ollama
  LLM_BASE_URL   default https://api.deepseek.com, or http://localhost:11434 for ollama
  LLM_MODEL      default deepseek-flash, or qwen3.5:9b for ollama (must accept images)
  LLM_API_KEY    or DEEPSEEK_API_KEY; not needed for ollama
  LLM_KEY_FILE   path to a file holding the key, either bare or as one `NAME=value` line
  OLLAMA_NUM_CTX context window for ollama, default 65536 (its OpenAI endpoint can't set this,
                 so the native /api/chat is used)
  LLM_FIRST_TOKEN_TIMEOUT  seconds to wait for the first word; default 90, or 300 for ollama
                           (a local model also has to load and read every image first)
"""
from __future__ import annotations

import asyncio
import json
import os
from contextlib import contextmanager
from contextvars import ContextVar
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from modules.config.settings import parse_assignment, read_env_file, settings  # noqa: F401 (re-exported for tests)
from modules.runtime import log
from modules.accounts import spend
from modules.config.llm_protocol import DEFAULT_MODEL_PRESETS, KEYLESS, PRESETS, endpoint_parts, preset_model, preset_name

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-flash"
# A busy DeepSeek keeps the request open with keep-alive lines for up to 10 minutes instead of
# failing, so socket timeouts never fire. These deadlines bound the wait ourselves.
FIRST_TOKEN_TIMEOUT = 90   # seconds until the first content
ANSWER_TIMEOUT = 300       # seconds for the whole answer once it has started
OLLAMA_BASE_URL = "http://localhost:11434"
OLLAMA_MODEL = "qwen3.5:9b"
OLLAMA_FIRST_TOKEN_TIMEOUT = 300


EXACT: ContextVar[float | None] = ContextVar("llm_exact_temperature", default=None)


@contextmanager
def exact():
    """Calls inside answer at temperature 0: reading a node graph, steps or comments off the material is
    copying, and the same video should give the same result every time."""
    token = EXACT.set(0.0)
    try:
        yield
    finally:
        EXACT.reset(token)


def temperature() -> float:
    """LLM_TEMPERATURE (default 0.3); benchmarks use 0 so two runs differ less; 0 inside exact()."""
    if EXACT.get() is not None:
        return EXACT.get()
    try:
        return float(settings().get("LLM_TEMPERATURE", "0.3"))
    except ValueError:
        return 0.3


class LLMError(Exception):
    """A model call failed; `message` is user-facing Chinese."""

    def __init__(self, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.code, self.message, self.retryable = code, message, retryable

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "retryable": self.retryable}


@dataclass
class LLMConfig:
    base_url: str
    model: str
    api_key: str = field(repr=False)
    provider: str = "deepseek"
    num_ctx: int = 65536
    first_token_timeout: float = FIRST_TOKEN_TIMEOUT
    thinking: bool = False  # DeepSeek's thinking mode: slower, for multi-step work like AI 修改

    preset: str = ""
    max_tokens_param: str = "max_tokens"
    send_temperature: bool = True
    stream_usage: bool = True
    thinking_mode: str = "auto"
    auth_style: str = "bearer"
    headers: dict[str, str] = field(default_factory=dict, repr=False)
    params: dict[str, str] = field(default_factory=dict)
    proxy: str | None = field(default=None, repr=False)
    tools_supported: bool = True
    is_vision: bool = False

    @property
    def deepseek_protocol(self) -> bool:
        return self.preset == "deepseek" or (not self.preset and urlsplit(self.base_url).hostname == "api.deepseek.com")

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None, *, prefix: str = "LLM",
                 require_model: bool = True) -> LLMConfig:
        env = settings() if env is None else env

        def value(name, default=""):
            return env.get(f"{prefix}_{name}", "").strip() or default

        explicit_provider = value("PROVIDER").lower()
        has_legacy_deepseek = prefix == "LLM" and (
            explicit_provider == "deepseek"
            or bool(env.get("DEEPSEEK_API_KEY", "").strip())
            or (not value("PRESET") and bool(value("BASE_URL")) and explicit_provider == "")
        )
        provider = explicit_provider or ("deepseek" if has_legacy_deepseek else "openai")
        caps = dict(part.split("=", 1) for part in value("CAPABILITIES").split(",") if "=" in part)
        if provider == "ollama":
            return cls(value("BASE_URL", OLLAMA_BASE_URL).rstrip("/"), value("MODEL", OLLAMA_MODEL), "",
                       provider="ollama", num_ctx=int(env.get("OLLAMA_NUM_CTX", "65536")),
                       first_token_timeout=float(value("FIRST_TOKEN_TIMEOUT", str(OLLAMA_FIRST_TOKEN_TIMEOUT))),
                       tools_supported=caps.get("tools") != "0", is_vision=prefix == "VISION")
        preset = preset_name(env, prefix)
        if provider not in ("deepseek", "openai") or preset not in PRESETS:
            raise LLMError("invalid_provider", "请选择有效的模型协议和服务预设")
        default_url = PRESETS[preset][1]
        model = value("MODEL", preset_model(preset, prefix) if preset in DEFAULT_MODEL_PRESETS else "")
        if require_model and not model:
            raise LLMError("no_model", "请填写模型名，或从服务的模型列表选择")
        try:
            base, query = endpoint_parts(value("BASE_URL", default_url), allow_api_version=True)
        except ValueError:
            raise LLMError("invalid_base_url", "请填写有效的模型服务地址") from None
        headers = extra_headers(value("EXTRA_HEADERS"))
        auth_style = value("AUTH_STYLE", "bearer")
        tokens = value("MAX_TOKENS_PARAM", "max_tokens")
        thinking_mode = value("THINKING", "auto")
        if (auth_style not in {"bearer", "api-key"} or tokens not in {"max_tokens", "max_completion_tokens"}
                or thinking_mode not in {"auto", "on", "off", "unsupported"}):
            raise LLMError("invalid_settings", "模型协议参数有误")
        key = value("API_KEY")
        if not key and prefix == "LLM" and preset == "deepseek":
            key = env.get("DEEPSEEK_API_KEY", "").strip()
        if not key and value("KEY_FILE"):
            key = read_key_file(Path(value("KEY_FILE")).expanduser())
        if not key and prefix == "VISION" and env.get("VISION_REUSE_KEY", "").lower() == "on":
            text = cls.from_env(env, require_model=False)
            if origin_of(base) != origin_of(text.base_url):
                raise LLMError("invalid_vision_key", "视觉模型与文本模型使用同一个服务地址时才能复用密钥")
            key = text.api_key
        if not key and (preset not in KEYLESS or urlsplit(base).hostname not in {"localhost", "127.0.0.1", "::1"}):
            raise LLMError("no_api_key", "未配置模型密钥，请在设置中填写 API Key")
        protocol_preset = preset
        if preset == "deepseek" and not value("PRESET") and urlsplit(base).hostname != "api.deepseek.com":
            # Existing legacy configs could point the DeepSeek-named protocol at another provider.
            protocol_preset = "custom"
        return cls(base, model, key, provider="openai", preset=protocol_preset, max_tokens_param=tokens,
                   send_temperature=value("SEND_TEMPERATURE", "on").lower() != "off",
                   stream_usage=value("STREAM_USAGE", "on").lower() != "off",
                   thinking_mode=thinking_mode, auth_style=auth_style, headers=headers, params=query,
                   proxy=value("PROXY") or None, tools_supported=caps.get("tools") != "0",
                   is_vision=prefix == "VISION",
                   first_token_timeout=float(value("FIRST_TOKEN_TIMEOUT", str(FIRST_TOKEN_TIMEOUT))))


def origin_of(base: str) -> tuple:
    url = urlsplit(base)
    return url.scheme, url.hostname, url.port or (443 if url.scheme == "https" else 80)


def extra_headers(value: str) -> dict[str, str]:
    if not value:
        return {}
    try:
        headers = json.loads(value)
        if not isinstance(headers, dict):
            raise ValueError
        for key, val in headers.items():
            if (not isinstance(val, str) or not key or any(not (c.isascii() and (c.isalnum() or c in "-_")) for c in key)
                    or key.lower() in {"host", "authorization", "api-key", "content-length",
                                       "transfer-encoding", "connection", "proxy-authorization"}
                    or any(ord(c) < 32 or ord(c) > 126 for c in val)):
                raise ValueError
        return headers
    except ValueError:
        raise LLMError("invalid_headers", "自定义请求头必须是有效的 JSON 字符串对象") from None


def read_key_file(path: Path) -> str:
    try:
        lines = [line.strip() for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip() and not line.startswith("#")]
    except OSError:
        raise LLMError("no_api_key", f"无法读取密钥文件 {path}")
    if len(lines) != 1:
        raise LLMError("no_api_key", "密钥文件应只有一行")
    return parse_assignment(lines[0])[1]


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict


@dataclass
class Usage:
    """What a stream reported besides its text: token counts, why it stopped, requested tool calls."""
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    cached_tokens: int | None = None  # of the prompt, read from the provider's context cache (cheaper, faster)
    finish_reason: str | None = None
    tool_calls: list[ToolCall] = field(default_factory=list)
    reasoning: str = ""  # thinking mode: passed back with the tool calls it led to
    fallback_from: str = ""  # set when FallbackClient switched from local Ollama to cloud
    fallback_to: str = ""


def assistant_message(text: str, calls: list[ToolCall], reasoning: str = "") -> dict:
    """The model's turn that asked for tools, in the OpenAI format both clients accept."""
    turn = {"role": "assistant", "content": text, "tool_calls": [
        {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": json.dumps(c.arguments, ensure_ascii=False)}}
        for c in calls]}
    if reasoning:  # DeepSeek's thinking mode wants it back within the turn
        turn["reasoning_content"] = reasoning
    return turn


def tool_message(call: ToolCall, content: str) -> dict:
    return {"role": "tool", "tool_call_id": call.id, "name": call.name, "content": content}


def parse_arguments(raw) -> dict:
    if isinstance(raw, dict):
        return raw
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


HTTP_ERRORS = {
    400: ("bad_request", "模型拒绝了请求（参数或图片格式不被支持）", False),
    401: ("unauthorized", "模型密钥无效或已过期", False),
    402: ("insufficient_balance", "模型账户余额不足", False),
    403: ("forbidden", "模型服务拒绝访问，请检查密钥权限、模型权限或服务地域", False),
    404: ("not_found", "模型或接口不存在，请检查模型名和服务地址是否含正确的 /v1 或服务版本路径", False),
    422: ("bad_request", "模型拒绝了请求参数", False),
    429: ("rate_limited", "模型请求过于频繁，请稍后再试", True),
}


class Deadline:
    """Bounds each read by the time left: `first` seconds until content starts, then `rest`.

    Applied per await (never held across a generator's `yield`).
    """

    def __init__(self, first: float, rest: float):
        self.loop = asyncio.get_running_loop()
        self.first, self.rest = first, rest
        self.at = self.loop.time() + first
        self.started = False

    def start(self) -> None:
        if not self.started:
            self.started = True
            self.at = self.loop.time() + self.rest

    async def wait(self, awaitable):
        try:
            return await asyncio.wait_for(awaitable, max(0.0, self.at - self.loop.time()))
        except TimeoutError:
            if self.started:
                raise LLMError("timeout", "模型回答时间过长，已中断", True) from None
            raise LLMError("busy", f"模型服务繁忙，{self.first:.0f} 秒内没有响应，请稍后重试", True) from None


class InlineReasoning:
    """Strip a leading <think> block even when the tags straddle SSE chunks."""

    def __init__(self):
        self.pending = ""
        self.state = "prefix"

    def feed(self, delta: str, usage: Usage) -> str:
        if self.state == "answer":
            return delta
        self.pending += delta
        if self.state == "prefix":
            candidate = self.pending.lstrip()
            if "<think>".startswith(candidate) and candidate != "<think>":
                return ""
            if not candidate.startswith("<think>"):
                self.state = "answer"
                visible, self.pending = self.pending, ""
                return visible
            self.state = "thinking"
            self.pending = candidate.removeprefix("<think>")
        thought, ended, visible = self.pending.partition("</think>")
        if ended:
            self.state = "answer"
            self.pending = ""
            usage.reasoning += thought
            return visible.lstrip("\n")
        # Keep just the possible partial closing tag to bound buffering.
        if len(thought) > 7:
            usage.reasoning += thought[:-7]
            self.pending = thought[-7:]
        return ""

    def finish(self, usage: Usage) -> str:
        if self.state == "thinking":
            usage.reasoning += self.pending
            return ""
        return self.pending


class ChatClient:
    """OpenAI-compatible /chat/completions (DeepSeek and the like)."""

    def __init__(self, config: LLMConfig, *, transport: httpx.AsyncBaseTransport | None = None, timeout: float = 120,
                 first_token_timeout: float | None = None, answer_timeout: float = ANSWER_TIMEOUT):
        self.config = config
        self.first_token_timeout = first_token_timeout or config.first_token_timeout
        self.answer_timeout = answer_timeout
        headers = dict(config.headers)
        if config.api_key:
            if config.auth_style == "api-key":
                headers["api-key"] = config.api_key
            else:
                headers["Authorization"] = f"Bearer {config.api_key}"
        try:
            self.http = httpx.AsyncClient(
                base_url=config.base_url, transport=transport, trust_env=False,
                timeout=httpx.Timeout(timeout, connect=10), headers=headers, params=config.params,
                proxy=config.proxy if transport is None else None,
            )
        except ValueError:
            raise LLMError("invalid_proxy", "模型代理地址无效") from None

    async def aclose(self) -> None:
        await self.http.aclose()

    def body(self, messages: list[dict], max_tokens: int, tools: list[dict] | None = None,
             tool_choice: str | dict | None = None, *, think: bool | None = None) -> dict:
        body = {
            "model": self.config.model, "messages": messages, "stream": True,
            self.config.max_tokens_param: max_tokens,
        }
        if self.config.stream_usage:
            body["stream_options"] = {"include_usage": True}
        if self.config.send_temperature:
            body["temperature"] = temperature()
        if tools and self.config.tools_supported:
            body["tools"] = tools
            if tool_choice is not None:
                body["tool_choice"] = tool_choice
        mode = self.config.thinking_mode
        if think is not None and mode != "unsupported":
            parsed = urlsplit(self.config.base_url)
            host = (parsed.hostname or "").lower()
            if self.config.deepseek_protocol or mode in {"on", "off"}:
                body["thinking"] = {"type": "enabled" if think else "disabled"}
            elif not think:
                if self.config.preset in {"qwen", "qwen-token-plan", "dashscope", "huawei-maas"} or host.endswith(("qianwenaiapi.com", "aliyuncs.com", "modelarts-maas.com")):
                    body["enable_thinking"] = False
                elif self.config.preset == "vllm":
                    body["chat_template_kwargs"] = {"enable_thinking": False}
                elif host in {"localhost", "127.0.0.1", "::1"}:
                    body["think"] = False
                    if parsed.port == 11434:
                        body["reasoning_effort"] = "none"
                    else:
                        body["chat_template_kwargs"] = {"enable_thinking": False}
        elif mode in {"on", "off"} or (mode == "auto" and self.config.deepseek_protocol):
            body["thinking"] = {"type": "enabled" if mode == "on" or (mode == "auto" and self.config.thinking) else "disabled"}
        return body

    async def stream(self, messages: list[dict], usage: Usage, max_tokens: int = 2048,
                     tools: list[dict] | None = None,
                     tool_choice: str | dict | None = None,
                     *, think: bool | None = None) -> AsyncIterator[str]:
        """Yield content deltas; fills `usage` (incl. requested tool calls) as the stream reports it.

        Each read is bounded by the time left before the deadline (never held across a `yield`):
        `first_token_timeout` until content starts, then `answer_timeout` for the rest.
        """
        deadline = Deadline(self.first_token_timeout, self.answer_timeout)
        before_deadline = deadline.wait
        response = None
        partial: dict[int, dict] = {}  # tool calls arrive in pieces, keyed by index
        inline = InlineReasoning()
        try:
            request = self.http.build_request(
                "POST", "/chat/completions",
                json=self.body(messages, max_tokens, tools, tool_choice=tool_choice, think=think),
            )
            try:
                response = await before_deadline(self.http.send(request, stream=True))
            except httpx.TransportError:
                # A pooled keep-alive connection the server already closed: one fresh attempt.
                response = await before_deadline(self.http.send(request, stream=True))
            if response.status_code >= 400:
                code, message, retryable = HTTP_ERRORS.get(
                    response.status_code, ("upstream", f"模型服务暂时不可用（HTTP {response.status_code}）", True))
                raise LLMError(code, message, retryable)
            lines = response.aiter_lines()
            while True:
                try:
                    line = await before_deadline(anext(lines))
                except StopAsyncIteration:
                    break
                if not line.startswith("data:"):
                    continue  # includes the ": keep-alive" lines a busy server sends
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                chunk = json.loads(data)
                if not isinstance(chunk, dict):
                    continue
                if chunk.get("error"):
                    raise LLMError("upstream", "模型推理过程中断，请检查模型服务的运行状态", True)
                if chunk.get("usage"):
                    usage.prompt_tokens = chunk["usage"].get("prompt_tokens")
                    usage.completion_tokens = chunk["usage"].get("completion_tokens")
                    # DeepSeek: prompt_cache_hit_tokens; OpenAI-style: prompt_tokens_details.cached_tokens
                    usage.cached_tokens = chunk["usage"].get("prompt_cache_hit_tokens",
                                                             (chunk["usage"].get("prompt_tokens_details") or {}).get("cached_tokens"))
                for choice in chunk.get("choices") or []:
                    if choice.get("finish_reason"):
                        usage.finish_reason = choice["finish_reason"]
                    for piece in (choice.get("delta") or {}).get("tool_calls") or []:
                        deadline.start()
                        call = partial.setdefault(piece.get("index", 0), {"id": "", "name": "", "args": ""})
                        call["id"] = piece.get("id") or call["id"]
                        function = piece.get("function") or {}
                        call["name"] = function.get("name") or call["name"]
                        call["args"] += function.get("arguments") or ""
                    packet = choice.get("delta") or {}
                    reasoning = packet.get("reasoning_content") or packet.get("reasoning")
                    if isinstance(reasoning, str) and reasoning:
                        deadline.start()
                        usage.reasoning += reasoning
                    delta = packet.get("content")
                    if isinstance(delta, str) and delta:
                        deadline.start()
                        visible = inline.feed(delta, usage)
                        if visible:
                            yield visible
            if tail := inline.finish(usage):
                yield tail
            usage.tool_calls = [ToolCall(c["id"] or f"call_{i}", c["name"], parse_arguments(c["args"]))
                                for i, c in sorted(partial.items()) if c["name"]]
        except httpx.TimeoutException:
            raise LLMError("timeout", "模型响应超时，请重试", True)
        except httpx.TransportError as exc:
            # Which transport failure it was (a refused connection, a stream cut mid-answer …) and where:
            # the user only sees "check the network", the log keeps the detail.
            log.event("llm.transport", host=urlsplit(str(self.http.base_url)).hostname or "",
                      model=self.config.model, type=type(exc).__name__, message=str(exc)[:200])
            raise LLMError("network", "无法连接模型服务，请检查网络", True)
        except json.JSONDecodeError:
            raise LLMError("upstream", "模型返回了无法解析的数据", True)
        finally:
            if response is not None:
                await response.aclose()
            if usage.prompt_tokens or usage.completion_tokens:  # priced against the day's budget (modules/accounts/spend.py)
                spend.llm(usage.prompt_tokens, usage.cached_tokens, usage.completion_tokens,
                          deepseek=self.config.deepseek_protocol, vision=self.config.is_vision)


class OllamaClient:
    """Local Ollama through its native /api/chat, which (unlike its OpenAI endpoint) takes num_ctx.

    Accepts the same OpenAI-style messages as ChatClient. Native messages carry images separately
    from the text, so each text part opens a new message and the images after it join that message:
    a frame's "帧 F001 · 00:05" label travels with its picture.
    """

    def __init__(self, config: LLMConfig, *, transport: httpx.AsyncBaseTransport | None = None,
                 first_token_timeout: float | None = None, answer_timeout: float = ANSWER_TIMEOUT):
        self.config = config
        self.first_token_timeout = first_token_timeout or config.first_token_timeout
        self.answer_timeout = answer_timeout
        self.http = httpx.AsyncClient(base_url=config.base_url, transport=transport, trust_env=False,
                                      timeout=httpx.Timeout(None, connect=5))

    async def aclose(self) -> None:
        await self.http.aclose()

    @staticmethod
    def native_messages(messages: list[dict]) -> list[dict]:
        out = []
        for m in messages:
            if m["role"] == "tool":
                out.append({"role": "tool", "tool_name": m.get("name", ""), "content": m["content"]})
                continue
            if m.get("tool_calls"):
                out.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": [
                    {"function": {"name": c["function"]["name"], "arguments": parse_arguments(c["function"]["arguments"])}}
                    for c in m["tool_calls"]]})
                continue
            if isinstance(m["content"], str):
                out.append({"role": m["role"], "content": m["content"]})
                continue
            current = None
            for part in m["content"]:
                if part["type"] == "text":
                    current = {"role": m["role"], "content": part["text"], "images": []}
                    out.append(current)
                elif part["type"] == "image_url":
                    if current is None:
                        current = {"role": m["role"], "content": "", "images": []}
                        out.append(current)
                    current["images"].append(part["image_url"]["url"].split(",", 1)[-1])
        return out

    def body(self, messages: list[dict], max_tokens: int, tools: list[dict] | None = None,
             tool_choice: str | dict | None = None, *, think: bool | None = None) -> dict:
        body = {
            "model": self.config.model, "messages": self.native_messages(messages), "stream": True,
            "think": False if think is None else bool(think),  # thinking would delay the first word by minutes on a local model
            "keep_alive": "30m",
            "options": {"num_ctx": self.config.num_ctx, "num_predict": max_tokens, "temperature": temperature()},
        }
        if tools and self.config.tools_supported and tool_choice != "none":
            body["tools"] = tools
        return body

    async def stream(self, messages: list[dict], usage: Usage, max_tokens: int = 2048,
                     tools: list[dict] | None = None,
                     tool_choice: str | dict | None = None,
                     *, think: bool | None = None) -> AsyncIterator[str]:
        deadline = Deadline(self.first_token_timeout, self.answer_timeout)
        response = None
        inline = InlineReasoning()
        try:
            request = self.http.build_request(
                "POST", "/api/chat",
                json=self.body(messages, max_tokens, tools, tool_choice=tool_choice, think=think),
            )
            response = await deadline.wait(self.http.send(request, stream=True))
            if response.status_code == 404:
                raise LLMError("model_not_found", f"Ollama 里没有模型 {self.config.model}，请先 ollama pull {self.config.model}")
            if response.status_code >= 400:
                detail = (await response.aread()).decode(errors="replace")[:200]
                raise LLMError("upstream", f"Ollama 返回错误（HTTP {response.status_code}）：{detail}", True)
            lines = response.aiter_lines()
            while True:
                try:
                    line = await deadline.wait(anext(lines))
                except StopAsyncIteration:
                    break
                if not line.strip():
                    continue
                chunk = json.loads(line)
                if chunk.get("error"):
                    raise LLMError("upstream", f"Ollama 出错：{chunk['error'][:200]}", True)
                message = chunk.get("message") or {}
                for i, call in enumerate(message.get("tool_calls") or []):
                    deadline.start()
                    function = call.get("function") or {}
                    if function.get("name"):
                        usage.tool_calls.append(ToolCall(call.get("id") or f"call_{len(usage.tool_calls)}",
                                                         function["name"], parse_arguments(function.get("arguments"))))
                thinking = message.get("thinking")
                if isinstance(thinking, str) and thinking:
                    deadline.start()
                    usage.reasoning += thinking
                delta = message.get("content")
                if delta:
                    deadline.start()
                    visible = inline.feed(delta, usage)
                    if visible:
                        yield visible
                if chunk.get("done"):
                    usage.prompt_tokens = chunk.get("prompt_eval_count")
                    usage.completion_tokens = chunk.get("eval_count")
                    usage.finish_reason = chunk.get("done_reason")
                    break
            if tail := inline.finish(usage):
                yield tail
        except httpx.ConnectError:
            raise LLMError("network", "无法连接本地 Ollama，请确认它已启动（ollama serve）", True)
        except httpx.TransportError:
            raise LLMError("network", "与本地 Ollama 的连接中断", True)
        except json.JSONDecodeError:
            raise LLMError("upstream", "Ollama 返回了无法解析的数据", True)
        finally:
            if response is not None:
                await response.aclose()


def create_client(config: LLMConfig) -> ChatClient | OllamaClient:
    return OllamaClient(config) if config.provider == "ollama" else ChatClient(config)
