"""Session library, folder CRUD, sample listing, and session deletion endpoints."""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from modules.store import archive, search
from modules.accounts import visitors


class FolderRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)


class MoveSessionFolderRequest(BaseModel):
    folder_id: str | None = None


def _folder_name(raw: str) -> str:
    name = raw.strip()
    if not name or len(name) > 40:
        raise HTTPException(422, "文件夹名称需为 1-40 个字符")
    return name


def _session_owner() -> tuple[str, str | None]:
    if visitors.enabled():
        owner = visitors.current.get()
        return owner, owner
    return "", None


def create_router(
    *,
    get_store: Callable[[], Any],
    get_jobs: Callable[[], dict[str, Any]],
    get_data_dir: Callable[[], Path],
    get_job: Callable[[str], Any],
    find_job: Callable[[str], Any],
    snapshot: Callable[[Any], dict[str, Any]],
    is_mine: Callable[[str], bool],
    is_busy: Callable[[Any], bool],
    get_samples: Callable[[], list[str]],
    get_agent_runs: Callable[[], Any],
    get_chapter_service: Callable[[], Any],
    get_media_retrying: Callable[[], set[str]],
    get_answering_sessions: Callable[[], dict[str, str]],
    source_prefix: str = "source",
) -> APIRouter:
    """Build the session and folder API router using late-bound getters so test monkeypatches apply."""
    router = APIRouter()

    @router.get("/api/sessions")
    async def list_sessions(limit: int = 50):
        """Saved sessions, most recently used first, along with custom folders."""
        store = get_store()
        owner = visitors.current.get() if visitors.enabled() else None
        return {"sessions": store.list(limit, owner=owner), "folders": store.list_folders(owner=owner)}

    @router.get("/api/search")
    async def search_content(q: str = "", limit: int = 8):
        """Full-text search across the current owner's chat messages and saved notes."""
        store = get_store()
        owner = visitors.current.get() if visitors.enabled() else None
        return search.global_search(store, get_data_dir(), q, owner=owner, limit=limit)

    @router.get("/api/session-folders")
    async def list_session_folders():
        """List custom session folders for the current owner."""
        _, owner_filter = _session_owner()
        return {"folders": get_store().list_folders(owner=owner_filter)}

    @router.post("/api/session-folders")
    async def create_session_folder(body: FolderRequest):
        """Create a custom folder in the session sidebar."""
        owner_write, _ = _session_owner()
        return {"folder": get_store().create_folder(_folder_name(body.name), owner=owner_write)}

    @router.patch("/api/session-folders/{folder_id}")
    async def rename_session_folder(folder_id: str, body: FolderRequest):
        """Rename a custom session folder."""
        _, owner_filter = _session_owner()
        folder = get_store().rename_folder(folder_id, _folder_name(body.name), owner=owner_filter)
        if folder is None:
            raise HTTPException(404, "文件夹不存在")
        return {"folder": folder}

    @router.delete("/api/session-folders/{folder_id}")
    async def delete_session_folder(folder_id: str):
        """Delete a custom folder while keeping its sessions uncategorized."""
        _, owner_filter = _session_owner()
        if not get_store().delete_folder(folder_id, owner=owner_filter):
            raise HTTPException(404, "文件夹不存在")
        return {"ok": True}

    @router.patch("/api/sessions/{session_id}/folder")
    async def move_session_folder(session_id: str, body: MoveSessionFolderRequest):
        """Move a conversation into a custom folder or back to uncategorized."""
        store = get_store()
        root_id = store.conversation_id(session_id)
        if root_id is None:
            raise HTTPException(404, "会话不存在")
        if not is_mine(root_id):
            raise HTTPException(403, "示例视频不能移动分类")
        _, owner_filter = _session_owner()
        folder_id = (body.folder_id or "").strip() or None
        if folder_id is not None and store.get_folder(folder_id, owner=owner_filter) is None:
            raise HTTPException(404, "文件夹不存在")
        if not store.move_session(root_id, folder_id, owner=owner_filter):
            raise HTTPException(404, "会话不存在")
        return {"ok": True, "session_id": root_id, "folder_id": folder_id}

    @router.get("/api/sessions/{session_id}")
    async def get_session(session_id: str):
        """Everything needed to reopen a session: the job snapshot plus its conversation."""
        store = get_store()
        job = get_job(session_id)
        root_id = store.conversation_id(session_id) or session_id
        keep = is_mine(root_id)  # a sample opens clean for everyone but its owner
        sources = [snapshot(source) for i in [root_id, *store.children(root_id)] if (source := find_job(i))] if keep else []
        return {
            **snapshot(job),
            "session_id": root_id if keep else session_id,
            "sources": sources,
            "task": store.get(root_id)["task"] if keep else "",
            "messages": store.conversation_messages(root_id) if keep else [],
            "active_runs": get_agent_runs().active_answers(visitors.owner(), root_id) if keep else [],
            "sample": session_id in get_samples(),
        }

    @router.get("/api/samples")
    async def list_samples():
        """The sample sessions (finished tutorials anyone may open), in the order SAMPLE_SESSIONS names them."""
        wanted = get_samples()
        found = {s["id"]: s for s in get_store().list(500, include_attached=True) if s["id"] in wanted}
        return {
            "samples": [
                {k: found[i][k] for k in ("id", "title", "author", "platform", "duration", "kind", "frames_ok", "cover_index")}
                for i in wanted if i in found
            ]
        }

    @router.delete("/api/sessions/{session_id}")
    async def delete_session(session_id: str):
        store = get_store()
        job = find_job(session_id)
        if job is None:
            raise HTTPException(404, "会话不存在")
        if not is_mine(session_id):
            raise HTTPException(403, "示例视频不能删除")
        if store.conversation_id(session_id) != session_id:
            raise HTTPException(409, "这是会话中的视频，请从会话管理")
        source_ids = [session_id, *store.children(session_id)]
        media_retrying = get_media_retrying()
        answering_sessions = get_answering_sessions()
        if (any(i in media_retrying or is_busy(get_job(i)) for i in source_ids)
                or any(i in source_ids for i in answering_sessions.values())):
            raise HTTPException(409, "仍在抓取或回答中，请稍后再删除")
        store.delete(session_id)
        jobs = get_jobs()
        data_dir = get_data_dir()
        chapter_service = get_chapter_service()
        for source_id in source_ids:
            chapter_service.remove(source_id)
            jobs.pop(source_id, None)
            archive.remove_job(data_dir / source_id, f"{source_prefix}.*")
            archive.remove_job(data_dir / source_id, "clips/*")  # cut GIFs / MP4s kept in the bucket
            shutil.rmtree(data_dir / source_id, ignore_errors=True)
        return {"ok": True}

    return router
