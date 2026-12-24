"""Uploading a large file in parts (modules/media/uploads.py).

  POST   /api/uploads               {name, size} → {id, part_size, parts, have}
  GET    /api/uploads/{id}          the same: which parts have arrived, to go on after a break
  PUT    /api/uploads/{id}/{part}   the raw bytes of one part; sending one again does no harm
  DELETE /api/uploads/{id}          gives it up

The complete upload then goes to POST /api/videos as `upload_id`, in place of a file.
"""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

from modules.media.uploads import PART, Upload, Uploads
from modules.runtime import log


class NewUpload(BaseModel):
    name: str = Field(default="", max_length=500)
    size: int = Field(gt=0)


def create_router(
    *,
    get_uploads: Callable[[], Uploads],
    get_member_service: Callable[[], Any],
    get_visitors: Callable[[], Any],
    local_platform: str = "local",
) -> APIRouter:
    router = APIRouter()

    def public(upload: Upload) -> dict:
        return {"id": upload.id, "part_size": PART, "parts": upload.parts, "have": get_uploads().have(upload)}

    def mine(upload_id: str) -> Upload:
        return get_uploads().get(get_visitors().owner(), upload_id)

    @router.post("/api/uploads")
    async def open_upload(body: NewUpload):
        visitors = get_visitors()
        visitors.check_platform(local_platform)
        get_member_service().require("uploads")  # counted once the file has become a video
        upload = get_uploads().open(visitors.owner(), body.name, body.size)
        log.event("upload.open", upload_id=upload.id, size=upload.size)
        return public(upload)

    @router.get("/api/uploads/{upload_id}")
    async def upload_state(upload_id: str):
        return public(mine(upload_id))

    @router.put("/api/uploads/{upload_id}/{index}")
    async def upload_part(upload_id: str, index: int, request: Request):
        upload = mine(upload_id)
        try:
            await get_uploads().write(upload, index, request.stream())
        except ClientDisconnect:
            raise HTTPException(400, "这一段没有传完整") from None
        return {"ok": True}

    @router.delete("/api/uploads/{upload_id}")
    async def drop_upload(upload_id: str):
        get_uploads().drop(mine(upload_id))
        return {"ok": True}

    return router
