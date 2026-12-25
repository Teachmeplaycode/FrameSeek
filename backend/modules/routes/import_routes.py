"""Video/image import, link resolution, SSE frame streaming, retry, and attachment endpoints."""
from __future__ import annotations

import asyncio
import json
import re
import shutil
import time
import uuid
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from modules.store import archive
from modules.runtime import concurrency, log
from modules.media import cv_compat as cv_io
from modules.media.uploads import Uploads
from modules.tutorials.context_terms import imported_payload
from modules.frames import images, sampling
from modules.screentext import DISABLED_MESSAGE, ScreenText
from modules.transcript import Transcript
from modules.video_source import ResolveError, ResolvedVideo, Stream
from modules.video_source.registry import extract_url

MAX_IMAGE_BYTES = 25 << 20
IMAGE_SUFFIXES = (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif")
REPLAY_KEY = re.compile(r"^\d{7}-\d{7}-\d{3}$")
ATTACH_MAX = 4
ATTACH_BYTES = 8 << 20
ATTACH_EDGE = 1600
ATTACH_ID = re.compile(r"[0-9a-f]{12}")


class LinkRequest(BaseModel):
    url: str
    part: int | None = None
    task: str = ""
    sampling: dict | None = None
    session_id: str | None = Field(default=None, min_length=1, max_length=80)
    source_order: int = Field(default=0, ge=0, le=1_000_000)


def create_router(
    *,
    get_registry: Callable[[], Any],
    get_store: Callable[[], Any],
    get_jobs: Callable[[], dict[str, Any]],
    get_data_dir: Callable[[], Path],
    get_member_service: Callable[[], Any],
    get_visitors: Callable[[], Any],
    get_uploads: Callable[[], Uploads],
    get_frame_job_cls: Callable[[], Any],
    get_resolve_file: Callable[[], Callable[..., Awaitable[ResolvedVideo]]],
    get_start_sampling: Callable[[], Callable[..., Awaitable[None]]],
    get_sample: Callable[[], Callable[..., Awaitable[None]]],
    get_transcribe: Callable[[], Callable[..., Awaitable[None]]],
    get_read_screen: Callable[[], Callable[..., Awaitable[None]]],
    get_find_cuts: Callable[[], Callable[..., Awaitable[None]]],
    get_spawn: Callable[[], Callable[[Any], None]],
    get_prune: Callable[[], Callable[..., None]],
    get_snapshot: Callable[[], Callable[[Any], dict[str, Any]]],
    get_own_job: Callable[[], Callable[[str], Any]],
    get_job: Callable[[], Callable[[str], Any]],
    get_busy: Callable[[], Callable[[Any], bool]],
    get_chapter_service: Callable[[], Any],
    get_warm_decider: Callable[[], Callable[[], None]],
    get_media_retrying: Callable[[], set[str]],
    get_agent_tools_cls: Callable[[], Any],
    sse_fn: Callable[[dict], str],
    keep_uploads_fn: Callable[[], bool],
    source_prefix: str = "source",
    max_upload: int = 4 << 30,
    local_platform: str = "local",
) -> APIRouter:
    """Build the import, frame streaming, retry, and attachment router with late-bound getters."""
    router = APIRouter()

    def prepare_video(job, plan: sampling.Plan, owner: str) -> None:
        """Publish the import plan and initial state even if the workers never get a slot."""
        job.video.extra["sampling"] = plan.as_dict()
        job.screentext = ScreenText() if plan.ocr_fps else ScreenText("disabled", DISABLED_MESSAGE)
        job.transcript = Transcript()
        job.import_owner = owner
        job.queued = False

    def seed_context(job) -> None:
        """Feed import metadata into the job's glossary before transcription starts (issue #168)."""
        ctx = getattr(job, "context_terms", None)
        if ctx is None:
            return
        ctx.apply_event("imported", imported_payload(job.video))
        get_store().save_context_terms(job)

    async def process_images(job) -> None:
        """An image post's import (modules/frames/images.py), saved like a video's."""
        timer = log.Timer()
        store = get_store()
        try:
            await images.process(job)
        except Exception as exc:
            log.error("images", exc, job_id=job.id)
            raise
        finally:
            store.save_slots(job)
            store.save_transcript(job)
            store.save_screentext(job)
            c = job.coverage()
            log.event(
                "images",
                job_id=job.id,
                ok=c["ok"],
                missing=c["missing"],
                text=len(job.screentext.segments),
                ms=timer.ms,
            )

    @router.post("/api/links/resolve")
    async def resolve_link(body: LinkRequest):
        """Identity and metadata only, e.g. to show title and parts before sampling."""
        visitors = get_visitors()
        registry = get_registry()
        if visitors.enabled():
            visitors.check_platform(registry.find(extract_url(body.url)).platform)
        _, video = await registry.resolve(body.url, body.part)
        return video.public()

    @router.post("/api/link-jobs")
    async def create_link_job(body: LinkRequest):
        """Resolve the link and start sampling frames in the background."""
        get_prune()()
        store = get_store()
        own_job = get_own_job()
        visitors = get_visitors()
        registry = get_registry()
        member_service = get_member_service()
        jobs = get_jobs()
        data_dir = get_data_dir()
        spawn = get_spawn()
        snapshot = get_snapshot()
        FrameJob = get_frame_job_cls()

        parent_id = None
        if body.session_id:
            own_job(body.session_id)
            parent_id = store.conversation_id(body.session_id) or body.session_id
            if parent_id != body.session_id:
                own_job(parent_id)
        timer = log.Timer()
        try:
            if visitors.enabled():
                visitors.check_platform(registry.find(extract_url(body.url)).platform)
                member_service.require("imports")
            resolver, video = await registry.resolve(body.url, body.part)
            if parent_id:
                own_job(parent_id)
            visitors.check_platform(getattr(resolver, "platform", video.platform))
            member_service.charge("imports")
        except ResolveError as exc:
            log.event("link.resolve", ok=False, url=body.url[:200], code=exc.code, message=exc.message, ms=timer.ms)
            raise
        job_id = uuid.uuid4().hex[:12]
        log.event(
            "link.resolve",
            ok=True,
            job_id=job_id,
            platform=video.platform,
            video_id=video.video_id,
            duration=video.duration,
            ms=timer.ms,
        )
        if images.is_images(video):
            job = FrameJob(job_id, video, resolver, data_dir / job_id, count=len(video.extra["images"]))
            job.transcript, job.screentext = Transcript(), ScreenText()
            jobs[job_id] = job
            store.create(job, body.url, body.task, visitors.owner(), parent_id=parent_id, source_order=body.source_order)
            seed_context(job)
            spawn(process_images(job))
            return {**snapshot(job), "session_id": parent_id or job_id}
        plan = sampling.plan(body.sampling, video.duration or 0)
        job = FrameJob(job_id, video, resolver, data_dir / job_id, count=plan.frames)
        owner = visitors.owner()
        prepare_video(job, plan, owner)
        jobs[job_id] = job
        store.create(job, body.url, body.task, owner, parent_id=parent_id, source_order=body.source_order)
        seed_context(job)  # before get_transcribe() starts: its ASR request can use the title's terms
        spawn(get_start_sampling()(job, plan))
        spawn(get_transcribe()(job))
        if plan.ocr_fps:
            spawn(get_read_screen()(job))
        spawn(get_find_cuts()(job))
        get_chapter_service().start(job)
        get_warm_decider()()
        return {**snapshot(job), "session_id": parent_id or job_id}

    @router.get("/api/link-jobs/{job_id}/texts")
    async def picture_texts(job_id: str):
        """A picture set's text, picture by picture, for the picture page."""
        job = get_job()(job_id)
        if not images.is_images(job.video):
            raise HTTPException(404, "只有图集有逐张的文字")
        return {"status": job.screentext.status if job.screentext else "none", "items": images.texts_by_picture(job)}

    @router.post("/api/images")
    async def upload_images(files: list[UploadFile] = File(...), task: str = Form("")):
        """Upload pictures (screenshots, a saved image post): they become an image job, kept on disk."""
        visitors = get_visitors()
        visitors.check_platform(local_platform)
        get_member_service().charge("uploads")
        get_prune()()
        if not files or len(files) > images.MAX_IMAGES:
            raise HTTPException(422, f"一次上传 1 到 {images.MAX_IMAGES} 张图片")
        job_id = uuid.uuid4().hex[:12]
        root = get_data_dir() / job_id
        folder = root / "uploads"
        folder.mkdir(parents=True, exist_ok=True)
        saved = []
        try:
            for i, f in enumerate(files):
                name = Path(f.filename or "").name
                suffix = Path(name).suffix.lower()
                if suffix not in IMAGE_SUFFIXES and not (f.content_type or "").startswith("image/"):
                    raise HTTPException(422, f"不是图片：{name}")
                data = await f.read(MAX_IMAGE_BYTES + 1)
                if len(data) > MAX_IMAGE_BYTES:
                    raise HTTPException(413, f"图片超过 {MAX_IMAGE_BYTES >> 20} MB：{name}")
                path = folder / f"{i:03d}{suffix or '.img'}"
                path.write_bytes(data)
                saved.append({"path": str(path), "name": name})
        except BaseException:
            shutil.rmtree(root, ignore_errors=True)
            raise
        first = saved[0]["name"] or "上传的图片"
        title = first if len(saved) == 1 else f"{first} 等 {len(saved)} 张图片"
        video = ResolvedVideo(
            local_platform,
            job_id,
            f"local://{job_id}",
            title,
            float(len(saved)),
            [],
            notes=[f"上传的图片 {len(saved)} 张"],
            extra={"kind": images.KIND, "images": saved},
        )
        resolver = next(r for r in get_registry().resolvers if r.platform == local_platform)
        job = get_frame_job_cls()(job_id, video, resolver, root, count=len(saved))
        job.transcript, job.screentext = Transcript(), ScreenText()
        get_jobs()[job_id] = job
        get_store().create(job, f"上传：{title}", task, visitors.owner())
        seed_context(job)
        log.event("upload.images", job_id=job_id, count=len(saved))
        get_spawn()(process_images(job))
        return get_snapshot()(job)

    @router.post("/api/videos")
    async def upload_video(
        file: UploadFile | None = File(None),
        task: str = Form(""),
        sampling_spec: str = Form("", alias="sampling"),
        session_id: Annotated[str | None, Form()] = None,
        source_order: Annotated[int, Form(ge=0, le=1_000_000)] = 0,
        upload_id: Annotated[str, Form()] = "",
    ):
        """Upload a local video: it then runs exactly like a link job (frames + transcript, then deleted).
        A large one has been sent in parts already (upload_routes.py) and comes as `upload_id`."""
        options = {"task": task, "sampling_spec": sampling_spec, "session_id": session_id, "source_order": source_order}
        if not upload_id:
            if file is None:
                raise HTTPException(422, "没有收到视频文件")

            async def save(path: Path) -> int:
                size = 0
                with path.open("wb") as out:
                    while chunk := await file.read(1 << 20):
                        size += len(chunk)
                        if size > max_upload:
                            raise HTTPException(413, f"文件超过 {max_upload >> 30} GB 上限")
                        out.write(chunk)
                return size

            return await import_video(Path(file.filename or "").name or "上传的视频", save, **options)

        uploads = get_uploads()
        async with uploads.lock(upload_id):
            upload = uploads.get(get_visitors().owner(), upload_id)
            if upload.job_id:  # the first answer got lost on the way: the same video again, not a second one
                job = get_own_job()(upload.job_id)
                return {**get_snapshot()(job), "session_id": get_store().conversation_id(job.id) or job.id}
            uploads.check(upload)  # before it counts against today's allowance

            async def take(path: Path) -> int:
                return uploads.take(upload, path)

            try:
                result = await import_video(upload.name, take, **options)
            except BaseException:
                if not uploads.data(upload).exists():  # it was read and is no video: nothing left to go on with
                    uploads.drop(upload, failed_import=True)
                raise
            uploads.finish(upload, result["job_id"])
            return result

    async def import_video(
        name: str, save: Callable[[Path], Awaitable[int]], *, task: str, sampling_spec: str, session_id: str | None, source_order: int,
    ) -> dict[str, Any]:
        """Start the import of an uploaded video, which `save` puts at the path it is given."""
        visitors = get_visitors()
        visitors.check_platform(local_platform)
        get_prune()()
        store = get_store()
        own_job = get_own_job()
        parent_id = None
        clean_session_id = session_id.strip() if isinstance(session_id, str) else ""
        if clean_session_id:
            if len(clean_session_id) > 80:
                raise HTTPException(422, "会话标识无效")
            own_job(clean_session_id)
            parent_id = store.conversation_id(clean_session_id) or clean_session_id
            if parent_id != clean_session_id:
                own_job(parent_id)
        get_member_service().charge("uploads")
        job_id = uuid.uuid4().hex[:12]
        root = get_data_dir() / job_id
        root.mkdir(parents=True, exist_ok=True)
        path = root / f"{source_prefix}{Path(name).suffix.lower()[:8] or '.mp4'}"
        try:
            size = await save(path)
            video = await get_resolve_file()(path, name)
            if parent_id:
                own_job(parent_id)
            log.event("upload", job_id=job_id, size=size, duration=video.duration)
        except BaseException:
            shutil.rmtree(root, ignore_errors=True)
            raise
        resolver = next(r for r in get_registry().resolvers if r.platform == local_platform)
        try:
            spec = json.loads(sampling_spec) if sampling_spec else None
        except ValueError:
            spec = None
        plan = sampling.plan(spec, video.duration or 0)
        job = get_frame_job_cls()(job_id, video, resolver, root, count=plan.frames)
        owner = visitors.owner()
        prepare_video(job, plan, owner)
        get_jobs()[job_id] = job
        store.create(job, f"上传：{name}", task, owner, parent_id=parent_id, source_order=source_order)
        seed_context(job)  # the uploaded file's title, before its transcription starts

        chapter_service = get_chapter_service()
        keep_uploads = keep_uploads_fn()

        async def process() -> None:
            try:
                async with concurrency.account_import_slot(owner, job):
                    # Cancellation while queued must not strand unstarted child coroutines.
                    work = [get_start_sampling()(job, plan), get_transcribe()(job), get_find_cuts()(job)]
                    if plan.ocr_fps:
                        work.append(get_read_screen()(job))
                    producers = asyncio.gather(*work)
                    chapter_service.start(job)
                    await producers
            finally:
                if not keep_uploads:
                    path.unlink(missing_ok=True)
                elif archive.root() is not None:
                    try:
                        await asyncio.to_thread(archive.keep, path, job_id)
                    except OSError as exc:
                        log.event("archive", ok=False, job_id=job_id, error=str(exc)[:120])

        get_spawn()(process())
        get_warm_decider()()
        return {**get_snapshot()(job), "session_id": parent_id or job_id}

    @router.get("/api/link-jobs/{job_id}")
    async def job_snapshot(job_id: str):
        return get_snapshot()(get_job()(job_id))

    @router.get("/api/link-jobs/{job_id}/events")
    async def job_events(job_id: str, since: int = 0):
        """SSE stream of job events from `since`; ends once frames and transcript are both finished."""
        job = get_job()(job_id)
        is_busy = get_busy()

        async def stream():
            cursor = since
            while is_busy(job) or cursor < len(job.events):
                events = await job.wait_events(cursor)
                for event in events:
                    cursor = event["seq"] + 1
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                if not events:
                    yield ": keep-alive\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @router.get("/api/link-jobs/{job_id}/frames/{index}.jpg")
    async def job_frame(job_id: str, index: int, detail: bool = False):
        job = get_job()(job_id)
        path = job.frame_path(index)
        if not (0 <= index < len(job.slots)) or job.slots[index].status != "ok" or not path.is_file():
            raise HTTPException(404, "该帧尚未获取")
        if detail and not images.is_images(job.video):
            from modules.frames.grabber import DETAIL_WIDTH

            folder = job.root / "detail"
            folder.mkdir(exist_ok=True)
            binding_key = ""
            if job.video.platform == "bilibili":
                from hashlib import sha256
                from modules.config.settings import settings

                binding_key = "-" + sha256(settings().get("BILIBILI_COOKIE", "").strip().encode()).hexdigest()[:16]
            target = folder / f"{index}-{round(job.slots[index].time * 1000)}{binding_key}.jpg"
            AgentTools = get_agent_tools_cls()
            async with job.detail_lock:
                cached = await asyncio.to_thread(cv_io.imread, str(target)) if target.is_file() else None
                fresh = cached is not None and (cached.shape[1] >= 1920 or time.time() - target.stat().st_mtime < 60)
                if not fresh:
                    available = await AgentTools(job).sharp(job.slots[index].time, target, DETAIL_WIDTH)
                    if not available and cached is None:
                        raise HTTPException(503, "暂时无法读取高清帧，仍可查看预览图")
                    if available:
                        cached = await asyncio.to_thread(cv_io.imread, str(target))
                if cached is None:
                    raise HTTPException(503, "高清帧无法读取，仍可查看预览图")
                height, width = cached.shape[:2]
            return FileResponse(
                target,
                media_type="image/jpeg",
                headers={"Cache-Control": "private, no-store", "X-Frame-Width": str(width), "X-Frame-Height": str(height)},
            )
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})

    async def _retry_media(job, *, transcript_only=False) -> dict:
        store = get_store()
        spawn = get_spawn()
        is_busy = get_busy()
        if images.is_images(job.video):
            if transcript_only:
                raise HTTPException(409, "图集没有可重试的语音")
            if is_busy(job):
                raise HTTPException(409, "仍在读取图片，请稍后再试")
            since = len(job.events)
            indexes = await job.retry_missing()

            async def again():
                if indexes:
                    await images.fetch(job, indexes)
                await images.read_text(job)
                store.save_slots(job)
                store.save_screentext(job)

            job.screentext.status = "running"
            spawn(again())
            return {"retrying": len(indexes), "transcript": False, "screentext": True, "since": since}
        redo_frames = not transcript_only and not (job.running or job.filling) and any(
            slot.status == "missing" and slot.reason != "trial" for slot in job.slots
        )
        redo_transcript = job.transcript.status in {"failed", "unavailable"}
        redo_screen = not transcript_only and job.screentext.status == "failed" and sampling.saved(job.video).get("ocr_fps") != 0
        if transcript_only and not redo_transcript:
            raise HTTPException(409, "语音转写仍在进行" if job.transcript.running else "没有待重试的语音转写")
        if not (redo_frames or redo_transcript or redo_screen):
            if is_busy(job):
                raise HTTPException(409, "仍在抓取中，请稍后再试")
            return {"retrying": 0, "transcript": False, "screentext": False, "since": len(job.events)}
        if job.video.platform == local_platform:
            kept = next((path for path in job.root.glob(f"{source_prefix}.*") if path.is_file()), None)
            if kept is None:
                raise HTTPException(409, "本地上传的视频已删除，请重新上传后再试")
            job.video.streams = [Stream(str(kept), {}, "local-file")]
            job.video.audio_streams = [Stream(str(kept), {}, "local-file")]
            job.restored = False
        if job.restored:
            saved_sampling = dict(sampling.saved(job.video))
            resolver, job.video = await get_registry().resolve(job.video.canonical_url, job.video.part)
            if resolver is not None:
                job.resolver = resolver
            if saved_sampling:
                job.video.extra["sampling"] = saved_sampling
            job.restored = False
        since = len(job.events)
        indexes = await job.retry_missing() if redo_frames else []
        if redo_transcript:
            job.transcript.status, job.transcript.message = "running", "正在重试语音转写"
            job.transcript.diagnostics = None
            job.transcript.coverage = None
            job.emit({"type": "transcript", **job.transcript.summary()})
        if redo_screen:
            job.screentext.status, job.screentext.message = "running", "正在重试画面文字识别"
            job.emit({"type": "screentext", **job.screentext.summary()})
        if indexes:
            job.running = True
            spawn(get_sample()(job, indexes))
        if redo_transcript or redo_screen:
            get_chapter_service().invalidate(job)
        if redo_transcript:
            spawn(get_transcribe()(job))
        if redo_screen:
            spawn(get_read_screen()(job))
        return {"retrying": len(indexes), "transcript": redo_transcript, "screentext": redo_screen, "since": since}

    @router.post("/api/link-jobs/{job_id}/retry")
    async def retry_missing(job_id: str, transcript_only: bool = False):
        """Retry missing frames, unfinished transcription and failed on-screen text."""
        job = get_own_job()(job_id)
        media_retrying = get_media_retrying()
        if job_id in media_retrying:
            raise HTTPException(409, "正在准备重试，请稍候")
        media_retrying.add(job_id)
        try:
            return await _retry_media(job, transcript_only=transcript_only)
        finally:
            media_retrying.discard(job_id)

    @router.get("/api/link-jobs/{job_id}/replay/{key}/{name}")
    async def replay_frame(job_id: str, key: str, name: str):
        """A frame of a slow-motion replay (modules/frames/replay.py), for the chat's frame strip."""
        get_job()(job_id)
        data_dir = get_data_dir()
        if not REPLAY_KEY.match(key) or not re.fullmatch(r"\d{2}\.jpg", name):
            raise HTTPException(404, "没有这张画面")
        path = data_dir / job_id / "replay" / key / name
        if not path.is_file() or data_dir.resolve() not in path.resolve().parents:
            raise HTTPException(404, "没有这张画面")
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})

    @router.post("/api/link-jobs/{job_id}/attachments")
    async def upload_attachment(job_id: str, file: UploadFile = File(...)):
        import cv2
        import numpy as np

        job = get_job()(job_id)
        data = await file.read(ATTACH_BYTES + 1)
        if len(data) > ATTACH_BYTES:
            raise HTTPException(413, "图片不能超过 8 MB")
        image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise HTTPException(415, "只能附加图片（PNG、JPG、WebP）")
        h, w = image.shape[:2]
        if max(h, w) > ATTACH_EDGE:
            scale = ATTACH_EDGE / max(h, w)
            image = cv2.resize(image, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA)
        folder = get_data_dir() / job.id / "attachments"
        folder.mkdir(parents=True, exist_ok=True)
        attachment_id = uuid.uuid4().hex[:12]
        cv_io.imwrite(str(folder / f"{attachment_id}.jpg"), image, [cv2.IMWRITE_JPEG_QUALITY, 85])
        return {
            "id": attachment_id,
            "url": f"/api/link-jobs/{job.id}/attachments/{attachment_id}.jpg",
            "width": image.shape[1],
            "height": image.shape[0],
        }

    @router.get("/api/link-jobs/{job_id}/attachments/{name}")
    async def attachment(job_id: str, name: str):
        get_job()(job_id)
        if not re.fullmatch(r"[0-9a-f]{12}\.jpg", name):
            raise HTTPException(404, "没有这张图片")
        path = get_data_dir() / job_id / "attachments" / name
        if not path.is_file():
            raise HTTPException(404, "没有这张图片")
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})

    router.retry_missing = retry_missing
    router.upload_video = upload_video
    router.process_images = process_images
    router._retry_media = _retry_media
    return router
