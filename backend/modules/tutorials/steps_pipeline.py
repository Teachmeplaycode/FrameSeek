"""The step cards made without being asked twice: queued until the video is read, then cards → boxes →
self-check, one after the other, each shown as soon as it's there.

Opening the steps tab starts it (POST …/steps/auto; asking again while it runs changes nothing). It
waits while frames are sampled, speech transcribed and screen text read, then builds the cards
(modules/tutorials/steps.py, which also boxes each step's control, modules/tutorials/step_marks.py) and checks them
(modules/tutorials/steps_review.py; a talk or a vlog isn't checked). Cards already built on everything the video
had are kept; cards built while the speech or the screen text was still coming are made again, once,
on the full material. The page follows GET …/steps/auto until the stage is done or failed.

What runs lives in memory: after a restart a run that was cut off is simply started again by the next
POST (the page sends one whenever it opens the tab).
"""
from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, field

from . import steps as step_cards
from . import steps_review

WAIT_LIMIT = 30 * 60  # seconds to wait for the video to be read before using what there is
POLL = 2.0
STAGES = ("queued", "steps", "review", "done")
LABEL = {"queued": "等视频解析完", "steps": "整理步骤、框控件", "review": "检查漏步和缺参数", "done": "完成", "failed": "没有完成"}


@dataclass
class Run:
    stage: str = "queued"
    message: str = ""
    waiting: dict = field(default_factory=dict)  # what is still being read: {"transcript": "running", …}
    rebuilt: bool = False  # the cards were made again because the material wasn't complete before
    started: float = field(default_factory=time.time)

    def public(self) -> dict:
        return {**asdict(self), "label": LABEL.get(self.stage, self.stage)}


def material(job) -> dict:
    """How much of the video has been read: the counts the cards were (or would be) made from."""
    return {"transcript": len(job.transcript.segments) if job.transcript else 0,
            "screentext": len(job.screentext.segments) if job.screentext else 0}


def still_reading(job) -> dict:
    """The parts of the video still being read. A part 'pending' with nothing running won't start by itself."""
    out = {}
    for name in ("transcript", "screentext"):
        part = getattr(job, name, None)
        status = getattr(part, "status", "done")
        if status == "running" or (status == "pending" and job.running):
            out[name] = status
    if job.running:
        out["frames"] = "running"
    return out


def complete_cards(record: dict | None, job) -> bool:
    """Cards made on everything the video has now (older cards carry no count: taken as complete)."""
    if not record or record.get("status") != "done":
        return False
    made = record.get("material")
    if made is None:
        return True
    current = material(job)
    if "frames" in made:
        current["frames"] = sum(slot.status == "ok" for slot in job.slots)
    return all(made.get(k, 0) >= v for k, v in current.items())


Builder = Callable[[object], Awaitable[dict]]
Reviewer = Callable[[object, list[dict]], Awaitable[dict]]


async def run(job, state: Run, build: Builder, review: Reviewer, *, poll: float = POLL, limit: float = WAIT_LIMIT) -> Run:
    """Wait for the video, then cards (unless complete) and their check (unless current). Never raises:
    a failure ends the run with stage 'failed' and its message."""
    try:
        waited = 0.0
        while (busy := still_reading(job)) and waited < limit:
            state.stage, state.waiting = "queued", busy
            await asyncio.sleep(poll)
            waited += poll
        state.waiting = {}
        record = step_cards.load(job.root)
        if not complete_cards(record, job):
            state.stage = "steps"
            state.rebuilt = bool(record and record.get("status") == "done")
            record = await build(job)
        if record.get("status") == "done" and record.get("kind") != "content":
            current = steps_review.current(job.root, record["steps"])
            if not current or current.get("status") != "done":
                state.stage = "review"
                await review(job, record["steps"])
        state.stage, state.message = "done", record.get("message", "")
    except Exception as exc:  # noqa: BLE001 — shown with a retry, not retried forever
        state.stage, state.message = "failed", getattr(exc, "message", None) or str(exc) or type(exc).__name__
    return state
