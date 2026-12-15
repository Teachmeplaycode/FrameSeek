"""Desktop-only, read-only feedback using the current video and opt-in library search."""
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from modules import local_config, visitors
from modules.frames import FrameJob
from modules.store import SessionStore

from .diagnosis import Attempt
from .library import library_candidates, on_desktop
from .recommendations import recommend, video_candidates


class RecommendationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    attempt: Attempt
    session_id: str | None = Field(default=None, max_length=96, pattern=r"^[A-Za-z0-9_-]+$")
    include_library: bool = Field(default=False, strict=True)
    allow_web: bool = Field(default=False, strict=True)
    platforms: list[Literal["bilibili", "youtube"]] = Field(
        default_factory=lambda: ["bilibili", "youtube"], max_length=2,
    )
    limit: int = Field(default=3, strict=True, ge=1, le=10)


def desktop_only(request: Request) -> None:
    # A public deployment can itself be reached via a loopback reverse proxy.
    if visitors.enabled():
        raise HTTPException(403, "学习推荐仅在本机开放")
    local_config.local_only(request)


def create_router(own_job: Callable[[str], FrameJob], *, get_store: Callable[[], SessionStore],
                  get_data_dir: Callable[[], Path]) -> APIRouter:
    router = APIRouter(dependencies=[Depends(desktop_only)])

    @router.post("/api/study/recommendations")
    async def recommendations(body: RecommendationRequest):
        """Diagnose submitted steps. External metadata search requires explicit opt-in."""
        local = []
        if body.session_id is not None:
            if not on_desktop(get_store(), body.session_id, allow_unsaved=True):
                raise HTTPException(404, "任务不存在或已删除")
            job = own_job(body.session_id)
            local = await video_candidates(body.attempt, job, current=True)
        if body.include_library:
            local.extend(await library_candidates(
                body.attempt, get_store(), get_data_dir(), exclude=body.session_id,
            ))
        result = await recommend(
            body.attempt, local=local, allow_web=body.allow_web,
            platforms=tuple(body.platforms), limit=body.limit,
        )
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    return router
