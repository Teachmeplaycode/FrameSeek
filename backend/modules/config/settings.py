"""Settings from the environment, falling back to `backend/.env` (real environment variables win)."""
from __future__ import annotations

import os
import tempfile
import threading
from contextvars import ContextVar
from pathlib import Path

from modules import BACKEND_DIR
from modules.config.llm_protocol import PRESETS, preset_model

_CONFIG_DIR = (
    Path(os.environ["GONGJING_CONFIG_DIR"])
    if os.environ.get("GONGJING_CONFIG_DIR")
    else BACKEND_DIR
)
ENV_FILE = _CONFIG_DIR / ".env"
# Logins saved from the UI (modules/accounts). A separate file, because dev.sh restarts the backend
# whenever .env changes, which would cut off answers in progress.
ACCOUNTS_FILE = ENV_FILE.with_name(".env.accounts")
# User settings written from the Settings panel (model/API/runtime). gitignored (matched by .env.*),
# read on every request so a saved change applies to the next call without restarting the backend.
# Real environment variables still win, so a server operator can lock a value with an env var.
LOCAL_FILE = ENV_FILE.with_name(".env.local")


def parse_assignment(line: str) -> tuple[str, str]:
    """`[export ]NAME=value` with optional quotes → (NAME, value); a bare value gives ("", value)."""
    name, sep, value = line.removeprefix("export ").partition("=")
    if not sep:
        name, value = "", name
    return name.strip(), value.strip().strip("'\"")


def read_env_file(path: Path) -> dict[str, str]:
    """Minimal .env reader: NAME=value lines, `#` comments; no variable expansion."""
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError):
        return {}
    pairs = (parse_assignment(line.strip()) for line in lines if "=" in line and not line.strip().startswith("#"))
    return {name: value for name, value in pairs if name}


# The web demo sets these per request (app.py): `overlay` holds the signed-in person's own platform
# logins and blanks out everyone else's; `vault` is where a new login of theirs is saved instead of
# .env.accounts (modules/accounts/members.py). Unset locally.
# Preserve ContextVar identities across importlib.reload(modules.config.settings) so modules holding
# direct references (e.g. modules.accounts, app) never diverge from the active request context.
overlay: ContextVar[dict | None] = globals().get("overlay") or ContextVar("settings_overlay", default=None)
vault: ContextVar[object | None] = globals().get("vault") or ContextVar("settings_vault", default=None)


def cn_proxy() -> str | None:
    """CN_PROXY: an HTTP proxy in mainland China for the platforms that turn away overseas servers
    (小红书, 元宝 / 视频号 …); None when unset, e.g. on a machine that is in mainland China already."""
    return settings().get("CN_PROXY", "").strip() or None


def settings() -> dict[str, str]:
    """Read on every call so an edited .env applies to the next request.

    Precedence: .env < .env.accounts (logins from the UI) < .env.local (Settings panel) < real
    environment variables < the request's overlay (the web demo: this person's own logins).
    """
    return {**read_env_file(ENV_FILE), **read_env_file(ACCOUNTS_FILE), **read_env_file(LOCAL_FILE),
            **os.environ, **(overlay.get() or {})}


DEFAULT_AGENT_MODE = "classic"
DEFAULT_BLENDER_BRIDGE_PORT = 9877


def video_agent_mode(config: dict[str, str] | None = None) -> str:
    """Resolve the same mode for settings, frame sampling and video questions."""
    if config is None:
        config = settings()
    mode = config.get("AGENT_MODE", "").strip().lower() or DEFAULT_AGENT_MODE
    if mode in ("sequential", "online", "stage1"):
        return "sequential"
    if mode in ("two_stage", "twostage", "active", "blind_review"):
        return "two_stage"
    if mode in ("swarm", "parallel"):
        return "swarm"
    return "classic"


def settings_int(name: str, default: int, *, minimum: int, config: dict[str, str] | None = None) -> int:
    if config is None:
        config = settings()
    try:
        value = int(config.get(name, str(default)))
    except ValueError:
        return default
    return max(minimum, value)


def read_local() -> dict[str, str]:
    """Just the Settings-panel file, for the API to report what it holds."""
    return read_env_file(LOCAL_FILE)


_write_lock = threading.RLock()


def write_local(updates: dict[str, str | None]) -> dict[str, str]:
    """Merge local edits under a lock, then atomically replace with a private UTF-8 file."""
    for key, value in updates.items():
        if not key.isidentifier() or value is not None and any(
            ord(c) < 32 or c in "\u0085\u2028\u2029" for c in value
        ):
            raise ValueError("invalid local setting")
    with _write_lock:
        lines = LOCAL_FILE.read_text(encoding="utf-8-sig").splitlines() if LOCAL_FILE.exists() else []
        out, done = [], set()
        for line in lines:
            name = parse_assignment(line.strip())[0] if "=" in line and not line.lstrip().startswith("#") else ""
            if name in updates:
                if name not in done and updates[name] is not None:
                    out.append(f"{name}={updates[name]}")
                done.add(name)
            else:
                out.append(line)
        out.extend(f"{key}={value}" for key, value in updates.items() if key not in done and value is not None)
        if not out:
            out.append("# Local settings; environment variables take precedence. Do not commit.")
        LOCAL_FILE.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix=LOCAL_FILE.name + ".", dir=LOCAL_FILE.parent)
        temp = Path(temp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
                stream.write("\n".join(out) + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp, LOCAL_FILE)
        finally:
            temp.unlink(missing_ok=True)
        return read_local()


def source_of(key: str) -> tuple[str | None, bool]:
    """Report the effective source, including explicit empty environment overrides."""
    for source, layer in (("overlay", overlay.get() or {}), ("environment", os.environ),
                          ("local", read_local()), ("accounts", read_env_file(ACCOUNTS_FILE)),
                          ("env", read_env_file(ENV_FILE))):
        if key in layer:
            return source, source == "environment"
    return None, False


def _model_fields(prefix: str) -> list[dict]:
    label = "视觉模型" if prefix == "VISION" else "文本模型"

    def choice(name, name_label, values, default, **extra):
        return {"name": f"{prefix}_{name}", "label": name_label, "type": "select",
                "options": [{"value": value, "label": title} for value, title in values.items()],
                "default": default, **extra}

    protocol = {"openai": "OpenAI 兼容", "ollama": "本机 Ollama"}
    if prefix == "LLM":
        protocol["deepseek"] = "DeepSeek（兼容旧配置）"
    return [
        choice("PROVIDER", label + "协议", protocol, "openai"),
        choice("PRESET", label + "服务预设", {name: row[0] for name, row in PRESETS.items()},
               "custom" if prefix == "VISION" else "qwen",
               presets={name: {"url": row[1], "model": preset_model(name, prefix)} for name, row in PRESETS.items()}),
        {"name": f"{prefix}_BASE_URL", "label": "服务地址" if prefix == "LLM" else "视觉服务地址", "type": "url"},
        {"name": f"{prefix}_MODEL", "label": "模型名" if prefix == "LLM" else "视觉模型名", "type": "text"},
        {"name": f"{prefix}_API_KEY", "label": "API Key" if prefix == "LLM" else "视觉 API Key", "type": "secret",
         "aliases": ["DEEPSEEK_API_KEY"] if prefix == "LLM" else [],
         "hint": "留空保留当前密钥。选择本机 Ollama 无需填写。"},
        choice("AUTH_STYLE", label + "鉴权", {"bearer": "Bearer", "api-key": "api-key 请求头"}, "bearer"),
        choice("MAX_TOKENS_PARAM", label + "输出上限参数",
               {"max_tokens": "max_tokens", "max_completion_tokens": "max_completion_tokens"}, "max_tokens"),
        choice("SEND_TEMPERATURE", label + "发送采样温度", {"on": "发送", "off": "省略"}, "on"),
        choice("STREAM_USAGE", label + "流式用量", {"on": "请求统计", "off": "省略"}, "on"),
        choice("THINKING", label + "思考参数", {"auto": "自动", "on": "开启", "off": "关闭", "unsupported": "省略"}, "auto"),
        {"name": f"{prefix}_EXTRA_HEADERS", "label": label + "自定义请求头（JSON）", "type": "secret"},
        {"name": f"{prefix}_PROXY", "label": label + "代理地址", "type": "secret"},
        {"name": f"{prefix}_CAPABILITIES", "label": label + "能力测试结果", "type": "text", "internal": True},
    ]


# What the Settings panel shows. `secret` fields are never echoed back: the API reports only whether
# one is set. `aliases` let a secret be considered configured when any of them has a value.
SETTINGS_GROUPS: list[dict] = [
    {"id": "model", "label": "模型与 API", "fields": [
        *_model_fields("LLM"),
        {"name": "VISION_MODE", "label": "视觉模式", "type": "select", "default": "same",
         "options": [{"value": "same", "label": "与文本模型相同"}, {"value": "separate", "label": "独立视觉模型"},
                     {"value": "off", "label": "仅文字"}]},
        *_model_fields("VISION"),
        {"name": "VISION_REUSE_KEY", "label": "复用文本密钥", "type": "select", "default": "off",
         "options": [{"value": "off", "label": "关闭"}, {"value": "on", "label": "同服务复用"}]},
        {"name": "ASR_BACKEND", "label": "语音转写", "type": "select", "default": "auto",
         "options": [{"value": "auto", "label": "自动（优先千问云端，无 Key 走本机）"},
                     {"value": "qwen-cloud", "label": "千问 ASR（云端）"},
                     {"value": "local", "label": "仅本机（Qwen3-ASR / Whisper）"},
                     {"value": "qwen-local", "label": "Qwen3-ASR（本机）"},
                     {"value": "mlx", "label": "MLX Whisper（本机）"},
                     {"value": "faster-whisper", "label": "Faster Whisper（本机）"},
                     {"value": "paraformer", "label": "Paraformer（云端）"},
                     {"value": "groq", "label": "Groq Whisper（云端）"}],
         "hint": "自动模式在已填千问 AI 平台 Key 时自动复用千问云端 ASR（免另填 Key）；未填千问 Key 时优先使用本机 Qwen3-ASR / Whisper。保存后下一次解析生效。"},
        {"name": "ASR_LOCAL_FALLBACK", "label": "云端失败时", "type": "select", "default": "auto",
         "options": [{"value": "auto", "label": "自动选用本机千问或 Whisper"},
                     {"value": "qwen-local", "label": "仅用本机千问补转"},
                     {"value": "whisper", "label": "仅用本机 Whisper 补转"},
                     {"value": "off", "label": "不切换引擎"}],
         "hint": "千问云端和 Groq 只补转失败的时间段。关闭后仍可手动重试缺失部分。"},
        {"name": "CONTEXT_TERMS_MAX_CHARS", "label": "教程术语注入预算（字）", "type": "number", "default": "400",
          "min": 80, "max": 2000, "step": 20,
          "hint": "把教程里认出的软件术语注入转写提示词和回答提示词的字数上限；越大越完整，越占上下文。默认 400。"},
         {"name": "QWEN_LOCAL_RUNTIME", "label": "Qwen3-ASR 本机运行时", "type": "select", "default": "auto",
         "options": [{"value": "auto", "label": "自动"}, {"value": "mlx", "label": "MLX（Apple Silicon）"},
                     {"value": "torch", "label": "PyTorch（CPU）"}]},
        {"name": "QWEN_LOCAL_MODEL", "label": "Qwen3-ASR 模型路径", "type": "text",
         "hint": "可填已下载的模型目录，留空使用本机运行时的 0.6B 模型缓存。"},
        {"name": "QWEN_LOCAL_ALIGNER", "label": "Qwen3 ForcedAligner 路径", "type": "text",
         "hint": "可填已下载的时间戳模型目录，留空使用对应的 0.6B 对齐模型缓存。"},
        {"name": "QWEN_ASR_MODEL", "label": "千问 ASR 模型", "type": "select", "default": "qwen-audio-3.1-asr-flash",
         "options": [{"value": "qwen-audio-3.1-asr-flash", "label": "qwen-audio-3.1-asr-flash"},
                     {"value": "qwen-audio-3.0-asr-flash", "label": "qwen-audio-3.0-asr-flash"}]},
        {"name": "QWEN_ASR_API_KEY", "label": "千问 ASR API Key", "type": "secret",
         "hint": "留空保留已保存的密钥。未配置时，可复用同一千问 AI 平台的文本或独立视觉 API Key。"},
        {"name": "DASHSCOPE_API_KEY", "label": "Paraformer API Key", "type": "secret",
         "aliases": ["Paraformer", "PARAFORMER_API_KEY"]},
        {"name": "GROQ_ASR_MODEL", "label": "Groq ASR 模型", "type": "select", "default": "whisper-large-v3-turbo",
         "options": [{"value": "whisper-large-v3-turbo", "label": "whisper-large-v3-turbo"},
                     {"value": "whisper-large-v3", "label": "whisper-large-v3"}]},
        {"name": "GROQ_ASR_API_KEY", "label": "Groq ASR API Key", "type": "secret",
         "hint": "填写 Groq 的语音转写 API Key，留空保留已保存的密钥。"},
        {"name": "DEEPSEEK_SEARCH_API_KEY", "label": "DeepSeek Search Key", "type": "secret",
         "hint": "联网搜索首选（api.deepseek.com，带权威度评分）；留空时若已选 DeepSeek 预设会自动复用，选千问预设则自动走千问联网搜索。"},
        {"name": "TAVILY_API_KEY", "label": "Tavily Key", "type": "secret",
         "hint": "联网搜索备用（tavily.com）。"},
        {"name": "OPENALEX_API_KEY", "label": "OpenAlex Key", "type": "secret",
         "hint": "论文检索，带 key 约 1000 次/天（openalex.org 免费注册）。"},
        {"name": "CN_PROXY", "label": "国内代理", "type": "url",
         "hint": "小红书、视频号等需要国内 IP 的平台走这个代理；在国内可留空。"},
    ]},
    {"id": "runtime", "label": "本地运行", "fields": [
        {"name": "OLLAMA_NUM_CTX", "label": "Ollama 上下文长度", "type": "number", "default": "65536",
         "min": 1024, "max": 262144, "step": 1, "hint": "上下文越长，内存占用越高。"},
        {"name": "LLM_FIRST_TOKEN_TIMEOUT", "label": "首字超时（秒）", "type": "number", "min": 1, "max": 900,
         "hint": "等第一个字的最长时间；Ollama 默认 300，云端默认 90。"},
        {"name": "LLM_TEMPERATURE", "label": "采样温度", "type": "number", "min": 0, "max": 2, "step": 0.1,
         "hint": "默认 0.3；基准测试用 0 让两次结果更接近。"},
        {"name": "AGENT_MODE", "label": "视频推理架构", "type": "select", "default": DEFAULT_AGENT_MODE,
         "options": [
             {"value": "classic", "label": "渐进观看（默认）"},
             {"value": "sequential", "label": "顺序增量观看"},
             {"value": "two_stage", "label": "顺序增量观看 + 独立复核"},
             {"value": "swarm", "label": "蜂群并行观看"},
         ],
         "hint": "保存后对下一次问答生效。顺序模式沿时间轴分段看，独立复核会再核对一遍全片，蜂群模式派出多个子代理并行预览各时间片并由独立验证代理汇总。"
                 "顺序与蜂群模式需要开启视觉，并使用支持工具调用的文本模型。"},
        {"name": "SWARM_SHARDS", "label": "蜂群时间切片数", "type": "number", "default": "4",
         "min": 2, "max": 6, "step": 1, "integer": True,
         "hint": "视频问答优先按语义章节安排任务（最多 15 章）。无有效章节索引时改用 2–6 个时间片。"},
        {"name": "SWARM_CONCURRENCY", "label": "蜂群最大并发数", "type": "number", "default": "4",
         "min": 1, "max": 6, "step": 1, "integer": True,
         "hint": "同时处理的章节数上限（1–6）。留空时本机 Ollama 为 1，云端最多 4。"},
        {"name": "SWARM_MIN_DURATION", "label": "蜂群触发最小时长（秒）", "type": "number", "default": "90",
         "min": 10, "max": 3600, "step": 1,
         "hint": "短于该时长的视频自动回退顺序模式，避免额外切片开销。"},
        {"name": "SWARM_WORKER_ROUNDS", "label": "蜂群子代理最大轮数", "type": "number", "default": "1",
         "min": 1, "max": 4, "step": 1, "integer": True,
         "hint": "单个时间片子代理最多执行的精细取证轮次（默认 1 轮以节省 Token）。"},
        {"name": "SWARM_WORKER_MODEL", "label": "蜂群子代理轻量模型", "type": "text",
         "hint": "留空沿用主模型；可指定更快的同服务模型专用于分片并行预览。"},
        {"name": "DECISION", "label": "本机决策模型", "type": "select", "default": "on",
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "过滤搜索结果、拦截注入、判断是否查资料；关闭后退回简单规则。"},
        {"name": "BROWSER", "label": "浏览器查证", "type": "select", "default": "on",
         "options": [{"value": "on", "label": "需要时启动"}, {"value": "off", "label": "关闭"}],
         "hint": "控制 AI 回答中的浏览器查证，不影响平台扫码登录。"},
        {"name": "RECIPE_ENABLED", "label": "抄作业节点图与 Blender 联动", "type": "select", "default": "0",
         "options": [{"value": "0", "label": "关闭（默认）"}, {"value": "1", "label": "开启"}],
         "hint": "开启后允许「抄作业」技能提取 Blender / ComfyUI / UE 节点图，并启用 Blender Bridge 插件联动。"},
        {"name": "RECIPE_MODEL", "label": "抄作业专用模型", "type": "text",
         "hint": "留空沿用主文本模型。"},
        {"name": "RECIPE_THINKING", "label": "抄作业思考模式", "type": "select", "default": "auto",
         "options": [{"value": "auto", "label": "自动"}, {"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "修改节点图时，自动沿用文本模型的思考设置，两者均为自动时默认关闭。仅对支持思考参数的模型生效。"},
        {"name": "BLENDER_BRIDGE_PORT", "label": "Blender Bridge 端口", "type": "number",
         "default": str(DEFAULT_BLENDER_BRIDGE_PORT),
         "min": 1024, "max": 65535, "step": 1, "integer": True,
         "hint": f"须与本机 Blender 帧寻 Bridge 插件的监听端口一致，默认 {DEFAULT_BLENDER_BRIDGE_PORT}。"},
        {"name": "LLM_WEB", "label": "全局联网检索", "type": "select", "default": "on", "advanced": True,
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "关闭后所有问答、科普核查与学习出题均不发起外部网页搜索。"},
        {"name": "SCREENTEXT", "label": "画面文字识别 (OCR)", "type": "select", "default": "on", "advanced": True,
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "关闭后导入视频时跳过画面文字识别。"},
        {"name": "OCR_BACKEND", "label": "OCR 识别引擎", "type": "select", "default": "", "advanced": True,
         "options": [
             {"value": "", "label": "自动（macOS 用 Vision / 其他用 RapidOCR）"},
             {"value": "vision", "label": "Apple Vision（macOS）"},
             {"value": "rapidocr", "label": "RapidOCR"},
         ]},
        {"name": "ACTIVE_DYNAMIC_STEPS", "label": "主动观看动态步长", "type": "select", "default": "on", "advanced": True,
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "顺序/两阶段观看时根据镜头变化动态调整每步推进跨度。"},
        {"name": "ACTIVE_STREAM_COT", "label": "流式输出推理过程", "type": "select", "default": "on", "advanced": True,
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}]},
        {"name": "ACTIVE_EARLY_STOP_MIN_DURATION", "label": "早停最小时长（秒）", "type": "number",
         "min": 0, "max": 3600, "step": 1, "advanced": True,
         "hint": "留空使用默认策略；超过该时长后才允许主动观看提前收尾。"},
        {"name": "STAGE2_GLOBAL_FRAMES", "label": "独立复核全局帧数", "type": "number", "default": "12",
         "min": 4, "max": 20, "step": 1, "integer": True, "advanced": True,
         "hint": "两阶段复核时抽取的全片概览帧数量（4–20）。"},
        {"name": "INSTRUMENTS", "label": "视觉测量仪器工具", "type": "select", "default": "on", "advanced": True,
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}],
         "hint": "允许模型调用运动测量、局部计数与颜色/画面校准仪器。"},
        {"name": "EXPERIENCE_FILE", "label": "经验库 JSON 路径", "type": "text", "advanced": True,
         "hint": "指向由 python -m scripts experience 蒸馏的经验文件；留空不注入经验。"},
        {"name": "EXPERIENCE_SELECT", "label": "经验筛选策略", "type": "select", "default": "top2", "advanced": True,
         "options": [{"value": "top2", "label": "仅注入最相关的 2 类（默认）"}, {"value": "all", "label": "注入全部经验"}]},
        {"name": "CALIBRATION_FILE", "label": "校准参数文件路径", "type": "text", "advanced": True,
         "hint": "可选的视觉校准配置文件路径。"},
        {"name": "LLM_MAX_IMAGES", "label": "单次请求最大图片数", "type": "number",
         "min": 1, "max": 64, "step": 1, "integer": True, "advanced": True},
        {"name": "LLM_MAX_OUTPUT", "label": "单次回答最大输出 Token", "type": "number",
         "min": 256, "max": 65536, "step": 1, "integer": True, "advanced": True},
        {"name": "LLM_MAX_TOOL_ROUNDS", "label": "Agent 最大工具调用轮数", "type": "number",
         "min": 1, "max": 30, "step": 1, "integer": True, "advanced": True},
        {"name": "LLM_MAX_TRANSCRIPT_CHARS", "label": "转写上下文字符上限", "type": "number",
         "min": 1000, "max": 200000, "step": 500, "integer": True, "advanced": True},
        {"name": "LLM_MAX_SCREEN_CHARS", "label": "画面文字上下文字符上限", "type": "number",
         "min": 1000, "max": 200000, "step": 500, "integer": True, "advanced": True},
        {"name": "FRAME_FFMPEG_SLOTS", "label": "FFmpeg 抽帧并发槽位", "type": "number",
         "min": 1, "max": 16, "step": 1, "integer": True, "advanced": True},
        {"name": "OCR_SLOTS", "label": "OCR 任务并发槽位", "type": "number",
         "min": 1, "max": 16, "step": 1, "integer": True, "advanced": True},
        {"name": "OCR_READ_SLOTS", "label": "OCR 单帧识别并发槽位", "type": "number",
         "min": 1, "max": 16, "step": 1, "integer": True, "advanced": True},
        {"name": "STREAM_SCAN_SLOTS", "label": "视频流扫描并发槽位", "type": "number",
         "min": 1, "max": 16, "step": 1, "integer": True, "advanced": True},
        {"name": "ALCEDO_CLI_SLOTS", "label": "Alcedo 下载并发槽位", "type": "number",
         "min": 1, "max": 16, "step": 1, "integer": True, "advanced": True},
    ]},
    {"id": "storage", "label": "华为云 OBS", "fields": [
        {"name": "OBS_ENABLED", "label": "云端同步", "type": "select", "default": "0",
         "options": [{"value": "0", "label": "仅保存在本地"}, {"value": "1", "label": "启用 OBS"}]},
        {"name": "OBS_ENDPOINT", "label": "区域终端节点", "type": "url",
         "placeholder": "https://obs.cn-north-4.myhuaweicloud.com"},
        {"name": "OBS_BUCKET", "label": "私有桶名称", "type": "text"},
        {"name": "OBS_PREFIX", "label": "对象前缀", "type": "text", "placeholder": "frameseek"},
        {"name": "OBS_ACCESS_KEY", "label": "访问密钥 ID（AK）", "type": "secret"},
        {"name": "OBS_SECRET_KEY", "label": "秘密访问密钥（SK）", "type": "secret"},
    ]},
    {"id": "routing", "label": "功能分流", "fields": [
        {"name": "ROUTE_CHAT", "label": "视频问答与核查", "type": "select", "default": "auto",
         "options": [
             {"value": "auto", "label": "跟随文本模型"},
             {"value": "cloud", "label": "云端"},
             {"value": "local", "label": "本地 Ollama"},
         ]},
        {"name": "ROUTE_NOTES", "label": "笔记与步骤整理", "type": "select", "default": "auto",
         "options": [
             {"value": "auto", "label": "跟随文本模型"},
             {"value": "cloud", "label": "云端"},
             {"value": "local", "label": "本地 Ollama"},
         ]},
        {"name": "ROUTE_QUIZ", "label": "出题与练习", "type": "select", "default": "auto",
         "options": [
             {"value": "auto", "label": "跟随文本模型"},
             {"value": "cloud", "label": "云端"},
             {"value": "local", "label": "本地 Ollama"},
         ]},
        {"name": "ROUTE_VISION", "label": "画面视觉理解", "type": "select", "default": "auto",
         "options": [
             {"value": "auto", "label": "跟随视觉模型"},
             {"value": "cloud", "label": "云端"},
             {"value": "local", "label": "本地 Ollama"},
         ]},
        {"name": "ROUTE_LIGHT", "label": "轻量辅助（章节 / 补全 / 推荐问题）", "type": "select", "default": "auto",
         "options": [
             {"value": "auto", "label": "跟随文本模型"},
             {"value": "cloud", "label": "云端"},
             {"value": "local", "label": "本地 Ollama"},
         ]},
        {"name": "LOCAL_LLM_URL", "label": "分流本地 Ollama 地址", "type": "url",
         "default": "http://127.0.0.1:11434", "placeholder": "http://127.0.0.1:11434"},
        {"name": "LOCAL_LLM_MODEL", "label": "分流本地模型名", "type": "text",
         "default": "", "placeholder": "qwen3.5:9b"},
        {"name": "ROUTE_FALLBACK_CLOUD", "label": "本地不可用时自动回退云端", "type": "select", "default": "on",
         "options": [{"value": "on", "label": "开启"}, {"value": "off", "label": "关闭"}]},
    ]},
]

SETTINGS_FIELDS: dict[str, dict] = {f["name"]: f for g in SETTINGS_GROUPS for f in g["fields"]}
SECRET_FIELDS: set[str] = {f["name"] for f in SETTINGS_FIELDS.values() if f.get("type") == "secret"}


def is_configured(env: dict[str, str], field: dict) -> bool:
    """Whether a field has any value, checking aliases for secrets."""
    if env.get(field["name"]):
        return True
    return any(env.get(a) for a in field.get("aliases", []))
