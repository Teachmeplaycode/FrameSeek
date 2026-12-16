"""Read-only desktop discovery and a loopback-only client for existing import jobs."""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
from importlib.util import find_spec
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
IMPORTS = "/api/study/recall/api/ai/imports"
JOB_ID = re.compile(r"[A-Za-z0-9_-]{1,96}")
INSTALL = "在 backend 目录运行 uv sync --extra study，或在桌面端重新安装后端依赖"
OFFLINE = "未连接本机帧寻服务，请启动桌面端并用 --port 指定实际端口"
WRONG_SERVICE = "端口未返回本机帧寻服务的预期响应，请核对 --port"
TASK_ERROR = "无法读取任务，请确认服务版本、学习组件和任务 ID"


class ClientError(Exception):
    def __init__(self, code: str, message: str, exit_code: int = 3):
        self.code = code
        self.message = message
        self.exit_code = exit_code
        super().__init__(message)


def desktop_dir() -> Path:
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    elif sys.platform == "win32":
        base = Path(os.getenv("APPDATA") or Path.home() / "AppData" / "Roaming")
    else:
        base = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
    return base / "帧寻 FrameSeek"


def port_for(explicit: str | None, directory: Path | None) -> tuple[int, str]:
    port = explicit if explicit is not None else os.getenv("FRAMESEEK_PORT")
    if port is not None:
        if not re.fullmatch(r"[0-9]{4,5}", port) or not 1024 <= int(port) <= 65535:
            raise ClientError("invalid_port", "请指定 1024–65535 范围内的本机端口", 2)
        return int(port), "argument" if explicit else "environment"
    config = (directory or desktop_dir()) / "desktop-config.json"
    try:
        if not config.is_symlink() and config.is_file() and config.stat().st_size <= 65536:
            saved = json.loads(config.read_text("utf-8-sig"))
            port = saved.get("preferredPort") if isinstance(saved, dict) else None
            if type(port) is int and 1024 <= port <= 65535:
                return port, "desktop"
    except (OSError, ValueError, RecursionError):
        pass
    return 41890, "default"


def _request(client, method, path, **kwargs):
    import httpx

    try:
        response = client.request(method, path, **kwargs)
        if response.status_code == 400 and path.endswith("/resume"):
            raise ClientError("model_unavailable", "请检查桌面端的导入模型配置后重试")
        if response.status_code in (409, 413, 415, 422):
            raise ClientError("task_rejected", "操作被拒绝，请核对任务状态和原件的格式、大小与内容", 1)
        if not response.is_success or not isinstance(data := response.json(), dict):
            raise ClientError("unavailable", WRONG_SERVICE if path == "/api/health" else TASK_ERROR)
        return data
    except httpx.HTTPError:
        raise ClientError("offline", OFFLINE) from None
    except (ValueError, RecursionError):
        raise ClientError("unavailable", WRONG_SERVICE) from None


def _client(port):
    import httpx

    return httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False,
                        follow_redirects=False, timeout=httpx.Timeout(10, connect=2))


def _health(client):
    data = _request(client, "GET", "/api/health", timeout=2)
    if (data.get("ok") is not True or data.get("public") is not False
            or not isinstance(data.get("platforms"), list) or not isinstance(data.get("ffmpeg"), bool)
            or not all(key in data for key in ("version", "model", "agent_mode", "routing"))):
        raise ClientError("unavailable", WRONG_SERVICE)
    return {"connected": True, "modelConfigured": bool(data["model"]), "vision": bool(data.get("vision")),
            "ffmpeg": data["ffmpeg"]}


def doctor(port: int, source: str, directory: Path | None) -> dict:
    deps = {module: find_spec(module) is not None for module in ("pydantic", "httpx", "fastapi", "uvicorn")}
    tools = {tool: bool(shutil.which(tool)) for tool in ("uv", "ffmpeg", "ffprobe")}
    tools.update({module: find_spec(module) is not None for module in ("PIL", "fitz", "ddgs")})
    packaged = BACKEND.parent.name.lower() == "resources"
    root = directory or (desktop_dir() if packaged or source == "desktop" else BACKEND)
    data = Path(os.environ.get("GONGJING_DATA_DIR") or root / "data")
    service = {"port": port, "portSource": source, "connected": False, "modelConfigured": None}
    hints = []
    supported = sys.version_info >= (3, 11)
    if not supported:
        hints.append("请使用 Python 3.11 或更高版本")
    if not all(deps.values()) or not all(tools[name] for name in ("PIL", "fitz", "ddgs")):
        hints.append(INSTALL)
    if not tools["ffmpeg"] or not tools["ffprobe"]:
        hints.append("如需本机视频处理，请安装 FFmpeg 并确保命令在 PATH 中")
    if not data.is_dir():
        hints.append("未找到数据目录，首次启动后可用 GONGJING_DATA_DIR 或 --desktop-dir 指定")
    if deps["httpx"]:
        try:
            with _client(port) as client:
                service.update(_health(client))
            if not service["modelConfigured"]:
                hints.append("请在桌面端的模型设置中配置文本模型")
        except ClientError as error:
            hints.append(error.message)
    return {"ok": supported and all(deps.values()) and service["connected"], "python": sys.version.split()[0],
            "dependencies": deps, "components": tools, "service": service,
            "dataDirExists": data.is_dir(), "hints": hints}


def _summary(job, expected_id=None):
    if not isinstance(job, dict):
        raise ClientError("unavailable", TASK_ERROR)
    job_id, status = job.get("id"), job.get("status")
    if (not isinstance(job_id, str) or not JOB_ID.fullmatch(job_id) or (expected_id and job_id != expected_id)
            or status not in ("processing", "cancelled", "failed", "complete")):
        raise ClientError("unavailable", TASK_ERROR)
    # The detail and cancel APIs can return private questions, answers and errors.
    fields = ("completedBatches", "totalBatches", "questionCount", "knowledgeCount")
    counts = {name: job[name] for name in fields if type(job.get(name)) is int}
    return {"id": job_id, "status": status, "canResume": job.get("canResume") is True, **counts}


def _original(path, job):
    from modules.study.recall.ai_import import MAX_FILE_BYTES, SUPPORTED_EXTENSIONS
    from modules.study.recall.import_progress import digest

    if (path.is_symlink() or not path.is_file() or path.name.startswith(".")
            or path.suffix.lower() not in SUPPORTED_EXTENSIONS):
        raise ClientError("invalid_file", "请用 --file 指定受支持的原件", 2)
    with path.open("rb") as file:
        content = file.read(MAX_FILE_BYTES + 1)
    if not 0 < len(content) <= MAX_FILE_BYTES:
        raise ClientError("invalid_file", "原件为空或超过 25 MiB", 2)
    if path.name != job.get("sourceFile") or digest(content) != job.get("sourceDigest"):
        raise ClientError("wrong_original", "文件名或内容与任务原件不一致，未上传文件", 1)
    return {"file": (path.name, content, "application/octet-stream")}


def tasks(port: int, action: str, job_id: str, file: Path | None = None) -> dict:
    if not JOB_ID.fullmatch(job_id):
        raise ClientError("invalid_arguments", "请指定有效任务 ID", 2)
    with _client(port) as client:
        _health(client)
        endpoint = f"{IMPORTS}/{job_id}"
        detail = _request(client, "GET", endpoint)
        job = _summary(detail, job_id)
        if action == "resume":
            if not job["canResume"]:
                raise ClientError("not_resumable", "该任务不支持恢复，请检查状态或重新导入", 1)
            job = _summary(_request(client, "POST", endpoint + "/resume", files=_original(file, detail)), job_id)
        elif action == "cancel":
            job = _summary(_request(client, "POST", endpoint + "/cancel"), job_id)
        return {"task": job}
