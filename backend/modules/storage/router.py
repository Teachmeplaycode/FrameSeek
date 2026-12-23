"""Account-bound sync operations. Only the explicit expiring link grants guest access."""
from __future__ import annotations

import asyncio
from base64 import b64decode
from collections.abc import Callable
import hashlib
import hmac
import json
from pathlib import Path
import sqlite3
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response

from modules.accounts import members, visitors
from modules.config import local_config, settings
from modules.routes.object_routes import add_object_routes

from .base import MAX_BYTES, Item, StorageError, valid_id
from .config import resolve_catalog_store, resolve_storage
from .banks import add_bank_routes
from .learning_events import add_learning_event_routes
from .formats import validate_export

_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
_ARGUMENTS = {
    "status": [set()], "list": [set()], "upload": [{"name", "base64", "mode"}],
    "download": [{"id", "mode"}, {"token"}], "share": [{"id", "mode", "expires"}],
    "shared": [{"token"}], "remove": [{"id"}],
}


def _binary(item: Item, data: bytes, mode: str):
    name = quote(item.name, safe="")
    return Response(data, media_type="application/octet-stream", headers={
        **_HEADERS, "Content-Disposition": "attachment; filename*=UTF-8''" + name,
        "X-Content-Sha256": item.sha256, "X-File-Name": name, "X-Storage-Mode": mode,
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


def _dispatch(directory: Path, owner: str, method: str, args: dict):
    resolved = resolve_storage(settings.settings(), public_mode=visitors.enabled())
    cloud = resolved.cloud
    local = resolve_catalog_store(directory)
    result = resolved.metadata()
    if method == "status":
        return result
    if method == "list":
        return {**result, "items": [item.public() for item in local.list(owner)]}
    if method == "upload":
        if args["mode"] not in ("local", "obs"):
            raise StorageError(422, "请选择备份位置。")
        if args["mode"] == "local" and cloud:
            # Enabling cloud storage in a second tab does not authorize an upload
            # approved against a local-only confirmation in the first tab.
            cloud = None
            fallback_label = "站点存储" if visitors.enabled() else "本机存储"
            result = {**result, "mode": "local", "reason": "disabled", "provider": "local", "provider_label": fallback_label}
        try:
            data = b64decode(args["base64"], validate=True)
        except (ValueError, TypeError):
            raise StorageError(422, "无效的文件编码。") from None
        item = Item.create(args["name"], data)
        validate_export(item.name, data)
        local.upload(owner, item, data)
        if cloud:
            try:
                synced = cloud.upload(owner, item, data)
            except StorageError:
                result = {**result, "mode": "local", "reason": "unavailable"}
            else:
                item = local.mark_synced(owner, synced)
        return {**result, "item": item.public()}
    if "token" in args:
        if not cloud:
            raise StorageError(409, "此设备未启用匹配的 OBS 配置。")
        item, data = cloud.redeem(args["token"])
        return _binary(item, data, "obs")
    if not valid_id(args["id"]):
        raise StorageError(422, "文件标识无效。")
    item = local.get(owner, args["id"])
    if method == "remove":
        if item.mode == "obs":
            if not cloud:
                raise StorageError(409, "请先恢复 OBS 配置，以便同时删除云端快照。")
            cloud.remove(owner, item)
        local.remove(owner, item)
        return {"removed": True}
    if args["mode"] not in ("local", "obs") or args["mode"] == "obs" and item.mode != "obs":
        raise StorageError(409, "文件未同步至云端。")
    if method == "share":
        if not cloud or args["mode"] != "obs":
            raise StorageError(409, "仅已同步至 OBS 的文件可以分享。")
        token = cloud.share(owner, item, args["expires"])
        return {"url": "/api/storage/shared#" + token, "token": token, "expires": args["expires"],
                "local_only": not visitors.enabled()}
    if args["mode"] == "obs" and cloud and item.target == cloud.target:
        try:
            return _binary(item, cloud.download(owner, item), "obs")
        except StorageError as error:
            if error.status not in (404, 503):  # Only verified owner copies can outlive stale cloud objects.
                raise
    return _binary(item, local.download(owner, item), "local")


async def _body(request: Request, method: str):
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise StorageError(415, "仅接受 JSON 请求。")
    maximum = ((MAX_BYTES + 2) // 3 * 4 + 4096) if method == "upload" else 4096
    data = bytearray()
    async with asyncio.timeout(60):
        async for chunk in request.stream():
            if len(data) + len(chunk) > maximum:
                raise StorageError(413, "请求过大，请减小文件后重试。")
            data.extend(chunk)
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        value = None
    if not isinstance(value, dict) or set(value) not in _ARGUMENTS[method]:
        raise StorageError(422, "请检查同步参数。")
    return value


def _owner(request, method, get_members, study_scope):
    if not visitors.enabled():
        local_config.local_only(request)
        identity = "desktop"
    elif method == "shared":
        return ""  # the authenticated token selects one immutable snapshot
    else:
        user_id = members.account_of(visitors.owner())
        account = get_members().users.get(user_id) if user_id is not None else None
        if account is None or account["plan"] == "guest":
            raise StorageError(401, "请先登录正式账号再使用同步。")
        scope = study_scope()
        if not hmac.compare_digest(request.headers.get("X-Study-Scope", "").encode(), scope.encode()):
            raise StorageError(409, "ACCOUNT_CHANGED 账号已切换，请刷新页面。")
        identity = f"account:{scope}:{account['created']}"
    return hashlib.sha256(identity.encode()).hexdigest()[:32]


def create_router(root: Callable[[], Path], get_members: Callable[[], members.Members],
                  study_scope: Callable[[], str], *, get_job=None, own_job=None, searches=None) -> APIRouter:
    router = APIRouter()
    add_bank_routes(router, root, lambda request: _owner(request, "banks", get_members, study_scope))
    add_learning_event_routes(router, root, lambda request: _owner(request, "banks", get_members, study_scope))
    slots = asyncio.Semaphore(3)
    writing: set[str] = set()
    if get_job and own_job:
        add_object_routes(router, root, get_job, own_job,
                          lambda request: _owner(request, "objects", get_members, study_scope), writing,
                          searches if searches is not None else set())

    @router.get("/api/storage/shared")
    def shared_page(request: Request):
        if not visitors.enabled():
            local_config.local_only(request)
        # The fragment is never sent in the URL or access logs. No third-party
        # scripts, automatic downloads or requests before the recipient clicks.
        return HTMLResponse(_DOWNLOAD_PAGE, headers={
            **_HEADERS, "Content-Security-Policy": "default-src 'none'; connect-src 'self'; "
            "script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        })

    @router.post("/api/storage/{method}")
    async def storage(method: str, request: Request):
        try:
            if method not in _ARGUMENTS:
                raise StorageError(404, "不存在的同步操作。")
            owner = _owner(request, method, get_members, study_scope)
            if slots.locked():
                raise StorageError(429, "同步任务较多，请稍后重试。")
            async with slots:
                args = await _body(request, method)
                # A pending upload already has a local fallback. Never allow
                # a second tab to remove that row while the PUT is in flight.
                if method in ("upload", "remove"):
                    if owner in writing:
                        raise StorageError(409, "上一项备份操作尚未完成，请稍后重试。")
                    writing.add(owner)
                    try:
                        value = await asyncio.to_thread(_dispatch, root(), owner, method, args)
                    finally:
                        writing.discard(owner)
                else:
                    value = await asyncio.to_thread(_dispatch, root(), owner, method, args)
            return value if isinstance(value, Response) else JSONResponse(value, headers=_HEADERS)
        except StorageError as error:
            raise HTTPException(error.status, str(error), headers=_HEADERS) from None
        except TimeoutError:
            raise HTTPException(408, "同步超时，请重试。", headers=_HEADERS) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "本地存储暂不可用。", headers=_HEADERS) from None

    return router


_DOWNLOAD_PAGE = """<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>帧寻 · 限时分享</title>
<style>body{margin:14vh auto;padding:0 1em;max-width:32em;font:16px/1.7 system-ui;color:#222}
button{padding:.75em 1.5em;background:#222;color:white;border:0;border-radius:8px;cursor:pointer}</style>
<h1>帧寻 · 限时分享</h1><p>仅下载来自可信来源的文件。请勿转发包含临时令牌的链接。</p>
<button id="get">下载文件</button><p id="status" role="status"></p>
<script>
const button = document.querySelector('#get'), statusText = document.querySelector('#status')
const token = location.hash.slice(1)
button.onclick = async () => {
  button.disabled = true
  statusText.textContent = '正在校验文件…'
  try {
    const response = await fetch(location.pathname, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token}),
    })
    if (!response.ok) throw Error()
    const link = document.createElement('a')
    link.download = decodeURIComponent(response.headers.get('X-File-Name'))
    link.href = URL.createObjectURL(await response.blob())
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
    statusText.textContent = '已开始下载。'
  } catch { statusText.textContent = '文件暂时不可用或链接已过期。' }
  button.disabled = false
}
</script></html>"""
