"""Reuse a private thumbnail sheet, never a query or a complete video.

The session cache is disposable. An explicit opt-in persists an ordinary,
owner-scoped snapshot and uses its verified bytes on subsequent lookups.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
import hashlib

import cv2

from modules.accounts import visitors
from modules.config import settings
from modules.frames import object_index as index

from .base import Item, StorageError
from .config import resolve_catalog_store, resolve_storage


@dataclass(frozen=True)
class Loaded:
    sheet: index.Sheet
    source: str
    cloud: str


def _session(job, slots, signature, status):
    sheet = index.read_cached(job.root, signature, len(slots))
    if sheet:
        return Loaded(sheet, "session", status)
    sheet = index.build(signature, slots, job.frame_path)
    index.cache(job.root, sheet)
    return Loaded(sheet, "built", status)


def load(job, slots, signature, directory=None, owner=None) -> Loaded:
    if not owner:
        return _session(job, slots, signature, "off")
    resolved = resolve_storage(settings.settings(), public_mode=visitors.enabled())
    cloud = resolved.cloud
    if not cloud or resolved.catalog != "postgres" or resolved.provider != "huawei_obs":
        return _session(job, slots, signature, "unavailable")

    # Random IDs are assigned by the server for all ordinary file uploads.
    # Bind derived IDs to the owner as well, so users cannot compare content IDs.
    key = hashlib.sha256(f"index:{owner}:{signature}".encode()).hexdigest()[:32]
    name = f"寻物索引-{key[:10]}.jpg"
    catalog = resolve_catalog_store(directory)
    current = None
    try:
        try:
            item = catalog.get(owner, key)
        except StorageError as exc:
            if exc.status != 404:
                raise
            item = None
        if item is not None:
            if item.name != name or not 0 < item.size <= index.MAX_BYTES:
                raise StorageError(409, "索引与清单不一致。")
            if item.mode == "obs":
                if item.target != cloud.target:
                    raise StorageError(409, "索引存储位置已变更。")
                cached = index.read_cached(job.root, signature, len(slots))
                if cached and hashlib.sha256(cached.data).hexdigest() == item.sha256:
                    return Loaded(cached, "session", "cached")
                data = cloud.download(owner, item)
                item.verify(data)
                sheet = index.decode(signature, data, len(slots))
                index.cache(job.root, sheet)
                return Loaded(sheet, "obs", "reused")
            # Resume an interrupted upload only from its verified EVS copy.
            data = catalog.download(owner, item)
            item.verify(data)
            current = Loaded(index.decode(signature, data, len(slots)), "copy", "pending")
        else:
            current = _session(job, slots, signature, "unavailable")
            data = current.sheet.data
            item = replace(Item.create(name, data), id=key)
            catalog.upload(owner, item, data)
            current = replace(current, cloud="pending")
        synced = cloud.upload(owner, item, data)
        try:
            catalog.mark_synced(owner, synced)
        except StorageError:
            # A lost commit acknowledgement is ambiguous. Only compensate
            # after verifying the transaction rolled back or the row is gone.
            try:
                stored = catalog.get(owner, key)
            except StorageError as error:
                if error.status != 404:
                    return replace(current, cloud="unavailable")
                stored = None
            if stored != synced:
                if stored is None or stored == item:
                    cloud.remove(owner, synced)
                return current if stored == item else replace(current, cloud="unavailable")
        return replace(current, cloud="saved")
    except (StorageError, OSError, ValueError, cv2.error) as error:
        # No database failover. A failed cloud lookup must not overwrite the
        # existing snapshot, or pretend it served this request.
        if current:
            return replace(current, cloud="full") if getattr(error, "status", None) == 413 else current
        return _session(job, slots, signature, "unavailable")
