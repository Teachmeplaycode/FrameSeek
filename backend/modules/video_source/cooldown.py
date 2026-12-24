"""Process-local limits for Alcedo, following hiyufan/shizhen PR #26 (4b12ff7d)."""
from __future__ import annotations

import math
import re
import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from threading import Lock
from urllib.parse import parse_qs, urlsplit

from .base import ResolveError

WINDOW = 600
THRESHOLD = 3
COOLDOWN = 300
BACKOFF = 1.5
MAX_COOLDOWN = 1800
TRIAL_WAIT = 15

_DOMAINS = {
    "redbook": ("xiaohongshu.com", "xhslink.com", "xhslink.cn", "rednote.com"),
    "bilibili": ("bilibili.com", "b23.tv", "bili2233.cn"),
    "douyin": ("douyin.com", "iesdouyin.com", "webcast.amemv.com"),
    "xigua": ("ixigua.com",),
    "toutiao": ("toutiao.com",),
    "kuaishou": ("kuaishou.com", "chenzhongtech.com", "gifshow.com"),
}
_SHARED = {"xigua": "douyin", "toutiao": "douyin"}


def detect_source(url: str) -> str | None:
    host = (urlsplit(url).hostname or "").rstrip(".")
    for source, domains in _DOMAINS.items():
        if any(host == domain or host.endswith("." + domain) for domain in domains):
            return source
    return None


def _work_key(source: str, url: str) -> str:
    """Ignore share tokens and Bilibili parts, but distinguish works opened on a search page."""
    parsed = urlsplit(url)
    query = parse_qs(parsed.query)
    if source == "douyin":
        for key in ("modal_id", "aweme_id", "item_id", "group_id"):
            if query.get(key):
                return query[key][0]
    if source == "bilibili" and query.get("bvid"):
        return query["bvid"][0]
    path = parsed.path.rstrip("/")
    if re.search(r"/(?:video|note|explore|discovery/item|short-video|fw/photo|article)/[^/]+$", path):
        return path.rsplit("/", 1)[-1]
    if source == "douyin" and path.lstrip("/").isdigit():
        return path.lstrip("/")
    return f"{parsed.hostname}{path}"


class CoolingDown(ResolveError):
    def __init__(self, seconds: float) -> None:
        self.retry_after = max(1, math.ceil(seconds))
        super().__init__("rate_limited", f"平台连续限制访问，已暂停请求，请约 {self.retry_after} 秒后再试", retryable=True)


@dataclass
class _Gate:
    blocked: dict[str, float] = field(default_factory=dict)
    until: float | None = None
    pause: float = COOLDOWN
    probing: bool = False

    def admit(self) -> None:
        if self.until is None:
            return
        remaining = self.until - time.monotonic()
        if remaining > 0:
            raise CoolingDown(remaining)
        if self.probing:
            raise CoolingDown(TRIAL_WAIT)
        self.probing = True

    def finish(self, work: str, error: BaseException | None) -> _Gate:
        if error is None:
            self.blocked.clear()
            return _Gate() if self.probing else self
        if not isinstance(error, ResolveError) or error.code not in ("rate_limited", "blocked"):
            self.probing = False  # Inconclusive trial, including cancellation.
            return self
        now = time.monotonic()
        if not self.probing:
            self.blocked = {key: at for key, at in self.blocked.items() if now - at < WINDOW}
            self.blocked[work] = now
            if len(self.blocked) < THRESHOLD:
                return self
        return _Gate(until=now + self.pause, pause=min(MAX_COOLDOWN, self.pause * BACKOFF))


_lock = Lock()
_gates: dict[str, _Gate] = {}
_work: ContextVar[str | None] = ContextVar("alcedo_work", default=None)


def identify(work: str) -> None:
    """Override the URL key when the resolver recognizes a canonical work ID."""
    if work and _work.get() is not None:
        _work.set(work)


@contextmanager
def guard(source: str | None, url: str) -> Iterator[None]:
    if source not in _DOMAINS:
        yield
        return
    key = _SHARED.get(source, source)
    work = _work_key(key, url)
    with _lock:
        gate = _gates.setdefault(key, _Gate())
        gate.admit()
    token = _work.set(work)
    error = None
    try:
        yield
    except BaseException as exc:
        error = exc
        raise
    finally:
        with _lock:
            # Replacing a gate on transitions makes old in-flight results harmless.
            if _gates.get(key) is gate:
                _gates[key] = gate.finish(_work.get() or work, error)
        _work.reset(token)


def reset() -> None:
    with _lock:
        _gates.clear()
