"""Model listing and connection checks for the local settings panel."""
import base64
import struct
import zlib

import httpx

from modules.config.llm_protocol import PRESETS, endpoint_parts, preset_name
from .client import LLMConfig, LLMError, OLLAMA_BASE_URL, Usage, create_client, extra_headers, origin_of

_CREDENTIAL_FIELDS = {"DEEPSEEK_API_KEY", "VISION_REUSE_KEY"} | {
    f"{prefix}_{part}" for prefix in ("LLM", "VISION")
    for part in ("PROVIDER", "PRESET", "BASE_URL", "API_KEY", "KEY_FILE")
}


def _credential_config(env, prefix):
    routing = {name: env[name] for name in _CREDENTIAL_FIELDS if name in env}
    return LLMConfig.from_env(routing, prefix=prefix, require_model=False)


def _service_origin(env, prefix):
    """Read the service address even while the model name or key is still missing."""
    base = env.get(f"{prefix}_BASE_URL", "").strip()
    if not base:
        provider = env.get(f"{prefix}_PROVIDER", "").strip().lower()
        preset = PRESETS.get(preset_name(env, prefix))
        base = OLLAMA_BASE_URL if provider == "ollama" else (preset[1] if preset else "")
    try:
        endpoint, _ = endpoint_parts(base, allow_api_version=True)
        return origin_of(endpoint)
    except ValueError:
        return None


def red_sample() -> str:
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    # Qwen-VL and other picture services enforce minimum image dimensions.
    size = 128
    image = b"\x89PNG\r\n\x1a\n"
    image += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
    image += chunk(b"IDAT", zlib.compress((b"\x00" + b"\xff\x00\x00" * size) * size))
    image += chunk(b"IEND", b"")
    return "data:image/png;base64," + base64.b64encode(image).decode("ascii")


def check_saved_key_origin(config, env, saved, prefix, updates):
    """A retained key may only go to the origin configured for that key."""
    if not config.api_key or env == saved:
        return
    reused = (prefix == "VISION" and env.get("VISION_REUSE_KEY", "").strip().lower() == "on"
              and not env.get("VISION_API_KEY", "").strip() and not env.get("VISION_KEY_FILE", "").strip())
    owner = "LLM" if reused else prefix
    if updates.get(f"{owner}_API_KEY") == config.api_key:
        submitted_url = updates.get(f"{owner}_BASE_URL")
        if submitted_url and origin_of(submitted_url) != origin_of(config.base_url):
            raise LLMError("locked_origin", "服务地址被环境变量覆盖，请先解除覆盖再更换 API Key")
        return
    try:
        previous = _credential_config(saved, owner)
    except (LLMError, ValueError):
        previous = None
    if previous is None or origin_of(previous.base_url) != origin_of(config.base_url):
        raise LLMError("new_origin", "更换服务地址后，请填写该服务的 API Key")


def check_saved_headers_origin(env, saved, prefix, updates):
    """A new API key does not authorize forwarding the previous service's private headers."""
    field = f"{prefix}_EXTRA_HEADERS"
    value = env.get(field, "").strip()
    if not value or env == saved:
        return
    try:
        if not extra_headers(value):
            return
    except LLMError:
        # A malformed stored header can still be explicitly cleared or replaced.
        pass
    origin = _service_origin(env, prefix)
    if updates.get(field) == value:
        submitted_url = updates.get(f"{prefix}_BASE_URL")
        if submitted_url and origin_of(submitted_url) != origin:
            raise LLMError("locked_origin", "服务地址被环境变量覆盖，请先解除覆盖再更换自定义请求头")
        return
    if origin != _service_origin(saved, prefix):
        raise LLMError("new_headers_origin", "更换服务地址后，请清除或重新填写自定义请求头")


def check_settings_save(env, saved, updates):
    for prefix in ("LLM", "VISION"):
        check_saved_headers_origin(env, saved, prefix, updates)
        fields = {f"{prefix}_{part}" for part in ("PROVIDER", "PRESET", "BASE_URL", "API_KEY", "REUSE_KEY")}
        if not any(env.get(name) != saved.get(name) for name in fields):
            continue
        try:
            config = _credential_config(env, prefix)
        except (LLMError, ValueError):
            # Incomplete model settings can be saved. They cannot send a credential.
            continue
        check_saved_key_origin(config, env, saved, prefix, updates)


def _client(env, saved, prefix, updates, require_model=True):
    check_saved_headers_origin(env, saved, prefix, updates)
    config = LLMConfig.from_env(env, prefix=prefix, require_model=require_model)
    check_saved_key_origin(config, env, saved, prefix, updates)
    config.first_token_timeout = min(20, config.first_token_timeout)
    return create_client(config)


async def models(env, saved, prefix, updates):
    try:
        client = _client(env, saved, prefix, updates, require_model=False)
        try:
            native = client.config.provider == "ollama"
            response = await client.http.get("/api/tags" if native else "/models", timeout=12)
            response.raise_for_status()
            data = response.json()
            key = "name" if native else "id"
            models = [row[key] for row in data.get("models" if native else "data", [])
                      if isinstance(row, dict) and isinstance(row.get(key), str) and len(row[key]) <= 256]
            return {"models": sorted(set(models))[:500]}
        finally:
            await client.aclose()
    except LLMError as exc:
        if exc.code in {"new_origin", "new_headers_origin", "locked_origin"}:
            return {"models": [], "message": exc.message}
    except (httpx.HTTPError, ValueError, TypeError, AttributeError):
        pass
    return {"models": [], "message": "无法读取模型列表，可以手动填写模型名"}


async def probe(env, saved, prefix, updates, *, checks):
    def result(ok: bool, message: str = "", code: str = ""):
        return {"ok": ok, "message": message, "code": code}

    client = _client(env, saved, prefix, updates)
    # A test must be able to recheck a capability that had previously been marked unavailable.
    client.config.tools_supported = True

    async def complete(content, tools=None):
        use = Usage()
        answer = "".join([delta async for delta in client.stream(
            [{"role": "user", "content": content}], use, max_tokens=64, tools=tools)])
        return answer, use

    try:
        try:
            answer, use = await complete("只回复 OK。")
            if not answer.strip():
                raise LLMError("empty_stream", "模型没有返回可用的文本")
        except LLMError as exc:
            return {"connection": result(False, exc.message, exc.code)}
        except (httpx.HTTPError, ValueError):
            return {"connection": result(False, "无法读取模型服务的流式响应", "upstream")}

        output = {"connection": result(True, "连接正常"), "stream": result(True, "已收到流式回复"),
                  "usage": result(use.prompt_tokens is not None and use.completion_tokens is not None, "Token 用量"),
                  "reasoning": result(bool(use.reasoning), "本次响应是否包含推理字段")}

        async def capability(name, content, check, hint, tools=None):
            try:
                answer, use = await complete(content, tools)
                ok = check(answer, use)
                output[name] = result(ok, "通过" if ok else hint)
            except LLMError as exc:
                output[name] = result(False, hint + "。" + exc.message, exc.code)

        if "vision" in checks:
            await capability("vision", [
                {"type": "text", "text": "图中是什么颜色？只回复颜色名称。"},
                {"type": "image_url", "image_url": {"url": red_sample()}},
            ], lambda answer, _: "红" in answer or "red" in answer.lower(), "图片测试未识别出预期颜色")
        if prefix == "LLM" and "tools" in checks:
            echo = {"type": "function", "function": {"name": "echo", "description": "Echo a value",
                    "parameters": {"type": "object", "properties": {"value": {"type": "string"}},
                                   "required": ["value"]}}}
            await capability("tools", "调用 echo 工具，参数 value 为 hello。", lambda _, use:
                             any(call.name == "echo" and call.arguments.get("value") == "hello" for call in use.tool_calls),
                             "模型未完成工具调用", tools=[echo])
        return output
    finally:
        await client.aclose()
