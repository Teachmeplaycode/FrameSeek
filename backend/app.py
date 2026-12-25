"""GongJ!ng? backend. Run: `uv run uvicorn app:app --port 8000` (the Vite dev server proxies /api)."""
from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import re
import shutil
import time
import uuid
from collections.abc import Awaitable
from contextlib import aclosing, asynccontextmanager
from hashlib import sha256
from pathlib import Path
from typing import Annotated
from urllib.parse import quote
from uuid import UUID

import httpx
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, model_validator

from modules import accounts, blender
from modules.store import archive, backup
from modules.runtime import concurrency, environment, readiness, log
from modules.media import clip, playback
from modules.accounts import members, spend, visitors
from modules.library.router import create_router as create_library_router
from modules.storage.router import create_router as create_storage_router
from modules.learning.note_agent import create_router as create_note_agent_router
from modules.blender import recipe, recipe_revise, recipe_script
from modules.tutorials import compare, compare_check, steps, steps_pipeline, steps_review, stuck
from modules.blender import check as blender_check
from modules.chapters.router import ChapterService
from modules.learning.router import create_router as create_learning_router
from modules.study.chat_quiz import quiz_path, run_chat_quiz
from modules.study.model_settings import model_options, resolve_model
from modules.study.recall_mount import recall_app
from modules.study.public import PublicStudy
from modules.study.router import create_router as create_study_router
from modules.composer.suggest import SuggestService
from modules.composer.complete import CompleteService
from modules.notes.router import NotesService
from modules.agent import browser, locate, run_agent, web as agent_web
from modules.agent.commands import ARCHIVED_HINT, CommandKey, archived_request, compose_question
from modules.agent.request_scope import request_scope
from modules.agent.screenshot_review import Review, review_screenshot
from modules.agent.investigation import Investigation, investigate, previous_target
from modules.agent.tools import web_enabled
from modules.agent.evidence import with_evidence
from modules.agent.overview_updates import OverviewService, automatic as automatic_overview
from modules.transcript.entity_router import EntityService
from modules.agent.recovery import ActiveAnswer, AgentRuns
from modules.agent.tools import AgentTools, TRACE_NAMES
from modules.export.api import create_router as create_export_router
from modules.frames import FrameJob, cuts
from modules.frames import images, sampling
from modules.frames.job import MAX_FRAMES, shot_fill
from modules.decide import Decider
from modules.decide import enabled as decision_enabled
from modules.llm import ChatClient, LLMError, OllamaClient, Usage, exact
from modules.store import SessionStore
from modules.config.settings import overlay as settings_overlay, vault as settings_vault, settings as all_settings, SETTINGS_GROUPS, video_agent_mode, write_local
from modules.media import cv_compat as cv_io
from modules.media.uploads import Uploads
from modules.config import local_config
from modules.config.local_config import SettingsUpdate
from modules.llm.vision import VisionRouter, answer_client
from modules.llm.routing import TASK_SETTING, client_for_task, effective_target, routing_summary
from modules.llm import probe as llm_probe
from modules.screentext import ScreenText, run_screentext
from modules.screentext.hybrid import ClientOCRService
from modules.factcheck.api import create_router as create_factcheck_router
from modules.routes.account_routes import CookieBody, create_router as create_account_router
from modules.routes.import_routes import ATTACH_ID, ATTACH_MAX, LinkRequest, create_router as create_import_router
from modules.routes.upload_routes import create_router as create_upload_router
from modules.routes.settings_routes import create_router as create_settings_router
from modules.routes.session_routes import create_router as create_session_router
from modules.transcript import Transcript, run_transcript
from modules.antifraud.router import create_router as antifraud_router
from modules.video_source import ResolveError, ResolvedVideo, Stream, default_registry
from modules.video_source.base import Resolver
from modules.video_source.registry import extract_url
from modules.video_source.local import PLATFORM as LOCAL, resolve_file

# GONGJING_DATA_DIR lets a second server (e.g. for testing) keep its own frames and sessions:
# on startup a server deletes frame folders that its own database does not know.
DATA_ROOT = Path(os.environ.get("GONGJING_DATA_DIR") or Path(__file__).parent / "data")
DATA_DIR = DATA_ROOT / "jobs"
DB_PATH = DATA_ROOT / "sessions.sqlite3"
JOB_TTL = 6 * 3600  # seconds an idle job stays in memory; its session and frames stay on disk
MAX_UPLOAD = 4 << 30  # bytes
SOURCE = "source"  # an uploaded file is kept as <job dir>/source.<ext>
# Uploads are kept after processing, so a cited moment can be played in the original and replay and
# close looks can read it again (modules/media/playback). KEEP_UPLOADS=off deletes them once read (e.g. a
# shared server); the user can also delete one session's original from the page.
KEEP_UPLOADS = os.environ.get("KEEP_UPLOADS", "on").lower() not in ("0", "off", "false", "no")

registry = default_registry()
store = SessionStore(DB_PATH)
jobs: dict[str, FrameJob] = {}  # active jobs; saved sessions are restored on demand
media_retrying: set[str] = set()  # claims held while a retry may be refreshing addresses
uploads = Uploads(lambda: DATA_ROOT / "uploads", MAX_UPLOAD)  # large files on their way in, part by part
tasks: set[asyncio.Task] = set()
_import_workers: set[asyncio.Task] = set()
BACKGROUND_STOP_SECONDS = 5  # Leave time for the remaining services within the process shutdown window.
llm: ChatClient | OllamaClient | None = None
llm_clients: dict[str, object] = {}
decider: Decider | None = None
# Clients replaced by a settings change. We do not close the one in use: a stream still holding it
# finishes its answer; the new request gets a fresh client. These are closed on shutdown.
_stale_llm: list = []


def _track_import_worker() -> None:
    """A local upload's gather() can return while another producer is still saving to SQLite."""
    task = asyncio.current_task()
    if task is not None and task not in tasks and task not in _import_workers:
        _import_workers.add(task)
        task.add_done_callback(_import_workers.discard)


async def _cancel_background_tasks() -> set[asyncio.Task]:
    """Let cancelled imports persist their last results while their dependencies are still open."""
    loop, current = asyncio.get_running_loop(), asyncio.current_task()
    workers = set()
    # Cancel parents first so gather() can propagate cancellation to its own children.
    for task in (*tasks, *_import_workers):
        if task.done():
            tasks.discard(task)  # may belong to a previous lifespan's already closed event loop
            _import_workers.discard(task)
        elif task is not current and task.get_loop() is loop:
            workers.add(task)
            if not task.cancelling():
                task.cancel()
    if workers:
        # wait() won't cancel a native inference worker a second time during its cleanup.
        _, pending = await asyncio.wait(workers, timeout=BACKGROUND_STOP_SECONDS)
        if pending:
            log.event("shutdown.pending", count=len(pending))
    return workers


def _close_store_after_cleanup(db: SessionStore, workers: set[asyncio.Task]) -> None:
    """A slow finalizer still needs SQLite, even if it outlives the bounded shutdown wait."""
    def finished(task):
        tasks.discard(task)
        workers.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            log.event("error", where="shutdown", type=type(error).__name__)
        if not workers:
            db.close()

    if not workers:
        db.close()
    for task in tuple(workers):
        if task.done():
            finished(task)
        else:
            task.add_done_callback(finished)


@asynccontextmanager
async def lifespan(_: FastAPI):
    log.setup(DATA_ROOT / "logs")
    prune(force=True)
    if archive.root() is not None:  # databases and secrets into the bucket, daily (modules/store/backup.py)
        tasks.add(asyncio.create_task(backup.daily(DATA_ROOT)))
    yield
    await public_study.shutdown()
    await agent_runs.shutdown()
    workers = await _cancel_background_tasks()
    await registry.aclose()
    if llm is not None:
        await llm.aclose()
    for client in llm_clients.values():
        try:
            await client.aclose()
        except Exception:
            pass
    for old in _stale_llm:
        try:
            await old.aclose()
        except Exception:
            pass
    if decider is not None:
        await decider.aclose()
    await accounts.shutdown()
    await browser.shutdown()
    _close_store_after_cleanup(store, workers)


app = FastAPI(title="GongJ!ng? backend", lifespan=lifespan)


RECIPE_PATHS = re.compile(r"^/api/(link-jobs/[^/]+/recipe(/|$)|blender/)")


@app.middleware("http")
async def recipe_switch(request: Request, call_next):
    """The optional canvas service gates saved graphs, scripts and Blender independently of chat."""
    if RECIPE_PATHS.match(request.url.path) and not recipe.enabled():
        return JSONResponse({"detail": "节点图服务已关闭。历史报告仍可在原对话中阅读。"}, status_code=404)
    return await call_next(request)


@app.middleware("http")
async def visitor(request: Request, call_next):
    """Public demo: who is asking, from a signed cookie; a browser without one gets a new id."""
    if not visitors.enabled():
        return await call_next(request)
    key = visitors.secret(DATA_ROOT)
    who = visitors.verify(request.cookies.get(visitors.COOKIE), key)
    fresh = who is None
    if fresh:
        who = visitors.new()
    token = visitors.current.set(who)
    layer, keep = member_service.platform_context(who)  # only this person's own platform logins
    tokens = settings_overlay.set(layer), settings_vault.set(keep)
    try:
        response = await call_next(request)
    finally:
        visitors.current.reset(token)
        settings_overlay.reset(tokens[0])
        settings_vault.reset(tokens[1])
    if request.url.path.endswith("/api/health") or "/api/study/recall/" in request.url.path:
        response.headers["Cache-Control"] = "private, no-store"
    signed_in = any(c.startswith(f"{visitors.COOKIE}=") for c in response.headers.getlist("set-cookie"))
    # Never attach a visitor id to a static response shared by browsers or a CDN.
    if fresh and not signed_in and not getattr(request.state, "public_asset", False):
        response.set_cookie(visitors.COOKIE, visitors.sign(who, key), max_age=visitors.MAX_AGE, path=visitors.cookie_path(),
                            httponly=True, samesite="lax", secure=request.url.scheme == "https")
    return response


class AgentRequest(BaseModel):
    @model_validator(mode="before")
    @classmethod
    def reject_archived_commands(cls, values):
        # Older clients may place a slash command in the question instead of command metadata.
        if isinstance(values, dict) and archived_request(values.get("question"), values.get("command")):
            raise ValueError(ARCHIVED_HINT)
        return values

    auto_overview: bool = False  # only the importer's automatic question opts in to local updates
    request_id: UUID | None = None  # opt in to detached, replayable answering
    video_id: str  # a link job id
    question: str  # only words the person entered; the selected task is separate
    command: CommandKey | None = None
    skip_match: bool = False  # explicit dismissal, unlike a legacy turn without command metadata
    review: Review | None = None
    investigation: Investigation | None = None
    inferred: bool = False
    question_count: int = Field(default=8, strict=True, ge=1, le=30)
    scope: dict = {"type": "all"}  # {"type": "all"} or {"type": "frames", "frames": [index, ...]}
    web: bool = True     # composer switch: may the model search the web for this question
    papers: bool = True  # composer switch: may it search papers
    swarm: bool | None = None  # composer switch: override AGENT_MODE to swarm (True) or two_stage (False)
    history: bool = True  # send earlier turns along; the eval runner turns it off so questions don't influence each other
    images: list[str] = []  # pictures the person attached (POST /api/link-jobs/{id}/attachments), by id
    session_id: str | None = Field(default=None, min_length=1, max_length=80)
    turn_id: str | None = Field(default=None, min_length=1, max_length=80)
    source_order: int = Field(default=0, ge=0, le=1_000_000)


@app.exception_handler(ResolveError)
async def on_resolve_error(request: Request, exc: ResolveError):
    log.event("request.failed", path=request.url.path, code=exc.code, message=exc.message)
    return JSONResponse(status_code=422, content=exc.as_dict())


@app.exception_handler(Exception)
async def on_unexpected(request: Request, exc: Exception):
    log.error(request.url.path, exc)
    return JSONResponse(status_code=500, content={"code": "internal", "message": "后端出错了，详情见日志"})


def prune(force: bool = False) -> None:
    """Unload idle jobs from memory; on startup also delete frame folders no session owns."""
    now = time.time()
    active_bg = steps_building | reviewing | stuck_building | set(getattr(chapter_service, "running", ())) | set(answering_sessions.values())
    for job_id in [j for j, job in jobs.items() if now - job.created > JOB_TTL and j not in media_retrying and j not in active_bg and not busy(job)]:
        jobs.pop(job_id)
    uploads.prune()
    if force and DATA_DIR.exists():
        saved = store.ids()
        for path in DATA_DIR.iterdir():
            if path.name not in saved:
                archive.remove_job(path, f"{SOURCE}.*")
                archive.remove_job(path, "clips/*")
                shutil.rmtree(path, ignore_errors=True)
            else:
                for source in path.glob(f"{SOURCE}.*"):  # an upload whose processing a restart cut off
                    if not KEEP_UPLOADS:
                        source.unlink(missing_ok=True)


def spawn(coro) -> None:
    task = asyncio.create_task(coro)
    tasks.add(task)
    task.add_done_callback(tasks.discard)


async def sample(job: FrameJob, indexes: list[int] | None = None) -> None:
    """Run sampling and save the frame states to the session, also when cut off."""
    _track_import_worker()
    timer = log.Timer()
    try:
        async with concurrency.account_import_slot(getattr(job, "import_owner", ""), job):
            await job.run(indexes)
    except Exception as exc:
        log.error("link.frames", exc, job_id=job.id)
        raise
    finally:
        store.save_slots(job)
        c = job.coverage()
        log.event("link.frames", job_id=job.id, ok=c["ok"], missing=c["missing"], total=c["total"], ms=timer.ms,
                  retry=indexes is not None)


CUTS_WAIT = 600.0  # seconds the shot fill waits for shot changes after the uniform pass


async def sample_with_shots(job: FrameJob, cap: int = MAX_FRAMES) -> None:
    """The uniform pass first (chat can start after it), then a keyframe for every shot it missed,
    once the shot changes are known (modules/frames/cuts.py), up to `cap` frames in all."""
    job.filling = True
    try:
        await sample(job)
        if job.id in cutting:
            event = cutting_events.setdefault(job.id, asyncio.Event())
            try:
                await asyncio.wait_for(event.wait(), timeout=CUTS_WAIT)
            except asyncio.TimeoutError:
                pass
            finally:
                if job.id not in cutting and cutting_events.get(job.id) is event:
                    cutting_events.pop(job.id, None)
        record = cuts.load(job.root) or {}
        if record.get("status") != "done":
            return
        times = shot_fill(record["cuts"], job.video.duration or 0, [s.time for s in job.slots], cap)
        log.event("link.shots", job_id=job.id, cuts=len(record["cuts"]), added=len(times))
        if times:
            await sample(job, job.add_slots(times))
    finally:
        job.filling = False
        job.emit({"type": "status", "message": ""})  # wakes the event stream so it can close


def learn_steps(job: FrameJob, record: dict) -> None:
    """Feed finished step cards' control names back into the glossary (#168)."""
    ctx = getattr(job, "context_terms", None)
    if ctx is None or not (record or {}).get("steps"):
        return
    if ctx.apply_event("steps_done", record["steps"]):
        store.save_context_terms(job)


async def transcribe(job: FrameJob) -> None:
    _track_import_worker()
    timer = log.Timer()
    entity_service.prepare(job)
    try:
        async with concurrency.account_import_slot(getattr(job, "import_owner", ""), job):
            await run_transcript(job, checkpoint=store.save_transcript)
    except Exception as exc:
        # Tracebacks and provider text can include signed URLs, credentials or local file paths.
        log.event("error", where="transcript", type=type(exc).__name__, job_id=job.id)
        raise
    finally:
        store.save_transcript(job)
        store.save_context_terms(job)  # transcript_done recorded terms and post-corrections (#168)
        t = job.transcript
        log.event("transcript", job_id=job.id, status=t.status if t else None, segments=len(t.segments) if t else 0,
                  diagnostics=t.diagnostics.summary() if t and t.diagnostics else None, ms=timer.ms,
                  **(t.stages if t else {}))  # read / asr and the recognizer's own stages (modules/transcript/timing.py)
    await entity_service.automatic(job)


# Reading on-screen text is the import's CPU-heavy part: OCR_SLOTS videos at a time (one on the web
# demo's 4-core server); the rest wait their turn, told where they stand. Frames, speech and
# questions don't wait for it.
OCR_SLOTS = max(1, int(os.environ.get("OCR_SLOTS", "1")))
ocr_queue: list[str] = []  # job ids waiting for a slot, oldest first
ocr_slots: asyncio.Semaphore | None = None


def announce_queue() -> None:
    for ahead, job_id in enumerate(ocr_queue, start=OCR_SLOTS):
        job = jobs.get(job_id)
        if job is not None:
            job.screentext.message = f"排队等待识别画面文字（前面还有 {ahead} 个视频）"
            job.emit({"type": "screentext", **job.screentext.summary(), "queued": ahead})


@asynccontextmanager
async def ocr_recognition_slot(job: FrameJob):
    """Only CPU recognition occupies a slot for hybrid/local imports."""
    global ocr_slots
    if ocr_slots is None:
        ocr_slots = asyncio.Semaphore(OCR_SLOTS)
    if ocr_slots.locked() and job.id not in ocr_queue:
        ocr_queue.append(job.id)
        announce_queue()
    try:
        async with ocr_slots:
            if job.id in ocr_queue:
                ocr_queue.remove(job.id)
                announce_queue()
            yield
    finally:
        if job.id in ocr_queue:
            ocr_queue.remove(job.id)
            announce_queue()


async def read_screen(job: FrameJob) -> None:
    _track_import_worker()
    timer = log.Timer()
    try:
        mode = sampling.saved(job.video).get("ocr_mode", "server")
        if mode in {"hybrid", "local"}:
            async with concurrency.account_import_slot(getattr(job, "import_owner", ""), job):
                await run_screentext(job, server_gate=lambda: ocr_recognition_slot(job))
        else:
            # Legacy imports retain their established queue and retry behavior;
            # ocr_recognition_slot already serializes server OCR (OCR_SLOTS=1).
            async with ocr_recognition_slot(job):
                await run_screentext(job)
    except Exception as exc:
        log.error("screentext", exc, job_id=job.id)
        raise
    finally:
        store.save_screentext(job)
        ctx = getattr(job, "context_terms", None)
        if ctx is not None and job.screentext is not None:
            ctx.apply_event("screentext", job.screentext.segments)  # high-confidence screen text feeds the glossary (#168)
            store.save_context_terms(job)
        t = job.screentext
        log.event("screentext", job_id=job.id, status=t.status, segments=len(t.segments), skipped=t.skipped,
                  message=(t.message if t.status != "done" else ""), ms=timer.ms,
                  processing=t.processing)
    await entity_service.automatic(job)


cutting: set[str] = set()  # job ids whose shot changes are being detected
cutting_events: dict[str, asyncio.Event] = {}


async def find_cuts(job: FrameJob) -> None:
    """Detect the shot changes for the timeline's marks (modules/frames/cuts.py), cached in the job folder."""
    if sampling.saved(job.video).get("shots") is False:
        cuts.save(job.root, "unavailable", message="当前解析方案不扫描全片镜头，提问时仍可按需补看")
        return
    timer = log.Timer()
    cutting.add(job.id)
    cutting_events.setdefault(job.id, asyncio.Event())

    async def refresh():
        await job.refresh_streams()
        return job.video.streams

    try:
        async with concurrency.account_import_slot(getattr(job, "import_owner", ""), job):
            if not job.video.streams and job.video.platform != LOCAL:  # restored after a restart: no addresses yet
                previous_video = job.video
                _, refreshed_video = await registry.resolve(job.video.canonical_url, job.video.part)
                job.video = sampling.preserve(previous_video, refreshed_video)
                job.restored = False
            record = await cuts.run(job.root, job.video.streams, job.video.duration or 0, refresh=refresh)
    except Exception as exc:
        log.error("cuts", exc, job_id=job.id)
        record = cuts.save(job.root, "failed", message="镜头切换检测失败")
    finally:
        cutting.discard(job.id)
        if event := cutting_events.pop(job.id, None):
            event.set()
    log.event("cuts", job_id=job.id, status=record["status"], count=len(record["cuts"]), ms=timer.ms)


def start_sampling(job: FrameJob, plan: sampling.Plan) -> Awaitable[None]:
    return sample_with_shots(job, plan.cap) if plan.shots else sample(job)


def busy(job: FrameJob) -> bool:
    """Frames, transcript, on-screen text, shot scan or account import queue still in progress."""
    return (getattr(job, "queued", False) or getattr(job, "reviewing_entities", False) or job.running or job.filling
            or job.transcript.running or job.screentext.running or getattr(job, "id", None) in cutting)


def snapshot(job: FrameJob) -> dict:
    return {**job.snapshot(), "transcript": job.transcript.summary(), "screentext": job.screentext.summary()}


def conversation_source(job: FrameJob) -> dict:
    return {"id": job.id, "title": job.video.title, "duration": job.video.duration,
            "kind": "images" if images.is_images(job.video) else "video"}


def samples() -> list[str]:
    """Sessions anyone may open on the public site (SAMPLE_SESSIONS: ids, comma-separated): finished
    tutorials, so a first visit (a judge) can ask straight away instead of waiting for an import."""
    return [s.strip() for s in os.environ.get("SAMPLE_SESSIONS", "").split(",") if s.strip()]


def mine(job_id: str) -> bool:
    """Whether the asker owns the session (always, off the public site). A sample opened by anyone
    else is read-only: their questions are answered but not written into it."""
    return not visitors.enabled() or visitors.may_see(store.owner(job_id))


def find_job(job_id: str) -> FrameJob | None:
    """The job, if it exists and (in the public demo) belongs to whoever is asking — or is a sample."""
    if visitors.enabled() and not (visitors.may_see(store.owner(job_id)) or job_id in samples()):
        return None
    job = jobs.get(job_id)
    if job is None:
        record = store.get(job_id)
        if record is None:
            return None
        video_meta = json.loads(record["video"])
        platform = video_meta["platform"]
        recorded = (video_meta.get("extra") or {}).get("resolver")
        resolver = next((r for r in registry.resolvers if recorded and r.platform == recorded), None)
        if resolver is None:
            resolver = next((r for r in registry.resolvers if r.serves(platform)), None)
        job = store.restore(job_id, resolver, DATA_DIR / job_id)
        kept = next((DATA_DIR / job_id).glob(f"{SOURCE}.*"), None)
        if job.video.platform == LOCAL and kept is not None:  # a kept upload can be read and played again
            job.video.streams = [Stream(str(kept), {}, "local-file")]
            job.video.audio_streams = [Stream(str(kept), {}, "local-file")]
        jobs[job_id] = job
    return job


def get_job(job_id: str) -> FrameJob:
    job = find_job(job_id)
    if job is None:
        raise HTTPException(404, "任务不存在或已删除")
    return job


def own_job(job_id: str) -> FrameJob:
    """The job, to change it: a sample can be read and asked about, not changed, by anyone but its owner."""
    job = get_job(job_id)
    if not mine(job_id):
        raise HTTPException(403, "示例视频只能查看和提问，不能修改")
    return job


def vision_enabled() -> bool:
    return effective_target(all_settings(), "vision") != "off"


def get_llm() -> ChatClient | OllamaClient | VisionRouter:
    """Created on first use so a missing key only affects questions, not link parsing."""
    global llm
    if llm is None:
        llm = answer_client(all_settings())
    return llm


def get_task_llm(task: str = "chat"):
    """Resolve a task-specific LLM client while keeping zero-arg `get_llm` mocks working."""
    env = all_settings()
    text_route = env.get(TASK_SETTING.get(task, "ROUTE_CHAT"), "auto").strip().lower()
    vision_route = env.get("ROUTE_VISION", "auto").strip().lower()
    if text_route == "auto" and vision_route == "auto":
        return get_llm()
    cached = llm_clients.get(task)
    if cached is None:
        cached = client_for_task(env, task)
        llm_clients[task] = cached
    return cached


def reset_llm() -> None:
    """Drop the cached client so the next call builds one from the current settings.

    The client in use by an in-flight answer is not closed: it is moved to `_stale_llm` and closed
    on shutdown. A settings change must not cut off a stream that is still answering.
    """
    global llm
    if llm is not None:
        _stale_llm.append(llm)
    llm = None
    for cached in llm_clients.values():
        _stale_llm.append(cached)
    llm_clients.clear()


def get_decider() -> Decider | None:
    """The local decision model (DECISION=off disables it); every decision is logged for calibration."""
    global decider
    if not decision_enabled():
        return None
    if decider is None:
        decider = Decider(log=store.log_decision)
    return decider


def warm_decider() -> None:
    """A question usually follows a new job: have the decision model loaded by then."""
    d = get_decider()
    if d is not None:
        spawn(d.warm())


def sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


VERSION = os.environ.get("APP_VERSION", "dev")  # the commit the image was built from (deploy/linyi/Dockerfile)
INSIDE = {"127.0.0.1", "::1"}  # the container itself
answering: set[str] = set()  # answers still running (run ids), for /api/internal/busy
agent_runs = AgentRuns()
object_searches: set[str] = set()
answering_sessions: dict[str, str] = {}  # run id → saved conversation while its answer is live
answering_turns: set[tuple[str, str, str]] = set()  # one producer per owner, source and turn across transport IDs


def from_inside(request: Request) -> bool:
    """Asked from the container itself (its HEALTHCHECK, `docker exec` in receive.sh), not through the gateway."""
    return bool(request.client) and request.client.host in INSIDE


@app.get("/api/health")
async def health(request: Request, deep: int = 0):
    """Up, which commit, which model. With deep=1, asked from inside the container: whether data, the
    database, the archive and ffmpeg actually work (modules/runtime/readiness.py); 503 when one doesn't."""
    if deep and from_inside(request):
        result = await asyncio.to_thread(readiness.check, DATA_ROOT, DB_PATH,
                                         Path(os.environ["ARCHIVE_DIR"]) if os.environ.get("ARCHIVE_DIR") else None)
        return JSONResponse({**result, "version": VERSION}, status_code=200 if result["ok"] else 503)
    try:
        model = get_llm().config.model
    except (LLMError, ValueError):
        model = None
    platforms = [r.platform for r in registry.resolvers]
    if visitors.enabled():
        platforms = [p for p in platforms if p in visitors.platforms()]
    payload = {"ok": True, "version": VERSION, "platforms": platforms, "ffmpeg": bool(shutil.which("ffmpeg")),
               "model": model, "vision": vision_enabled(), "recipe_enabled": recipe.enabled(),
               "public": visitors.enabled(), **(member_service.status() if visitors.enabled() else {})}
    if visitors.enabled():
        payload["study_scope"] = public_study.scope()
        payload["library_enabled"] = bool(payload["user"] and payload["user"]["plan"] != "guest")
        payload["study_bank_sync"] = payload["library_enabled"]
    else:
        env = all_settings()
        payload["routing"] = routing_summary(env)
        payload["agent_mode"] = video_agent_mode(env)
        payload["local_library_enabled"] = True
    return payload


@app.get("/api/internal/busy")
async def work_in_flight(request: Request):
    """What a restart would cut off right now: imports still being read, answers being streamed, step cards
    and other background builds. Only from inside the container; deploy/linyi/receive.sh waits on it."""
    if not from_inside(request):
        raise HTTPException(404, "Not Found")
    imports = sum(1 for job in jobs.values() if job.running or any(
        getattr(getattr(job, part, None), "status", "") == "running" for part in ("transcript", "screentext")))
    background = len(steps_building | reviewing | stuck_building) + len(getattr(chapter_service, "running", ()))
    background += public_study.active + len(object_searches)
    return {"busy": bool(imports or answering or background), "imports": imports, "answers": len(answering),
            "background": background}


spend.use(lambda: DATA_ROOT / "spend.sqlite3")  # the public site's daily spend (modules/accounts/spend.py)
member_service = members.Members(lambda: DATA_ROOT / "members.sqlite3", lambda: visitors.secret(DATA_ROOT),
                                 lambda old, new: store.reassign(old, new))
app.include_router(member_service.router)
app.include_router(environment.create_router(), dependencies=[Depends(local_config.local_only)])
app.include_router(create_learning_router(
    lambda job_id: own_job(job_id), get_store=lambda: store, get_data_dir=lambda: DATA_DIR,
))
app.include_router(create_study_router(
    get_job=own_job, conversation_id=lambda job_id: store.conversation_id(job_id),
    children=lambda root_id: store.children(root_id), messages=lambda root_id: store.conversation_messages(root_id),
    get_client=lambda: get_task_llm("quiz"), vision_enabled=vision_enabled,
    resolve_model=lambda source: resolve_model(DATA_ROOT, source),
), dependencies=[Depends(local_config.local_only)])


@app.get("/api/study/models", dependencies=[Depends(local_config.local_only)])
def study_models():
    if visitors.enabled():
        raise HTTPException(403, "学习工作区试用版仅在本机开放")
    return JSONResponse(model_options(DATA_ROOT, all_settings()), headers={"Cache-Control": "no-store"})


public_study = PublicStudy(member_service, lambda: visitors.secret(DATA_ROOT),
                           lambda: get_task_llm("quiz"), lambda: vision_enabled())
app.include_router(create_library_router(lambda: DATA_ROOT / "library" / "library.sqlite3",
                                         lambda: member_service, public_study.scope))
app.include_router(create_storage_router(
    lambda: DATA_ROOT / "sync", lambda: member_service, public_study.scope,
    get_job=lambda job_id: get_job(job_id), own_job=lambda job_id: own_job(job_id), searches=object_searches,
))
app.include_router(create_note_agent_router(lambda: get_task_llm("chat"), lambda: member_service, public_study.scope))
app.mount("/api/study/recall", recall_app(DATA_ROOT, public_app=public_study))
chapter_service = ChapterService(lambda job_id: get_job(job_id), spawn, lambda: get_task_llm("light"), cutting, lambda job: find_cuts(job))
app.include_router(chapter_service.router)
overview_service = OverviewService(lambda: store, lambda key: own_job(key), spawn,
                                   lambda job: jobs.get(job.id) is job)
app.include_router(overview_service.router)
entity_service = EntityService(lambda key: own_job(key), lambda: store, lambda: chapter_service)
app.include_router(entity_service.router)
suggest_service = SuggestService(lambda job_id: get_job(job_id), spawn, lambda: get_task_llm("light"))
app.include_router(suggest_service.router)
def last_question(job_id: str) -> str:
    return next((m["content"] for m in reversed(store.messages(job_id)) if m["role"] == "user"), "")


def suggested(job) -> list[str]:
    from modules.composer.suggest import load as load_suggestions

    return [q["question"] for q in (load_suggestions(job.root) or {}).get("questions") or []]


complete_service = CompleteService(lambda job_id: get_job(job_id), lambda: get_task_llm("light"), last_question, suggested)
app.include_router(complete_service.router)
notes_service = NotesService(lambda job_id: get_job(job_id), spawn, lambda: get_task_llm("notes"),
                             chapters_busy=lambda job_id: job_id in chapter_service.running,
                             get_messages=lambda job_id: store.source_messages(job_id),
                             own_job=lambda job_id: own_job(job_id))
app.include_router(notes_service.router)


@app.get("/api/link-jobs/{job_id}/extra/{name}")
async def extra_frame(job_id: str, name: str):
    """A frame read on demand by view_frames (补看), for the timeline and the zoom view."""
    get_job(job_id)  # 404 for a session that isn't the asker's (public demo)
    if not re.fullmatch(r"\d{8}(?:-(?:hd|md))?\.jpg", name):  # -hd: full width; -md: 1280px Swarm pause frame
        raise HTTPException(404, "没有这张画面")
    path = DATA_DIR / job_id / "extra" / name
    if not path.is_file() or DATA_DIR.resolve() not in path.resolve().parents:
        raise HTTPException(404, "没有这张画面")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})


@app.get("/api/link-jobs/{job_id}/crops/{name}")
async def crop_frame(job_id: str, name: str):
    """A cropped and zoomed region produced by crop_and_zoom, for the chat trace and evidence cards."""
    get_job(job_id)
    if not re.fullmatch(r"\d{8}-[0-9a-f]{10}\.jpg", name):
        raise HTTPException(404, "没有这张局部放大图")
    path = DATA_DIR / job_id / "crops" / name
    if not path.is_file() or DATA_DIR.resolve() not in path.resolve().parents:
        raise HTTPException(404, "没有这张局部放大图")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})


@app.get("/api/link-jobs/{job_id}/cuts")
async def job_cuts(job_id: str):
    """The video's shot changes, for marks on the timeline. Sessions from before cuts existed get them on first ask."""
    job = get_job(job_id)
    record = cuts.load(job.root)
    if record is not None:
        return record
    if job.id in cutting:
        return {"status": "running", "cuts": [], "message": ""}
    if not job.video.streams and job.video.platform == LOCAL:  # an upload whose file was deleted after processing
        return cuts.save(job.root, "unavailable", message="上传的视频处理完已删除，无法检测镜头切换")
    spawn(find_cuts(job))
    return {"status": "running", "cuts": [], "message": ""}


steps_building: set[str] = set()


@app.get("/api/link-jobs/{job_id}/steps")
async def job_steps(job_id: str):
    """The tutorial's step cards, once built (modules/tutorials/steps.py); {status: 'none'} before."""
    job = get_job(job_id)
    if job.id in steps_building:
        return {"status": "running", "steps": [], "message": ""}
    return steps.load(job.root) or {"status": "none", "steps": [], "message": ""}


@app.get("/api/link-jobs/{job_id}/steps/{n}.jpg")
async def step_shot(job_id: str, n: int):
    """A step's own picture, read wider than the keyframes when the cards were made (modules/tutorials/steps.py)."""
    path = steps.shot_path(get_job(job_id).root, n)
    if not path.is_file():
        raise HTTPException(404, "这一步没有单独的截图")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})


@app.post("/api/link-jobs/{job_id}/steps")
async def build_steps(job_id: str):
    """Build the step cards with one model call; counts as a question."""
    job = own_job(job_id)
    if job.id in steps_building:
        raise HTTPException(409, "步骤正在整理中")
    member_service.charge("questions")
    try:
        client = get_task_llm("notes")
    except LLMError as err:
        raise HTTPException(503, err.message) from err

    async def complete(messages):
        with exact():  # reading steps, comments or tutorials side by side is copying, not writing
            return "".join([d async for d in client.stream(messages, Usage(), max_tokens=4096)])

    steps_building.add(job.id)
    try:
        record = await steps.build(job, complete, sharp=AgentTools(job).sharp, visual=vision_enabled())
    except LLMError as err:
        raise HTTPException(502, f"整理步骤失败：{err.message}") from err
    finally:
        steps_building.discard(job.id)
    learn_steps(job, record)
    log.event("steps", job_id=job.id, status=record["status"], count=len(record["steps"]))
    return record


reviewing: set[str] = set()


@app.get("/api/link-jobs/{job_id}/steps/review")
async def job_steps_review(job_id: str):
    """The step cards' self-check (modules/tutorials/steps_review.py); 'stale' once the cards were made again."""
    job = get_job(job_id)
    if job.id in reviewing:
        return {"status": "running", "issues": [], "message": ""}
    cards = (steps.load(job.root) or {}).get("steps") or []
    return steps_review.current(job.root, cards) or {"status": "none", "issues": [], "message": ""}


@app.post("/api/link-jobs/{job_id}/steps/review")
async def build_steps_review(job_id: str):
    """Check the step cards for missing steps, order and missing values; one model call, counts as a question."""
    job = own_job(job_id)
    cards = steps.load(job.root) or {}
    if cards.get("status") != "done":
        raise HTTPException(409, "先整理操作步骤，才能检查有没有漏步")
    if cards.get("kind") == "content":
        raise HTTPException(409, "这不是操作教程，不检查漏步")
    if job.id in reviewing:
        raise HTTPException(409, "正在检查步骤")
    member_service.charge("questions")
    try:
        client = get_task_llm("notes")
    except LLMError as err:
        raise HTTPException(503, err.message) from err

    async def complete(messages):
        with exact():
            return "".join([d async for d in client.stream(messages, Usage(), max_tokens=2000)])

    reviewing.add(job.id)
    try:
        record = await steps_review.build(job, cards["steps"], complete, visual=vision_enabled())
    except LLMError as err:
        raise HTTPException(502, f"检查步骤失败：{err.message}") from err
    finally:
        reviewing.discard(job.id)
    log.event("steps.review", job_id=job.id, status=record["status"], issues=len(record["issues"]))
    return record


auto_runs: dict[str, steps_pipeline.Run] = {}
auto_tasks: dict[str, asyncio.Task] = {}


def auto_state(job: FrameJob) -> dict:
    run = auto_runs.get(job.id)
    cards = steps.load(job.root)
    review = steps_review.current(job.root, (cards or {}).get("steps") or [])
    return {"run": run.public() if run else {"stage": "idle", "label": ""},
            "steps": cards or {"status": "none", "steps": [], "message": ""},
            "review": review or {"status": "none", "issues": [], "message": ""}}


@app.get("/api/link-jobs/{job_id}/steps/auto")
async def job_steps_auto(job_id: str):
    """Where the automatic step cards are (modules/tutorials/steps_pipeline.py), with the cards and check so far."""
    return auto_state(get_job(job_id))


@app.post("/api/link-jobs/{job_id}/steps/auto")
async def start_steps_auto(job_id: str):
    """Queue the cards → boxes → check run; nothing new while one runs. Counts as one question when cards
    have to be made; remaking cards built on half the material, or only checking them, is free."""
    job = own_job(job_id)
    if (task := auto_tasks.get(job.id)) and not task.done():
        return auto_state(job)
    cards = steps.load(job.root)
    if steps_pipeline.complete_cards(cards, job) and (cards.get("kind") == "content" or (
            (steps_review.current(job.root, cards["steps"]) or {}).get("status") == "done")):
        auto_runs[job.id] = steps_pipeline.Run(stage="done", message=cards.get("message", ""))
        return auto_state(job)
    if not cards or cards.get("status") != "done":
        member_service.charge("questions")
    try:
        client = get_task_llm("notes")
    except LLMError as err:
        raise HTTPException(503, err.message) from err

    async def complete(messages, tokens=4096):
        with exact():
            return "".join([d async for d in client.stream(messages, Usage(), max_tokens=tokens)])

    async def build(j):
        steps_building.add(j.id)
        try:
            record = await steps.build(j, complete, sharp=AgentTools(j).sharp, visual=vision_enabled())
        finally:
            steps_building.discard(j.id)
        learn_steps(j, record)
        log.event("steps", job_id=j.id, status=record["status"], count=len(record["steps"]), auto=True)
        return record

    async def review(j, cards_):
        reviewing.add(j.id)
        try:
            record = await steps_review.build(j, cards_, lambda m: complete(m, 2000), visual=vision_enabled())
        finally:
            reviewing.discard(j.id)
        log.event("steps.review", job_id=j.id, status=record["status"], issues=len(record["issues"]), auto=True)
        return record

    run = auto_runs[job.id] = steps_pipeline.Run()
    task = asyncio.create_task(steps_pipeline.run(job, run, build, review))
    auto_tasks[job.id] = task
    tasks.add(task)
    task.add_done_callback(tasks.discard)
    return auto_state(job)


stuck_building: set[str] = set()


@app.get("/api/link-jobs/{job_id}/step-comments")
async def job_step_comments(job_id: str):
    """Comments and danmaku matched to the step cards (modules/tutorials/stuck.py); {status: 'none'} before."""
    job = get_job(job_id)
    if job.id in stuck_building:
        return {"status": "running", "groups": [], "message": ""}
    return stuck.load(job.root) or {"status": "none", "groups": [], "message": ""}


@app.post("/api/link-jobs/{job_id}/step-comments")
async def build_step_comments(job_id: str):
    """Read the comments (and Bilibili's danmaku) against the steps; one model call, counts as a question."""
    job = own_job(job_id)
    cards = steps.load(job.root) or {}
    if cards.get("status") != "done":
        raise HTTPException(409, "先整理操作步骤，才能把评论对到步骤上")
    if job.id in stuck_building:
        raise HTTPException(409, "评论区正在整理中")
    tools = AgentTools(job)
    audience = tools.audience()
    if "comments" not in audience and "danmaku" not in audience:
        return stuck.save(job.root, {"status": "unavailable", "groups": [], "message": "这个平台读不到评论和弹幕"})
    member_service.charge("questions")
    try:
        client = get_task_llm("chat")
    except LLMError as err:
        raise HTTPException(503, err.message) from err

    async def complete(messages):
        with exact():  # reading steps, comments or tutorials side by side is copying, not writing
            return "".join([d async for d in client.stream(messages, Usage(), max_tokens=3000)])

    stuck_building.add(job.id)
    try:
        pages, danmaku, notes = [], [], []
        if "comments" in audience:
            try:
                pages = await tools._comment_pages("hot", stuck.COMMENT_PAGES)
            except Exception as exc:  # a platform refusing still leaves the danmaku
                notes.append("评论没读到")
                log.error("stuck.comments", exc, job_id=job.id)
        if "danmaku" in audience:
            try:
                danmaku = job.audience.get("danmaku") or await job.resolver.danmaku(job.video)
                job.audience["danmaku"] = danmaku
            except Exception as exc:
                notes.append("弹幕没读到")
                log.error("stuck.danmaku", exc, job_id=job.id)
        record = await stuck.build(job, cards["steps"], pages, danmaku, complete)
    except LLMError as err:
        raise HTTPException(502, f"整理评论区失败：{err.message}") from err
    finally:
        stuck_building.discard(job.id)
    if notes:
        record = stuck.save(job.root, {**record, "message": f"{record['message']}（{'、'.join(notes)}）"})
    log.event("stuck", job_id=job.id, status=record["status"], groups=len(record["groups"]))
    return record


class CompareRequest(BaseModel):
    ids: list[str]


class CompareCheckRequest(BaseModel):
    urls: list[str]


@app.post("/api/compare/check")
async def check_compare(body: CompareCheckRequest):
    """Before importing tutorials to compare: each link's title, and whether they teach the same task
    (modules/tutorials/compare_check.py). Imports nothing and counts nothing; a link that won't resolve says why."""
    urls = list(dict.fromkeys(u.strip() for u in body.urls if u.strip()))[:compare.MAX_VIDEOS]
    if visitors.enabled():
        member_service.require("imports")

    async def one(url: str) -> dict:
        try:
            if visitors.enabled():
                visitors.check_platform(registry.find(extract_url(url)).platform)
            _, video = await registry.resolve(url, None)
            v = video.public()
            return {"url": url, "ok": True, "title": v.get("title", ""), "description": v.get("description", ""),
                    "platform": v.get("platform", ""), "duration": v.get("duration")}
        except ResolveError as exc:
            return {"url": url, "ok": False, "error": exc.message}
        except HTTPException as exc:
            return {"url": url, "ok": False, "error": str(exc.detail)}

    items = list(await asyncio.gather(*(one(u) for u in urls)))
    found = [i for i in items if i["ok"]]
    result = {"same": None, "topic": "", "about": [], "message": "至少要两个能解析的链接才能对照"}
    if len(found) >= 2:
        async def complete(messages):
            client = get_task_llm("light")
            with exact():
                return "".join([d async for d in client.stream(messages, Usage(), max_tokens=300)])
        result = await compare_check.check(found, complete)
    about = iter(result.get("about") or [])
    for item in items:
        item["about"] = next(about, "") if item["ok"] else ""
        item.pop("description", None)
    log.event("compare.check", count=len(items), resolved=len(found), same=result["same"])
    return {"items": items, **{k: result[k] for k in ("same", "topic", "message")}}


def compare_ids(ids: list[str]) -> list[str]:
    ids = list(dict.fromkeys(i for i in ids if re.fullmatch(r"[0-9a-f]{12}", i)))
    if not 2 <= len(ids) <= compare.MAX_VIDEOS:
        raise HTTPException(422, f"选 2 到 {compare.MAX_VIDEOS} 个教程来对照")
    return ids


@app.get("/api/compare")
async def get_compare(ids: str):
    """A comparison built before for these videos (modules/tutorials/compare.py); {status: 'none'} before."""
    wanted = compare_ids(ids.split(","))
    for i in wanted:
        get_job(i)
    return compare.load(DATA_ROOT, wanted) or {"status": "none", "rows": [], "message": ""}


@app.post("/api/compare")
async def build_compare(body: CompareRequest):
    """Align the step cards of 2–5 tutorials; videos without cards get them first, ones without steps are left
    out while two remain. Counts as one question."""
    wanted = compare_ids(body.ids)
    jobs = [get_job(i) for i in wanted]
    if any((j.video.extra or {}).get("kind") == "images" for j in jobs):
        raise HTTPException(422, "图集没有操作步骤，不能对照")
    missing = [j for j in jobs if (steps.load(j.root) or {}).get("status") != "done"]
    if any(not mine(j.id) for j in missing):
        raise HTTPException(409, "示例视频还没有整理步骤，先打开它在「步骤」里整理")
    member_service.charge("questions")
    try:
        client = get_task_llm("notes")
    except LLMError as err:
        raise HTTPException(503, err.message) from err

    async def complete(messages):
        with exact():  # reading steps, comments or tutorials side by side is copying, not writing
            return "".join([d async for d in client.stream(messages, Usage(), max_tokens=3000)])

    try:
        for j in missing:
            record = await steps.build(j, complete, sharp=AgentTools(j).sharp, visual=vision_enabled())
            learn_steps(j, record)
        cards = [steps.load(j.root) or {} for j in jobs]
        empty = [j.video.title for j, c in zip(jobs, cards) if c.get("status") != "done" or c.get("kind") == "content"]
        if empty and len(jobs) - len(empty) < 2:
            raise HTTPException(422, f"「{empty[0][:20]}」整理不出操作步骤，可能不是教程")
        kept = [(j, c) for j, c in zip(jobs, cards) if c.get("status") == "done" and c.get("kind") != "content"]  # the rest aren't tutorials: said, not fatal
        record = await compare.build(DATA_ROOT, [j for j, _ in kept], [c for _, c in kept], complete, asked=wanted, skipped=empty)
    except LLMError as err:
        raise HTTPException(502, f"对照失败：{err.message}") from err
    log.event("compare", ids=",".join(wanted), rows=len(record["rows"]))
    return record


RELATED_MAX = 8


@app.get("/api/link-jobs/{job_id}/related")
async def job_related(job_id: str):
    """Tutorials the platform recommends beside this one, closest in title first, to compare against."""
    job = get_job(job_id)
    resolver = job.resolver
    if resolver is None or type(resolver).related is Resolver.related:
        return {"status": "unavailable", "items": [], "message": "这个平台没有相关推荐"}
    try:
        items = await resolver.related(job.video)
    except ResolveError as exc:
        return {"status": "failed", "items": [], "message": exc.message}
    mine_words = locate.words(job.video.title)
    # The comparison picker can select recent standalone sessions and sources of this conversation.
    history = store.list(50, owner=visitors.current.get() if visitors.enabled() else None)
    have = {s["video_id"] for s in history if s["kind"] != "images"}
    root_id = store.conversation_id(job_id) or job_id
    if mine(root_id):
        have.update(source.video.video_id for source_id in [root_id, *store.children(root_id)]
                    if (source := find_job(source_id)) and not images.is_images(source.video))
    for it in items:
        it["shared"] = len(mine_words & locate.words(it["title"]))
        it["imported"] = it["url"].rstrip("/").rsplit("/", 1)[-1] in have
    items = [it for it in items if it["url"].rstrip("/").rsplit("/", 1)[-1] != job.video.video_id]
    items.sort(key=lambda it: (-it["shared"], -it["views"]))
    return {"status": "done", "items": items[:RELATED_MAX], "message": ""}


class RecipeLayout(BaseModel):
    positions: dict  # {tree index: {node id: [x, y]}}


@app.get("/api/link-jobs/{job_id}/recipe")
async def job_recipe(job_id: str):
    """The 抄作业 node graph once the skill has run (modules/blender/recipe.py), with the layout saved on the canvas."""
    job = get_job(job_id)
    found = recipe.load(job.root)
    if found is None:
        return {"status": "none", "message": "此会话没有保存的节点图。「抄作业」命令已下线，已有报告仍可在原对话中查看。"}
    return {"status": "done", "job_id": job.id, "title": job.video.title, "editable": mine(job.id), **found}


@app.get("/api/link-jobs/{job_id}/recipe/script")
async def recipe_blender_script(job_id: str):
    """The 抄作业 graph as a Blender Python script that builds it (modules/blender/recipe_script.py)."""
    job = get_job(job_id)
    found = recipe.load(job.root)
    if found is None:
        raise HTTPException(404, "此会话没有保存的节点图")
    return Response(recipe_script.script(found), media_type="text/x-python; charset=utf-8")


def local_blender() -> None:
    """The person's own Blender is only reachable from the app on their computer, never the web demo."""
    if visitors.enabled():
        raise HTTPException(404, "网页版不能连接你的 Blender：在本机运行帧寻后使用")


@app.get("/api/blender/status")
async def blender_status():
    """Whether the 帧寻 Bridge add-on answers on this computer (modules/blender)."""
    if visitors.enabled():
        return {"available": False, "connected": False, "message": "网页版不能连接本机的 Blender"}
    return {"available": True, **(await blender.status())}


@app.get("/api/blender/addon")
async def blender_addon():
    """The add-on file to install in Blender (偏好设置 → 插件 → 从磁盘安装)."""
    return FileResponse(blender.ADDON, media_type="text/x-python", filename="zhenxun_bridge.py")


class BlenderTree(BaseModel):
    tree: int | None = None  # which of the graph's trees; None: all of them (apply) / the first (check)


@app.post("/api/link-jobs/{job_id}/recipe/apply")
async def recipe_apply(job_id: str, body: BlenderTree):
    """Build the 抄作业 graph in the person's open Blender (the same script as 复制 Blender 脚本)."""
    local_blender()
    found = recipe.load(get_job(job_id).root)
    if found is None:
        raise HTTPException(404, "此会话没有保存的节点图")
    if body.tree is not None:
        found = {**found, "trees": found["trees"][body.tree:body.tree + 1],
                 "layout": {"0": (found.get("layout") or {}).get(str(body.tree)) or {}}}
    try:
        got = await blender.call("run_script", timeout=60, code=recipe_script.script(found))
    except blender.BridgeError as exc:
        raise HTTPException(409, str(exc)) from exc
    log.event("blender.apply", job_id=job_id, trees=len(found["trees"]))
    return {"ok": True, "output": got.get("output", "")}


@app.post("/api/link-jobs/{job_id}/recipe/check")
async def recipe_check(job_id: str, body: BlenderTree):
    """对答案: read the person's node tree from Blender and compare it with the 抄作业 graph."""
    local_blender()
    found = recipe.load(get_job(job_id).root)
    if found is None:
        raise HTTPException(404, "此会话没有保存的节点图")
    index = body.tree or 0
    if not 0 <= index < len(found["trees"]):
        raise HTTPException(422, "没有这棵节点树")
    tree = found["trees"][index]
    kind = {"geometry": "geometry", "material": "material", "world": "world"}.get(recipe_script._kind(tree["name"]), "")
    try:
        theirs = await blender.call("export_tree", target=kind, owned=recipe_script.owned_name(tree["name"]))
    except blender.BridgeError as exc:
        raise HTTPException(409, str(exc)) from exc
    result = blender_check.compare(tree, theirs)
    log.event("blender.check", job_id=job_id, tree=index, done=result["done"], findings=len(result["findings"]))
    return result


class RecipeRevision(BaseModel):
    tree: int = 0
    instruction: str = ""


async def blender_try(tree: dict) -> tuple[str, str]:
    """Build one tree in the person's Blender and say what came out (AI 修改's check_blender): the report,
    and a Workbench picture (base64 PNG, '' when it couldn't render) for the model to compare with the video."""
    kind = {"geometry": "geometry", "material": "material", "world": "world"}.get(recipe_script._kind(tree["name"]), "")
    owned = recipe_script.owned_name(tree["name"])
    try:
        ran = await blender.call("run_script", timeout=60, code=recipe_script.script({"trees": [tree]}))
        seen = await blender.call("inspect", target=kind, owned=owned)
    except blender.BridgeError as exc:
        return f"Blender 出错：{exc}", ""
    picture = ""
    if kind == "geometry":
        try:
            picture = (await blender.call("preview", timeout=60)).get("png") or ""
        except blender.BridgeError:  # an add-on before 0.4 has no preview: the report alone
            pass
    manual = [line for line in (ran.get("output") or "").splitlines() if "手动" in line]
    geo = seen.get("geometry") or {}
    return "\n".join(x for x in [
        f"建出 {seen['nodes']} 个节点、{seen['links']} 根线",
        f"无效连线：{'；'.join(seen['invalid'])}" if seen["invalid"] else "没有无效连线",
        f"输出没人用的节点：{'、'.join(seen['dangling'][:12])}" if seen["dangling"] else "",
        f"修改器输出：{geo.get('vertices', 0)} 个点、{geo.get('faces', 0)} 个面" if "vertices" in geo else f"修改器输出：{geo.get('error', '没算出来')}",
        f"建不出来：{'；'.join(manual)}" if manual else ""] if x), picture


@app.post("/api/link-jobs/{job_id}/recipe/revise")
async def recipe_revise_route(job_id: str, body: RecipeRevision):
    """AI 修改: the model fixes the 抄作业 graph round after round (modules/blender/recipe_revise.py); with the person's
    Blender connected (local app) it builds each try there. Counts as a question."""
    job = own_job(job_id)
    found = recipe.load(job.root)
    if found is None:
        raise HTTPException(404, "此会话没有保存的节点图")
    if not 0 <= body.tree < len(found["trees"]):
        raise HTTPException(422, "没有这棵节点树")
    member_service.charge("questions")
    try:
        llm = recipe_revise.model_client()
    except LLMError as err:
        raise HTTPException(503, err.message) from err
    connected = not visitors.enabled() and (await blender.status()).get("connected")
    try:
        result = await recipe_revise.revise(job, found, body.tree, body.instruction[:500], llm, AgentTools(job, llm=llm),
                                            blender_check=blender_try if connected else None)
    except LLMError as err:
        raise HTTPException(502, f"AI 修改失败：{err.message}") from err
    log.event("recipe.revise", job_id=job_id, tree=body.tree, changes=len(result["changes"]), left=len(result["problems"]), blender=bool(connected))
    return result


@app.post("/api/link-jobs/{job_id}/recipe/undo")
async def recipe_undo(job_id: str):
    """Back to the graph before the last AI 修改."""
    found = recipe_revise.undo(own_job(job_id).root)
    if found is None:
        raise HTTPException(404, "没有可以撤销的修改")
    return {"ok": True}


@app.put("/api/link-jobs/{job_id}/recipe/layout")
async def save_recipe_layout(job_id: str, body: RecipeLayout):
    """Where the person dragged the nodes to; a sample's layout stays in the viewer's browser."""
    job = own_job(job_id)
    found = recipe.load(job.root)
    if found is None:
        raise HTTPException(404, "此会话没有保存的节点图")
    clean = {str(t): {str(n): [round(float(xy[0]), 1), round(float(xy[1]), 1)] for n, xy in (nodes or {}).items()
                      if isinstance(xy, list | tuple) and len(xy) == 2}
             for t, nodes in body.positions.items() if isinstance(nodes, dict)}
    recipe.save(job.root, {**found, "layout": clean})
    return {"ok": True}


@app.get("/api/link-jobs/{job_id}/source")
async def job_source(job_id: str):
    """Whether a cited moment can be played in the original, or only seen in the cached frames."""
    job = get_job(job_id)
    state = await playback.state(job)
    review = mine(job_id) and job.video.extra.get("kind") != "images"
    return {**state, "screenshot_review": review, "screenshot_window": review}


@app.get("/api/link-jobs/{job_id}/clip")
async def job_clip(job_id: str, start: float, end: float, format: str = "gif", fps: float = 12, width: float = 480,
                   speed: float = 1.0, dither: str = "bayer", max_mb: float = 0.0, crop: str = ""):
    """A stretch of the original cut out as a GIF (≤30 s, no sound; frame rate, width, speed, dithering
    and a size cap are the caller's) or an MP4 (≤60 s, with audio if present), downloaded as a file; `crop`
    ("x,y,w,h", fractions of the picture) keeps only that rectangle of it. The GIF's
    final frame rate and width come back in X-Clip-Fps / X-Clip-Width, and why they changed in
    X-Clip-Note (URL-encoded)."""
    job = get_job(job_id)
    try:
        made = await clip.make(job, start, end, format.lower(), clip.Look.of(fps, width, speed, dither, max_mb, crop))
    except clip.ClipError as e:
        raise HTTPException(e.status, e.message) from None
    headers = {"X-Clip-Fps": str(made.fps), "X-Clip-Width": str(made.width), "X-Clip-Note": quote("；".join(made.notes))}
    return FileResponse(made.path, media_type=made.media_type, filename=made.filename, headers=headers)


@app.get("/api/link-jobs/{job_id}/media")
async def job_media(job_id: str, request: Request):
    """The original video for the page's player: a kept upload, or the platform's MP4 relayed with
    the headers its CDN wants. Range requests pass through, so the player can seek."""
    job = get_job(job_id)
    playable = await playback.find(job)
    if playable is None:
        raise HTTPException(404, "原视频不可用，只能查看缓存的画面")
    if playable.kind == "file":
        kind = mimetypes.guess_type(playable.path.name)[0] or "video/mp4"
        return FileResponse(playable.path, media_type=kind)
    client = playback.http()  # one pool for every seek: no new connection per Range request
    for attempt in range(2):
        try:
            status, headers, response = await playback.relay(client, playable.stream, request.headers.get("range"))
        except httpx.HTTPError:
            raise HTTPException(502, "连不上视频平台，原视频暂时播放不了") from None
        if status in (401, 403, 404, 410) and attempt == 0:  # the address expired: ask the platform again
            await response.aclose()
            playable = await playback.find(job, fresh=True)
            if playable is None:
                raise HTTPException(404, "原视频已失效，只能查看缓存的画面")
            continue
        break
    if status >= 400:
        await response.aclose()
        raise HTTPException(502, f"视频平台拒绝播放（HTTP {status}），只能查看缓存的画面")

    first, last = playback.span(headers.get("content-range"), headers.get("content-length"))

    async def body():
        nonlocal response
        sent, resumes = 0, 0
        try:
            while True:
                try:
                    async for chunk in response.aiter_bytes():  # as they arrive: a cut-off keeps what came
                        sent += len(chunk)
                        yield chunk
                    return
                except httpx.HTTPError:
                    # The CDN dropped the connection part-way: carry on from the next byte, unseen by the player.
                    if last is None or resumes >= playback.RESUMES or first + sent > last:
                        return
                    resumes += 1
                    await response.aclose()
                    _, _, response = await playback.relay(client, playable.stream, f"bytes={first + sent}-{last}")
        finally:
            await response.aclose()

    return StreamingResponse(body(), status_code=status, headers=headers)


@app.delete("/api/link-jobs/{job_id}/source")
async def delete_source(job_id: str):
    """Delete a kept upload (the frames, text and answers stay); its moments become cached evidence."""
    job = own_job(job_id)
    if job.video.platform != LOCAL:
        raise HTTPException(400, "只有上传的视频可以删除原文件")
    if job.running:
        raise HTTPException(409, "视频还在处理，处理完再删除原文件")
    for path in (DATA_DIR / job_id).glob(f"{SOURCE}.*"):
        archive.unlink(path)
    job.video.streams, job.video.audio_streams = [], []
    playback.forget(job_id)
    return await playback.state(job)


class ReplayRequest(BaseModel):
    start: float
    end: float


class StudioRequest(BaseModel):
    text: str
    command: CommandKey | None = None
    start: float
    end: float
    format: str = "gif"


def save_manual_card(job: FrameJob, data: dict) -> bool:
    root_id = store.conversation_id(job.id)
    if not root_id or not mine(root_id):  # a public sample is read-only; a replay can finish after deletion
        return False
    if job.id != root_id:
        data = {**data, "source": conversation_source(job)}
    store.add_message(root_id, "assistant", "", data=data)
    return True


@app.post("/api/link-jobs/{job_id}/studio")
async def save_studio(job_id: str, body: StudioRequest):
    """Keep a clip studio card (\"我要这段的 GIF\") with its session, so it comes back on reopening.
    One row: the request, the stretch and the format; it is not a question for the model's history."""
    job = get_job(job_id)
    if body.format not in ("gif", "mp4"):
        raise HTTPException(400, "格式只能是 gif 或 mp4")
    saved = save_manual_card(job, {"manual": "clip", "request": body.text[:500],
                                   "range": [round(body.start, 2), round(body.end, 2)], "format": body.format,
                                   **({"command": body.command} if body.command else {})})
    return {"ok": True} if saved else {"ok": True, "saved": False}


@app.post("/api/link-jobs/{job_id}/replay")
async def manual_replay(job_id: str, body: ReplayRequest):
    """A slow-motion replay the user framed on the timeline: no model involved. It is saved in the
    conversation (as an answer with no text, so the model's history skips it) and reopens with the session."""
    job = get_job(job_id)
    timer = log.Timer()
    result = await AgentTools(job).run("replay", {"start": body.start, "end": body.end})
    log.event("replay.manual", job_id=job.id, start=body.start, end=body.end, ok=not result.error, count=result.count, ms=timer.ms)
    if result.error:
        raise HTTPException(409, result.text)
    call_id = f"manual-{uuid.uuid4().hex[:8]}"
    events = [
        {"type": "tool_call.started", "call_id": call_id, "tool_name": TRACE_NAMES["replay"], "t": 0},
        {"type": "tool_call.input", "call_id": call_id, "input": {"kind": "params", "params": {"start": body.start, "end": body.end, "reason": "手动框选"}}, "t": 0},
        {"type": "tool_call.output", "call_id": call_id, "stdout": result.text, "exit_code": 0, "data": result.data, "t": round(timer.ms / 1000, 2)},
        {"type": "tool_call.completed", "call_id": call_id, "result_count": result.count, "t": round(timer.ms / 1000, 2)},
    ]
    save_manual_card(job, {"events": events, "manual": "replay"})
    return {"manual": "replay", "events": events}


MOTION_KEY = re.compile(r"^\d{7}-\d{7}$")


@app.get("/api/link-jobs/{job_id}/motion/{key}/{name}")
async def motion_image(job_id: str, key: str, name: str):
    """A picture from measure_motion (heat map or trail), for the chat's step detail."""
    get_job(job_id)  # 404 for a session that isn't the asker's (public demo)
    if not MOTION_KEY.match(key) or name not in ("heat.jpg", "trail.jpg"):
        raise HTTPException(404, "没有这张图")
    path = DATA_DIR / job_id / "motion" / key / "out" / name
    if not path.is_file() or DATA_DIR.resolve() not in path.resolve().parents:
        raise HTTPException(404, "没有这张图")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})


@app.get("/api/link-jobs/{job_id}/screentext")
async def job_screentext(job_id: str):
    """On-screen text status and timed captions."""
    return get_job(job_id).screentext.as_dict()


@app.get("/api/link-jobs/{job_id}/transcript")
async def job_transcript(job_id: str):
    """Transcript status and timed segments."""
    result = get_job(job_id).transcript.as_dict()
    if not mine(job_id):
        result.pop("entity_review", None)
        result["read_only"] = True
    return result


app.include_router(ClientOCRService(lambda job_id: own_job(job_id)).router)

app.include_router(antifraud_router(lambda job_id: get_job(job_id), lambda: get_task_llm("chat")))


@app.get("/api/link-jobs/{job_id}/study-quizzes/{quiz_id}", dependencies=[Depends(local_config.local_only)])
def get_video_quiz(job_id: str, quiz_id: UUID):
    if visitors.enabled():
        raise HTTPException(403, "视频出题目前仅在本机开放")
    path = quiz_path(own_job(job_id), quiz_id)
    if not path.is_file():
        raise HTTPException(404, "找不到这套视频练习题")
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-store"})


@app.post("/api/agent/runs")
async def agent_run(body: AgentRequest, since: Annotated[int, Query(ge=0)] = 0, resume: bool = False, request: Request = None):
    """SSE stream of one answer: progress / tool_call.* / assistant.message.delta / run.completed | run.error."""
    run_id = uuid.uuid4().hex[:12]
    run = None  # Legacy connections have no replay controller.
    if body.skip_match and body.command:
        raise HTTPException(422, "取消匹配后请移除已选任务")
    permitted = web_enabled()
    scope = request_scope(body.question, web=body.web and permitted, papers=body.papers and permitted,
                          command=body.command, skip_match=body.skip_match)
    if scope.device_only:
        raise HTTPException(422, "本轮只允许设备内处理，无法提交模型问答。可在已打开的原片中使用本机表情分析。")
    if scope.public_query is not None and not body.skip_match and not (body.review or body.investigation or body.command == "出题"):
        if not scope.public_query:
            raise HTTPException(422, "请先提供明确的车型和年款，未使用图片查询。")
        if not scope.web:
            raise HTTPException(422, "本轮未允许网页检索，未查询官网价格。")
    quiz_command = body.command == "出题"
    is_review = body.review is not None
    goal = body.investigation
    if goal and (body.command or body.skip_match or body.web or body.papers or body.scope.get("type") != "all"
                 or not body.question.strip() or len(body.question) > 3000 or bool(body.images) != is_review
                 or is_review and (goal.prior or body.review.exclude or body.review.after != goal.start or body.review.before != goal.end)):
        raise HTTPException(422, "自主规划仅限当前视频。请检查选区、目标截图和外部检索开关。")
    if is_review and (body.command or body.skip_match or len(body.images) != 1 or body.web or body.papers
                      or body.scope.get("type") != "all" or not ATTACH_ID.fullmatch(body.images[0])):
        raise HTTPException(422, "截图复查仅支持本视频的一张截图，请关闭外部检索。")
    if quiz_command:
        if visitors.enabled() or request is None:
            raise HTTPException(403, "视频出题目前仅在本机开放")
        local_config.local_only(request)
        if len(body.question) > 3000:
            raise HTTPException(422, "出题要求最多 3000 字")
        if body.images or body.scope.get("type") == "frames":
            raise HTTPException(422, "视频出题使用当前整段视频，请先移除附图或帧选区")
    question = compose_question(body.command, body.question, web=scope.web, papers=scope.papers)
    owner = visitors.owner()

    async def events():
        answering.add(run_id)
        gate = concurrency.answer_gate(owner)
        acquired = False
        reserved = None
        try:
            if gate.locked():
                yield {"type": "progress.update", "run_id": run_id, "step": "正在排队，最多等 30 秒，可随时停止"}
            try:
                async with asyncio.timeout(30):
                    await gate.acquire()
                    acquired = True
            except TimeoutError:
                yield {"type": "run.error", "run_id": run_id, "code": "queue_timeout",
                       "message": "排队超时，未启动任务。请稍后重试。"}
                return
            if body.turn_id and body.session_id:
                key = (owner, body.video_id, body.turn_id)
                if key in answering_turns:
                    yield {"type": "run.error", "run_id": run_id, "code": "turn_in_progress",
                           "message": "该素材本轮回答正在生成，请续接原请求。"}
                    return
                answering_turns.add(key)
                reserved = key
            async with aclosing(answer()) as inner:
                async for chunk in inner:
                    yield {"run_id": run_id, **chunk}
        finally:
            if reserved:
                answering_turns.discard(reserved)
            if acquired:
                gate.release()
            answering.discard(run_id)
            answering_sessions.pop(run_id, None)

    async def answer():
        job = find_job(body.video_id)
        if job is None:
            yield {"type": "run.error", "code": "job_not_found", "message": "这个会话已被删除，请重新解析链接"}
            return
        if goal and (job.video.extra.get("kind") == "images" or
                     not goal.start < (goal.end or float(job.video.duration or 0)) <= float(job.video.duration or 0)):
            yield {"type": "run.error", "code": "outside", "message": "请打开当前视频并指定有效的查找范围。"}
            return
        if quiz_command and job.video.extra.get("kind") == "images":
            yield {"type": "run.error", "code": "video_required", "message": "请在视频对话中使用出题指令"}
            return
        session_id = job.id
        grouped = bool(body.session_id or body.turn_id)
        if grouped:
            root = find_job(body.session_id) if body.session_id else None
            root_id = store.conversation_id(root.id) if root else None
            if not root_id or not body.turn_id or store.conversation_id(job.id) != root_id or not find_job(root_id):
                yield {"type": "run.error", "code": "session_mismatch",
                       "message": "该视频不属于当前会话，请重新打开会话"}
                return
            session_id = root_id
        answering_sessions[run_id] = session_id
        keep = mine(session_id)  # someone else's sample: answered, but nothing is written into it
        if grouped and keep:
            prior = store.turn_answer(session_id, body.turn_id, job.id)
            if prior:
                # Never send an overview ID that was discarded by add_turn_message's deduplication.
                saved = prior.get("events") or []
                if (prior.get("turn_signature") == signature and prior["status"] == "done" and saved
                        and prior["content"] == "".join(e["delta"] for e in saved if e["type"] == "assistant.message.delta")):
                    for event in saved:
                        yield event
                else:
                    yield {"type": "run.error", "code": "turn_conflict",
                           "message": "这轮对话已保存，请重新打开会话或使用新的提问。"}
                return
        previous = None
        if goal and goal.prior:
            if keep and body.history:
                previous = previous_target(goal, store.conversation_messages(session_id, source_id=job.id),
                                           float(job.video.duration or 0))
            if not previous:
                yield {"type": "run.error", "code": "prior_unavailable",
                       "message": "没有可沿用的本片记录或范围不符，请重新说明目标和时间段。"}
                return
        # An attachment can have been uploaded before the new source was imported.
        # Resolve handles only inside this conversation, before charging or saving a turn.
        attachment_sources = [job.id]
        if grouped and body.images:
            for candidate_id in (session_id, *store.children(session_id)):
                if candidate_id not in attachment_sources:
                    attachment_sources.append(candidate_id)
        attached: list[tuple[str, str, Path]] = []
        for i in body.images[:ATTACH_MAX]:
            if not ATTACH_ID.fullmatch(i):
                continue
            for source_id in attachment_sources:
                candidate_path = DATA_DIR / source_id / "attachments" / f"{i}.jpg"
                if candidate_path.is_file() and mine(source_id):
                    attached.append((source_id, i, candidate_path))
                    break
        if body.images and (len(attached) != len(body.images) or not keep or not mine(job.id)
                            or is_review and job.video.extra.get("kind") == "images"):
            message = "当前视频没有这张可复查的截图。" if is_review else "部分截图不可用，请重新附图后再发送。"
            yield {"type": "run.error", "code": "not_available", "message": message}
            return
        if body.images and not is_review and not vision_enabled():
            yield {"type": "run.error", "code": "vision_off",
                   "message": "仅文字模式无法分析截图，请在设置中启用视觉模型"}
            return
        auto = keep and automatic_overview(body, job)
        local_lookup = auto or is_review or (previous is not None and previous["method"] in ("speech", "screen"))
        try:
            if not local_lookup:
                member_service.charge("questions")
        except HTTPException as exc:  # signed out, or today's questions used up
            yield {"type": "run.error", **exc.detail}
            return
        try:
            client = None if local_lookup else get_task_llm("quiz" if quiz_command else "chat")
        except LLMError as err:
            yield {"type": "run.error", **err.as_dict()}
            return
        frames = body.scope.get("frames") if body.scope.get("type") == "frames" else None
        history = []
        if body.history and keep and not goal and not auto:
            history = store.history(session_id, source_id=job.id) if grouped else store.history(session_id)
        framed = store.framed(job.id) if keep else []  # read before the question is saved: it ends the run of hand replays
        if keep:
            user = {"frames": frames or [], "images": [
                {"id": i, "url": f"/api/link-jobs/{source_id}/attachments/{i}.jpg"} for source_id, i, _ in attached],
                "web": scope.web, "papers": scope.papers,
                **({"review": body.review.model_dump(exclude_defaults=True)} if is_review else {}),
                **({"investigation": goal.model_dump(exclude_defaults=True)} if goal else {}),
                **({"skip_match": True} if body.skip_match else {}),
                **({"inferred": True} if body.command and body.inferred else {}),
                **({"swarm": body.swarm} if body.swarm is not None else {}),
                **({"command": body.command} if body.command else {}),
                    **({"question_count": body.question_count} if quiz_command else {})}
            if grouped:
                user_id = store.add_turn_message(session_id, "user", body.question,
                                                 data={**user, "turn_id": body.turn_id, "video_id": job.id})
            else:
                user_id = store.add_message(session_id, "user", body.question, data=user)
        # The answer is saved as its text plus its events in order, consecutive text deltas merged,
        # so the UI can replay where text fell between tool calls. `t` is seconds since the question.
        # Explicit stop, or a legacy stream disconnect, saves what arrived so far.
        text, events, status = [], [], "stopped"
        if keep and body.request_id is not None:
            source = conversation_source(job)
            agent_runs.register_answer(owner, body.request_id,
                                       ActiveAnswer(session_id, user_id, body.turn_id, source, body.source_order, events))
        started = time.perf_counter()
        calls: dict[str, dict] = {}  # call_id → {name, start, ok, count, ms}
        final: dict = {}
        try:
            if auto:
                checked_events = overview_service.first(job)
            elif goal:
                checked_events = investigate(job, body.question, goal, client=client, review=body.review,
                                             visual=vision_enabled(), previous=previous,
                                             path=attached[0][2] if is_review else None)
            elif is_review:
                checked_events = review_screenshot(job, attached[0][2], body.review)
            elif quiz_command:
                discussion = store.conversation_messages(session_id, source_id=job.id)[-9:] if body.history and keep else []
                checked_events = run_chat_quiz(job, client, body.question, body.question_count, discussion, vision_enabled())
            else:
                agent_events = run_agent(job, client, question, frames=frames, history=history, decider=get_decider(),
                                         web=scope.web, papers=scope.papers, swarm=body.swarm, framed=framed,
                                         **({"skip_match": True} if body.skip_match else {}),
                                         images=[path for _, _, path in attached],
                                         **({"command": body.command, "original_question": body.question} if body.command else {}))
                checked_events = with_evidence(agent_events, job, question)
            async with aclosing(checked_events) as checked:
                async for event in checked:
                    # Successful generators may still have cleanup to finish after run.completed.
                    # A second event can never change the outcome, live or in saved history.
                    if final or (run is not None and run.stopping):
                        break
                    event = {**event, "t": round(time.perf_counter() - started, 2)}
                    if keep and goal and not is_review and event["type"] == "investigation.result" and event["target"]:
                        event["reference_id"] = user_id
                    if event["type"] in ("assistant.message.delta", "assistant.observation.delta"):
                        if event["type"] == "assistant.message.delta":
                            text.append(event["delta"])
                        if events and events[-1]["type"] == event["type"] and events[-1].get("id") == event.get("id"):
                            events[-1] = {**events[-1], "delta": events[-1]["delta"] + event["delta"]}
                        else:
                            events.append(event)
                    elif event["type"] == "browser.frame":
                        # Screenshots are large: a saved answer keeps only each browse's latest one.
                        events[:] = [e for e in events if not (e["type"] == "browser.frame" and e.get("call_id") == event.get("call_id"))]
                        events.append(event)
                    else:
                        events.append(event)
                        if event["type"] in ("run.completed", "run.error"):
                            status = "done" if event["type"] == "run.completed" else "error"
                            if event["type"] == "run.error" and event.get("code") == "stopped":
                                status = "stopped"
                            final = event
                        track(calls, event)
                    yield event
                    if event["type"] == "run.error":
                        # A stopped producer must never be advanced to its next task.
                        break
        except Exception as exc:
            if run is not None and run.stopping:
                return  # A provider may turn cancellation into an exception or a late chunk.
            log.error("answer", exc, run_id=run_id, job_id=job.id)
            if final:
                return  # A cleanup failure cannot change an outcome already delivered to the client.
            status, final = "error", {"code": "internal", "message": str(exc)[:200]}
            events.append({"type": "run.error", "code": "internal", "message": "后端出错了，详情见日志"})
            yield events[-1]
        finally:
            if status == "stopped" and not final:
                events.append({"type": "run.error", "code": "stopped", "message": "已停止"})
            if keep:
                data = {"events": events}
                if grouped:
                    data.update(turn_id=body.turn_id, turn_signature=signature,
                                source_order=body.source_order, source=conversation_source(job))
                    store.add_turn_message(session_id, "assistant", "".join(text), status=status, data=data)
                else:
                    store.add_message(session_id, "assistant", "".join(text), status=status, data=data)
                if auto and status == "done" and final.get("overview"):
                    overview_service.watch(job)
                elif not auto:
                    overview_service.check_inspections(job)
            usage = final.get("usage") or {}
            log.event("answer", run_id=run_id, job_id=job.id, platform=job.video.platform, question=body.question[:200], command=body.command,
                      status=status, code=final.get("code"), message=final.get("message") if status == "error" else None,
                      elapsed_ms=round((time.perf_counter() - started) * 1000), model=final.get("model"),
                      prompt_tokens=usage.get("prompt"), completion_tokens=usage.get("completion"),
                      known_prompt_tokens=usage.get("known_prompt", usage.get("prompt")),
                      known_completion_tokens=usage.get("known_completion", usage.get("completion")),
                      usage_complete=usage.get("complete", usage.get("prompt") is not None and usage.get("completion") is not None),
                      rounds=sum(1 for c in calls.values() if c["name"].startswith("vision.") and c["name"] != "vision.describe"),
                      web=scope.web, papers=scope.papers, scope="frames" if frames else "all",
                      tools=[{k: c[k] for k in ("name", "ms", "ok", "count")} for c in calls.values()
                             if "ms" in c and (c["name"] == "vision.describe" or not c["name"].startswith("vision."))])

    async def legacy_stream():
        async with aclosing(events()) as stream:
            async for event in stream:
                yield sse(event)

    signature = None
    if body.request_id is not None or body.turn_id:
        data = body.model_dump(mode="json", exclude={"request_id"} if quiz_command else {"request_id", "question_count"})
        signature = sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
    if body.request_id is None:
        if resume or since:
            raise HTTPException(422, "恢复分析需要提供 request_id")
        content = legacy_stream()
    else:
        run = agent_runs.attach(owner, body.request_id, signature, run_id, events, cursor=since, resume=resume)
        content = run.stream(since)
    return StreamingResponse(content, media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


@app.get("/api/agent/runs/{request_id}/events")
async def reattach_agent_run(request_id: UUID, since: Annotated[int, Query(ge=0)] = 0):
    run = agent_runs.replay(visitors.owner(), request_id, since)
    return StreamingResponse(run.stream(since), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


@app.post("/api/agent/runs/{request_id}/stop")
async def stop_agent_run(request_id: UUID, pending: bool = False):
    owner = visitors.owner()
    allow_pending = pending and (not visitors.enabled() or members.account_of(owner) is not None)
    status = await agent_runs.stop(owner, request_id, pending=allow_pending)
    return {"ok": True, "status": status} if pending else {"ok": True}


def track(calls: dict[str, dict], event: dict) -> None:
    """Fold tool_call.* events into per-call timings for the answer's log line."""
    kind, cid = event["type"], event.get("call_id")
    if kind == "tool_call.started":
        calls[cid] = {"name": event.get("tool_name", ""), "start": event["t"]}
    elif kind == "tool_call.output" and cid in calls:
        calls[cid]["ok"] = not event.get("exit_code")
    elif kind == "tool_call.completed" and cid in calls:
        calls[cid].update(ms=round((event["t"] - calls[cid]["start"]) * 1000), count=event.get("result_count"))
        calls[cid].setdefault("ok", True)


app.include_router(create_factcheck_router(
    find_job=lambda job_id: find_job(job_id), get_llm=lambda: get_task_llm("chat"), store=store,
))


# Changing any of these rebuilds the cached LLM client on the next request.
_LLM_CLIENT_FIELDS = {field["name"] for group in SETTINGS_GROUPS for field in group["fields"]
                      if field["name"].startswith(("LLM_", "VISION_", "ROUTE_", "LOCAL_LLM_"))} | {"OLLAMA_NUM_CTX"}


@app.exception_handler(RequestValidationError)
async def settings_validation_error(request: Request, exc: RequestValidationError):
    if request.url.path == "/api/settings" or request.url.path.startswith("/api/settings/llm/"):
        return JSONResponse({"code": "invalid_settings", "message": "设置格式有误，请检查输入"}, status_code=422)
    return await request_validation_exception_handler(request, exc)


_import_router = create_import_router(
    get_registry=lambda: registry,
    get_store=lambda: store,
    get_jobs=lambda: jobs,
    get_data_dir=lambda: DATA_DIR,
    get_member_service=lambda: member_service,
    get_visitors=lambda: visitors,
    get_uploads=lambda: uploads,
    get_frame_job_cls=lambda: FrameJob,
    get_resolve_file=lambda: resolve_file,
    get_start_sampling=lambda: start_sampling,
    get_sample=lambda: sample,
    get_transcribe=lambda: transcribe,
    get_read_screen=lambda: read_screen,
    get_find_cuts=lambda: find_cuts,
    get_spawn=lambda: spawn,
    get_prune=lambda: prune,
    get_snapshot=lambda: snapshot,
    get_own_job=lambda: own_job,
    get_job=lambda: get_job,
    get_busy=lambda: busy,
    get_chapter_service=lambda: chapter_service,
    get_warm_decider=lambda: warm_decider,
    get_media_retrying=lambda: media_retrying,
    get_agent_tools_cls=lambda: AgentTools,
    sse_fn=lambda ev: sse(ev),
    keep_uploads_fn=lambda: KEEP_UPLOADS,
    source_prefix=SOURCE,
    max_upload=MAX_UPLOAD,
    local_platform=LOCAL,
)
retry_missing = _import_router.retry_missing
upload_video = _import_router.upload_video
process_images = _import_router.process_images
_retry_media = _import_router._retry_media
app.include_router(_import_router)
app.include_router(create_upload_router(get_uploads=lambda: uploads, get_member_service=lambda: member_service,
                                        get_visitors=lambda: visitors, local_platform=LOCAL))

_settings_router = create_settings_router(
    get_all_settings=lambda: all_settings(),
    get_llm_probe=lambda: llm_probe,
    reset_llm=lambda: reset_llm(),
    get_visitors=lambda: visitors,
    write_local_fn=lambda updates: write_local(updates),
    settings_groups=SETTINGS_GROUPS,
    llm_client_fields=_LLM_CLIENT_FIELDS,
)
model_settings_access = _settings_router.model_settings_access
app.include_router(_settings_router)

_account_router = create_account_router(
    get_accounts=lambda: accounts,
    get_visitors=lambda: visitors,
    get_members=lambda: members,
    get_log=lambda: log,
)
local_only = _account_router.local_only
platform_or_404 = _account_router.platform_or_404
login_owner = _account_router.login_owner
app.include_router(_account_router)


app.include_router(create_session_router(
    get_store=lambda: store,
    get_jobs=lambda: jobs,
    get_data_dir=lambda: DATA_DIR,
    get_job=lambda session_id: get_job(session_id),
    find_job=lambda session_id: find_job(session_id),
    snapshot=lambda job: snapshot(job),
    is_mine=lambda session_id: mine(session_id),
    is_busy=lambda job: busy(job),
    get_samples=lambda: samples(),
    get_agent_runs=lambda: agent_runs,
    get_chapter_service=lambda: chapter_service,
    get_media_retrying=lambda: media_retrying,
    get_answering_sessions=lambda: answering_sessions,
    source_prefix=SOURCE,
))

app.include_router(create_export_router(store=store, get_job=get_job, data_dir=DATA_DIR, can_read_history=mine))
