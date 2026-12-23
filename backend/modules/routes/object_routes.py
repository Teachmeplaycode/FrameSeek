"""Find an object in sampled frames the caller can already view."""
from __future__ import annotations

import asyncio
import json
import math
import time

import cv2
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from modules.frames import images, object_index as index, object_search
from modules.media import cv_compat
from modules.storage import object_indexes
from modules.storage.base import StorageError

_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
MAX_RESULTS = 5


async def _request(request):
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise StorageError(415, "仅接受 JSON 请求。")
    raw = bytearray()
    async with asyncio.timeout(10):
        async for part in request.stream():
            if len(raw) + len(part) > 2048:
                raise StorageError(413, "寻物只需要参考帧和选框。")
            raw.extend(part)
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        body = None
    if (not isinstance(body, dict) or set(body) != {"frame", "box", "period", "cloud"}
            or type(body["frame"]) is not int or body["frame"] < 0
            or type(body["cloud"]) is not bool or body["period"] not in ("earlier", "later", "all")):
        raise StorageError(422, "请选择参考画面和查找范围。")
    box = body["box"]
    if (not isinstance(box, list) or len(box) != 4
            or not all(type(v) in (int, float) and 0 <= v <= 1 for v in box)
            or box[0] >= box[2] or box[1] >= box[3] or (box[2] - box[0]) * (box[3] - box[1]) > .5):
        raise StorageError(422, "请贴近物品画框，选区不要超过画面的一半。")
    return body


def _results(hits, slots, duration):
    """Also surface a different location instead of five near-identical frames."""
    if not hits:
        return []

    def when(hit):
        return slots[hit.position].time

    def nearby(a, b):
        x, y, r, bottom = a.box
        left, top, right, end = b.box
        return abs((x + r) - (left + right)) < max(.15, r - x + right - left) and (
            abs((y + bottom) - (top + end)) < max(.15, bottom - y + end - top))

    by_time = sorted(hits, key=when)
    chosen = [hits[0]]
    other = next((h for h in hits if not nearby(h, hits[0])), None)
    if other:
        chosen.append(other)
    for hit in [by_time[0], by_time[-1], *hits]:
        if all(abs(when(hit) - when(prev)) >= min(6., duration / 8) for prev in chosen):
            chosen.append(hit)
        if len(chosen) == MAX_RESULTS:
            break
    return [{"index": slots[h.position].index, "time": when(h), "box": h.box,
             "different_position": h is other} for h in chosen]


def find(job, body, directory=None, owner=None):
    started = time.perf_counter()
    duration = job.video.duration
    if images.is_images(job.video) or not duration or not math.isfinite(duration) or duration <= 0:
        raise StorageError(422, "请选择有时间轴的视频。")
    if job.running or job.filling or any(s.status == "pending" for s in job.slots):
        raise StorageError(409, "正在采样，请等画面准备好后再试。")
    slots = [s for s in job.in_time_order() if s.status == "ok" and job.frame_path(s.index).is_file()]
    ref = next((s for s in slots if s.index == body["frame"]), None)
    if ref is None or len(slots) > index.MAX_FRAMES:
        raise StorageError(409, "参考画面不可用，请刷新后重新选择。")
    # Never return the reference itself or near-identical neighbouring frames.
    gap = min(3., duration * .05)
    period = body["period"]
    positions = [i for i, s in enumerate(slots)
                 if abs(s.time - ref.time) > gap
                 and (period == "all" or (s.time < ref.time) == (period == "earlier"))]
    if not positions:
        raise StorageError(422, "这个范围没有其他可查画面，请调整范围或更换参考帧。")
    signature = index.fingerprint(slots, job.frame_path)
    frame = cv_compat.imread(job.frame_path(ref.index))
    if frame is None:
        raise StorageError(409, "参考画面无法读取，请换一帧。")
    query = object_search.crop(frame, body["box"])
    if not object_search.useful(query):
        raise StorageError(422, "选区太小或缺少细节，请把物品边缘一起框入。")
    loaded = object_indexes.load(job, slots, signature, directory, owner)
    hits, refined = object_search.search(query, frame.shape[1::-1], loaded.sheet, slots, job.frame_path,
                                         positions, from_video=True)
    return {
        "matches": _results(hits, slots, duration),
        "stats": {
            "indexed": len(slots), "scanned": len(positions), "refined": refined,
            "skipped": len(job.slots) - len(slots), "excluded_seconds": round(gap, 3),
            "source": loaded.source, "cloud": loaded.cloud, "bytes": len(loaded.sheet.data),
            "elapsed_ms": round((time.perf_counter() - started) * 1000),
        },
    }


def add_object_routes(router, root, get_job, own_job, account, writing, running):

    @router.post("/api/link-jobs/{job_id}/object-search")
    async def object_search_route(job_id: str, request: Request):
        try:
            body = await _request(request)
            job = own_job(job_id) if body["cloud"] else get_job(job_id)
            owner = account(request) if body["cloud"] else None
            if len(running) >= 2 or job_id in running:
                raise StorageError(429, "正在查找物品，请稍后再试。")
            if owner and owner in writing:
                raise StorageError(409, "上一项备份操作尚未完成，请稍后重试。")
            # Keep the slot and account lock until actual thread completion,
            # even if the client closes the dialog while a PUT is in progress.
            running.add(job_id)
            if owner:
                writing.add(owner)

            async def execute():
                try:
                    return await asyncio.to_thread(find, job, body, root(), owner)
                finally:
                    running.discard(job_id)
                    writing.discard(owner)

            task = asyncio.create_task(execute())
            value = await asyncio.shield(task)
            return JSONResponse(value, headers=_HEADERS)
        except StorageError as error:
            raise HTTPException(error.status, str(error), headers=_HEADERS) from None
        except TimeoutError:
            raise HTTPException(408, "请求超时，请重试。", headers=_HEADERS) from None
        except (OSError, ValueError, cv2.error):
            raise HTTPException(409, "画面已改变或无法读取，请刷新后再试。", headers=_HEADERS) from None
