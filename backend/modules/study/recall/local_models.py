"""Manage the Ollama instance on the machine running Recall."""
from __future__ import annotations

import asyncio
import hashlib
import html as html_lib
import ipaddress
import json
import logging
import os
import platform
import re
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator

from .config import CORS_ORIGINS
from .local_model_catalog import local_machine, recommended_models
from .ocr_core import RUNTIME_ROOT
from .settings_store import ollama_status

LOCAL_URL = "http://127.0.0.1:11434"
LOCAL_ORIGINS = {*CORS_ORIGINS, "http://127.0.0.1:8787", "http://localhost:8787"}
MODEL_SEGMENT = r"[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?"
MODEL_TAG = re.compile(rf"(?:{MODEL_SEGMENT}/){{0,2}}{MODEL_SEGMENT}(?::[A-Za-z0-9][A-Za-z0-9_.-]*)?")
SEARCH_CARD_RE = re.compile(
    r'<a\s+href="/((?:library/)?[A-Za-z0-9][A-Za-z0-9_.-]*(?:/[A-Za-z0-9][A-Za-z0-9_.-]*)?)"[^>]*class="[^"]*\bgroup\b[^"]*"[^>]*>(.*?)</a>',
    re.S,
)
PARAGRAPH_RE = re.compile(r"<p\b[^>]*>(.*?)</p>", re.S)
BADGE_RE = re.compile(r"<span\b[^>]*class=\"([^\"]*)\"[^>]*>\s*([^<]+?)\s*</span>", re.S)
PULLS_RE = re.compile(r'title="[^"]*downloads"[^>]*>.*?<span[^>]*>\s*([^<\s]+)\s*</span>', re.S)
SIZE_TEXT_RE = re.compile(r"^(?:[a-z]\d+[a-z]?|\d+(?:\.\d+)?[bm]|latest|cloud)$", re.I)
CAPABILITY_TAGS = {"tools", "thinking", "vision", "embedding", "cloud"}
MAC_VERSION = "v0.40.21"
MAC_ARCHIVE_URL = f"https://github.com/ollama/ollama/releases/download/{MAC_VERSION}/ollama-darwin.tgz"
MAC_ARCHIVE_SHA = "f6eb3742fafa6ed9bfe337ddcb8047a4fc369bb75f4eb4097761624e19c012ac"
MAC_ARCHIVE_BYTES = 191_122_583
logger = logging.getLogger(__name__)


def is_loopback(host: str | None) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host or "").is_loopback
    except ValueError:
        return False


def allow_origin(origin: str, fetch_site: str | None) -> bool:
    if origin in LOCAL_ORIGINS:
        return True
    # Vite can use another port when 5173 is occupied. Browsers supply this header on same-origin requests.
    if fetch_site != "same-origin":
        return False
    try:
        url = urlsplit(origin)
        return url.scheme == "http" and url.username is None and not (url.path or url.query or url.fragment) and is_loopback(url.hostname)
    except ValueError:
        return False


def require_local_request(request: Request) -> None:
    origin = request.headers.get("origin")
    fetch_site = request.headers.get("sec-fetch-site")
    forwarded_for = request.headers.get("x-forwarded-for")
    try:
        host = urlsplit("//" + request.headers.get("host", ""))
        local_host = host.username is None and not (host.path or host.query or host.fragment) and is_loopback(host.hostname)
    except ValueError:
        local_host = False
    if (
        not request.client or not is_loopback(request.client.host) or not local_host
        or (origin is not None and not allow_origin(origin, fetch_site))
        or fetch_site == "cross-site"
        or request.headers.get("forwarded")
        or (forwarded_for and any(not is_loopback(host.strip()) for host in forwarded_for.split(",")))
    ):
        raise HTTPException(403, "请在运行 Recall 的本机打开设置来管理 Ollama")


class PullInput(BaseModel):
    model: str = Field(min_length=1, max_length=200)

    @field_validator("model")
    @classmethod
    def check_model(cls, name: str) -> str:
        cleaned = name.strip()
        if ".." in cleaned or MODEL_TAG.fullmatch(cleaned) is None:
            raise HTTPException(
                422,
                "请填写合法的 Ollama 模型名，例如 qwen3.5:9b、作者/模型:标签 或 hf.co/作者/仓库:量化版本",
            )
        return cleaned


def _clean_text(fragment: str) -> str:
    text = html_lib.unescape(re.sub(r"<[^>]+>", " ", fragment))
    return re.sub(r"\s+", " ", text).strip()


def parse_ollama_search_html(html: str, limit: int = 12) -> list[dict]:
    """Extract model cards from an ollama.com/search HTML response."""
    results: list[dict] = []
    seen: set[str] = set()
    for raw_href, body in SEARCH_CARD_RE.findall(html):
        if "<h2" not in body:
            continue
        name = raw_href.removeprefix("library/")
        if name in seen or MODEL_TAG.fullmatch(name) is None or ".." in name:
            continue
        seen.add(name)

        desc_match = PARAGRAPH_RE.search(body)
        description = _clean_text(desc_match.group(1))[:180] if desc_match else ""

        sizes: list[str] = []
        capabilities: list[str] = []
        for cls_attr, raw_badge in BADGE_RE.findall(body):
            badge = _clean_text(raw_badge)
            if not badge:
                continue
            low = badge.lower()
            if "bg-[#ddf4ff]" in cls_attr or (SIZE_TEXT_RE.fullmatch(low) and low not in CAPABILITY_TAGS):
                if badge not in sizes:
                    sizes.append(badge)
            elif "bg-indigo-50" in cls_attr or low in CAPABILITY_TAGS:
                if low in CAPABILITY_TAGS and low not in capabilities:
                    capabilities.append(low)

        pulls_match = PULLS_RE.search(body)
        pulls = _clean_text(pulls_match.group(1)) if pulls_match else ""

        results.append({
            "name": name,
            "description": description,
            "capabilities": capabilities,
            "sizes": sizes[:10],
            "pulls": pulls,
            "url": f"https://ollama.com/{raw_href}",
        })
        if len(results) >= limit:
            break
    return results


async def search_ollama_library(query: str, *, limit: int = 12, transport=None) -> list[dict]:
    cleaned = query.strip()
    if not cleaned:
        return []
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(10, connect=4),
        transport=transport,
        follow_redirects=True,
        headers={"User-Agent": "FrameSeek/1.0 (+https://ollama.com/search)"},
    ) as client:
        response = await client.get("https://ollama.com/search", params={"q": cleaned})
        response.raise_for_status()
    return parse_ollama_search_html(response.text, limit=limit)


class LocalModelError(Exception):
    """A failure with a user-facing description."""


class LocalModelService:
    def __init__(self, root: Path | None = None, transport=None):
        self.root = root or RUNTIME_ROOT / "ollama"
        self.transport = transport
        self.job: dict | None = None
        self.task: asyncio.Task | None = None
        self.server: subprocess.Popen | None = None

    def binary(self) -> str | None:
        system = platform.system()
        paths = [self.root / MAC_VERSION / "ollama"]
        if system == "Darwin":
            bundle_cli = "Ollama.app/Contents/Resources/ollama"
            paths.extend([Path("/Applications") / bundle_cli, Path.home() / "Applications" / bundle_cli])
        if system == "Windows":
            app_data = os.environ.get("LOCALAPPDATA")
            if app_data:
                paths.append(Path(app_data) / "Programs/Ollama/ollama.exe")
        for path in paths:
            if path.is_file() and os.access(path, os.X_OK):
                return str(path)
        return shutil.which("ollama")

    def installation(self) -> tuple[str | None, str]:
        system = platform.system()
        if system == "Darwin":
            major = platform.mac_ver()[0].partition(".")[0]
            if major.isdigit() and int(major) >= 14 and platform.machine().lower() in {"arm64", "x86_64"}:
                return "mac", "自动下载约 191 MB 的官方 Ollama 环境并启动，无需管理员权限。"
            return None, "自动安装需要 macOS 14 或更新版本。"
        if system == "Windows" and shutil.which("winget"):
            return "winget", "用 Windows 包管理器安装当前用户的 Ollama 并启动。"
        return None, "请先从 Ollama 官网安装客户端，再回这里启动服务和下载模型。"

    async def status(self) -> dict:
        service = await ollama_status(LOCAL_URL, transport=self.transport)
        installed = service["available"] or bool(self.binary())
        installer, hint = self.installation()
        if service["available"]:
            hint = "已连接本机 Ollama，可以下载和选择模型。"
        elif installed:
            hint = "已安装 Ollama，启动本机服务后即可下载模型。"
        machine = local_machine()
        return {
            "installed": installed,
            "running": service["available"],
            "setupSupported": installed or bool(installer),
            "setupHint": hint,
            "machine": machine,
            "recommendations": recommended_models(machine),
            "job": self.job,
        }

    def begin(self, kind: str, model: str | None = None) -> dict:
        if self.task is not None and not self.task.done():
            if self.job and self.job["status"] == "running" and self.job["kind"] == kind and (kind == "setup" or self.job.get("model") == model):
                return {"job": self.job}
            raise HTTPException(409, "请等待当前安装或下载结束")
        self.job = {
            "kind": kind,
            "status": "running",
            "message": "正在检测本机 Ollama" if kind == "setup" else "正在连接 Ollama 模型库",
            "progress": None,
            **({"model": model} if model else {}),
        }
        self.task = asyncio.create_task(self.run(kind, model))
        return {"job": self.job}

    def cancel(self) -> dict:
        if self.task and self.job and self.job["kind"] == "pull" and self.job["status"] == "running":
            self.job.update(status="cancelled", message="已停止本次下载", progress=None)
            self.task.cancel()
        return {"job": self.job}

    async def run(self, kind: str, model: str | None) -> None:
        try:
            if kind == "setup":
                await self.setup()
            elif model:
                await self.pull(model)
        except asyncio.CancelledError:
            self.job.update(status="cancelled", message="已停止本次下载", progress=None)
            raise
        except LocalModelError as error:
            self.job.update(status="failed", message=str(error), progress=None)
        except asyncio.TimeoutError:
            self.job.update(status="failed", message="操作超时，请检查 Ollama 后重试", progress=None)
        except httpx.HTTPError:
            message = ("下载环境失败，请检查网络后重试" if kind == "setup"
                       else "下载连接中断，请检查本地 Ollama 和网络后重试")
            self.job.update(status="failed", message=message, progress=None)
        except (OSError, ValueError):
            self.job.update(status="failed", message="操作失败，请检查磁盘空间和本机 Ollama 后重试", progress=None)
        except Exception:
            logger.exception("Local Ollama operation failed")
            self.job.update(status="failed", message="本地模型操作失败，请重新检测 Ollama 后重试", progress=None)
        else:
            self.job.update(status="complete", message="本机 Ollama 已就绪" if kind == "setup" else "模型已下载", progress=100)

    async def setup(self) -> None:
        if (await ollama_status(LOCAL_URL, self.transport))["available"]:
            return
        binary = self.binary()
        if not binary:
            installer, hint = self.installation()
            if installer == "mac":
                await self.install_mac()
            elif installer == "winget":
                await self.install_windows()
            else:
                raise LocalModelError(hint)
            binary = self.binary()
        if (await ollama_status(LOCAL_URL, self.transport))["available"]:
            return
        if not binary:
            raise LocalModelError("安装完成，但没有找到 Ollama。请打开 Ollama 客户端后重新检测。")

        self.job.update(message="正在启动本机 Ollama", progress=None)
        self.root.mkdir(parents=True, exist_ok=True)
        self.server = subprocess.Popen(
            [binary, "serve"], env={**os.environ, "OLLAMA_HOST": "127.0.0.1:11434"},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=os.name != "nt",
            creationflags=(
                (subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000))
                if os.name == "nt" else 0
            ),
        )
        for _ in range(32):
            if (await ollama_status(LOCAL_URL, self.transport))["available"]:
                return
            if self.server.poll() is not None:
                raise LocalModelError("Ollama 启动失败，请检查 11434 端口或打开 Ollama 客户端。")
            await asyncio.sleep(0.5)
        raise LocalModelError("Ollama 启动超时，请重新检测服务。")

    async def install_mac(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(self.root).free < 1024 ** 3:
            raise LocalModelError("安装 Ollama 环境需要至少 1 GB 可用空间。")
        with TemporaryDirectory(prefix="install-", dir=self.root) as temp:
            staging = Path(temp)
            archive = staging / "ollama-darwin.tgz"
            self.job.update(message="正在下载官方 Ollama 环境", progress=0)
            try:
                await asyncio.wait_for(self.download_mac_archive(archive), timeout=20 * 60)
            except asyncio.TimeoutError as error:
                raise LocalModelError("下载安装包超时，请检查网络后重试。") from error
            self.job.update(message="正在解压并验证 Ollama 环境", progress=None)
            extracted = staging / "ollama"
            extracted.mkdir()
            # The upstream release archive is extracted only after verification against its pinned digest.
            await run_installer(["/usr/bin/tar", "-xzf", str(archive), "-C", str(extracted)], timeout=120)
            cli = extracted / "ollama"
            if not cli.is_file() or not os.access(cli, os.X_OK):
                raise LocalModelError("官方安装包没有可用的 Ollama 程序。")
            await run_installer(["/usr/bin/codesign", "--verify", str(cli)], timeout=20)
            extracted.rename(self.root / MAC_VERSION)

    async def download_mac_archive(self, target: Path) -> None:
        digest = hashlib.sha256()
        received = 0
        async with httpx.AsyncClient(timeout=httpx.Timeout(45, connect=10), follow_redirects=True,
                                     transport=self.transport) as client:
            async with client.stream("GET", MAC_ARCHIVE_URL) as response:
                response.raise_for_status()
                with target.open("wb") as file:
                    async for chunk in response.aiter_bytes(1024 * 1024):
                        received += len(chunk)
                        if received > MAC_ARCHIVE_BYTES:
                            raise LocalModelError("Ollama 安装包大小校验失败。")
                        file.write(chunk)
                        digest.update(chunk)
                        self.job["progress"] = min(99, received * 100 // MAC_ARCHIVE_BYTES)
        if received != MAC_ARCHIVE_BYTES or digest.hexdigest() != MAC_ARCHIVE_SHA:
            raise LocalModelError("Ollama 安装包校验失败，请重新下载。")

    async def install_windows(self) -> None:
        winget = shutil.which("winget")
        if not winget:
            raise LocalModelError("没有找到 Windows 包管理器，请先安装 Ollama 客户端。")
        self.job.update(message="Windows 包管理器正在下载并安装 Ollama", progress=None)
        await run_installer([
            winget, "install", "--id", "Ollama.Ollama", "--exact", "--source", "winget",
            "--scope", "user", "--silent", "--disable-interactivity",
            "--accept-package-agreements", "--accept-source-agreements",
        ], timeout=25 * 60)

    async def pull(self, model: str) -> None:
        service = await ollama_status(LOCAL_URL, self.transport)
        if not service["available"]:
            raise LocalModelError("请先启动本机 Ollama，再下载模型。")
        if any(item["name"].removesuffix(":latest") == model.removesuffix(":latest") for item in service["models"]):
            return
        layers: dict[str, tuple[int, int]] = {}
        async with httpx.AsyncClient(base_url=LOCAL_URL, transport=self.transport, trust_env=False,
                                     timeout=httpx.Timeout(120, connect=4)) as client:
            async with client.stream("POST", "/api/pull", json={"model": model, "stream": True}) as response:
                if response.status_code == 404:
                    raise LocalModelError("Ollama 模型库没有找到这个模型，请检查模型名和版本。")
                response.raise_for_status()
                async for line in response.aiter_lines():
                    if not line.strip():
                        continue
                    event = json.loads(line)
                    if not isinstance(event, dict):
                        continue
                    if event.get("error"):
                        raise LocalModelError(pull_error(str(event["error"])))
                    state = event.get("status", "")
                    if state == "success":
                        return
                    if state in ("verifying sha256 digest", "writing manifest", "removing any unused layers"):
                        self.job.update(message="正在校验模型文件", progress=99)
                    digest, total, completed = event.get("digest"), event.get("total"), event.get("completed")
                    if isinstance(digest, str) and type(total) is int and total > 0 and type(completed) is int:
                        layers[digest] = (total, min(max(completed, 0), total))
                        expected = sum(total for total, _ in layers.values())
                        received = sum(completed for _, completed in layers.values())
                        self.job.update(message="正在下载模型", progress=min(99, received * 100 // expected))
        raise LocalModelError("模型下载未确认完成，请重试。")


def pull_error(message: str) -> str:
    lower = message.lower()
    if "no space" in lower or "disk quota" in lower:
        return "磁盘空间不足，请清理后重试。"
    if "does not exist" in lower or "not found" in lower:
        return "Ollama 模型库没有找到这个模型，请检查模型名和版本。"
    if "newer version" in lower or "requires a newer" in lower:
        return "这个模型需要较新的 Ollama，请更新 Ollama 后重试。"
    return "Ollama 没有完成下载，请检查网络、模型名和磁盘空间。"


async def run_installer(command: list[str], timeout: int) -> None:
    from modules.runtime.subproc import no_window_kwargs

    process = await asyncio.create_subprocess_exec(*command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                                   stderr=subprocess.DEVNULL, **no_window_kwargs())
    try:
        status = await asyncio.wait_for(process.wait(), timeout=timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            process.kill()
            await process.wait()
        raise
    if status != 0:
        raise LocalModelError("没有完成 Ollama 安装，请检查网络和可用磁盘空间，或从 Ollama 官网安装。")


def create_local_models_router(service: LocalModelService | None = None) -> APIRouter:
    service = service or LocalModelService()
    router = APIRouter(prefix="/api/local-models", dependencies=[Depends(require_local_request)])

    @router.get("/status")
    async def status():
        return await service.status()

    @router.get("/search")
    async def search(q: str = Query(min_length=1, max_length=80)):
        cleaned = q.strip()
        if not cleaned:
            return {"query": "", "models": []}
        try:
            models = await search_ollama_library(cleaned, transport=service.transport)
        except httpx.HTTPError as exc:
            raise HTTPException(502, "无法连接 Ollama 在线模型库，请检查网络，或直接输入准确模型名下载。") from exc
        return {"query": cleaned, "models": models}

    @router.post("/setup", status_code=202)
    async def setup():
        return service.begin("setup")

    @router.post("/pull", status_code=202)
    async def pull(body: PullInput):
        return service.begin("pull", body.model)

    @router.post("/cancel")
    async def cancel():
        return service.cancel()

    return router
