"""Transcribe a link job's audio track alongside frame sampling; progress goes out as job events."""
from __future__ import annotations

import asyncio
import threading
import time

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from ..frames import FrameJob
from ..video_source import ResolveError, Stream
from . import asr, diagnostics, groq_asr, qwen_asr, timing
from .asr import Segment, hallucinated
from .audio import read_audio, wav_seconds
from .cloud import CloudASRError
from .diagnostics import Run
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
    diagnostics: Run | None = None

    @property
    def running(self) -> bool:
        return self.status == "running"

    def summary(self) -> dict:
        result = {"status": self.status, "message": self.message, "count": len(self.segments)}
        if self.diagnostics:
            result["diagnostics"] = self.diagnostics.summary()
        return result

    def as_dict(self) -> dict:
        result = {**self.summary(), "segments": [s.as_dict() for s in self.segments]}
        if self.diagnostics:
            result["diagnostics"] = self.diagnostics.as_dict()
        return result

    @classmethod
    def from_dict(cls, data: dict | None, *, job_id=None) -> Transcript:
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
        interrupted = status in ("pending", "running")
        run = Run.restore(data.get("diagnostics"), job_id=job_id, interrupted=interrupted)
        if interrupted:
            return cls("failed", "转写被中断（后端重启），可以重试", segments, diagnostics=run)
        return cls(status, data.get("message", ""), segments, diagnostics=run)


ReadAudio = Callable[[Stream, Path, float], Awaitable]
Transcribe = Callable[[Path], Awaitable[list[Segment]]]


async def run_transcript(job: FrameJob, *, read: ReadAudio = read_audio, transcribe: Transcribe | None = None,
                         checkpoint: Callable[[FrameJob], None] | None = None) -> None:
    """Fill `job.transcript`; never raises. Emits `transcript` events with status and message."""
    state: Transcript = job.transcript
    run = state.diagnostics = Run(getattr(job, "id", None))
    run.retained = bool(state.segments)
    state.stages = {}
    token = timing.STAGES.set(state.stages)
    last_saved = 0.0

    def save_progress():
        if checkpoint:
            try:
                checkpoint(job)
            except Exception:
                # Failure to save a snapshot must not abort recognition or mask cancellation.
                timing.note(asr_progress_error=True)

    def progress(event):
        nonlocal last_saved
        counts = run.summary()["counts"]
        completed = counts["success"] + counts["silence"]
        state.message = f"语音转写已完成 {completed}/{counts['total']} 块"
        if counts["cached"]:
            state.message += f"，复用 {counts['cached']} 块"
        job.emit({"type": "transcript", **state.summary(), "chunk": event})
        if checkpoint and event["status"] not in {"preparing", "running"}:
            # Replaying hundreds of cached chunks can otherwise rewrite the entire
            # transcript hundreds of times. Their individual results are already durable.
            now = time.monotonic()
            if event["cached"] and completed < counts["total"] and now - last_saved < 0.25:
                return
            save_progress()
            last_saved = now

    try:
        with run.bind(progress):
            await _transcribe(job, read, transcribe, run)
    except asyncio.CancelledError:
        # Flush even a throttled cache hit. Restore will mark unfinished work as interrupted.
        if state.running:
            save_progress()
        raise
    finally:
        timing.STAGES.reset(token)


async def _transcribe(job, read, transcribe, run):
    state: Transcript = job.transcript

    def finish(status: str, message: str = "", exc=None) -> None:
        if run.read["status"] == "running":
            run.read.update(status="failed", error="forbidden", elapsed_ms=round((time.monotonic() - started) * 1000))
        run.finish(status, state.stages, exc)
        if state.stages.get("asr_checkpoint_error"):
            message += "；部分转写分块未能保存，下次重试可能重新识别"
        if state.stages.get("asr_progress_error"):
            message += "；部分转写进度未能保存"
        state.status, state.message = status, message
        job.emit({"type": "transcript", **state.summary()})

    if not job.video.audio_streams:
        return finish("none", "该视频没有可读取的音轨，只分析画面")
    # Importing a recognition engine can load scipy/ONNX for seconds on a first run.
    # Do not block the HTTP event loop while the background job checks availability.
    if transcribe is None:
        backend = await asyncio.to_thread(asr.backend_name)
        if backend == "offline":
            diagnostics.requested(asr.settings().get("ASR_BACKEND", ""))
            return finish("unavailable", "已启用离线模式，请选择本机语音转写引擎")
        diagnostics.requested(backend)
        transcribe = asr.transcribe if await asyncio.to_thread(asr.available) else None
    if transcribe is None:
        if message := MISSING_CLOUD_KEYS.get(backend):
            return finish("unavailable" if backend == "qwen-cloud" else "failed", message)
        if backend == "qwen-local":
            return finish("unavailable", "本机 Qwen3-ASR 需要安装推理后端并准备识别模型和时间戳模型")
        return finish("unavailable", "当前环境未安装可用的语音识别引擎，只分析画面")

    state.status, state.message = "running", "正在读取音轨"
    run.read.update(status="running", attempts=0)
    started = time.monotonic()
    job.emit({"type": "transcript", **state.summary()})
    wav = job.root / "audio.wav"
    timeout = max(90.0, job.video.duration / 4)
    try:
        result = None
        with timing.stage("read"):
            for attempt in range(2):
                generation = getattr(job, "_generation", 0)
                for stream in job.video.audio_streams:
                    run.read["attempts"] += 1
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
        run.read["elapsed_ms"] = state.stages["read_ms"]
        if result is None or not result.ok:
            kind = result.kind if result else ""
            run.read.update(status="failed", error=kind if kind in {"forbidden", "timeout"} else "read")
            reason = {"forbidden": "音轨地址无法访问", "timeout": "读取音轨超时"}.get(kind, "读取音轨失败")
            return finish("failed", reason)

        seconds = wav_seconds(wav)
        timing.note(audio_s=round(seconds, 1))
        run.read.update(status=result.kind if result.kind in {"partial", "gaps"} else "success", end=seconds)
        run.read_result()
        # Until a new track is readable keep previous words marked as such. After that only a
        # verified checkpoint may reintroduce a previous result for this track and configuration.
        run.retained = False
        state.segments, state.message = [], "正在识别语音"
        job.emit({"type": "transcript", **state.summary()})
        loop = asyncio.get_running_loop()
        loop_thread = threading.get_ident()
        publishing_partials = True

        def publish_partial(segs: list[Segment]) -> None:
            if not publishing_partials:
                return

            def _apply() -> None:
                if publishing_partials and state.status == "running":
                    state.segments = segs
                    job.emit({"type": "transcript", **state.summary(), "message": f"正在识别语音（已识别 {len(segs)} 句）"})
            if threading.get_ident() == loop_thread:
                _apply()  # include this result in the checkpoint emitted immediately afterwards
            else:
                loop.call_soon_threadsafe(_apply)

        try:
            ctx = getattr(job, "context_terms", None)
            injected = ctx.asr_terms() if ctx is not None and not ctx.empty() else None
            with timing.stage("asr"):
                if transcribe is asr.transcribe:
                    from . import recovery

                    with recovery.bind_job(job):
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
            if partial_segments := getattr(exc, "segments", None):
                state.segments = partial_segments
            return finish("failed", str(exc), exc)
        except Exception as exc:  # model load / decode failures are reported, not raised
            return finish("failed", f"语音识别失败：{type(exc).__name__}", exc)
        finally:
            publishing_partials = False
        partial = {"partial": f"；{result.detail}，后面没能读取", "gaps": f"；{result.detail}"}.get(result.kind, "")
        report = run.summary()
        engines = report["engines"]
        if len(engines) > 1:
            local = [name for key, name in (("qwen-local", "Qwen3-ASR"), ("mlx", "Whisper"),
                                             ("faster-whisper", "Whisper")) if key in engines]
            if local:
                partial += f"；部分区间由本机 {'、'.join(local)} 补齐"
        elif fallback := state.stages.get("asr_fallback"):
            engine = "Qwen3-ASR" if fallback == "qwen-local" else "Whisper"
            partial += f"；云端转写失败，已回退到本机 {engine}"
        if cached := report["counts"]["cached"]:
            partial += f"；复用 {cached} 块"
        if skipped := state.stages.get("qwen_invalid_rows"):
            partial += f"；千问返回的 {skipped} 条结果没有有效时间戳，已跳过"
        if state.segments:
            finish("done", f"已转写 {len(state.segments)} 句{partial}")
        else:
            finish("empty", f"没有识别到语音，只分析画面{partial}")
    finally:
        wav.unlink(missing_ok=True)
        wav.with_suffix(".part.wav").unlink(missing_ok=True)
