"""Expose the bundled Recall API to the local FrameSeek workspace."""

from importlib.util import find_spec
import os
from pathlib import Path

from fastapi import HTTPException, Request
from starlette.responses import JSONResponse

from modules.config import local_config
from modules.accounts import visitors


def configure_runtime(data_root: Path) -> None:
    storage = (data_root / "recall").resolve()
    if storage.drive.upper() != "C:":
        os.environ.setdefault("REVIEW_RUNTIME_ROOT", str(storage))
    from .recall.ocr_core import OcrPathError, validate_desktop_storage

    try:
        validate_desktop_storage(data_root)
    except OcrPathError as error:
        raise HTTPException(503, str(error)) from error


def recall_app(data_root: Path, public_app=None):
    """Mount under /api/study/recall; load optional Recall dependencies on demand."""
    application = None

    async def serve(scope, receive, send):
        nonlocal application
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return

        if visitors.enabled() and public_app is not None:
            return await public_app(scope, receive, send)
        try:
            if visitors.enabled():
                raise HTTPException(404, "学习工作区当前仅在本机可用")
            local_config.local_only(Request(scope))
            if application is None:
                if any(find_spec(module) is None for module in ("PIL", "fitz")):
                    raise HTTPException(503, "请在 backend 安装学习组件：uv sync --extra study")
                configure_runtime(data_root)
                from .recall.main import app

                application = app
        except HTTPException as error:
            await JSONResponse({"detail": error.detail}, status_code=error.status_code)(scope, receive, send)
            return
        await application(scope, receive, send)

    return serve
