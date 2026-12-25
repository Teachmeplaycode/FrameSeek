"""Process-wide and per-account concurrency gates for video import pipelines."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from weakref import WeakKeyDictionary, WeakValueDictionary

from modules.config.settings import settings, settings_int


def ffmpeg_threads() -> int:
    """Thread cap per ffmpeg subprocess to avoid CPU oversubscription across parallel jobs."""
    return settings_int("FFMPEG_THREADS", 1, minimum=1)


def frame_slots_limit() -> int:
    return settings_int("FRAME_FFMPEG_SLOTS", 6, minimum=1)


def scan_slots_limit() -> int:
    cfg = settings()
    if cfg.get("STREAM_SCAN_SLOTS", "").strip():
        return settings_int("STREAM_SCAN_SLOTS", 2, minimum=1, config=cfg)
    return settings_int("OCR_READ_SLOTS", 2, minimum=1, config=cfg)


def alcedo_slots_limit() -> int:
    return settings_int("ALCEDO_CLI_SLOTS", 2, minimum=1)


def account_imports_limit() -> int:
    return settings_int("ACCOUNT_ACTIVE_IMPORTS", 2, minimum=1)


class _JobHold:
    """Share one account import slot across all pipelines belonging to the same job."""

    def __init__(self, sem: asyncio.Semaphore, queue: list[object], job: object) -> None:
        self.sem = sem
        self.queue = queue
        self.job = job
        self.refs = 0
        self.acquired = False
        self.ready = asyncio.Event()
        self.lock = asyncio.Lock()


class _LoopState:
    def __init__(self) -> None:
        self.frame_sem = asyncio.Semaphore(frame_slots_limit())
        self.scan_sem = asyncio.Semaphore(scan_slots_limit())
        self.alcedo_sem = asyncio.Semaphore(alcedo_slots_limit())
        self.account_sems: dict[str, asyncio.Semaphore] = {}
        self.answers: WeakValueDictionary[str, asyncio.Semaphore] = WeakValueDictionary()
        self.account_queues: dict[str, list[object]] = {}
        self.job_holds: dict[tuple[str, str], _JobHold] = {}


_states: WeakKeyDictionary[asyncio.AbstractEventLoop, _LoopState] = WeakKeyDictionary()


def _state() -> _LoopState:
    loop = asyncio.get_running_loop()
    state = _states.get(loop)
    if state is None:
        state = _LoopState()
        _states[loop] = state
    return state


def reset() -> None:
    """Clear cached semaphores (used by tests after changing environment limits)."""
    _states.clear()


def answer_gate(owner: str) -> asyncio.Semaphore:
    """Two active answers per account across tabs. Replay attaches to its existing producer."""
    gates = _state().answers
    key = owner or "__local__"
    gate = gates.get(key)
    if gate is None:
        gate = asyncio.Semaphore(2)
        gates[key] = gate
    return gate


@asynccontextmanager
async def frame_slot():
    """Bound total concurrent frame-seeking ffmpeg subprocesses across all active jobs."""
    async with _state().frame_sem:
        yield


@asynccontextmanager
async def scan_slot():
    """Bound total concurrent full-stream ffmpeg scans (cuts, screentext, audio)."""
    async with _state().scan_sem:
        yield


@asynccontextmanager
async def alcedo_slot():
    """Bound concurrent alcedo CLI subprocesses when ALCEDO_URL is not configured."""
    async with _state().alcedo_sem:
        yield


def _announce_account_queue(queue: list[object]) -> None:
    for ahead, job in enumerate(queue, start=1):
        emit = getattr(job, "emit", None)
        if callable(emit):
            emit({"type": "status", "message": f"同账号有其他视频正在读取，当前排队中（前面还有 {ahead} 个）"})


@asynccontextmanager
async def account_import_slot(owner: str, job: object = None):
    """Limit concurrent heavy video imports for the same account; pipelines of one job share one slot."""
    key = owner or "__local__"
    state = _state()
    sem = state.account_sems.get(key)
    if sem is None:
        sem = asyncio.Semaphore(account_imports_limit())
        state.account_sems[key] = sem
    queue = state.account_queues.setdefault(key, [])
    job_key = (key, str(getattr(job, "id", "") or id(job))) if job is not None else None

    if job_key is None:
        async with sem:
            yield
        return

    hold = state.job_holds.get(job_key)
    if hold is None:
        hold = _JobHold(sem, queue, job)
        state.job_holds[job_key] = hold
    hold.refs += 1
    first = hold.refs == 1

    try:
        if first:
            queued = False
            if sem.locked() and job not in queue:
                queue.append(job)
                queued = True
                if hasattr(job, "queued"):
                    job.queued = True
                _announce_account_queue(queue)
            try:
                await sem.acquire()
                hold.acquired = True
            finally:
                if queued and job in queue:
                    queue.remove(job)
                    _announce_account_queue(queue)
                if hasattr(job, "queued"):
                    job.queued = False
                if queued and hold.acquired and callable(getattr(job, "emit", None)):
                    job.emit({"type": "status", "message": "已轮到当前视频，开始读取"})
                hold.ready.set()
        else:
            await hold.ready.wait()
            if not hold.acquired:
                raise asyncio.CancelledError
        yield
    finally:
        hold.refs -= 1
        if hold.refs == 0:
            state.job_holds.pop(job_key, None)
            if hold.acquired:
                hold.acquired = False
                sem.release()
