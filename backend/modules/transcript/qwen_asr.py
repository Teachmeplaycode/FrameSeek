"""Recorded-audio transcription with Qwen AI Platform's Qwen-Audio-ASR."""
from __future__ import annotations

import asyncio
import base64
from difflib import SequenceMatcher
import json
import re
from pathlib import Path

import httpx

from modules.accounts import spend
from ..llm.client import LLMConfig, LLMError, origin_of
from modules.config.llm_protocol import PRESETS, endpoint_parts, preset_name
from . import paraformer, timing
from .audio import RATE
from .cloud import Chunk, CloudASRError, recognize_wav

BASE_URL = "https://maas.qianwenaiapi.com"
ENDPOINT = "/api/v1/services/aigc/multimodal-generation/generation"
DEFAULT_MODEL = "qwen-audio-3.1-asr-flash"
DURATION_MODEL = "qwen-audio-3.0-asr-flash"
MISSING_KEY = "请在设置中填写千问语音转写 API Key，或配置同一千问平台的问答或视觉密钥"
RETRY_DELAY = 0.5
MAX_RETRY_DELAY = 3
TRANSIENT_STATUS = {408, 429, 500, 502, 503, 504}
HTTP_MESSAGES = {
    400: "千问拒绝了音频或请求参数（HTTP 400），请检查模型和语种设置后重试",
    401: "千问语音转写鉴权失败，请检查 API Key 或模型权限",
    403: "千问语音转写鉴权失败，请检查 API Key 或模型权限",
    404: "千问语音转写模型不可用（HTTP 404），请检查模型设置",
    429: "千问语音转写请求受限，请稍后重试",
}
PAUSE_MS = 2000


class QwenASRError(CloudASRError):
    """A safe, provider-specific transcription error."""

    def __init__(self, message: str, *, retry_after: float | None = None,
                 http_status: int | None = None, chunk_offset: float | None = None):
        super().__init__(message)
        self.retry_after = retry_after
        self.http_status = http_status
        self.chunk_offset = chunk_offset


def _retry_delay(response: httpx.Response) -> float | None:
    if response.status_code not in TRANSIENT_STATUS:
        return None
    try:
        delay = float(response.headers.get("retry-after", RETRY_DELAY))
    except ValueError:
        return None  # leave longer or unrecognized provider waits to a later manual retry
    return max(RETRY_DELAY, delay) if 0 <= delay <= MAX_RETRY_DELAY else None


def _model_key(config: dict[str, str], prefix: str) -> str:
    preset = PRESETS.get(preset_name(config, prefix))
    base = config.get(f"{prefix}_BASE_URL", "").strip() or (preset[1] if preset else "")
    try:
        endpoint, _ = endpoint_parts(base, allow_api_version=True)
        if origin_of(endpoint) != origin_of(BASE_URL):
            return ""
        # Suppress the chat client's legacy fall-through to a DeepSeek key.
        llm = LLMConfig.from_env({**config, "DEEPSEEK_API_KEY": ""}, prefix=prefix, require_model=False)
    except (LLMError, OSError, ValueError):
        return ""
    return llm.api_key if llm.provider == "openai" else ""


def key(config: dict[str, str]) -> str:
    dedicated = config.get("QWEN_ASR_API_KEY", "").strip()
    if dedicated:
        return dedicated
    chat = _model_key(config, "LLM")
    if chat or config.get("VISION_MODE", "").strip().lower() != "separate":
        return chat
    return _model_key(config, "VISION")


def model_name(config: dict[str, str]) -> str:
    return config.get("QWEN_ASR_MODEL", "").strip() or DEFAULT_MODEL


def _valid_bounds(start, end, duration_ms: float) -> bool:
    # Bound numeric millisecond values while allowing the existing tolerance for audio padding.
    return (type(start) in (int, float) and type(end) in (int, float)
            and 0 <= start < end <= duration_ms + 1000 and start < duration_ms)


def _timed_words(text: str, rows, duration_ms: float) -> list[dict]:
    """Accept word timings only if they account for all the sentence text, including punctuation."""
    if not isinstance(rows, list):
        return []
    cursor, words = 0, []
    for word in rows:
        if not isinstance(word, dict):
            return []
        word_text, punctuation = word.get("text"), word.get("punctuation") or ""
        if not isinstance(word_text, str) or not isinstance(punctuation, str):
            return []
        token = word_text + punctuation
        index = text.find(token, cursor)
        first, last = word.get("begin_time"), word.get("end_time")
        if (not word_text or index < 0 or text[cursor:index].strip() or word.get("fixed") is False
                or not _valid_bounds(first, last, duration_ms)):
            return []
        if words and (first < words[-1]["begin_time"] or last < words[-1]["end_time"]):
            return []
        next_cursor = index + len(token)
        words.append({"begin_time": first, "end_time": last, "text": text[cursor:next_cursor]})
        cursor = next_cursor
    return [] if text[cursor:].strip() else words


def _word_identity(word: dict) -> tuple:
    return word["begin_time"], word["end_time"], word["text"].strip()


_NORM_CHAR_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")
_LEADING_TRIM_RE = re.compile(r"^[\s,，、。！？；;：:.!?]+")


def _norm_with_map(text: str) -> tuple[str, list[int]]:
    chars, indices = [], []
    for idx, ch in enumerate(text):
        if _NORM_CHAR_RE.match(ch):
            chars.append(ch.lower())
            indices.append(idx)
    return "".join(chars), indices


def _untimed_uncovered_suffix(sentence: dict, completed: list[dict]) -> dict | None:
    """Trim or drop overlapping same-start finals when word-level timestamps are absent (#213)."""
    cur = sentence
    for earlier in completed:
        text = cur.get("text")
        e_text = earlier.get("text")
        s_start, s_end = cur.get("begin_time"), cur.get("end_time")
        e_start, e_end = earlier.get("begin_time"), earlier.get("end_time")
        if (not isinstance(text, str) or not isinstance(e_text, str)
                or type(s_start) not in (int, float) or type(s_end) not in (int, float)
                or type(e_start) not in (int, float) or type(e_end) not in (int, float)):
            continue
        if abs(s_start - e_start) > 2500 and min(s_end, e_end) - max(s_start, e_start) <= 0:
            continue
        s_norm, s_map = _norm_with_map(text)
        e_norm, _ = _norm_with_map(e_text)
        if not s_norm or not e_norm:
            continue
        if len(s_norm) <= len(e_norm) and len(s_norm) >= 4:
            if SequenceMatcher(None, s_norm, e_norm[:len(s_norm)]).ratio() >= 0.85:
                return None
            continue
        if len(e_norm) < 4 or len(s_norm) <= len(e_norm):
            continue
        # Test best prefix cut around len(e_norm) to tolerate minor ASR punctuation/character drift
        best_len = len(e_norm)
        best_ratio = SequenceMatcher(None, e_norm, s_norm[:best_len]).ratio()
        delta = max(2, min(16, len(e_norm) // 10))
        for cand_len in (max(4, len(e_norm) - delta), min(len(s_norm), len(e_norm) + delta)):
            if cand_len != best_len:
                r = SequenceMatcher(None, e_norm, s_norm[:cand_len]).ratio()
                if r > best_ratio:
                    best_ratio, best_len = r, cand_len
        if best_ratio < 0.82:
            continue
        if best_len >= len(s_norm):
            return None
        raw_cut = s_map[best_len - 1] + 1
        tail = _LEADING_TRIM_RE.sub("", text[raw_cut:]).strip()
        if not tail:
            return None
        if s_start <= e_end < s_end - 200:
            new_begin = e_end
        else:
            new_begin = round(s_start + (s_end - s_start) * (raw_cut / max(1, len(text))), 1)
        cur = {"begin_time": new_begin, "end_time": s_end, "text": tail, "words": []}
    return cur


def _uncovered_suffix(sentence: dict, completed: list[dict], duration: float) -> dict | None:
    """Trim exact timed prefixes (or untimed overlapping prefixes) already finalized at this start."""
    text = sentence.get("text")
    if not completed or not isinstance(text, str):
        return sentence
    duration_ms = duration * 1000
    words = _timed_words(text, sentence.get("words"), duration_ms)
    if not words:
        return _untimed_uncovered_suffix(sentence, completed)
    identities = [_word_identity(word) for word in words]
    covered = 0
    for earlier in completed:
        prefix = _timed_words(earlier["text"], earlier.get("words"), duration_ms)
        count = len(prefix)
        if not covered < count <= len(words):
            continue
        if identities[:count] == [_word_identity(word) for word in prefix]:
            if count == len(words) or words[count]["begin_time"] >= prefix[-1]["end_time"]:
                covered = count
    if not covered:
        return sentence
    if covered == len(words):
        return None
    tail = words[covered:]
    return {"begin_time": tail[0]["begin_time"], "end_time": tail[-1]["end_time"],
            "text": "".join(word["text"] for word in tail), "words": tail}


def _complete_text(text: str) -> str:
    return "".join(text.split()).rstrip("，。！？；,.!?;")


def _prefer_fixed_finals(rows: list[dict], duration: float) -> list[dict]:
    """Use a later fixed word sequence when it fully covers an earlier provisional sentence."""
    fixed_by_start, chosen = {}, []
    for row in reversed(rows):
        text, start = row.get("text"), row.get("begin_time")
        if isinstance(text, str) and type(start) in (int, float):
            words = row.get("words")
            unstable = isinstance(words, list) and any(
                isinstance(word, dict) and word.get("fixed") is False for word in words
            )
            if unstable:
                spoken = _complete_text(text)
                if spoken and spoken in fixed_by_start.get(start, ()):
                    continue
            elif fixed := _timed_words(text, words, duration * 1000):
                if fixed[0]["begin_time"] == start:
                    covered = fixed_by_start.setdefault(start, set())
                    prefix = ""
                    for word in fixed:
                        prefix += word["text"]
                        covered.add(_complete_text(prefix))
        chosen.append(row)
    return chosen[::-1]


def _split_at_word_pauses(words: list[dict]) -> list[dict]:
    pieces, start = [], 0
    for index in range(1, len(words) + 1):
        if index < len(words) and words[index]["begin_time"] - words[index - 1]["end_time"] < PAUSE_MS:
            continue
        group = words[start:index]
        pieces.append({
            "begin_time": group[0]["begin_time"], "end_time": group[-1]["end_time"],
            "text": "".join(word["text"] for word in group), "words": group,
        })
        start = index
    return pieces


def _split_sentence(sentence: dict, duration: float) -> list[tuple[float, float, str]]:
    text = sentence.get("text")
    if not isinstance(text, str) or not text.strip():
        return []
    start, end = sentence.get("begin_time"), sentence.get("end_time")
    duration_ms = duration * 1000
    valid = _valid_bounds(start, end, duration_ms)
    words = _timed_words(text, sentence.get("words"), duration_ms)
    if not valid:
        if not words:
            raise QwenASRError("千问语音转写返回了无效的时间戳")
        start, end = words[0]["begin_time"], words[-1]["end_time"]
    elif words and (words[0]["begin_time"] < start or words[-1]["end_time"] > end):
        words = []
    pieces = _split_at_word_pauses(words)
    if len(pieces) < 2:
        pieces = [{"text": text, "begin_time": start, "end_time": end, "words": words}]
    result = [part for piece in pieces for part in paraformer.split(piece)]
    return [(first, min(last, duration), line) for first, last, line in result if first < duration]


async def _payloads(response: httpx.Response):
    kind = response.headers.get("content-type", "").split(";", 1)[0]
    if kind == "application/json":
        # Qwen-Audio 3.0 answers short clips with JSON even when SSE was requested.
        await response.aread()
        yield response.json()
    elif kind == "text/event-stream":
        async for line in response.aiter_lines():
            if line.startswith("data:"):
                data = line.removeprefix("data:").strip()
                if data == "[DONE]":
                    break
                if data:
                    yield json.loads(data)
    else:
        raise QwenASRError("千问语音转写返回了不支持的响应格式")


async def _no_recognized_words(response: httpx.Response) -> bool:
    """Recognize the provider's explicit no-speech response for a completed chunk."""
    try:
        async for event in _payloads(response):
            return (isinstance(event, dict) and event.get("code") == "CLIENT_ERROR"
                    and event.get("message") == "ASR_RESPONSE_HAVE_NO_WORDS")
    except (QwenASRError, httpx.HTTPError, ValueError):
        pass
    return False


def _record_usage(model: str, usage: dict, duration: float) -> None:
    seconds = usage.get("duration")
    reported_seconds = type(seconds) in (int, float) and 0 <= seconds <= 300
    if model == DURATION_MODEL:
        billable = seconds if reported_seconds else duration
        yuan = billable * 0.00022
    else:
        incoming, outgoing = usage.get("input_tokens"), usage.get("output_tokens")
        if not (type(incoming) is int and incoming >= 0 and type(outgoing) is int and outgoing >= 0):
            return  # Token-priced model. Do not estimate missing token counts.
        yuan = (incoming * 0.8 + outgoing * 2.7) / 1_000_000
    spend.record("asr", yuan, seconds if reported_seconds else duration)


async def _recognize(
    client: httpx.AsyncClient,
    model: str,
    language: str,
    chunk: Chunk,
    *,
    context_terms: list[str] | None = None,
) -> tuple[list[dict], int]:
    encoded = (await asyncio.to_thread(base64.b64encode, chunk.wav)).decode("ascii")
    parameters: dict = {"format": "wav", "sample_rate": str(RATE)}
    if language and language != "auto":
        parameters["language_hints"] = [language]
    if context_terms:
        parameters["asr_options"] = {"corpus": {"text": "、".join(context_terms)}}
    body = {
        "model": model, "parameters": parameters,
        "input": {"messages": [{"role": "user", "content": [
            {"type": "input_audio", "input_audio": {"data": f"data:audio/wav;base64,{encoded}"}},
        ]}]},
    }
    try:
        return await _request(client, model, chunk, body)
    except QwenASRError as exc:
        if exc.retry_after is None:
            raise
        await asyncio.sleep(exc.retry_after)
    return await _request(client, model, chunk, body)


async def _request(client: httpx.AsyncClient, model: str, chunk: Chunk, body: dict) -> tuple[list[dict], int]:
    finals, pending, usage = {}, set(), {}
    saw_output = saw_speech = False
    try:
        async with asyncio.timeout(180), client.stream("POST", ENDPOINT, json=body) as response:
            if not response.is_success:
                status = response.status_code
                if status == 400 and await _no_recognized_words(response):
                    return [], 0
                message = HTTP_MESSAGES.get(status, f"千问语音转写请求失败（HTTP {status}）")
                raise QwenASRError(message, retry_after=_retry_delay(response),
                                   http_status=status, chunk_offset=chunk.offset)
            async for event in _payloads(response):
                if not isinstance(event, dict) or event.get("code"):
                    raise QwenASRError("千问语音转写未能完成，请检查模型和 API Key")
                if isinstance(event.get("usage"), dict):
                    usage.update(event["usage"])
                output = event.get("output")
                if not isinstance(output, dict):
                    continue
                saw_output = True
                saw_speech = saw_speech or bool(output.get("text"))
                rows = output.get("sentences") or [output.get("sentence")]
                for sentence in rows:
                    if not isinstance(sentence, dict):
                        continue
                    identity = (sentence.get("channel_id", 0), sentence.get("sentence_id"))
                    if identity[1] is None:
                        identity = (identity[0], sentence.get("begin_time"))
                    if sentence.get("sentence_end") is True:
                        pending.discard(identity)
                        finals[identity] = sentence
                    elif sentence.get("text"):
                        pending.add(identity)
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
        raise QwenASRError("无法连接千问语音转写，请重试", retry_after=RETRY_DELAY) from None
    except (TimeoutError, httpx.TimeoutException):
        raise QwenASRError("千问语音转写超时，请重试") from None
    except (httpx.HTTPError, ValueError, TypeError):
        raise QwenASRError("千问语音转写连接中断或返回无效结果，请重试") from None
    _record_usage(model, usage, chunk.duration)
    if not saw_output or pending or (saw_speech and not finals):
        raise QwenASRError("千问语音转写返回的结果不完整，请重试")
    segments, invalid_rows = [], 0
    completed_by_start = {}
    completed_all: list[dict] = []
    duration_ms = chunk.duration * 1000
    for sentence in _prefer_fixed_finals(list(finals.values()), chunk.duration):
        start_ms = sentence.get("begin_time")
        has_words = bool(isinstance(sentence.get("text"), str)
                         and _timed_words(sentence["text"], sentence.get("words"), duration_ms))
        if has_words:
            earlier = completed_by_start.get(start_ms, []) if type(start_ms) in (int, float) else []
        else:
            earlier = completed_all
        uncovered = _uncovered_suffix(sentence, earlier, chunk.duration)
        if uncovered is None:
            continue
        try:
            pieces = _split_sentence(uncovered, chunk.duration)
        except QwenASRError:
            invalid_rows += 1
            continue
        if pieces and type(start_ms) in (int, float):
            completed_by_start.setdefault(start_ms, []).append(sentence)
            completed_all.append(sentence)
        segments.extend({"start": round(chunk.offset + start, 3), "end": round(chunk.offset + end, 3), "text": text}
                        for start, end, text in pieces)
    if saw_speech and not segments and not invalid_rows:
        raise QwenASRError("千问语音转写返回的结果不完整，请重试")
    return sorted(segments, key=lambda segment: segment["start"]), invalid_rows


async def transcribe(
    path: Path,
    *,
    config: dict[str, str],
    transport: httpx.AsyncBaseTransport | None = None,
    segments: list[tuple[float, float]] | None = None,
    context_terms: list[str] | None = None,
) -> list[dict]:
    api_key = key(config)
    if not api_key:
        raise QwenASRError(MISSING_KEY)
    model = model_name(config)
    if model not in {DEFAULT_MODEL, DURATION_MODEL}:
        raise QwenASRError("请选择帧寻支持的千问语音转写模型")
    language = config.get("ASR_LANGUAGE", "auto").strip()
    invalid_rows = silent_chunks = 0
    async with httpx.AsyncClient(base_url=BASE_URL, timeout=120, transport=transport,
                                 headers={"Authorization": f"Bearer {api_key}", "X-DashScope-SSE": "enable"}) as client:
        async def recognize(chunk: Chunk) -> list[dict]:
            nonlocal invalid_rows, silent_chunks
            # cloud.recognize_wav prepares mono 16-bit PCM with the samples at the end of the WAV.
            # Exact digital silence can get HTTP 400 in place of an empty transcript.
            pcm_bytes = chunk.frames * 2
            if chunk.wav.count(b"\0", -pcm_bytes) == pcm_bytes:
                silent_chunks += 1
                return []
            segments, dropped = await _recognize(client, model, language, chunk, context_terms=context_terms)
            invalid_rows += dropped
            return segments

        try:
            segments = await recognize_wav(path, recognize, segments=segments)
        except QwenASRError as exc:
            if exc.http_status is not None:
                timing.note(qwen_http_status=exc.http_status, qwen_failed_chunk_offset_s=exc.chunk_offset)
            raise
        finally:
            if silent_chunks:
                timing.note(qwen_silent_chunks=silent_chunks)
    if invalid_rows:
        timing.note(qwen_invalid_rows=invalid_rows)
        if not segments:
            raise QwenASRError("千问语音转写返回了无效的时间戳")
    return segments
