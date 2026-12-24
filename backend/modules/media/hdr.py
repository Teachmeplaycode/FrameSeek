"""HDR video (HLG / PQ) shown with ordinary brightness and BT.709 colour.

A GIF, a JPEG frame and an 8-bit H.264 clip are all displayed as SDR: HDR pixels copied into them as
they are look grey and washed out. The fix is a tone-mapping chain appended after the scale filter
(fewer pixels to compute in floating point), only for video whose stream says it is HDR.

  detect(url, headers)   the HDR transfer of a file or address ("" for SDR), read once by ffprobe
  known(url)             the same from memory only, for callers that must not add a request
  tone_map(transfer)     the filter chain, "" for SDR or when this ffmpeg can't do it

The chain and its constants are ported from github.com/hiyufan/shizhen, src/qiuyuantu/convert/ffmpeg.py
(MIT, Copyright (c) 2026 hiyufan).
"""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import threading
from collections import OrderedDict

from modules.runtime.subproc import no_window_kwargs

log = logging.getLogger(__name__)

HLG = "arib-std-b67"
PQ = "smpte2084"
TRANSFERS = (HLG, PQ)
# The output's own labels, so a player doesn't treat the converted picture as HDR again.
COLOR_TAGS = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
WHITE = 203           # nits: HDR reference white (BT.2408), which becomes SDR's white
PEAK = 1000 / WHITE   # highlights are rolled off up to 1000 nits
PROBE_TIMEOUT = 10    # seconds
CACHE_MAX = 256

_cache: OrderedDict[object, str] = OrderedDict()
_cache_lock = threading.Lock()
_local_probe = threading.Lock()  # frames of one upload start together: one probe serves them all
_filters_lock = threading.Lock()
_filters: bool | None = None


def _key(url: str) -> object | None:
    """What a result is remembered under: an address, or a file as it is now. None: no such file."""
    if "://" in url:
        return url
    try:
        info = os.stat(url)
    except OSError:
        return None
    return url, info.st_mtime_ns, info.st_size


def _recall(key: object | None) -> str | None:
    with _cache_lock:
        if key is None or key not in _cache:
            return None
        _cache.move_to_end(key)
        return _cache[key]


def _remember(key: object, transfer: str) -> str:
    with _cache_lock:
        _cache[key] = transfer
        _cache.move_to_end(key)
        while len(_cache) > CACHE_MAX:
            _cache.popitem(last=False)
    return transfer


def _probe(url: str, headers: dict[str, str] | None, timeout: float) -> str | None:
    """The picture's HDR transfer, "" for anything else, None when it couldn't be read."""
    args = ["ffprobe", "-v", "error", "-select_streams", "V:0",  # V: a cover picture is not the video
            "-show_entries", "stream=color_transfer", "-of", "default=nw=1:nk=1"]
    if "://" in url:
        args += ["-rw_timeout", str(int(timeout * 1_000_000)),
                 "-headers", "".join(f"{k}: {v}\r\n" for k, v in (headers or {}).items())]
    try:
        done = subprocess.run([*args, url], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=timeout, check=False, **no_window_kwargs())
    except (OSError, subprocess.TimeoutExpired):
        return None
    if done.returncode != 0:
        return None
    found = done.stdout.decode(errors="replace").split()
    return found[0] if found and found[0] in TRANSFERS else ""


def _detect(url: str, headers: dict[str, str] | None, timeout: float) -> str:
    key = _key(url)
    if key is None:
        return ""
    if "://" in url:
        found = _probe(url, headers, timeout)
        return "" if found is None else _remember(key, found)  # an address may answer next time
    with _local_probe:
        found = _recall(key)
        return found if found is not None else _remember(key, _probe(url, None, timeout) or "")


def known(url: str) -> str | None:
    """The transfer if it was read before ("" = SDR); None when unknown. Never starts a process."""
    return _recall(_key(url))


async def detect(url: str, headers: dict[str, str] | None = None, timeout: float = PROBE_TIMEOUT) -> str:
    """"arib-std-b67" (HLG), "smpte2084" (PQ), or "" for SDR and for what can't be read."""
    found = known(url)
    return found if found is not None else await asyncio.to_thread(_detect, url, headers, timeout)


def can_tone_map() -> bool:
    """Whether this ffmpeg has zscale (a build option) and tonemap; asked once per process."""
    global _filters
    with _filters_lock:
        if _filters is None:
            try:
                listed = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, timeout=15, check=False, **no_window_kwargs()).stdout
            except (OSError, subprocess.TimeoutExpired):
                return False  # not an answer about the filters: ask again next time
            names = {parts[1] for line in listed.decode(errors="replace").splitlines() if len(parts := line.split()) > 1}
            _filters = {"zscale", "tonemap"} <= names
            if not _filters:
                log.warning("ffmpeg 没有 zscale / tonemap 滤镜，HDR 视频转换后颜色会偏灰")
        return _filters


def chain(transfer: str) -> str:
    """The filters from HDR to BT.709 with a leading comma, to follow a scale; "" for SDR."""
    if transfer not in TRANSFERS:
        return ""
    return (f",zscale=pin=bt2020:tin={transfer}:min=bt2020nc:p=bt709:t=linear:m=gbr:r=pc:npl={WHITE},format=gbrpf32le"
            f",tonemap=mobius:desat=0:peak={PEAK:.3f}"
            ",zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p")


async def tone_map(transfer: str | None) -> str:
    """chain(transfer) when this ffmpeg can run it, else "" (converted as before: greyer, but it works)."""
    if transfer not in TRANSFERS or not await asyncio.to_thread(can_tone_map):
        return ""
    return chain(transfer)
