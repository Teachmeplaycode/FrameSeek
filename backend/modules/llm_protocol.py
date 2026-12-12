"""Provider presets and endpoint normalization shared by the client and the settings form."""
from urllib.parse import parse_qsl, urlsplit, urlunsplit

PRESETS = {
    "qwen": ("千问 AI 平台（qianwenai.com）", "https://maas.qianwenaiapi.com/compatible-mode/v1", "qwen3-vl-plus"),
    "qwen-token-plan": ("千问 Token Plan", "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", "qwen3.8-max"),
    "deepseek": ("DeepSeek", "https://api.deepseek.com", "deepseek-flash"),
    "huawei-maas": ("华为云 ModelArts Studio（MaaS）", "https://api.modelarts-maas.com/openai/v1", "DeepSeek-V3"),
    "openai": ("OpenAI", "https://api.openai.com/v1", "gpt-4.1-mini"),
    "dashscope": ("阿里百炼（中国内地）", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"),
    "zhipu": ("智谱", "https://open.bigmodel.cn/api/paas/v4", "glm-4-flash"),
    "moonshot": ("Moonshot", "https://api.moonshot.cn/v1", "moonshot-v1-8k"),
    "volcengine": ("火山方舟", "https://ark.cn-beijing.volces.com/api/v3", ""),
    "siliconflow": ("SiliconFlow", "https://api.siliconflow.cn/v1", ""),
    "openrouter": ("OpenRouter", "https://openrouter.ai/api/v1", ""),
    "vllm": ("本机 vLLM", "http://localhost:8000/v1", ""),
    "lmstudio": ("本机 LM Studio", "http://localhost:1234/v1", ""),
    "custom": ("自定义", "", ""),
}
KEYLESS = {"vllm", "lmstudio"}
LEGACY_BASE = PRESETS["deepseek"][1]
DEFAULT_MODEL_PRESETS = {"qwen", "qwen-token-plan", "deepseek", "huawei-maas"}


def preset_model(name: str, prefix: str = "LLM") -> str:
    """A provider can offer different default text and image models at the same endpoint."""
    if prefix == "VISION" and name == "huawei-maas":
        return "Qwen2.5-VL-72B-Instruct"
    return PRESETS[name][2]


def preset_name(env: dict[str, str], prefix: str = "LLM") -> str:
    explicit = env.get(f"{prefix}_PRESET", "").strip().lower()
    if explicit:
        return explicit
    provider = env.get(f"{prefix}_PROVIDER", "").strip().lower()
    if prefix != "LLM":
        return "custom"
    if provider == "deepseek" or env.get("DEEPSEEK_API_KEY", "").strip():
        return "deepseek"
    base_url = env.get("LLM_BASE_URL", "").strip()
    if provider == "" and base_url:
        return "deepseek"
    return "qwen" if provider in ("", "openai") and not base_url else "custom"


def maas_text_only(env: dict[str, str]) -> bool:
    return (preset_name(env) == "huawei-maas" and env.get("LLM_PROVIDER", "").strip().lower() != "ollama"
            and env.get("LLM_MODEL", "").strip() in ("", preset_model("huawei-maas")))


def configured_vision_mode(env: dict[str, str]) -> str:
    """The default MaaS text model cannot take images. Respect explicit modes and custom models."""
    return env.get("VISION_MODE", "").strip().lower() or ("off" if maas_text_only(env) else "same")


def endpoint_parts(raw: str, *, allow_api_version: bool = False) -> tuple[str, dict[str, str]]:
    """Return a safe root and URL parameters. An API version is the only supported query value."""
    from re import fullmatch

    url = urlsplit(raw.strip())
    if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
            or url.password is not None or url.fragment or any(c.isspace() for c in raw)):
        raise ValueError("invalid endpoint")
    _ = url.port
    query = parse_qsl(url.query, keep_blank_values=True, strict_parsing=True)
    if query and (not allow_api_version or len(query) != 1 or query[0][0] != "api-version"
                  or not fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-preview)?", query[0][1])):
        raise ValueError("invalid endpoint query")
    path = url.path.rstrip("/")
    if path.endswith("/chat/completions"):
        path = path.removesuffix("/chat/completions")
    return urlunsplit((url.scheme, url.netloc, path, "", "")), dict(query)
