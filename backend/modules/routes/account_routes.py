"""Platform account QR login, cookie binding, and logout endpoints."""
from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")


class CookieBody(BaseModel):
    cookie: str


def create_router(
    *,
    get_accounts: Callable[[], Any],
    get_visitors: Callable[[], Any],
    get_members: Callable[[], Any],
    get_log: Callable[[], Any],
) -> APIRouter:
    """Build the platform account management router using late-bound module getters."""
    router = APIRouter()

    def local_only(request: Request) -> None:
        """Login endpoints write credentials: refuse calls made by pages from other sites."""
        visitors = get_visitors()
        members = get_members()
        if visitors.enabled():
            if members.account_of(visitors.current.get()) is None:
                raise HTTPException(401, detail={"code": "login_required", "message": "先登录帧寻账号，再绑定平台账号"})
            return
        origin = request.headers.get("origin")
        if (origin and not LOCAL_ORIGIN.match(origin)) or request.headers.get("sec-fetch-site") == "cross-site":
            raise HTTPException(403, "只能从本机的页面调用")

    def platform_or_404(platform: str) -> str:
        accounts = get_accounts()
        visitors = get_visitors()
        members = get_members()
        if platform not in accounts.PLATFORMS or (visitors.enabled() and platform not in members.bind_platforms()):
            raise HTTPException(404, "没有这个平台")
        return platform

    def login_owner() -> str:
        """Whose QR logins these are: the signed-in person in the web demo, nobody in particular locally."""
        visitors = get_visitors()
        return visitors.current.get() if visitors.enabled() else ""

    @router.get("/api/accounts")
    async def list_accounts(request: Request):
        local_only(request)
        accounts = get_accounts()
        visitors = get_visitors()
        members = get_members()
        if visitors.enabled():
            return {"accounts": [await accounts.status(p) for p in members.bind_platforms()]}
        return {"accounts": await accounts.all_status()}

    @router.post("/api/accounts/{platform}/login")
    async def start_login(platform: str, request: Request):
        local_only(request)
        accounts = get_accounts()
        try:
            login = await accounts.start(platform_or_404(platform), owner=login_owner())
        except accounts.AccountError as exc:
            return JSONResponse({"code": "login_unavailable", "message": str(exc)}, status_code=502)
        return login.public()

    @router.get("/api/accounts/login/{login_id}")
    async def poll_login(login_id: str, request: Request):
        local_only(request)
        accounts = get_accounts()
        try:
            login = await accounts.poll(login_id, owner=login_owner())
        except accounts.AccountError as exc:
            return JSONResponse({"code": "login_gone", "message": str(exc)}, status_code=404)
        out = login.public(qr=False)
        if login.state in ("done", "expired", "error") and not getattr(login, "logged", False):
            login.logged = True
            get_log().event("account.login", platform=login.platform, state=login.state, message=login.message)
        if login.state == "done":
            out["account"] = await accounts.status(login.platform)
        return out

    @router.delete("/api/accounts/login/{login_id}")
    async def cancel_login(login_id: str, request: Request):
        local_only(request)
        await get_accounts().cancel(login_id, owner=login_owner())
        return {"ok": True}

    @router.put("/api/accounts/{platform}")
    async def paste_cookie(platform: str, body: CookieBody, request: Request):
        local_only(request)
        accounts = get_accounts()
        if get_visitors().enabled():
            raise HTTPException(403, "网页版请用扫码绑定")
        try:
            return await accounts.set_cookie(platform_or_404(platform), body.cookie)
        except accounts.AccountError as exc:
            return JSONResponse({"code": "bad_cookie", "message": str(exc)}, status_code=400)

    @router.delete("/api/accounts/{platform}")
    async def logout(platform: str, request: Request):
        local_only(request)
        accounts = get_accounts()
        accounts.logout(platform_or_404(platform))
        return await accounts.status(platform)

    router.local_only = local_only
    router.platform_or_404 = platform_or_404
    router.login_owner = login_owner
    return router
