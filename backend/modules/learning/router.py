"""Desktop-only, read-only feedback on a structured attempt and one optional owned video."""
from collections.abc import Callable
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from modules import local_config, visitors
from modules.frames import FrameJob

from .diagnosis import Attempt
from .recommendations import recommend, video_candidates


class RecommendationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    attempt: Attempt
    session_id: str | None = Field(default=None, max_length=96, pattern=r"^[A-Za-z0-9_-]+$")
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


def create_router(own_job: Callable[[str], FrameJob]) -> APIRouter:
    router = APIRouter(dependencies=[Depends(desktop_only)])

    @router.post("/api/study/recommendations")
    async def recommendations(body: RecommendationRequest):
        """Diagnose submitted steps. External metadata search requires explicit opt-in."""
        local = []
        if body.session_id is not None:
            job = own_job(body.session_id)
            local = await video_candidates(body.attempt, job, current=True)
        result = await recommend(
            body.attempt, local=local, allow_web=body.allow_web,
            platforms=tuple(body.platforms), limit=body.limit,
        )
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    return router
