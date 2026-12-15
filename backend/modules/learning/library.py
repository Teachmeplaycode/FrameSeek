"""Read a bounded set of existing desktop indexes without opening jobs in the active cache."""
import asyncio
import re
import sqlite3
from pathlib import Path

from modules.store import SessionStore

from .diagnosis import Attempt, diagnose
from .recommendations import Clip, FOCUS, video_candidates

MAX_RECENT = 12
# Stored JSON and optional media files can be corrupt or disappear during review.
_READ_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError)


def on_desktop(store: SessionStore, job_id: str, *, allow_unsaved: bool = False) -> bool:
    """Desktop sessions have an empty owner. Check both the source and its conversation."""
    root = store.conversation_id(job_id)
    if root is None:
        return allow_unsaved
    return store.owner(job_id) == "" and (root == job_id or store.owner(root) == "")


async def library_candidates(attempt: Attempt, store: SessionStore, data_dir: Path, *,
                             exclude: str | None) -> list[Clip]:
    if diagnose(attempt)["code"] not in FOCUS:
        return []

    try:
        rows = await asyncio.to_thread(
            store.list_searchable_sessions, owner="", limit=MAX_RECENT + int(exclude is not None),
        )
    except _READ_ERRORS:
        return []

    clips = []
    ids = [row["id"] for row in rows if row["id"] != exclude]
    for job_id in ids[:MAX_RECENT]:
        if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", job_id):
            continue
        try:
            root = data_dir / job_id
            if not on_desktop(store, job_id) or root.is_symlink() or not root.is_dir():
                continue
            # No resolver, stream refresh, import or cache insertion during discovery.
            job = await asyncio.to_thread(store.restore, job_id, None, root)
            if job is not None and on_desktop(store, job_id):
                clips.extend(await video_candidates(attempt, job))
        except _READ_ERRORS:
            continue
    return clips
