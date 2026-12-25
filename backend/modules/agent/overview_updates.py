"""A local, versioned import overview. No LLM, outbound access or extra chat turns."""
from __future__ import annotations

import asyncio
from copy import copy, deepcopy
from hashlib import sha256
import json
import time
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel

from modules.chapters import load
from modules.llm.vision import VISION_CACHE_FILE
from modules.runtime import log
from modules.transcript.streaming import gaps_between
from . import long_overview, response_plan
from .claim_verifier import PASS
from .evidence import with_evidence
from .run import IMPORT_OVERVIEW_PROMPT, missing_material

INTERVAL = 30.0
FIRST_MATERIAL_INTERVAL = 5.0
MAX_VERSIONS = 12  # reserve the final two revisions for settled inputs, including late chapters
DEBOUNCE = .35


def automatic(body, job):
    """A hand-typed prompt, regeneration, attachment or selected task must stay a normal question."""
    return (body.auto_overview and not body.command and not body.images and not body.skip_match
            and not body.investigation and not body.review and body.scope.get("type") == "all"
            and body.question == IMPORT_OVERVIEW_PROMPT and (job.video.duration or 0) >= 3600
            and job.video.extra.get("kind") != "images")


def _freeze(job):
    """Use a consistent set of rows even if an ASR patch arrives during verification."""
    frozen = copy(job)
    frozen.slots = [copy(slot) for slot in job.slots]
    for name in ("transcript", "screentext"):
        original = getattr(job, name)
        if original is not None:
            state = copy(original)
            state.segments = [copy(row) for row in original.segments]
            if name == "transcript":
                state.coverage = deepcopy(getattr(original, "coverage", None))
            setattr(frozen, name, state)
    return frozen


def _inputs(job):
    record = load(job.root) or {}
    if not isinstance(record, dict):
        record = {}
    coverage = getattr(job.transcript, "coverage", None) or {}
    frames = []
    for slot in job.slots:
        stamp = None
        if slot.status == "ok":
            try:
                stamp = job.frame_path(slot.index).stat().st_mtime_ns
            except OSError:
                slot.status = "missing"
        frames.append((slot.index, slot.time, slot.status, stamp))
    chapters = [long_overview._chapters(record, job.video.duration),
                bool(record.get("provisional") or record.get("needs_retry"))]
    # Progress sequence numbers and download percentages alone never produce a new version.
    channels = [(getattr(state, "status", None), list(response_plan.rows(state, verbatim=True)))
                for state in (job.transcript, job.screentext)]
    material = [job.id, job.video.duration, frames, chapters, job.filling, channels,
                [coverage.get(k) for k in ("indexed", "transcribed", "silence", "failed")]]
    visual = [] if any(rows for _, rows in channels) else long_overview.inspections(job)
    if visual:
        material.append([(row.start, row.text) for row in visual])
    key = sha256(json.dumps(material, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:20]
    return record, key, visual


def _state(message):
    return message["events"][-1]["overview"]


def _waiting(job):
    return missing_material(job) + (["补充镜头"] if job.filling else [])


def _source_issues(job):
    """A failed producer leaves a gap even if a different channel supplies every quote."""
    return {kind: state.status for kind, state in (("speech", job.transcript), ("screen", job.screentext))
            if getattr(state, "status", None) in ("failed", "unavailable")}


def _uncovered(job):
    coverage = getattr(job.transcript, "coverage", None)
    if not coverage or "transcribed" not in coverage or "silence" not in coverage:
        return []
    # Failed intervals have their own retryable range in the UI. Count each hole only once.
    return gaps_between(coverage["transcribed"] + coverage["silence"] + coverage.get("failed", []),
                        0, job.video.duration)


def _priority(before, job, record, visual):
    """Let a completed import, first usable evidence, repaired audio or first chapter list through."""
    return (before["waiting"]
            or (visual and not before.get("with_visual"))
            or len(visual) < before.get("visual_samples", 0)
            or before.get("source_issues", {}) != _source_issues(job)
            or (not before.get("chapters_ready") and long_overview._chapters(record, job.video.duration))
            or ((before.get("speech_missing") or before.get("speech_failed")) and not _uncovered(job)
                and not (getattr(job.transcript, "coverage", None) or {}).get("failed"))
            or (not before["with_text"] and any(next(response_plan.rows(s, verbatim=True), None)
                                                 for s in (job.transcript, job.screentext))))


def _delay(before, job, now):
    # A text-free placeholder is interactive, but has nothing to quote yet. Give the
    # first text or first frame a shorter deadline than subsequent material patches.
    first = (not before["with_text"] and (
        any(getattr(s, "segments", None) for s in (job.transcript, job.screentext))
        or (not before["frames"] and job.coverage()["ok"])))
    interval = min(INTERVAL, FIRST_MATERIAL_INTERVAL) if first else INTERVAL
    return min(interval, before["published_at"] + interval - now)


async def _render(job, record, index_version, visual_rows=()):
    raw = long_overview.overview(job, job.video.duration, automatic=True, record=record, visual_rows=visual_rows)
    checked = with_evidence(raw, job, IMPORT_OVERVIEW_PROMPT)
    events = [event async for event in checked]
    final = events[-1]
    material = final.pop("material")
    evidence = next((e["summary"] for e in events if e["type"] == "evidence.checked"), {})
    report = final["claim_verification"]
    claims = report["claims"]
    supported = sum(c["verdict"] in PASS for c in claims)
    waiting = _waiting(job)
    coverage = getattr(job.transcript, "coverage", None) or {}
    failed = coverage.get("failed") or []
    uncovered = _uncovered(job)
    source_issues = _source_issues(job)
    visual = material.get("with_visual", 0)
    issues = (material["gaps"] or max(visual, material["with_text"]) < material["shards"]
              or (visual and job.coverage()["missing"]) or failed or uncovered
              or source_issues
              or not supported or report["blocked"] or evidence.get("failed"))
    phase = "updating" if waiting else "gaps" if issues else "verified"
    final["overview"] = {
        "job_id": job.id, "index_version": index_version, "published_at": time.time(),
        "phase": phase, "waiting": waiting, "source_issues": source_issues, "enabled": True, "cancelled": False,
        "claims": len(claims), "supported": supported, "frames": job.coverage()["ok"],
        "speech_revision": coverage.get("revision"), "speech_failed": failed,
        "speech_missing": uncovered, "chapters_ready": bool(long_overview._chapters(record, job.video.duration)),
        "chapter_version": record.get("index_version"), "max_versions": MAX_VERSIONS,
        **material,
    }
    return events


class Control(BaseModel):
    action: Literal["pause", "resume", "cancel"]


class OverviewService:
    def __init__(self, get_store, own_job, spawn, current):
        self.get_store, self.own_job, self.spawn, self.current = get_store, own_job, spawn, current
        self.router = APIRouter()
        path = "/api/link-jobs/{job_id}/overviews/{key}"
        self.router.add_api_route(path, self.get, methods=["GET"])
        self.router.add_api_route(path, self.control, methods=["POST"])

    async def first(self, job):
        yield {"type": "progress.update", "step": "正在核对首批原片材料", "percent": 5}
        snapshot = _freeze(job)
        record, key, visual = await asyncio.to_thread(_inputs, snapshot)
        events = await _render(snapshot, record, key, visual)
        state = events[-1]["overview"]
        state.update(id=uuid4().hex, version=1, revision=1)
        if state["waiting"]:
            state["phase"] = "preview"
        for event in events:
            yield event

    def watch(self, job):
        """Called after the answer commits and on reopen, closing the subscribe-after-read race."""
        job.on_material_change = self.notify
        job._overview_inspection_stamp = self._inspection_stamp(job)
        self.notify(job)

    @staticmethod
    def _inspection_stamp(job):
        try:
            stat = (job.root / VISION_CACHE_FILE).stat()
            return stat.st_ino, stat.st_mtime_ns, stat.st_size
        except OSError:
            return None

    def check_inspections(self, job):
        """A follow-up or notes task can supply observations after indexing has finished."""
        if not hasattr(job, "_overview_inspection_stamp"):
            return
        stamp = self._inspection_stamp(job)
        if stamp != job._overview_inspection_stamp:
            job._overview_inspection_stamp = stamp
            self.notify(job)

    def notify(self, job):
        if not self.current(job):
            return
        if wake := getattr(job, "_overview_wake", None):
            wake.set()
            return
        job._overview_wake = asyncio.Event()
        self.spawn(self._coalesce(job))

    async def _coalesce(self, job):
        wake = job._overview_wake
        try:
            while self.current(job):
                await asyncio.sleep(DEBOUNCE)
                wake.clear()
                delay = await self.refresh(job)
                if not delay and not wake.is_set():
                    return
                if delay:
                    # A material-finished event can pre-empt the usual refresh interval.
                    try:
                        await asyncio.wait_for(wake.wait(), delay)
                    except TimeoutError:
                        pass
        except Exception as exc:
            log.event("overview.refresh.failed", job_id=job.id, error=type(exc).__name__)
        finally:
            job._overview_wake = None

    async def refresh(self, job):
        if not hasattr(job, "_overview_lock"):
            job._overview_lock = asyncio.Lock()
        async with job._overview_lock:
            if not self.current(job):
                return
            store = self.get_store()
            waiting = _waiting(job)
            targets = [m for m in store.overviews(job.id) if _state(m)["enabled"]
                       and _state(m)["version"] < MAX_VERSIONS - (2 if waiting else 0)]
            if not targets:
                return
            if waiting:
                now = time.time()
                remaining = min(_delay(_state(m), job, now) for m in targets)
                if remaining > 0:
                    return remaining
            snapshot = _freeze(job)
            record, key, visual = await asyncio.to_thread(_inputs, snapshot)
            targets = [m for m in targets if _state(m)["index_version"] != key]
            if not targets:
                return
            due = []
            delays = []
            now = time.time()
            for old in targets:
                before = _state(old)
                delay = _delay(before, snapshot, now)
                if delay > 0 and (waiting or not _priority(before, snapshot, record, visual)):
                    delays.append(delay)
                else:
                    due.append(old)
            if not due:
                return min(delays)
            # Share verification for the same video and input version, never between sources.
            events = await _render(snapshot, record, key, visual)
            if not self.current(job):
                return
            for old in due:
                before = _state(old)
                version = before["version"] + 1
                meta = {**events[-1]["overview"], "id": before["id"], "version": version,
                        "revision": before["revision"] + 1, "enabled": version < MAX_VERSIONS}
                store.update_overview(old, [*events[:-1], {**events[-1], "overview": meta}],
                                      material_revision=snapshot.material_revision)
            return min(delays, default=None)

    def _find(self, job_id, key):
        job = self.own_job(job_id)
        messages = self.get_store().overviews(job.id, key)
        if not messages:
            raise HTTPException(404, "找不到这条自动概览")
        return job, messages[0]

    async def get(self, job_id: str, key: str, response: Response, since: int = Query(0, ge=0),
                  version: int | None = Query(None, ge=1)):
        response.headers["Cache-Control"] = "no-store"
        job, message = self._find(job_id, key)
        state = _state(message)
        if version is not None:
            if version == state["version"]:
                return {"content": message["content"], "overview": state,
                        "items": next((e["items"] for e in message["events"] if e["type"] == "evidence.checked"), [])}
            previous = self.get_store().overview_version(message["id"], version)
            if not previous:
                raise HTTPException(404, "找不到这个概览版本")
            return previous
        if state["enabled"] and not getattr(job, "on_material_change", None):
            self.watch(job)
        elif state["enabled"]:
            self.check_inspections(job)
        if since == state["revision"]:
            return {"unchanged": True}
        return {"message": message}

    async def control(self, job_id: str, key: str, body: Control):
        job, old = self._find(job_id, key)
        state = _state(old)
        enabled = body.action == "resume"
        if state["cancelled"] or (enabled and state["version"] >= MAX_VERSIONS):
            raise HTTPException(409, "这条概览已停止更新，仍可查看原版本")
        updated = {**state, "enabled": enabled, "cancelled": body.action == "cancel",
                   "revision": state["revision"] + 1}
        events = [*old["events"][:-1], {**old["events"][-1], "overview": updated}]
        if not self.get_store().update_overview(old, events):
            raise HTTPException(409, "概览已变化，请刷新后再试")
        if enabled:
            self.watch(job)
        return {"message": {**old, "events": events}}
