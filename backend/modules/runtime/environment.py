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
from pydantic import BaseModel

from modules import BACKEND_DIR
from modules.accounts import visitors
from modules.config.settings import settings
from modules.runtime.alcedo_installer import PINNED_VERSION
from modules.runtime.subproc import no_window_kwargs

PROJECT_ROOT = BACKEND_DIR.parent

InstallTarget = Literal["ffmpeg", "study", "playwright", "alcedo", "asr_local", "qwen_asr"]


class InstallRequest(BaseModel):
    target: InstallTarget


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
    if target == "study":
        return [uv_bin, "sync", "--frozen", "--extra", "study"], BACKEND_DIR, "安装学习工作台组件（PyMuPDF / Pillow）"
    if target == "playwright":
        return [sys.executable, "-m", "playwright", "install", "--only-shell", "chromium"], BACKEND_DIR, "安装无头 Chromium（扫码与查证）"
    if target == "alcedo":
        return [sys.executable, "-m", "modules.runtime.alcedo_installer"], BACKEND_DIR, "安装多平台视频解析器 Alcedo（核心兜底组件）"
    if target == "asr_local":
        cmd = [uv_bin, "sync", "--frozen"] if is_mac_arm else [uv_bin, "sync", "--frozen", "--extra", "cloud"]
        return cmd, BACKEND_DIR, "安装本地语音转写与文字识别组件"
    if target == "qwen_asr":
        extra = "qwen-local-mlx" if is_mac_arm else "qwen-local-torch"
        return [uv_bin, "sync", "--frozen", "--extra", extra], BACKEND_DIR, f"安装 Qwen3-ASR 本地推理依赖（{extra}）"
    raise ValueError(f"Unsupported target: {target}")


def _default_runner(cmd: list[str], cwd: Path, on_line: Callable[[str], None]) -> int:
    exe = cmd[0]
    if not Path(exe).is_file() and not shutil.which(exe):
        on_line(f"未找到可执行程序：{exe}")
        return 127
    env = dict(os.environ)
    if sys.prefix != sys.base_prefix and not env.get("UV_PROJECT_ENVIRONMENT"):
        env["UV_PROJECT_ENVIRONMENT"] = sys.prefix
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
    return proc.wait()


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
        qwen_ok = _has_module("mlx_audio") if is_mac_arm else _has_module("qwen_asr")
        qwen_hint = "Apple Silicon 使用 MLX 推理" if is_mac_arm else "使用 PyTorch CPU/本地推理"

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
                "installable": uv_ready,
                "optional": True,
                "manualHint": "cd backend && uv sync --frozen --extra study",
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
                "installable": uv_ready,
                "optional": True,
                "manualHint": "cd backend && uv sync --frozen" if is_mac_arm else "cd backend && uv sync --frozen --extra cloud",
            },
            {
                "id": "qwen_asr",
                "label": "Qwen3-ASR 本地模型推理",
                "purpose": f"可选高精度本地语音识别（{qwen_hint}）",
                "installed": qwen_ok,
                "installable": uv_ready,
                "optional": True,
                "manualHint": f"cd backend && uv sync --frozen --extra {'qwen-local-mlx' if is_mac_arm else 'qwen-local-torch'}",
            },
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

    def start_install(self, target: InstallTarget) -> dict:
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
            try:
                code = self._runner(cmd, cwd, lambda line: self._logs.append(line))
            except OSError as exc:
                self._logs.append(str(exc)[:200])
                code = 1
            with self._lock:
                assert self._job is not None
                self._job["status"] = "complete" if code == 0 else "failed"
                self._job["exitCode"] = code
                self._job["finishedAt"] = time.time()
                self._job["message"] = (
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
        return {"job": service.start_install(body.target)}

    return router
