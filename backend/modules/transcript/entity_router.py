"""Owner-scoped local transcript edits. Nothing here starts a model or a full chapter rebuild."""
from __future__ import annotations

import asyncio
from copy import copy, deepcopy
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from modules.runtime import log
from . import streaming
from .entity_review import DECIDED, MAX_ITEMS, _key, _overlap, apply_saved_choices, inspect_entities, rebind_choices, valid_term


class Decision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0, strict=True)
    action: Literal["scan", "accept", "reject", "undo"]
    terms: list[str] | None = Field(None, max_length=64)
    id: str | None = Field(None, min_length=1, max_length=64)

    @field_validator("terms")
    @classmethod
    def check_terms(cls, terms):
        if terms and not all(map(valid_term, terms)):
            raise ValueError("词表仅支持 2–12 个汉字或 2–32 个字符的英文名称")
        return terms


def _scan(rows, captions, terms, previous):
    """Carry forward human choices, even when late evidence gives a different suggestion."""
    locked = rebind_choices(rows, [item for item in previous if item["status"] in DECIDED])
    candidates = []
    # Count only new candidates towards the batch limit. Decisions from previous scans
    # must not permanently hide later occurrences on long recordings.
    for item in inspect_entities(rows, captions, terms, limit=None):
        if any(old["row"] == item["row"] and _overlap(old, item) for old in locked):
            continue
        # A retry can produce two plausible windows for one old decision. Keep both
        # available for review without applying a spelling the user already declined.
        if any(old.get("inactive") and old["from"] == item["from"]
               and old["start"] < item["end"] and item["start"] < old["end"] for old in locked):
            item.update(status="pending", conflict=True)
        candidates.append(item)
        if len(candidates) > MAX_ITEMS:
            break
    result = locked + candidates[:MAX_ITEMS]
    return sorted(result, key=lambda i: (i["start"], i["offset"], i["to"])), len(candidates) > MAX_ITEMS


def _decide(previous, decision):
    items = [dict(item) for item in previous]
    choice = next((item for item in items if item["id"] == decision.id), None)
    if not choice:
        raise HTTPException(404, "本次转写没有这条候选")
    if choice.get("inactive"):
        raise HTTPException(409, "原句已变化，不能应用此修订")
    if decision.terms is not None or ((decision.action == "undo") != (choice["status"] in {"accepted", "auto"})):
        raise HTTPException(409, "这条修订已经变化，请重新核对")
    choice["status"] = {"accept": "accepted", "reject": "rejected", "undo": "undone"}[decision.action]
    if decision.action == "accept":
        for item in items:
            if item is not choice and item["row"] == choice["row"] and _overlap(item, choice):
                item["status"] = "rejected"
    return items


def _changed_words(before, after):
    """Changes to a specific occurrence. The same spelling in another chapter is independent."""
    earlier = {c["id"]: c for c in before.corrections if c.get("source") == "entity"}
    later = {c["id"]: c for c in after.corrections if c.get("source") == "entity"}
    for key, change in earlier.items():
        if key not in later:
            yield (before.start, change["to"], change["from"])
    for key, change in later.items():
        if key not in earlier:
            yield (before.start, change["from"], change["to"])


class EntityService:
    def __init__(self, own_job, get_store, chapters):
        self.own_job, self.get_store, self.chapters = own_job, get_store, chapters
        self.router = APIRouter()
        self.router.add_api_route("/api/link-jobs/{job_id}/transcript/entities", self.change, methods=["POST"])

    @staticmethod
    def prepare(job):
        """A retried ASR block can be published before the rest of this transcript arrives."""
        job.apply_transcript_choices = lambda rows: apply_saved_choices(rows, job.transcript.entity_review)

    async def automatic(self, job):
        state = job.transcript
        if (not getattr(state, "segments", None) or state.status not in {"done", "failed"}
                or getattr(job.screentext, "status", None) in {"pending", "running"}):
            return
        job.reviewing_entities = getattr(job, "reviewing_entities", 0) + 1
        try:
            await self._edit(job, None)
        except Exception as exc:
            # Editing assistance must not turn a successful transcription into a failed one.
            log.event("transcript.entities", status="deferred", error=type(exc).__name__, job_id=job.id)
        finally:
            job.reviewing_entities -= 1
            # The ASR/OCR producer may already have sent its terminal event. Wake SSE
            # even for a scan without candidates, rather than wait for its keepalive.
            job.emit({"type": "transcript", **job.transcript.summary()})

    async def change(self, job_id: str, body: Decision):
        return await self._edit(self.own_job(job_id), body)

    async def _edit(self, job, decision):
        if not hasattr(job, "_entity_lock"):
            job._entity_lock = asyncio.Lock()
        async with job._entity_lock:
            store = self.get_store()
            owner = store.owner(job.id)
            state = job.transcript
            if state.status not in {"done", "failed"} or not state.segments:
                raise HTTPException(409, "这批语音尚未就绪，请等转写结束后再核对")
            prior = state.entity_review
            if prior.get("damaged") and decision is None:
                return self._response(job, [])
            revision = prior.get("revision", 0)
            if decision and revision != decision.revision:
                raise HTTPException(409, "转写已更新，请重新读取后核对")
            rows, run = state.segments, state.diagnostics
            before = prior.get("items", [])
            terms = job.context_terms.entity_terms
            if not decision or decision.action == "scan":
                if decision and decision.terms is not None:
                    terms = list(dict.fromkeys(decision.terms))
                screen = job.screentext
                captions = [copy(s) for s in getattr(screen, "segments", ())]
                speech = deepcopy(rows)
                try:
                    items, truncated = await asyncio.to_thread(_scan, speech, captions, terms, before)
                except ImportError as exc:
                    if (exc.name or "").split(".")[0] != "pypinyin":
                        raise
                    raise HTTPException(503, "当前版本缺少中文读音词典，请更新帧寻或安装 pypinyin 后重试。原始转写仍可查看。") from exc
                if (screen is not job.screentext or captions != list(getattr(screen, "segments", ()))
                        or speech != rows):
                    raise HTTPException(409, "可用材料已变化，请重新核对")
            else:
                items = _decide(before, decision)
                truncated = prior.get("truncated", False)
            if ((decision and self.own_job(job.id) is not job)
                    or job.transcript is not state or state.segments is not rows or state.diagnostics is not run
                    or state.status not in {"done", "failed"}):
                raise HTTPException(409, "转写任务已变化，请重新读取")
            old_by_id = {i["id"]: i for i in before}
            for item in items:
                old = old_by_id.get(item["id"])
                if old and {**item, "revision": old["revision"]} == old:
                    item["revision"] = old["revision"]
                else:
                    item["revision"] = revision + 1
            if decision and decision.action != "scan":
                item = next(i for i in items if i["id"] == decision.id)
                rebound, = rebind_choices(rows, [item])
                if (rebound.get("inactive") or rebound["row"] != item["row"]
                        or rebound["offset"] != item["offset"] or rebound["preview"] != item["preview"]):
                    raise HTTPException(409, "原句已变化，请重新检查词表后再确认")
            updated = {"job_id": job.id, "revision": revision + 1, "terms": terms, "items": items}
            if truncated:
                updated["truncated"] = True
            pending = copy(job)
            pending.transcript = copy(state)
            pending.context_terms = copy(job.context_terms)
            pending.context_terms.entity_terms = terms
            pending.transcript.entity_review = updated
            # Work on copies of the affected rows until the transaction succeeds.
            keys = {item["row"] for item in items + before}
            next_rows = [copy(row) if keys and _key(row) in keys else row for row in rows]
            pending.transcript.segments = next_rows
            changed = apply_saved_choices([new for old, new in zip(rows, next_rows) if old is not new], updated)
            if (not changed and items == before and terms == job.context_terms.entity_terms
                    and not prior.get("damaged") and truncated == prior.get("truncated", False)
                    and (prior or not decision)):
                return self._response(job, [])
            if not store.save_entity_review(pending, revision, owner):
                raise HTTPException(409, "转写记录已变化或删除，请重新打开会话")
            job.material_revision = pending.material_revision + 1
            state.entity_review = updated
            state.segments = next_rows
            job.context_terms.entity_terms = terms
            job.emit({"type": "transcript", **state.summary()})
            changes = [edit for old, new in zip(rows, next_rows) if old is not new
                       for edit in _changed_words(old, new)]
            if changes:
                try:
                    await self.chapters().edit_terms(job, changes, rows)
                except Exception as exc:
                    log.event("transcript.entities.index", job_id=job.id, error=type(exc).__name__)
                    return {**self._response(job, changed), "index_pending": True}
            return self._response(job, changed)

    @staticmethod
    def _response(job, changed):
        state = job.transcript
        return {"entity_review": state.entity_review, "jobId": job.id,
                "runId": getattr(state.diagnostics, "run_id", None),
                "segments": [streaming.serialize(row) if state.coverage else row.as_dict() for row in changed]}
