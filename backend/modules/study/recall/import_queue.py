"""Bounded, per-process admission for public imports and their HTTP lifetimes."""
from __future__ import annotations

import asyncio
import json
import os
from dataclasses import dataclass

from fastapi import HTTPException
from starlette.responses import JSONResponse, Response, StreamingResponse

QUEUE_LIMIT = 20
# A long scan takes minutes. Whoever waits behind it sees their place in the line.
QUEUE_SECONDS = 600
KEEP_ALIVE_SECONDS = 10


def concurrency(name, default):
    try:
        return max(1, int(os.environ.get(name, default)))
    except ValueError:
        return default


@dataclass(eq=False)
class _Ticket:
    owner: str
    ready: asyncio.Event
    events: asyncio.Queue | None
    ahead: int = -1


class ImportQueue:
    """FIFO among eligible owners. A second file never blocks other owners."""

    def __init__(self):
        self.capacity = concurrency("STUDY_IMPORT_CONCURRENCY", 2)
        self.waiting: list[_Ticket] = []
        self.active: set[str] = set()
        self.tasks: set[asyncio.Task] = set()
        self.closed = False

    def _advance(self):
        if self.closed:
            return
        for ticket in self.waiting.copy():
            if len(self.active) < self.capacity and ticket.owner not in self.active:
                self.waiting.remove(ticket)
                self.active.add(ticket.owner)
                ticket.ready.set()
        for index, ticket in enumerate(self.waiting):
            ahead = len(self.active) + index
            if ticket.events is not None and ticket.ahead != ahead:
                ticket.ahead = ahead
                ticket.events.put_nowait(("queue", {"ahead": ahead}))

    def submit(self, owner, work, charge, events):
        if self.closed:
            raise HTTPException(503, "文档服务正在关闭。")
        if len(self.waiting) >= QUEUE_LIMIT and (owner in self.active or len(self.active) >= self.capacity):
            raise HTTPException(429, "文档导入排队人数较多，请稍后再试。")
        ticket = _Ticket(owner, asyncio.Event(), events)
        self.waiting.append(ticket)
        self._advance()
        queued = not ticket.ready.is_set()

        def release(task):
            self.tasks.discard(task)
            if ticket.ready.is_set():
                self.active.remove(owner)
            else:
                self.waiting.remove(ticket)
            self._advance()
            if events is not None:
                events.put_nowait(None)

        async def run():
            if queued:
                try:
                    await asyncio.wait_for(ticket.ready.wait(), QUEUE_SECONDS)
                except TimeoutError:
                    raise HTTPException(429, "文档导入排队超时，请稍后再试。") from None
                if charge:
                    charge()
            return await work()

        # Immediate quota errors must precede the SSE headers. Queued requests
        # consume no quota until they actually get a slot.
        try:
            if charge and not queued:
                charge()
        except Exception:
            release(None)
            raise
        task = asyncio.create_task(run())
        self.tasks.add(task)
        # Also release if cancellation happens before the coroutine first runs.
        task.add_done_callback(release)
        return task

    async def shutdown(self):
        self.closed = True
        tasks = list(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def _disconnect(receive):
    while (await receive())["type"] != "http.disconnect":
        pass


async def connected(task, receive, deliver=None):
    """Watch disconnects even for JSON and ASGI 2.4, without waiting for the next write."""
    watcher = asyncio.create_task(_disconnect(receive))
    response = asyncio.create_task(deliver()) if deliver else task
    try:
        await asyncio.wait((watcher, response), return_when=asyncio.FIRST_COMPLETED)
        if response.done():
            return response.result()
    finally:
        pending = {watcher, response, task}
        for item in pending:
            if not item.done():
                item.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


def _event(name, data):
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"


class ImportStream(StreamingResponse):
    def __init__(self, task, events):
        self.task = task
        super().__init__(self._events(events), media_type="text/event-stream",
                         headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    async def __call__(self, scope, receive, send):
        await connected(self.task, receive, lambda: self.stream_response(send))

    async def _events(self, events):
        while True:
            try:
                item = await asyncio.wait_for(events.get(), KEEP_ALIVE_SECONDS)
            except TimeoutError:
                yield ": keep-alive\n\n"
                continue
            if item is None:
                break
            yield _event(*item)
        try:
            result = self.task.result()
        except HTTPException as error:
            detail = error.detail
            if isinstance(detail, dict):
                detail = detail.get("message", "导入失败，请稍后再试。")
            yield _event("error", {"status": error.status_code, "detail": detail})
        except asyncio.CancelledError:
            return
        except Exception:
            yield _event("error", {"status": 500, "detail": "导入失败，请稍后再试。"})
        else:
            yield _event("result", result)


class ImportJSON(Response):
    """Release the upload slot before waiting, but keep normal HTTP errors."""

    def __init__(self, task):
        self.task = task
        super().__init__(media_type="application/json")

    async def __call__(self, scope, receive, send):
        result = await connected(self.task, receive)
        if result is not None:
            await JSONResponse(result)(scope, receive, send)
