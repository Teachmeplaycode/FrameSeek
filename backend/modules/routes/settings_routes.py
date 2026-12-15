"""Settings read/update and LLM model listing/probe endpoints."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request

from modules.config import local_config
from modules.agent import web as agent_web
from modules.llm import LLMError
from modules.config.llm_protocol import configured_vision_mode
from modules.llm.routing import effective_target
from modules.config.local_config import SettingsUpdate


def create_router(
    *,
    get_all_settings: Callable[[], dict[str, str]],
    get_llm_probe: Callable[[], Any],
    reset_llm: Callable[[], None],
    get_visitors: Callable[[], Any],
    write_local_fn: Callable[[dict], Any],
    settings_groups: list[dict],
    llm_client_fields: set[str],
) -> APIRouter:
    """Build the settings and LLM probe API router with late-bound getters."""
    router = APIRouter()

    def model_settings_access(request: Request, role: str) -> str:
        if get_visitors().enabled():
            raise HTTPException(403, "公开演示不能测试服务器配置")
        local_config.local_only(request)
        if role not in {"text", "vision"}:
            raise HTTPException(400, "请选择文本或视觉模型")
        return "LLM" if role == "text" else "VISION"

    @router.get("/api/settings")
    async def get_settings(request: Request):
        if get_visitors().enabled():
            return {"groups": [], "values": {}, "public": True, "readonly": True}
        local_config.local_only(request)
        return {
            "groups": settings_groups,
            "values": local_config.view(),
            "public": False,
            "readonly": False,
            "search_providers": agent_web.configured_search(get_all_settings())[0],
        }

    @router.put("/api/settings")
    async def update_settings(body: SettingsUpdate, request: Request):
        if get_visitors().enabled():
            raise HTTPException(403, "公开演示不能修改服务器配置")
        local_config.local_only(request)
        updates = local_config.validate(body.values, body.clear)
        if updates:
            before = get_all_settings()
            probe = get_llm_probe()
            try:
                probe.check_settings_save(local_config.preview(updates), before, updates)
            except LLMError as exc:
                raise HTTPException(400, exc.message) from None
            for prefix in ("LLM", "VISION"):
                key = f"{prefix}_CAPABILITIES"
                fields = {
                    f"{prefix}_{part}"
                    for part in ("PROVIDER", "PRESET", "BASE_URL", "MODEL", "API_KEY",
                                 "AUTH_STYLE", "EXTRA_HEADERS", "PROXY")
                }
                if key not in updates and fields.intersection(updates):
                    updates[key] = None
            try:
                write_local_fn(updates)
            except (OSError, ValueError):
                raise HTTPException(500, "无法保存设置，请检查本地配置文件的编码和写入权限") from None
            after = get_all_settings()
            if any(before.get(name) != after.get(name) for name in llm_client_fields):
                reset_llm()
        config = get_all_settings()
        return {
            "values": local_config.view(),
            "vision": effective_target(config, "vision") != "off",
            "search_providers": agent_web.configured_search(config)[0],
        }

    @router.get("/api/settings/llm/models")
    @router.post("/api/settings/llm/models")
    async def list_local_models(request: Request, role: str = "text", body: SettingsUpdate | None = None):
        prefix = model_settings_access(request, role)
        saved = get_all_settings()
        updates = local_config.validate(body.values, body.clear) if body else {}
        draft = local_config.preview(updates) if updates else saved
        return await get_llm_probe().models(draft, saved, prefix, updates)

    @router.post("/api/settings/llm/test")
    async def test_local_model(body: SettingsUpdate, request: Request, role: str = "text"):
        prefix = model_settings_access(request, role)
        saved = get_all_settings()
        updates = local_config.validate(body.values, body.clear)
        draft = local_config.preview(updates) if updates else saved
        checks = {"tools"} if prefix == "LLM" else set()
        if prefix == "VISION" or configured_vision_mode(draft) == "same":
            checks.add("vision")
        try:
            result = await get_llm_probe().probe(draft, saved, prefix, updates, checks=checks)
        except LLMError as exc:
            result = {"connection": {"ok": False, "code": exc.code, "message": exc.message}}
        except (ValueError, httpx.HTTPError):
            result = {"connection": {"ok": False, "code": "invalid_settings", "message": "请检查模型配置"}}
        return {
            "checks": result,
            "capabilities": ",".join(
                f"{name}={int(result[name]['ok'])}" for name in ("vision", "tools", "usage") if name in result
            ),
        }

    router.model_settings_access = model_settings_access
    return router
