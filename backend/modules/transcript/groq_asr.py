"""Recorded-audio transcription with Groq's Whisper models."""
from __future__ import annotations

import asyncio
import math
from pathlib import Path

import httpx

from modules.accounts import spend
from . import recovery
from .cloud import Chunk, ChunkStream, CloudASRError, recognize_wav

BASE_URL = "https://api.groq.com"
ENDPOINT = "/openai/v1/audio/transcriptions"
DEFAULT_MODEL = "whisper-large-v3-turbo"
MODELS = frozenset({DEFAULT_MODEL, "whisper-large-v3"})
MISSING_KEY = "请在设置中填写 Groq 语音转写 API Key"


def key(config: dict[str, str]) -> str:
    return config.get("GROQ_ASR_API_KEY", "").strip()


def model_name(config: dict[str, str]) -> str:
    return config.get("GROQ_ASR_MODEL", "").strip() or DEFAULT_MODEL


def _segments(data: object, chunk: Chunk) -> list[dict]:
    if not isinstance(data, dict) or not isinstance(data.get("segments"), list):
        raise CloudASRError("Groq 语音转写未返回分段时间戳，请重试")
    result = []
    for segment in data["segments"]:
        if not isinstance(segment, dict) or not isinstance(segment.get("text"), str):
            raise CloudASRError("Groq 语音转写返回了无效分段，请重试")
        start, end = segment.get("start"), segment.get("end")
        text = segment["text"].strip()
        if not text:
            continue
        if not (type(start) in (int, float) and type(end) in (int, float)
                and 0 <= start < end <= chunk.duration + 1 and start < chunk.duration):
            raise recovery.ProviderError("Groq 语音转写返回了无效的时间戳，请重试", category="invalid_timestamp")
        row = {"start": chunk.offset + start, "end": chunk.offset + min(end, chunk.duration), "text": text}
        for name in ("no_speech_prob", "avg_logprob", "compression_ratio"):
            value = segment.get(name)
            if type(value) in (int, float) and math.isfinite(value):
                row[name] = value
        result.append(row)
    if not result and isinstance(data.get("text"), str) and data["text"].strip():
        raise CloudASRError("Groq 语音转写未返回分段时间戳，请重试")
    return sorted(result, key=lambda row: row["start"])


async def _recognize(
    client: httpx.AsyncClient,
    model: str,
    language: str,
    chunk: Chunk,
    *,
    context_terms: list[str] | None = None,
) -> list[dict]:
    data = {"model": model, "response_format": "verbose_json", "timestamp_granularities[]": "segment"}
    if language and language != "auto":
        data["language"] = language
    if context_terms:
        data["prompt"] = "、".join(context_terms)[:200]
    try:
        async with asyncio.timeout(180):
            response = await client.post(ENDPOINT, data=data, files={"file": ("audio.wav", chunk.wav, "audio/wav")})
        if not response.is_success:
            status = response.status_code
            message = f"Groq 语音转写请求失败（HTTP {status}）"
            if status in (401, 403):
                message = "Groq 语音转写鉴权失败，请检查 API Key 或模型权限"
            elif status == 429:
                message = "Groq 语音转写请求受限，请稍后重试"
            raise recovery.ProviderError(message, http_status=status, retry_after=recovery.retry_delay(response))
        return _segments(response.json(), chunk)
    except (TimeoutError, httpx.TimeoutException):
        raise recovery.ProviderError("Groq 语音转写超时，请重试", category="timeout",
                                     retry_after=recovery.RETRY_DELAY) from None
    except (httpx.NetworkError, httpx.RemoteProtocolError):
        raise recovery.ProviderError("Groq 语音转写连接失败，请重试", category="network",
                                     retry_after=recovery.RETRY_DELAY) from None
    except (httpx.HTTPError, ValueError):
        raise CloudASRError("Groq 语音转写连接中断或返回无效结果，请重试") from None


async def transcribe(
    path: Path | ChunkStream,
    *,
    config: dict[str, str],
    transport: httpx.AsyncBaseTransport | None = None,
    segments: list[tuple[float, float]] | None = None,
    context_terms: list[str] | None = None,
) -> list[dict]:
    api_key = key(config)
    if not api_key:
        raise CloudASRError(MISSING_KEY)
    model = model_name(config)
    if model not in MODELS:
        raise CloudASRError("请选择帧寻支持的 Groq 语音转写模型")
    language = config.get("ASR_LANGUAGE", "auto").strip()
    async with httpx.AsyncClient(base_url=BASE_URL, timeout=120, transport=transport,
                                 headers={"Authorization": f"Bearer {api_key}"}) as client:
        async def recognize(chunk: Chunk) -> list[dict]:
            result = await recovery.request(chunk, lambda: _recognize(
                client, model, language, chunk, context_terms=context_terms,
            ))
            # Groq bills at least 10 seconds per request, in USD. Only use a deliberately
            # configured CNY rate in FrameSeek's public ledger.
            if config.get("ASR_PRICE_PER_HOUR", "").strip():
                spend.asr(max(10, chunk.duration))
            return result

        return await recognize_wav(path, recognize, segments=segments)
