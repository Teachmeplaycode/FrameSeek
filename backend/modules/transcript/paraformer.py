"""Speech recognition through Alibaba Cloud Model Studio (百炼): paraformer-v2 file transcription.

For the web demo (ASR_BACKEND=paraformer, DASHSCOPE_API_KEY): the job's audio is squeezed to a
small mono Opus file, uploaded to Model Studio's free temporary storage (an oss:// URL that lasts
48 hours, no bucket of our own needed), transcribed as an async task, and the sentences come back
with millisecond times. Sentences longer than MAX_SECONDS are cut at punctuation using the
per-word times, so a citation points at the right few seconds.

  DASHSCOPE_API_KEY   the key (百炼 → API-KEY)
  DASHSCOPE_BASE      default https://dashscope.aliyuncs.com
  PARAFORMER_MODEL    default paraformer-v2
"""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
import math
import re
import subprocess
import tempfile
import time
import wave
from pathlib import Path

import httpx

from modules.accounts import spend
from modules.config.settings import settings
from . import timing

MODEL = "paraformer-v2"
MAX_SECONDS = 12.0   # longer sentences are cut at punctuation
POLL_INITIAL = 0.5
POLL_SECONDS = 2.0
_PLAIN_HTTP: ContextVar[httpx.AsyncClient | None] = ContextVar("paraformer_plain_http", default=None)
TIMEOUT_SECONDS = 900
BREAK = re.compile(r"[，。！？；,.!?;]$")


class ParaformerError(RuntimeError):
    pass


def key(config: dict[str, str] | None = None) -> str:
    """DASHSCOPE_API_KEY, or the same key saved under the model's name (Paraformer=…)."""
    if config is None:
        config = settings()
    return (config.get("DASHSCOPE_API_KEY") or config.get("Paraformer") or config.get("PARAFORMER_API_KEY") or "").strip()


def squeeze(wav: Path, out: Path) -> Path:
    """Mono 16 kHz Opus at 24 kb/s: a 10-minute video is under 2 MB to upload."""
    from modules.runtime.subproc import no_window_kwargs

    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-threads", "1", "-i", str(wav), "-ac", "1", "-ar", "16000",
                    "-c:a", "libopus", "-b:a", "24k", "-threads", "1", str(out)],
                   check=True, timeout=300, **no_window_kwargs())
    return out


MAX_UNTIMED_CHARS = 180
_STRONG_PUNCT_RE = re.compile(r"[。！？；!?;]+|\.(?=\s|$)|[\r\n]+")
_CLAUSE_TOKEN_RE = re.compile(r"[^，、,：:。！？；!?;.\r\n]+(?:[，、,：:。！？；!?;.\r\n]+|$)|\S+")
_ASCII_WORD_RE = re.compile(r"[A-Za-z0-9]+")
_CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff]")


def _speech_weight(piece: str) -> float:
    cjk = len(_CJK_CHAR_RE.findall(piece))
    words = sum(max(1.0, len(m.group(0)) * 0.35) for m in _ASCII_WORD_RE.finditer(piece))
    strong = 0.6 if _STRONG_PUNCT_RE.search(piece) else (0.3 if re.search(r"[，、,：:]", piece) else 0.0)
    return max(0.4, cjk + words + strong)


def _subdivide_long_clause(clause: str, max_chars: int) -> list[str]:
    text = clause.strip()
    if len(text) <= max_chars:
        return [text] if text else []
    # Prefer breaking on whitespace when ASCII words are present; otherwise slice cleanly by char budget.
    if " " in text:
        out, cur = [], ""
        for tok in text.split(" "):
            if not tok:
                continue
            cand = f"{cur} {tok}".strip() if cur else tok
            if cur and len(cand) > max_chars:
                out.append(cur)
                cur = tok
            else:
                cur = cand
            while len(cur) > max_chars:
                out.append(cur[:max_chars])
                cur = cur[max_chars:].lstrip()
        if cur:
            out.append(cur)
        return out
    return [text[i:i + max_chars].strip() for i in range(0, len(text), max_chars) if text[i:i + max_chars].strip()]


def _split_untimed(start: float, end: float, text: str) -> list[tuple[float, float, str]]:
    """Proportionally split an untimed ASR paragraph by punctuation and spoken weight into <= MAX_SECONDS pieces."""
    span = max(0.0, end - start)
    raw_clauses = [m.group(0).strip() for m in _CLAUSE_TOKEN_RE.finditer(text) if m.group(0).strip()]
    if not raw_clauses:
        return [(start, end, text)]
    total_raw_weight = sum(_speech_weight(c) for c in raw_clauses)
    clauses: list[str] = []
    for c in raw_clauses:
        c_dur = span * (_speech_weight(c) / total_raw_weight) if span > 0 and total_raw_weight > 0 else 0.0
        if len(c) > MAX_UNTIMED_CHARS or c_dur > MAX_SECONDS:
            needed_parts = max(2, math.ceil(c_dur / (MAX_SECONDS * 0.88))) if c_dur > MAX_SECONDS else 2
            char_budget = max(4, min(MAX_UNTIMED_CHARS, math.ceil(len(c) / needed_parts)))
            clauses.extend(_subdivide_long_clause(c, char_budget))
        else:
            clauses.append(c)

    # Second pass: subdivide any individual piece whose proportional weight still exceeds MAX_SECONDS.
    if span > MAX_SECONDS and len(clauses) >= 1:
        for _ in range(3):
            total_check = sum(_speech_weight(c) for c in clauses) or 1.0
            refined: list[str] = []
            changed = False
            for c in clauses:
                if len(c) >= 4 and span * (_speech_weight(c) / total_check) > MAX_SECONDS:
                    half = max(2, math.ceil(len(c) / 2))
                    parts = _subdivide_long_clause(c, half)
                    if len(parts) > 1:
                        refined.extend(parts)
                        changed = True
                        continue
                refined.append(c)
            clauses = refined
            if not changed:
                break

    weights = [_speech_weight(c) for c in clauses]
    total_w = sum(weights) or 1.0
    grouped: list[tuple[str, float]] = []
    buf: list[str] = []
    buf_w = 0.0
    buf_chars = 0
    for clause, w in zip(clauses, weights):
        cand_dur = span * ((buf_w + w) / total_w) if span > 0 else 0.0
        if buf and (cand_dur > MAX_SECONDS or buf_chars + len(clause) > MAX_UNTIMED_CHARS):
            grouped.append(("".join(buf).strip(), buf_w))
            buf, buf_w, buf_chars = [], 0.0, 0
        buf.append(clause + (" " if clause[-1].isascii() and clause[-1] in ",.;:!?" else ""))
        buf_w += w
        buf_chars += len(clause)
        cur_dur = span * (buf_w / total_w) if span > 0 else 0.0
        if (_STRONG_PUNCT_RE.search(clause[-2:]) and cur_dur >= MAX_SECONDS * 0.45) or cur_dur >= MAX_SECONDS * 0.92:
            grouped.append(("".join(buf).strip(), buf_w))
            buf, buf_w, buf_chars = [], 0.0, 0
    if buf:
        grouped.append(("".join(buf).strip(), buf_w))

    if len(grouped) <= 1:
        return [(start, end, text)]
    pieces: list[tuple[float, float, str]] = []
    acc = 0.0
    t_prev = start
    final_total = sum(w for _, w in grouped) or 1.0
    for idx, (seg_text, w) in enumerate(grouped):
        acc += w
        t_next = end if idx == len(grouped) - 1 else round(start + span * (acc / final_total), 3)
        t_next = max(t_prev, min(end, t_next))
        if seg_text:
            pieces.append((round(t_prev, 3), round(t_next, 3), seg_text))
        t_prev = t_next
    return pieces


def split(sentence: dict) -> list[tuple[float, float, str]]:
    """One sentence as (start, end, text) pieces of at most about MAX_SECONDS, cut after punctuation."""
    start, end = sentence["begin_time"] / 1000, sentence["end_time"] / 1000
    text = (sentence.get("text") or "").strip()
    if not text:
        return []
    words = sentence.get("words") or []
    span = end - start
    if not words:
        has_internal_strong = bool(len(text) > 1 and _STRONG_PUNCT_RE.search(text[:-1].rstrip()))
        if len(text) > MAX_UNTIMED_CHARS or (span > MAX_SECONDS and (len(text) >= 48 or span > 24.0 or has_internal_strong)):
            return _split_untimed(start, end, text)
        return [(start, end, text)]
    if span <= MAX_SECONDS:
        return [(start, end, text)]
    pieces, current, begun = [], "", None
    for w in words:
        if begun is None:
            begun = w["begin_time"] / 1000
        current += (w.get("text") or "") + (w.get("punctuation") or "")
        long_enough = w["end_time"] / 1000 - begun >= MAX_SECONDS / 2
        if BREAK.search(current) and long_enough or w["end_time"] / 1000 - begun >= MAX_SECONDS:
            pieces.append((begun, w["end_time"] / 1000, current.strip()))
            current, begun = "", None
    if current.strip():
        pieces.append((begun, words[-1]["end_time"] / 1000, current.strip()))
    return pieces


def segments(result: dict) -> list[dict]:
    out = []
    for transcript in result.get("transcripts") or []:
        for sentence in transcript.get("sentences") or []:
            out += [{"start": s, "end": e, "text": t} for s, e, t in split(sentence)]
    out.sort(key=lambda s: s["start"])
    return out


async def _upload(client: httpx.AsyncClient, path: Path, model: str) -> str:
    r = await client.get("/api/v1/uploads", params={"action": "getPolicy", "model": model})
    if r.status_code != 200:
        raise ParaformerError(f"上传凭证获取失败（HTTP {r.status_code}）：{r.text[:200]}")
    policy = r.json()["data"]
    object_key = f"{policy['upload_dir']}/{path.name}"
    form = {"OSSAccessKeyId": policy["oss_access_key_id"], "Signature": policy["signature"], "policy": policy["policy"],
            "key": object_key, "x-oss-object-acl": policy["x_oss_object_acl"],
            "x-oss-forbid-overwrite": policy["x_oss_forbid_overwrite"], "success_action_status": "200"}
    oss = _PLAIN_HTTP.get()
    if oss is not None:
        with path.open("rb") as f:
            up = await oss.post(policy["upload_host"], data=form, files={"file": (path.name, f, "audio/ogg")})
    else:
        async with httpx.AsyncClient(timeout=300) as temp_oss:  # the signed form is the credential here, not our key
            with path.open("rb") as f:
                up = await temp_oss.post(policy["upload_host"], data=form, files={"file": (path.name, f, "audio/ogg")})
    if up.status_code not in (200, 204):
        raise ParaformerError(f"音频上传失败（HTTP {up.status_code}）")
    return f"oss://{object_key}"


async def _transcribe(client: httpx.AsyncClient, url: str, model: str, *, vocabulary_id: str = "") -> dict:
    parameters: dict = {"language_hints": ["zh", "en"]}
    if vocabulary_id:
        parameters["vocabulary_id"] = vocabulary_id
    r = await client.post("/api/v1/services/audio/asr/transcription",
                          headers={"X-DashScope-Async": "enable", "X-DashScope-OssResourceResolve": "enable"},
                          json={"model": model, "input": {"file_urls": [url]},
                                "parameters": parameters})
    if r.status_code != 200:
        raise ParaformerError(f"识别任务提交失败（HTTP {r.status_code}）：{r.text[:200]}")
    task = r.json()["output"]["task_id"]
    deadline = time.monotonic() + TIMEOUT_SECONDS
    delay = POLL_INITIAL
    while time.monotonic() < deadline:
        await asyncio.sleep(delay)
        delay = min(POLL_SECONDS, delay * 1.5)
        q = await client.post(f"/api/v1/tasks/{task}")
        output = q.json().get("output") or {}
        status = output.get("task_status")
        if status in ("PENDING", "RUNNING"):
            continue
        result = next((x for x in output.get("results") or [] if x.get("subtask_status") == "SUCCEEDED"), None)
        if status != "SUCCEEDED" or result is None:
            failed = next(iter(output.get("results") or []), {})
            raise ParaformerError(f"识别失败：{failed.get('code') or status} {failed.get('message') or output.get('message') or ''}".strip())
        plain = _PLAIN_HTTP.get()
        if plain is not None:
            return (await plain.get(result["transcription_url"], timeout=60)).json()
        async with httpx.AsyncClient(timeout=60) as temp_plain:  # a pre-signed link
            return (await temp_plain.get(result["transcription_url"])).json()
    raise ParaformerError("识别超时")


PART_SECONDS = 180.0   # audio longer than SPLIT_OVER is cut into pieces of about this length,
SPLIT_OVER = 300.0     # recognized side by side (one task each) instead of one after the other
MAX_PARTS = 8
QUIET_WINDOW = 8.0     # seconds either side of each cut to look for the quietest moment
QUIET_STEP = 0.2


def cut_points(samples, rate: int, duration: float) -> list[float]:
    """Where to cut: near every PART_SECONDS, at the quietest QUIET_STEP within QUIET_WINDOW,
    so a cut falls between words."""
    import numpy as np

    if duration <= SPLIT_OVER:
        return []
    parts = min(MAX_PARTS, math.ceil(duration / PART_SECONDS))
    step = int(rate * QUIET_STEP)
    cuts = []
    for k in range(1, parts):
        target = duration * k / parts
        a, b = max(0.0, target - QUIET_WINDOW), min(duration, target + QUIET_WINDOW)
        piece = samples[int(a * rate):int(b * rate)].astype(np.float32)
        n = len(piece) // step
        if n < 2:
            cuts.append(round(target, 2))
            continue
        loud = np.sqrt((piece[:n * step].reshape(n, step) ** 2).mean(axis=1))
        cuts.append(round(a + (int(loud.argmin()) + 0.5) * QUIET_STEP, 2))
    return cuts


def pieces(wav: Path, folder: Path) -> list[tuple[float, Path]]:
    """(start second, wav) for each part of `wav`; the whole file when it is short."""
    import numpy as np

    with wave.open(str(wav)) as w:
        rate, width, channels = w.getframerate(), w.getsampwidth(), w.getnchannels()
        raw = w.readframes(w.getnframes())
    if width != 2 or channels != 1:
        return [(0.0, wav)]
    samples = np.frombuffer(raw, dtype=np.int16)
    duration = len(samples) / rate
    bounds = [0.0, *cut_points(samples, rate, duration), duration]
    if len(bounds) == 2:
        return [(0.0, wav)]
    out = []
    for i, (a, b) in enumerate(zip(bounds, bounds[1:])):
        path = folder / f"part{i:02d}.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(samples[int(a * rate):int(b * rate)].tobytes())
        out.append((a, path))
    return out


async def transcribe(
    wav: Path,
    *,
    config: dict[str, str] | None = None,
    context_terms: list[str] | None = None,
) -> list[dict]:
    """[{start, end, text}] for the audio in `wav`, seconds; raises ParaformerError.
    Long audio is cut at quiet moments and the parts recognized at the same time."""
    if config is None:
        config = settings()
    api_key = key(config)
    if not api_key:
        raise ParaformerError("没有配置 DASHSCOPE_API_KEY")
    base_url = config.get("DASHSCOPE_BASE", "https://dashscope.aliyuncs.com")
    model = config.get("PARAFORMER_MODEL", MODEL)
    # Only attach DashScope vocabulary_id when explicitly configured; otherwise skip silently.
    vocabulary_id = config.get("PARAFORMER_VOCABULARY_ID", "").strip() if context_terms else ""
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        parts = await asyncio.to_thread(pieces, wav, folder)
        timing.note(parts=len(parts))
        encode_sem = asyncio.Semaphore(2)

        async def _squeeze_one(src: Path) -> Path:
            async with encode_sem:
                return await asyncio.to_thread(squeeze, src, folder / f"{src.stem}.opus")

        with timing.stage("squeeze"):
            small = await asyncio.gather(*(_squeeze_one(p) for _, p in parts))
        async with httpx.AsyncClient(base_url=base_url, timeout=60,
                                     headers={"Authorization": f"Bearer {api_key}"}) as client, \
                httpx.AsyncClient(timeout=300) as plain:
            token = _PLAIN_HTTP.set(plain)
            try:
                with timing.stage("upload"):
                    urls = await asyncio.gather(*(_upload(client, f, model) for f in small))
                with timing.stage("recognize"):
                    if vocabulary_id:
                        results = await asyncio.gather(*(_transcribe(client, u, model, vocabulary_id=vocabulary_id) for u in urls))
                    else:
                        results = await asyncio.gather(*(_transcribe(client, u, model) for u in urls))
            finally:
                _PLAIN_HTTP.reset(token)
    out = []
    for (start, _), result in zip(parts, results):
        out += [{**s, "start": round(s["start"] + start, 3), "end": round(s["end"] + start, 3)} for s in segments(result)]
    out.sort(key=lambda s: s["start"])
    spend.asr(_seconds(wav))  # priced against the day's budget
    return out


def _seconds(wav: Path) -> float:
    """The length of a WAV (0 when it can't be read: then nothing is priced)."""
    try:
        with wave.open(str(wav)) as w:
            return w.getnframes() / float(w.getframerate())
    except (OSError, wave.Error, ZeroDivisionError):
        return 0.0
