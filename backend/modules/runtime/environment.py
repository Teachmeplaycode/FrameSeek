"""Local environment status inspection and allowlisted dependency installer."""
from __future__ import annotations

import importlib.util
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from modules import BACKEND_DIR
from modules.accounts import visitors
from modules.config.settings import settings
from modules.runtime import optional_python
from modules.runtime.alcedo_installer import PINNED_VERSION
from modules.runtime.subproc import no_window_kwargs
from modules.transcript import qwen_local

PROJECT_ROOT = BACKEND_DIR.parent

InstallTarget = Literal["ffmpeg", "study", "playwright", "alcedo", "asr_local", "qwen_asr"]


class InstallRequest(BaseModel):
    target: InstallTarget | Literal["qwen_models"]
    models: list[str] = Field(default_factory=list, max_length=2)


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _has_playwright_browser() -> bool:
    candidates: list[Path] = []
    if env_dir := os.environ.get("PLAYWRIGHT_BROWSERS_PATH"):
        candidates.append(Path(env_dir).expanduser())
    if sys.platform == "darwin":
        candidates.append(Path.home() / "Library" / "Caches" / "ms-playwright")
    elif sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            candidates.append(Path(local_app) / "ms-playwright")
        candidates.append(Path.home() / "AppData" / "Local" / "ms-playwright")
    else:
        candidates.append(Path.home() / ".cache" / "ms-playwright")
    for root in candidates:
        if not root.is_dir():
            continue
        for prefix in ("chromium_headless_shell-", "chromium-"):
            if any(p.is_dir() for p in root.glob(f"{prefix}*")):
                return True
    return False


def _alcedo_version(binary: str) -> str | None:
    # Avoid launching a subprocess on every status poll for managed installs.
    path = Path(binary)
    version = r"([0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9})"
    if path.parent.name == "bin" and path.parent.parent.name.startswith("alcedo-cli-"):
        match = re.fullmatch(r"alcedo-" + version, path.parent.parent.parent.name)
        if match:
            return match.group(1)
    try:
        result = subprocess.run(
            [str(path.absolute()), "--version"], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=1,
            encoding="utf-8", errors="replace", check=True, **no_window_kwargs(),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.fullmatch(r"(?:alcedo\s+)?v?" + version, result.stdout.strip(), re.IGNORECASE)
    return match.group(1) if match else None


def _alcedo_is_managed(binary: str | None) -> bool:
    if not binary:
        return True
    path = Path(binary)
    return path.parent.name == "bin" and path.parent.parent.name.startswith("alcedo-cli-") and path.parent.parent.parent.name.startswith("alcedo-")


def _alcedo_item() -> dict:
    from modules.video_source.alcedo import find_binary

    remote = bool(settings().get("ALCEDO_URL", "").strip())
    binary = None if remote else find_binary()
    version = _alcedo_version(binary) if binary else None
    update = version is not None and tuple(map(int, version.split("."))) < tuple(map(int, PINNED_VERSION.split(".")))
    managed = not remote and _alcedo_is_managed(binary)
    purpose = "可选扩展：抖音、YouTube、小红书、B站、今日头条等 59+ 平台链接解析"
    manual_hint = "python -m modules.runtime.alcedo_installer"
    if update:
        purpose += f"（当前 {version}，可升级至 {PINNED_VERSION}）"
        if not managed and binary:
            manual_hint = f"当前使用外部程序 {binary}，请手动更新该程序或移除 ALCEDO_BIN 配置"
    return {
        "id": "alcedo",
        "label": "Alcedo 多平台解析器",
        "purpose": purpose,
        "installed": remote or binary is not None,
        "installable": True,
        "managed": managed,
        "optional": True,
        "manualHint": manual_hint,
        "version": version,
        "latestVersion": PINNED_VERSION,
        "updateAvailable": update,
    }


def _ffmpeg_hint() -> str:
    if sys.platform == "darwin":
        return "brew install ffmpeg"
    if sys.platform == "win32":
        return "winget install Gyan.FFmpeg"
    return "sudo apt install ffmpeg"


def _qwen_item() -> dict:
    config = settings()
    state = qwen_local.readiness(config)
    runtime = state.runtime if state.runtime in qwen_local.MODELS else "unknown"
    interpreter = {
        "managed": "桌面托管环境", "bundled": "桌面内置环境", "custom": "自选解释器", "project": "项目虚拟环境",
    }.get(os.environ.get("FRAMESEEK_PYTHON_SOURCE"), "当前后端")
    engine = "MLX" if runtime == "mlx" else "PyTorch CPU" if runtime == "torch" else "未知运行时"
    status = "ready"
    hints = []
    downloads = []
    can_install = False
    needs_uv = False
    if not state.supported:
        status = "unsupported"
        hints.append("设备不支持所选运行时。请将 Qwen3-ASR 本机运行时改为自动，或选择其他转写引擎。")
    else:
        if state.missing:
            status = "dependencies"
            if not shutil.which("uv"):
                needs_uv = True
                hints.append("请先安装 uv，重启帧寻后再修复依赖。")
            elif optional_python.environment_dir() is None:
                hints.append("请从虚拟环境启动后端，再修复本机组件。")
            else:
                can_install = True
        elif not state.model or not state.aligner:
            status = "model" if state.aligner else "aligner" if state.model else "models"
        unknown_cache = False
        for ready, field, name, repo in (
            (state.model, "QWEN_LOCAL_MODEL", "识别模型", qwen_local.MODELS[runtime][0]),
            (state.aligner, "QWEN_LOCAL_ALIGNER", "对齐模型", qwen_local.MODELS[runtime][1]),
        ):
            if not ready:
                if config.get(field, "").strip():
                    hints.append(f"请在语音转写设置中检查{name}路径及文件是否完整。")
                elif "huggingface_hub" in state.missing:
                    unknown_cache = True
                elif not state.missing:
                    downloads.append(repo)
        if unknown_cache:
            hints.append("先修复推理依赖，再检测默认模型缓存。")
    purpose = f"{engine} · {interpreter} · Python {sys.version_info.major}.{sys.version_info.minor}"
    if not state.ready:
        whisper = "mlx_whisper" if sys.platform == "darwin" else "faster_whisper"
        purpose += "。可选用已安装的本机 Whisper。" if _has_module(whisper) else "。可跳过并仅分析画面。"
    return {
        "id": "qwen_asr", "label": "Qwen3-ASR 本机千问", "purpose": purpose,
        "installed": state.ready, "installable": can_install, "optional": True,
        "status": status, "runtime": runtime, "missingDependencies": list(state.missing),
        "modelReady": bool(state.model), "alignerReady": bool(state.aligner),
        "manualHint": "\n".join(hints), "modelDownloads": downloads, "needsUv": needs_uv,
    }


def _download_qwen_models(repos: list[str]) -> int:
    # Only the local installer calls this, with names selected by the backend.
    # Use the same non-executable files as the Windows offline ASR acceptance.
    try:
        from huggingface_hub import snapshot_download

        for repo in repos:
            snapshot_download(repo_id=repo, token=False, allow_patterns=["*.json", "*.safetensors", "merges.txt"])
            if not qwen_local._model_path(repo):
                return 1
    except Exception:
        # Model hub errors can include signed URLs and local cache paths.
        return 1
    return 0


def _ffmpeg_install_cmd() -> list[str] | None:
    if sys.platform == "darwin" and shutil.which("brew"):
        return [shutil.which("brew") or "brew", "install", "ffmpeg"]
    if sys.platform == "win32" and shutil.which("winget"):
        return [
            shutil.which("winget") or "winget",
            "install",
            "-e",
            "--id",
            "Gyan.FFmpeg",
            "--accept-source-agreements",
            "--accept-package-agreements",
        ]
    return None


def _spec_for_target(target: InstallTarget) -> tuple[list[str], Path, str]:
    uv_bin = shutil.which("uv") or "uv"
    is_mac_arm = sys.platform == "darwin" and platform.machine() == "arm64"
    if target == "ffmpeg":
        cmd = _ffmpeg_install_cmd()
        if not cmd:
            raise HTTPException(400, f"当前环境不支持自动安装 FFmpeg，请手动执行：{_ffmpeg_hint()}")
        return cmd, BACKEND_DIR, "安装 FFmpeg 音视频处理工具"
    # uv's default exact sync removes any other optional features previously installed.
    sync = [uv_bin, "sync", "--frozen", "--no-dev", "--inexact", "--python", sys.executable, "--no-python-downloads"]
    if target == "study":
        return [*sync, "--extra", "study"], BACKEND_DIR, "安装学习工作台组件（PyMuPDF / Pillow）"
    if target == "playwright":
        return [sys.executable, "-m", "playwright", "install", "--only-shell", "chromium"], BACKEND_DIR, "安装无头 Chromium（扫码与查证）"
    if target == "alcedo":
        return [sys.executable, "-m", "modules.runtime.alcedo_installer"], BACKEND_DIR, "安装多平台视频解析器 Alcedo（核心兜底组件）"
    if target == "asr_local":
        cmd = sync if is_mac_arm else [*sync, "--extra", "cloud"]
        return cmd, BACKEND_DIR, "安装本地语音转写与文字识别组件"
    if target == "qwen_asr":
        state = qwen_local.readiness(settings(), inspect_files=False)
        if not state.supported:
            raise HTTPException(400, "当前设备不支持所选千问运行时")
        if not shutil.which("uv"):
            raise HTTPException(400, "请先安装 uv 并重启帧寻")
        if optional_python.environment_dir() is None:
            raise HTTPException(400, "请从虚拟环境启动帧寻后再试")
        extra = f"qwen-local-{state.runtime}"
        return [*sync, "--extra", extra], BACKEND_DIR, "修复 Qwen3-ASR 本机推理依赖"
    raise ValueError(f"Unsupported target: {target}")


def _default_runner(cmd: list[str], cwd: Path, on_line: Callable[[str], None]) -> int:
    exe = cmd[0]
    if not Path(exe).is_file() and not shutil.which(exe):
        on_line(f"未找到可执行程序：{exe}")
        return 127
    syncing = cmd[1:2] == ["sync"]
    env = optional_python.install_env() if syncing else dict(os.environ)
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        **no_window_kwargs(),
    )
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.rstrip()
        if line:
            on_line(line[:200])
    code = proc.wait()
    if syncing and code == 0:
        optional_python.attach(installed=True)
    return code


class EnvironmentInstaller:
    """Checks local runtime dependencies and runs allowlisted installs in background."""

    def __init__(self, runner: Callable[[list[str], Path, Callable[[str], None]], int] | None = None):
        self._runner = runner or _default_runner
        self._lock = threading.Lock()
        self._job: dict | None = None
        self._logs: deque[str] = deque(maxlen=25)

    def items(self) -> list[dict]:
        is_mac_arm = sys.platform == "darwin" and platform.machine() == "arm64"
        uv_ready = shutil.which("uv") is not None
        ffmpeg_auto = _ffmpeg_install_cmd() is not None

        asr_ok = _has_module("mlx_whisper") if is_mac_arm else (_has_module("faster_whisper") and _has_module("rapidocr_onnxruntime"))
        can_sync = uv_ready and optional_python.environment_dir() is not None

        return [
            {
                "id": "ffmpeg",
                "label": "FFmpeg",
                "purpose": "可选本地工具：视频抽帧、切片与音频提取",
                "installed": shutil.which("ffmpeg") is not None,
                "installable": ffmpeg_auto,
                "optional": True,
                "manualHint": _ffmpeg_hint(),
            },
            _alcedo_item(),
            {
                "id": "study",
                "label": "学习工作台组件",
                "purpose": "可选扩展：PDF/图文解析与题库背诵（PyMuPDF、Pillow）",
                "installed": _has_module("fitz") and _has_module("PIL"),
                "installable": can_sync,
                "optional": True,
                "manualHint": "请安装 uv，使用虚拟环境启动后端后重新检测。",
            },
            {
                "id": "playwright",
                "label": "Chromium 浏览器组件",
                "purpose": "可选扩展：平台扫码登录与网页查证",
                "installed": _has_playwright_browser(),
                "installable": True,
                "optional": True,
                "manualHint": "cd backend && uv run playwright install --only-shell chromium",
            },
            {
                "id": "asr_local",
                "label": "本机语音转写与 OCR",
                "purpose": "可选本地引擎：未配置千问云端 ASR 时的本机 Whisper 兜底",
                "installed": asr_ok,
                "installable": can_sync,
                "optional": True,
                "manualHint": "请安装 uv，使用虚拟环境启动后端后重新检测。",
            },
            _qwen_item(),
        ]

    def job_snapshot(self) -> dict | None:
        with self._lock:
            if not self._job:
                return None
            return {**self._job, "log": list(self._logs)}

    def status(self) -> dict:
        return {
            "platform": sys.platform,
            "arch": platform.machine(),
            "uvAvailable": shutil.which("uv") is not None,
            "items": self.items(),
            "job": self.job_snapshot(),
        }

    def start_install(self, target: InstallTarget | Literal["qwen_models"], *, models: list[str] | None = None) -> dict:
        if target == "qwen_models":
            # A stale confirmation must never download a different or additional model.
            repos = _qwen_item()["modelDownloads"]
            if not repos or models != repos:
                raise HTTPException(409, "待下载的模型已变化，请重新检测后再确认")
            message = "下载本机千问模型"
        else:
            cmd, cwd, message = _spec_for_target(target)
        with self._lock:
            if self._job and self._job["status"] == "running":
                raise HTTPException(409, "已有环境安装任务正在进行中，请稍候。")
            self._logs.clear()
            self._job = {
                "target": target,
                "status": "running",
                "message": message,
                "startedAt": time.time(),
                "finishedAt": None,
                "exitCode": None,
            }
            snapshot = {**self._job, "log": []}

        def _work() -> None:
            code = 1
            problem = ""
            try:
                if target == "qwen_models":
                    code = _download_qwen_models(repos)
                    if code:
                        problem = "模型下载或文件核验失败，请检查网络和可用空间后重试"
                else:
                    # uv diagnostics can contain local paths and authenticated index URLs.
                    code = self._runner(cmd, cwd, self._logs.append if target != "qwen_asr" else lambda line: None)
                if target == "qwen_asr" and code == 0:
                    runtime = cmd[-1].removeprefix("qwen-local-")
                    state = qwen_local.readiness({"QWEN_LOCAL_RUNTIME": runtime}, inspect_files=False)
                    if state.missing:
                        problem = f"仍缺少 {', '.join(state.missing)}，请重启后重新检测或重试"
            except Exception as exc:
                if target not in {"qwen_asr", "qwen_models"} and isinstance(exc, OSError):
                    self._logs.append(str(exc)[:200])
                code = 1
            with self._lock:
                assert self._job is not None
                self._job["status"] = "complete" if code == 0 and not problem else "failed"
                self._job["exitCode"] = code
                self._job["finishedAt"] = time.time()
                self._job["message"] = problem or (
                    f"{message}完成" if code == 0 else f"{message}失败（退出码 {code}）"
                )

        threading.Thread(target=_work, daemon=True).start()
        return snapshot


def create_router(installer: EnvironmentInstaller | None = None) -> APIRouter:
    service = installer or EnvironmentInstaller()
    router = APIRouter(prefix="/api/environment")

    @router.get("/status")
    def environment_status():
        if visitors.enabled():
            raise HTTPException(403, "运行环境检测与安装仅在本机开放")
        return JSONResponse(service.status(), headers={"Cache-Control": "no-store"})

    @router.post("/install", status_code=202)
    def install_environment(body: InstallRequest):
        if visitors.enabled():
            raise HTTPException(403, "运行环境安装仅在本机开放")
        return {"job": service.start_install(body.target, models=body.models)}

    return router
