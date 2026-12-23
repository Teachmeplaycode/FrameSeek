"""POST-only JSON adapter for the desktop library interface, scoped to the signed-in browser."""
from __future__ import annotations

import asyncio
from collections import Counter
from collections.abc import Callable
from contextlib import asynccontextmanager
import hmac
from inspect import signature
import json
from pathlib import Path
import sqlite3

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from modules.accounts import members, visitors

from .storage import OPERATIONS, LibraryError, execute

_NO_CACHE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_UPLOADS = {"importFile", "save"}


class _Capacity:
    """Bound concurrent request bodies and worker threads before decoding any file."""

    def __init__(self):
        self.slots = asyncio.Semaphore(12)
        self.uploads = Counter()

    @asynccontextmanager
    async def reserve(self, user_id: int, method: str):
        upload = method in _UPLOADS
        if upload and (self.uploads[user_id] >= 2 or self.uploads.total() >= 4):
            raise LibraryError(429, "BUSY 上传任务较多，请稍后重试")
        if upload:
            self.uploads[user_id] += 1
        try:
            try:
                await asyncio.wait_for(self.slots.acquire(), timeout=2)
            except TimeoutError:
                raise LibraryError(429, "BUSY 笔记服务繁忙，请稍后重试") from None
            try:
                yield
            finally:
                self.slots.release()
        finally:
            if upload:
                self.uploads[user_id] -= 1
                if not self.uploads[user_id]:
                    del self.uploads[user_id]


async def _body(request: Request, method: str) -> bytearray:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise LibraryError(415, "FORMAT 仅接受 JSON 请求")
    limit = (12 << 20) if method in _UPLOADS else (8 << 10)
    data = bytearray()
    async with asyncio.timeout(40):
        async for chunk in request.stream():
            if len(data) + len(chunk) > limit:
                raise LibraryError(413, "TOO_LARGE 请求过大，请减小文件后重试")
            data.extend(chunk)
    return data


def _arguments(data: bytearray, method: str) -> list[str]:
    try:
        body = json.loads(data)
        if not isinstance(body, dict) or set(body) != {"args"} or not isinstance(body["args"], list):
            raise ValueError
        args = body["args"]
        if len(args) > 4:
            raise ValueError
        signature(OPERATIONS[method]).bind(None, *args)
        for index, arg in enumerate(args):
            if not isinstance(arg, str) or (len(arg) > 512 and not (index == 2 and method in _UPLOADS)):
                raise ValueError
            arg.encode()  # Reject unpaired surrogates accepted by the JSON parser.
        return args
    except (TypeError, ValueError, RecursionError):
        raise LibraryError(422, "INVALID 请检查文件参数") from None


def create_router(
    db_path: Callable[[], Path],
    get_members: Callable[[], members.Members],
    study_scope: Callable[[], str],
    *,
    storage: Callable = execute,
) -> APIRouter:
    """Inject a storage adapter after authentication, never an owner from the request."""
    router = APIRouter()
    capacity = _Capacity()

    def dispatch(path, owner, method, data):
        result = storage(path, owner, method, _arguments(data, method))
        return JSONResponse(result, headers=_NO_CACHE)

    @router.post("/api/library/{method}")
    async def library(method: str, request: Request):
        try:
            if not visitors.enabled() or method not in OPERATIONS:
                raise LibraryError(404, "MISSING 此笔记服务未开放")
            user_id = members.account_of(visitors.owner())
            account = get_members().users.get(user_id) if user_id is not None else None
            if account is None or account["plan"] == "guest":
                raise LibraryError(401, "LOGIN 请先登录正式账号再使用托管笔记")
            # A tab opened before another person signed in must never act on their files.
            if not hmac.compare_digest(request.headers.get("X-Study-Scope", "").encode(), study_scope().encode()):
                raise LibraryError(409, "ACCOUNT_CHANGED 账号已切换，请刷新页面后重试")
            # Include creation time in case the accounts database is replaced and a numeric ID is reused.
            owner = f"{user_id}:{account['created']}"
            async with capacity.reserve(user_id, method):
                data = await _body(request, method)
                return await asyncio.to_thread(dispatch, db_path(), owner, method, data)
        except LibraryError as error:
            raise HTTPException(error.status, str(error), headers=_NO_CACHE) from None
        except TimeoutError:
            raise HTTPException(408, "TIMEOUT 上传超时，请重试", headers=_NO_CACHE) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "IO 笔记服务暂不可用，请稍后重试", headers=_NO_CACHE) from None

    @router.post("/api/local-library/{method}")
    async def local_library(method: str, request: Request):
        """Local-only browser library backed by DATA_ROOT/library.sqlite3; disabled whenever PUBLIC_DEMO is on."""
        try:
            if visitors.enabled() or method not in OPERATIONS:
                raise LibraryError(404, "MISSING 此笔记服务未开放")
            async with capacity.reserve(0, method):
                data = await _body(request, method)
                return await asyncio.to_thread(dispatch, db_path(), "local", method, data)
        except LibraryError as error:
            raise HTTPException(error.status, str(error), headers=_NO_CACHE) from None
        except TimeoutError:
            raise HTTPException(408, "TIMEOUT 上传超时，请重试", headers=_NO_CACHE) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "IO 笔记服务暂不可用，请稍后重试", headers=_NO_CACHE) from None

    return router
