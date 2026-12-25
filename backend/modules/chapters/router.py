"""Background chapter generation and HTTP wiring owned by the chapters module."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
from collections import OrderedDict
from copy import copy

from fastapi import APIRouter

from modules.runtime import log
from modules.frames import cuts
from modules.llm import LLMError, Usage

from . import semantic, term_edits
from .task import FILE, _rows, load, prepare_inputs, run_chapters, save, write_record

REFRESH_INTERVAL = 30.0  # coalesce arriving frames; completed producers bypass this delay
MAX_ATTEMPTS = 3  # a temporary model failure gets two retries without polling forever
INPUT_VERSION = 3  # fingerprint the selected evidence and use a text-aware image budget
POLL_CACHE_SIZE = 32


class ChapterService:
    def __init__(self, get_job, spawn, get_client, cutting, ensure_cuts):
        self.get_job = get_job
        self.spawn = spawn
        self.get_client = get_client
        self.cutting = cutting
        self.ensure_cuts = ensure_cuts
        self.deleted: set[str] = set()
        self.workers: dict[str, asyncio.Task] = {}
        self.running: set[str] = set()
        self.revisions: dict[str, int] = {}
        self.builds: dict[str, int] = {}  # finished builds, so a slower re-index never overwrites one
        self._edits: dict[str, asyncio.Event] = {}
        self._poll_cache: OrderedDict[str, tuple[tuple, str, list[str]]] = OrderedDict()
        self.router = APIRouter()
        self.router.add_api_route('/api/link-jobs/{job_id}/chapters', self.get, methods=['GET'])

    def pictures(self, job):
        return [(slot.time, job.frame_path(slot.index)) for slot in job.in_time_order()
                if slot.status == 'ok' and job.frame_path(slot.index).is_file()]

    def pending_sources(self, job):
        pending = [name for name in ('transcript', 'screentext')
                   if getattr(job, name) is not None and getattr(job, name).status in {'pending', 'running'}]
        if job.running or job.filling or any(slot.status == 'pending' for slot in job.slots):
            pending.append('frames')
        if job.id in self.cutting:
            pending.append('cuts')
        return pending

    def inputs(self, job):
        """Fingerprint exactly the prepared model evidence, not every arriving raw frame/text row."""
        transcript = _rows(job.transcript.segments if job.transcript else [])
        screen = _rows(job.screentext.segments if job.screentext else [])
        pictures = self.pictures(job)
        cuts_record = cuts.load(job.root)
        prepared = prepare_inputs(transcript, screen, cuts_record, job.video.duration or 0, pictures)
        key = json.dumps([INPUT_VERSION, prepared.chunks, prepared.picture_keys], ensure_ascii=False)
        return dict(transcript=transcript, screen=screen, pictures=pictures, cuts_record=cuts_record,
                    prepared=prepared, signature=hashlib.sha256(key.encode()).hexdigest(), pending=self.pending_sources(job))

    async def wait_inputs(self, job, timeout: float | None = None):
        """Wait only for the first usable evidence, never for every producer to finish."""
        deadline = time.monotonic() + timeout if timeout is not None else None
        while deadline is None or time.monotonic() < deadline:
            if (self.pictures(job) or
                    any(text.strip() for state in (job.transcript, job.screentext) if state
                        for _, _, text in _rows(state.segments)) or not self.pending_sources(job)):
                return
            await asyncio.sleep(2)
        raise TimeoutError('章节输入尚未准备完成')

    def start(self, job):
        # Reserve before scheduling: multiple requests cannot enqueue duplicate model calls.
        if job.id in self.running or job.id in self.deleted:
            return
        self.running.add(job.id)
        self.spawn(self.build(job))

    @staticmethod
    def _stat_sig(path) -> tuple[int, int] | None:
        try:
            st = path.stat()
            return (st.st_size, st.st_mtime_ns)
        except OSError:
            return None

    def _quick_key(self, job) -> tuple:
        return (
            tuple((slot.index, slot.status, slot.time,
                   self._stat_sig(job.frame_path(slot.index)) if slot.status == 'ok' else None)
                  for slot in job.slots),
            tuple(_rows(job.transcript.segments if job.transcript else [])),
            tuple(_rows(job.screentext.segments if job.screentext else [])),
            self._stat_sig(job.root / cuts.FILE),
            tuple(self.pending_sources(job)),
            job.video.duration or 0,
        )

    async def poll_inputs(self, job) -> tuple[str, list[str]]:
        """Reuse the fingerprint between polls without retaining encoded chapter images."""
        revision = self.revisions.get(job.id, 0)
        key = await asyncio.to_thread(self._quick_key, job)
        hit = self._poll_cache.get(job.id)
        if hit is not None and hit[0] == key and revision == self.revisions.get(job.id, 0):
            self._poll_cache.move_to_end(job.id)
            return hit[1], hit[2]
        computed = await asyncio.to_thread(self.inputs, job)
        signature, pending = computed['signature'], computed['pending']
        key_unchanged = key == await asyncio.to_thread(self._quick_key, job)
        if key_unchanged and job.id not in self.deleted and revision == self.revisions.get(job.id, 0):
            self._poll_cache[job.id] = (key, signature, pending)
            self._poll_cache.move_to_end(job.id)
            if len(self._poll_cache) > POLL_CACHE_SIZE:
                self._poll_cache.popitem(last=False)
        return signature, pending

    def _index_key(self, job) -> tuple[str, dict]:
        """All timed text and cuts: the quotes and sub-segments read more than the model is shown."""
        evidence = dict(transcript=_rows(job.transcript.segments if job.transcript else []),
                        screen=_rows(job.screentext.segments if job.screentext else []),
                        cuts=(cuts.load(job.root) or {}).get('cuts') or [])
        key = json.dumps([semantic.SCHEMA, *evidence.values()], ensure_ascii=False)
        return hashlib.sha256(key.encode()).hexdigest(), evidence

    def _written(self, job) -> tuple[int, int]:
        return self.revisions.get(job.id, 0), self.builds.get(job.id, 0)

    async def refresh_index(self, job, record: dict, seen: tuple[int, int]) -> dict:
        """Index late evidence (and older caches) without a model call; unchanged chapters are kept.

        `seen` is _written() from before `record` was loaded.
        """
        if record.get('status') != 'done' or not record.get('chapters'):
            return record
        key, evidence = await asyncio.to_thread(self._index_key, job)
        if record.get('_index') == key:
            return record
        updated = await asyncio.to_thread(semantic.attach, record, **evidence, previous=record)
        if updated is record:  # semantic.attach falls back to its input on failure
            return record
        latest = await asyncio.to_thread(load, job.root)
        if latest != record:
            return latest or record
        updated = {**updated, '_index': key}
        # No await between this check and the write: a build, retry or delete since then wins.
        if (job.id not in self.deleted and job.id not in self.running and job.id not in self._edits
                and seen == self._written(job)):
            write_record(job.root, updated)
            if notify := getattr(job, "on_material_change", None):
                notify(job)
        return updated

    def remove(self, job_id):
        self.deleted.add(job_id)
        self._poll_cache.pop(job_id, None)
        worker = self.workers.get(job_id)
        if worker is not None:
            worker.cancel()

    async def edit_terms(self, job, edits, old_rows):
        """Update the affected projections without triggering a full chapter generation."""
        while pending := self._edits.get(job.id):
            await pending.wait()
        if job.id in self.deleted:
            return
        self._edits[job.id] = asyncio.Event()
        self._poll_cache.pop(job.id, None)
        self.revisions[job.id] = self.revisions.get(job.id, 0) + 1
        seen = self._written(job)
        rows = job.transcript.segments
        path = job.root / FILE

        def update():
            stamp = self._stat_sig(path)
            previous = load(job.root)
            if not previous or previous.get("status") != "done" or not previous.get("chapters"):
                return None, stamp
            projected = term_edits.project(previous, edits, rows)
            key, evidence = self._index_key(job)
            updated = semantic.attach(projected, **evidence, previous=previous)
            if updated is projected:
                raise RuntimeError("could not refresh the edited chapter index")
            # Do not hide unrelated late material from the normal chapter refresh.
            before = copy(job)
            before.transcript = copy(job.transcript)
            before.transcript.segments = old_rows
            if not previous.get("_inputs") or self.inputs(before)["signature"] == previous["_inputs"]:
                updated["_inputs"] = self.inputs(job)["signature"]
            updated["_index"] = key
            return updated, stamp

        try:
            result, stamp = await asyncio.to_thread(update)
            if not result or job.id in self.deleted or seen != self._written(job):
                return
            # A new ASR run or an out-of-band edit wins. The transcript change is durable,
            # and the caller reports that its chapter index is still pending.
            if rows is not job.transcript.segments or self._stat_sig(path) != stamp:
                raise RuntimeError("chapter record changed during entity review")
            write_record(job.root, result)
            self.builds[job.id] = self.builds.get(job.id, 0) + 1
            if notify := getattr(job, "on_material_change", None):
                notify(job)
        finally:
            self._edits.pop(job.id).set()

    def invalidate(self, job):
        self.revisions[job.id] = self.revisions.get(job.id, 0) + 1
        self._poll_cache.pop(job.id, None)
        (job.root / FILE).unlink(missing_ok=True)
        self.start(job)

    async def build(self, job):
        timer = log.Timer()
        record = None
        self.workers[job.id] = asyncio.current_task()
        try:
            while job.id not in self.deleted:
                if pending := self._edits.get(job.id):
                    await pending.wait()
                    continue
                revision = self.revisions.get(job.id, 0)
                if cuts.load(job.root) is None and job.id not in self.cutting:
                    self.spawn(self.ensure_cuts(job))
                    await asyncio.sleep(0)  # let it start and mark the job as cutting
                await self.wait_inputs(job)
                inputs = await asyncio.to_thread(self.inputs, job)
                if job.id in self.deleted or revision != self.revisions.get(job.id, 0):
                    continue
                previous = load(job.root) or {}
                try:
                    client = self.get_client()
                except LLMError:
                    client = None

                async def complete(messages):
                    parts = []
                    async for delta in client.stream(messages, Usage(), max_tokens=4096):
                        parts.append(delta)
                    return ''.join(parts)

                record = await run_chapters(job.root, inputs['transcript'], inputs['screen'],
                                            inputs['cuts_record'], job.video.duration or 0,
                                            prepared=inputs['prepared'],
                                            complete=complete if client is not None else None, cache=False,
                                            previous=previous)
                if job.id in self.deleted:
                    break
                if revision == self.revisions.get(job.id, 0):
                    # A failed refresh must not replace a previously successful chapter with a placeholder.
                    incomplete = set(record.get('incomplete_chapters', []))
                    generated = set(record.get('generated_chapters', []))
                    old_generated = set(previous.get('generated_chapters', []))
                    old_chapters = {(c['start'], c['end']): c
                                    for i, c in enumerate(previous.get('chapters', []))
                                    if i in old_generated}
                    for i in incomplete:
                        chapter = record['chapters'][i]
                        old = old_chapters.get((chapter['start'], chapter['end']))
                        if old is not None:
                            record['chapters'][i] = old
                            generated.add(i)
                    record['generated_chapters'] = sorted(generated)
                    if any(i in generated for i in incomplete):  # the kept titles need their own quotes
                        record = await asyncio.to_thread(
                            semantic.attach, record, inputs['transcript'], inputs['screen'],
                            (inputs['cuts_record'] or {}).get('cuts'), previous=previous)
                        if job.id in self.deleted or revision != self.revisions.get(job.id, 0):
                            continue
                    if incomplete and previous.get('summary'):
                        record['summary'] = previous['summary']
                    attempts = (previous.get('_attempts', 0) if previous.get('_inputs') == inputs['signature'] else 0) + 1
                    record.update(_inputs=inputs['signature'], _pending_sources=inputs['pending'],
                                  _generated_at=time.time(), _attempts=attempts, input_version=INPUT_VERSION,
                                  provisional=bool(inputs['pending']) or bool(record.get('needs_retry') and attempts < MAX_ATTEMPTS))
                    if inputs['pending'] and not record.get('needs_retry'):
                        record['message'] = '已根据现有画面和文字生成，后续内容就绪后自动补充'
                    write_record(job.root, record)
                    self.builds[job.id] = self.builds.get(job.id, 0) + 1
                    break
        except Exception as exc:
            log.error('chapters', exc, job_id=job.id)
            if job.id not in self.deleted:
                record = save(job.root, 'failed', message='章节生成失败')
        finally:
            self.running.discard(job.id)
            self.workers.pop(job.id, None)
        if record is None or job.id in self.deleted:
            return
        if notify := getattr(job, "on_material_change", None):
            notify(job)
        log.event('chapters', job_id=job.id, status=record['status'],
                  count=len(record['chapters']), chosen_images=record.get('chosen_images', 0),
                  input_version=record.get('input_version', INPUT_VERSION), attempt=record.get('_attempts', 0), ms=timer.ms)

    async def get(self, job_id: str):
        job = self.get_job(job_id)
        if (job.video.extra or {}).get("kind") == "images":
            return {"status": "unavailable", "chapters": [], "message": "图集没有章节", "summary": ""}
        seen = self._written(job)
        record = await asyncio.to_thread(load, job.root)
        if record is not None:
            signature, pending = await self.poll_inputs(job)
            stale = record.get('_inputs') != signature
            finished_source = set(record.get('_pending_sources', [])) - set(pending)
            elapsed = time.time() - record.get('_generated_at', 0)
            retryable = record.get('needs_retry') and record.get('_attempts', 0) < MAX_ATTEMPTS
            # The transcript is already saved while a local edit is computing. A poll
            # observing that gap must not start a model or write the previous title back.
            updating = job.id in self._edits or seen != self._written(job)
            if not updating:
                if stale and (not pending or finished_source or elapsed >= REFRESH_INTERVAL):
                    self.start(job)
                elif retryable and elapsed >= REFRESH_INTERVAL:
                    self.start(job)
                updating = job.id in self.running
                if not updating:
                    record = await self.refresh_index(job, record, seen)
            if seen != self._written(job):
                record = await asyncio.to_thread(load, job.root) or record
                updating = True
            provisional = bool(pending) or stale or bool(retryable)
            if updating:
                message = '正在补充章节，已有章节仍可使用'
            elif record.get('needs_retry'):
                message = ('部分章节摘要暂未生成，稍后自动重试' if retryable else
                           '部分章节摘要暂未生成，已有章节仍可使用')
            elif provisional:
                message = '已根据现有画面和文字生成，后续内容就绪后自动补充'
            else:
                message = (f"已生成 {len(record['chapters'])} 个章节" if record['status'] == 'done' else record.get('message', ''))
            public = {k: v for k, v in record.items() if k != "_entity_fields"}
            return {**public, 'provisional': provisional, 'updating': updating, 'message': message}
        self.start(job)
        return {'status': 'running', 'chapters': [], 'message': ''}
