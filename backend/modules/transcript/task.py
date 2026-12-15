"""Transcribe a link job's audio track alongside frame sampling; progress goes out as job events."""
from __future__ import annotations

import asyncio

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from ..frames import FrameJob
from ..video_source import ResolveError, Stream
from . import asr, groq_asr, qwen_asr, timing
from .asr import Segment, hallucinated
from .audio import read_audio, wav_seconds
from .cloud import CloudASRError
from .qwen_local import LocalASRError

# pending · running · done · empty (no speech found) · none (no audio track) · unavailable (no ASR here) · failed
FINISHED = {"done", "empty", "none", "unavailable"}
MISSING_CLOUD_KEYS = {"qwen-cloud": qwen_asr.MISSING_KEY, "groq": groq_asr.MISSING_KEY}


@dataclass
class Transcript:
    status: str = "pending"
    message: str = ""
    segments: list[Segment] = field(default_factory=list)
    stages: dict = field(default_factory=dict)  # milliseconds per stage of the last run (modules/transcript/timing.py), not saved

    @property
    def running(self) -> bool:
        return self.status == "running"

    def summary(self) -> dict:
        return {"status": self.status, "message": self.message, "count": len(self.segments)}

    def as_dict(self) -> dict:
        return {**self.summary(), "segments": [s.as_dict() for s in self.segments]}

    @classmethod
    def from_dict(cls, data: dict | None) -> Transcript:
        if not data:  # saved before transcription existed; a retry fills it in
            return cls("failed", "这个会话创建时还没有语音转写，点补抓可以生成")
        # Saved before a phrase joined the hallucination list: drop it on the way in.
        segments = [
            Segment(
                s["start"],
                s["end"],
                s["text"],
                original_text=s.get("original_text"),
                corrections=list(s.get("corrections") or []),
            )
            for s in data.get("segments") or []
            if not hallucinated(s["text"])
        ]
        status = data.get("status", "pending")
        if status in ("pending", "running"):
            return cls("failed", "转写被中断（后端重启），可以重试", segments)
        return cls(status, data.get("message", ""), segments)


ReadAudio = Callable[[Stream, Path, float], Awaitable]
Transcribe = Callable[[Path], Awaitable[list[Segment]]]


async def run_transcript(job: FrameJob, *, read: ReadAudio = read_audio, transcribe: Transcribe | None = None) -> None:
    """Fill `job.transcript`; never raises. Emits `transcript` events with status and message."""
    state: Transcript = job.transcript

    def finish(status: str, message: str = "") -> None:
        state.status, state.message = status, message
        job.emit({"type": "transcript", **state.summary()})

    if not job.video.audio_streams:
        return finish("none", "该视频没有可读取的音轨，只分析画面")
    # Importing a recognition engine can load scipy/ONNX for seconds on a first run.
    # Do not block the HTTP event loop while the background job checks availability.
    if transcribe is None:
        transcribe = asr.transcribe if await asyncio.to_thread(asr.available) else None
    if transcribe is None:
        backend = asr.backend_name()
        if message := MISSING_CLOUD_KEYS.get(backend):
            return finish("unavailable" if backend == "qwen-cloud" else "failed", message)
        if backend == "qwen-local":
            return finish("unavailable", "本机 Qwen3-ASR 需要安装推理后端并准备识别模型和时间戳模型")
        return finish("unavailable", "当前环境未安装可用的语音识别引擎，只分析画面")

    state.status, state.segments, state.stages = "running", [], {}
    timing.STAGES.set(state.stages)
    job.emit({"type": "transcript", **state.summary(), "message": "正在读取音轨"})
    wav = job.root / "audio.wav"
    timeout = max(90.0, job.video.duration / 4)
    try:
        result = None
        with timing.stage("read"):
            for attempt in range(2):
                generation = getattr(job, "_generation", 0)
                for stream in job.video.audio_streams:
                    result = await read(stream, wav, timeout)
                    if result.ok or result.kind != "forbidden":
                        break
                if result.ok or result.kind != "forbidden" or attempt:
                    break
                # Every address refused (expired): re-acquire them once via the job's shared refresh lock.
                try:
                    if hasattr(job, "refresh_streams"):
                        refreshed = await job.refresh_streams(generation)
                        if not refreshed:
                            return finish("failed", "音轨地址无法访问")
                    else:
                        fresh = await job.resolver.refresh(job.video)
                        job.video.audio_streams = fresh.audio_streams
                except ResolveError as exc:
                    return finish("failed", f"音轨地址获取失败：{exc.message}")
        if result is not None and result.ok:
            timing.note(audio_s=round(wav_seconds(wav), 1))
        if result is None or not result.ok:
            reason = {"forbidden": "音轨地址无法访问", "timeout": "读取音轨超时"}.get(result.kind if result else "", "读取音轨失败")
            return finish("failed", reason)

        job.emit({"type": "transcript", **state.summary(), "message": "正在识别语音"})
        loop = asyncio.get_running_loop()
        publishing_partials = True

        def publish_partial(segs: list[Segment]) -> None:
            if not publishing_partials:
                return

            def _apply() -> None:
                if publishing_partials and state.status == "running":
                    state.segments = segs
                    job.emit({"type": "transcript", **state.summary(), "message": f"正在识别语音（已识别 {len(segs)} 句）"})
            loop.call_soon_threadsafe(_apply)

        try:
            ctx = getattr(job, "context_terms", None)
            injected = ctx.asr_terms() if ctx is not None and not ctx.empty() else None
            with timing.stage("asr"):
                if transcribe is asr.transcribe:
                    if injected:
                        state.segments = await asr.transcribe(wav, on_progress=publish_partial, context_terms=injected)
                    else:
                        state.segments = await asr.transcribe(wav, on_progress=publish_partial)
                else:
                    state.segments = await transcribe(wav)
            if ctx is not None and state.segments:
                from modules.tutorials.context_terms import correct_segments

                ctx.apply_event("transcript_done", state.segments)
                correct_segments(state.segments, ctx)
        except (CloudASRError, LocalASRError) as exc:
            return finish("failed", str(exc))
        except Exception as exc:  # model load / decode failures are reported, not raised
            return finish("failed", f"语音识别失败：{type(exc).__name__}")
        finally:
            publishing_partials = False
        partial = {"partial": f"；{result.detail}，后面没能读取", "gaps": f"；{result.detail}"}.get(result.kind, "")
        fallback = state.stages.get("asr_fallback")
        if fallback:
            engine = "Qwen3-ASR" if fallback == "qwen-local" else "Whisper"
            partial += f"；云端转写失败，已回退到本机 {engine}"
        elif skipped := state.stages.get("qwen_invalid_rows"):
            partial += f"；千问返回的 {skipped} 条结果没有有效时间戳，已跳过"
        if state.segments:
            finish("done", f"已转写 {len(state.segments)} 句{partial}")
        else:
            finish("empty", f"没有识别到语音，只分析画面{partial}")
    finally:
        wav.unlink(missing_ok=True)
        wav.with_suffix(".part.wav").unlink(missing_ok=True)
