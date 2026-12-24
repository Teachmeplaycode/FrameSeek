"""Job-scoped ASR diagnostics. Never serialize model inputs, exception text or provider payloads."""
from __future__ import annotations

import math
import re
import time
import uuid
from collections import Counter
from collections.abc import Callable
from contextlib import contextmanager
from contextvars import ContextVar

from modules.runtime import log
from .audio import RATE

_ENGINES = {"qwen-cloud", "qwen-local", "groq", "paraformer", "mlx", "faster-whisper"}
_ERRORS = {"timeout", "auth", "rate_limit", "server", "network", "empty", "invalid_timestamp",
           "invalid_response", "unavailable", "interrupted", "forbidden", "read", "unknown"}
_TERMINAL = {"success", "silence", "failed"}
_ACTIVE = {"preparing", "running", "retry", "fallback"}
_CURRENT: ContextVar[Run | None] = ContextVar("asr_diagnostics", default=None)


def _choice(value, allowed, default="unknown"):
    return value if isinstance(value, str) and value in allowed else default


def _number(value, default=None):
    return value if type(value) in (float, int) and 0 <= value <= 1e12 and math.isfinite(value) else default


def _integer(value, default=None):
    return value if type(value) is int and _number(value) is not None else default


def _http(value):
    return value if 100 <= _integer(value, 0) <= 599 else None


def _step(row):
    """Only these closed fields can cross the provider / stored-record boundary."""
    return {
        "status": _choice(row.get("status"), _ACTIVE | _TERMINAL | {"pending"}, "pending"),
        "engine": _choice(row.get("engine"), _ENGINES),
        "attempts": _integer(row.get("attempts")),
        "elapsed_ms": _integer(row.get("elapsed_ms")),
        "error": _choice(row["error"], _ERRORS) if row.get("error") is not None else None,
        "http_status": _http(row.get("http_status")),
        "blocked": row.get("blocked") is True,
    }


def _read(row):
    return {
        "start": 0, "end": _number(row.get("end")),
        "status": _choice(row.get("status"), {"running", "success", "partial", "gaps", "failed"}, "pending"),
        "attempts": _integer(row.get("attempts")), "elapsed_ms": _integer(row.get("elapsed_ms")),
        "error": _choice(row["error"], _ERRORS) if row.get("error") is not None else None,
    }


class Run:
    """One run per job, updated on the event loop. Summaries stay bounded as chunks accumulate."""

    def __init__(self, job_id: str | None):
        self.job_id = job_id if isinstance(job_id, str) and re.fullmatch(r"[\w-]{1,128}", job_id) else None
        self.run_id = uuid.uuid4().hex[:12]
        self.requested_engine = "unknown"
        self.read = _read({})
        self.retained = False
        self.planned = 0
        self._parts = {}
        self._counts = Counter()
        self._frames = Counter()
        self._starts = {}
        self._notify: Callable | None = None
        self._silent = False
        self._recognition_started = None
        self._fallbacks = []
        self._closed = False

    @contextmanager
    def bind(self, notify):
        token = _CURRENT.set(self)
        self._notify = notify
        try:
            yield
        finally:
            self._notify = None
            self._closed = True
            _CURRENT.reset(token)

    def summary(self) -> dict:
        counts = {key: self._counts[key] for key in ("preparing", "running", "success", "silence", "failed", "cached")}
        counts["total"] = max(self.planned, len(self._parts))
        counts["pending"] = counts["total"] - len(self._parts) + self._counts["pending"]
        return {
            "version": 1, "job_id": self.job_id, "run_id": self.run_id, "requested_engine": self.requested_engine,
            "read": self.read.copy(), "retained": self.retained, "counts": counts,
            "engines": {k: round(v / RATE, 6) for k, v in self._frames.items() if v > 0},
        }

    def as_dict(self) -> dict:
        return {**self.summary(), "chunks": [
            {**part, "events": [step.copy() for step in part["events"]]}
            for part in sorted(self._parts.values(), key=lambda row: row["start"])
        ]}

    def read_result(self):
        """The audio reader reports one source interval. Its extent is unknown on failure."""
        read = _read(self.read)
        key = f"0-{round(read['end'] * RATE)}" if read["end"] else None
        log.event("asr.read", job_id=self.job_id, run_id=self.run_id,
                  requested_engine=self.requested_engine, chunk_id=key, **read)
        self._recognition_started = time.monotonic()

    def _put(self, start: int, end: int, part: dict) -> None:
        key = f"{start}-{end}"
        previous = self._parts.get(key)
        part.update(chunk_id=key, start=start / RATE, end=end / RATE)
        # A retry replaces one interval. Repeated notifications must not add another interval.
        for row, delta in ((previous, -1), (part, 1)):
            if row is None:
                continue
            status = row["status"]
            self._counts["running" if status in {"retry", "fallback"} else status] += delta
            self._counts["cached"] += delta * row["cached"]
            if status == "success":
                self._frames[row["engine"]] += delta * (end - start)
        self._parts[key] = part

    @classmethod
    def restore(cls, payload, job_id=None, interrupted=False) -> Run | None:
        if not isinstance(payload, dict) or payload.get("version") != 1:
            return None
        run = cls(payload.get("job_id"))
        if job_id is not None and run.job_id != job_id:
            return None
        run_id = payload.get("run_id")
        run.run_id = run_id if isinstance(run_id, str) and re.fullmatch(r"[a-f0-9]{12}", run_id) else None
        run._closed = True
        run.requested_engine = _choice(payload.get("requested_engine"), _ENGINES)
        run.retained = payload.get("retained") is True
        if isinstance(payload.get("read"), dict):
            run.read = _read(payload["read"])
            if interrupted and run.read["status"] == "running":
                run.read.update(status="failed", error="interrupted")
        if isinstance(payload.get("counts"), dict):
            run.planned = _integer(payload["counts"].get("total"), 0)
        for row in payload["chunks"] if isinstance(payload.get("chunks"), list) else []:
            if not isinstance(row, dict):
                continue
            start = round(_number(row.get("start"), 0) * RATE)
            end = round(_number(row.get("end"), 0) * RATE)
            if start >= end or row.get("chunk_id") != f"{start}-{end}":
                continue
            part = _step(row)
            if interrupted and part["status"] in _ACTIVE:
                part.update(status="pending", error="interrupted", http_status=None)
            events = row.get("events")
            part["cached"] = row.get("cached") is True
            part["events"] = [_step(e) for e in events if isinstance(e, dict)] if isinstance(events, list) else []
            run._put(start, end, part)
        return run

    def update(self, start: int, end: int, status: str, *, cached=False, **info) -> None:
        key = f"{start}-{end}"
        previous = self._parts.get(key, {})
        if start >= end or self._closed or previous.get("status") in {"success", "silence"}:
            return
        was_cached = status == "cached" or cached is True
        if status == "cached":
            status = "success"
        part = _step({**info, "status": status})
        if not info.get("engine"):
            part["engine"] = previous.get("engine") if previous.get("engine") in _ENGINES else self.requested_engine
        now = time.monotonic()
        if part["elapsed_ms"] is None:
            part["elapsed_ms"] = round((now - self._starts.setdefault(key, now)) * 1000)
        if part["attempts"] is None:
            part["attempts"] = 0 if was_cached or status == "preparing" else max(1, previous.get("attempts") or 0)
        # The provider may reject credentials or instruct us to stop an entire batch.
        # The HTTP response in that case belongs to a previous request, not this interval.
        part["blocked"] = bool(part["http_status"] and part["attempts"] == 0)
        if not part["error"] and not part["http_status"]:
            part["error"], part["http_status"] = previous.get("error"), previous.get("http_status")
            part["blocked"] = previous.get("blocked", False)
        events = list(previous.get("events", []))
        if status in {"retry", "fallback"}:
            events.append(part.copy())
        part.update(events=events, cached=was_cached)
        self._put(start, end, part)
        event = {k: v for k, v in part.items() if k != "events"}
        log.event("asr.chunk", job_id=self.job_id, run_id=self.run_id, requested_engine=self.requested_engine, **event)
        if self._notify:
            self._notify(event)

    def finish(self, status, stages, exc=None):
        """Whole-track engines have one outcome; never invent chunks for work not attempted."""
        if self.read["status"] == "failed":
            self.read_result()
        if status == "failed":
            for part in list(self._parts.values()):
                if part["status"] in _ACTIVE:
                    self._put(round(part["start"] * RATE), round(part["end"] * RATE),
                              {**part, "status": "pending", "error": "interrupted", "http_status": None})
        if self._parts or self.planned or not self.read.get("end") or "asr_ms" not in stages:
            return
        end = round(self.read["end"] * RATE)
        for attempt, fallback in enumerate(self._fallbacks, 1):
            self.update(0, end, "fallback", attempts=attempt, **fallback)
        silence = self._silent or stages.get("vad_reason") == "no_speech"
        outcome = "failed" if status == "failed" else "silence" if silence else "success"
        self.update(0, end, outcome, engine=stages.get("asr_fallback"), elapsed_ms=stages["asr_ms"],
                    attempts=0 if silence else len(self._fallbacks) + 1,
                    error=getattr(exc, "category", "unknown") if exc else None,
                    http_status=getattr(exc, "http_status", None))


def job_id():
    run = _CURRENT.get()
    return run.job_id if run else None


def requested(backend):
    if (run := _CURRENT.get()) and not run._closed:
        run.requested_engine = _choice(backend, _ENGINES)


def plan(count):
    if (run := _CURRENT.get()) and not run._closed:
        run.planned = _integer(count, 0)


def record(chunk, status, *, engine=None, error=None, http_status=None, elapsed_ms=None, attempts=None, cached=False):
    if run := _CURRENT.get():
        start = round(chunk.offset * RATE)
        run.update(start, start + chunk.frames, status, engine=engine, error=error, http_status=http_status,
                   elapsed_ms=elapsed_ms, attempts=attempts, cached=cached)


def whole_fallback(engine, *, error=None, http_status=None):
    if (run := _CURRENT.get()) and not run._closed:
        started = run._recognition_started
        elapsed = round((time.monotonic() - started) * 1000) if started is not None else None
        run._fallbacks.append(dict(engine=engine, error=error, http_status=http_status, elapsed_ms=elapsed))


def whole_silence():
    if (run := _CURRENT.get()) and not run._closed:
        run._silent = True
