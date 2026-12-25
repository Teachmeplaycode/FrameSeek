"""Speech recognition with local Qwen3-ASR or Whisper and optional cloud providers.

  ASR_BACKEND   auto (installed Qwen3-ASR, otherwise platform Whisper), qwen-local,
                mlx, faster-whisper, paraformer, qwen-cloud, or groq
  ASR_MODEL     mlx-community/whisper-large-v3-turbo on Mac, small on Linux
  ASR_LANGUAGE  default zh; set to `auto` for automatic language detection
"""
from __future__ import annotations

import asyncio
from difflib import SequenceMatcher
import re
import sys
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from modules.config.settings import settings, settings_int
from . import diagnostics, recovery
from .cloud import CloudASRError

DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo"
# Steers Chinese output to simplified characters with punctuation.
ZH_PROMPT = "以下是普通话的句子，使用简体中文。"
# Phrases Whisper is known to invent over music or silence (from subtitle-laden training data).
# "字幕志愿者 李宗盛" / "作词 李宗盛" came up on every silent or music-only video in the eval set (2026-10-16).
HALLUCINATIONS = re.compile(r"请不吝点赞|订阅.{0,4}转发|打赏支持|明镜与点点|字幕由.{0,20}提供|字幕\s*by|Amara\.org|优优独播剧场|以下是普通话的句子"
                            r"|字幕志愿者|^(作词|作曲|词曲|编曲)\s*[:：]?\s*李宗盛$")


def hallucinated(text: str) -> bool:
    return bool(HALLUCINATIONS.search(text.strip()))

_lock = asyncio.Lock()  # serialize recognition to bound memory and CPU usage


@dataclass
class Segment:
    start: float
    end: float
    text: str
    original_text: str | None = None
    corrections: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        out: dict = {"start": round(self.start, 2), "end": round(self.end, 2), "text": self.text}
        if self.original_text is not None:
            out["original_text"] = self.original_text
        if self.corrections:
            out["corrections"] = list(self.corrections)
        return out


def _offline(config: dict[str, str]) -> bool:
    return any(config.get(key, "").strip().lower() in {"1", "on", "true", "yes"}
               for key in ("OFFLINE_MODE", "HF_HUB_OFFLINE"))


def backend_name(config: dict[str, str] | None = None) -> str:
    if config is None:
        config = settings()
    backend = config.get("ASR_BACKEND", "").strip()
    if backend and backend not in ("auto", "local"):
        if backend in {"qwen-cloud", "paraformer", "groq"} and _offline(config):
            return "offline"
        return backend
    from . import qwen_asr, qwen_local

    if backend != "local" and not _offline(config) and qwen_asr.key(config):
        return "qwen-cloud"
    if qwen_local.available(config):
        return "qwen-local"
    return _platform_whisper()


def _platform_whisper() -> str:
    return "mlx" if sys.platform == "darwin" else "faster-whisper"


def _whisper_available(backend: str) -> bool:
    try:
        if backend == "faster-whisper":
            import faster_whisper  # noqa: F401
        else:
            import mlx_whisper  # noqa: F401
    except ImportError:
        return False
    return True


def available() -> bool:
    config = settings()
    backend = backend_name(config)
    if backend == "paraformer":
        from . import paraformer

        return bool(paraformer.key(config))
    if backend == "qwen-cloud":
        from . import qwen_asr

        return bool(qwen_asr.key(config))
    if backend == "groq":
        from . import groq_asr

        return bool(groq_asr.key(config))
    if backend == "qwen-local":
        from . import qwen_local

        return qwen_local.available(config)
    return backend in {"mlx", "faster-whisper"} and _whisper_available(backend)


def model_name(config: dict[str, str] | None = None) -> str:
    if config is None:
        config = settings()
    backend = backend_name(config)
    if backend == "qwen-cloud":
        from . import qwen_asr

        return qwen_asr.model_name(config)
    if backend == "groq":
        from . import groq_asr

        return groq_asr.model_name(config)
    if backend == "qwen-local":
        from . import qwen_local

        return qwen_local.model_name(config)
    default = "small" if backend in ("faster-whisper", "paraformer") else DEFAULT_MODEL
    return config.get("ASR_MODEL", default)


@lru_cache(maxsize=1)
def _cpu_model(name: str, threads: int):
    from faster_whisper import WhisperModel

    return WhisperModel(name, device="cpu", compute_type="int8",
                        cpu_threads=threads, num_workers=1)


_WHISPER_PROMPT_MAX_CHARS = 160
_TERM_PROMPT_PREFIX = "术语："


def build_whisper_prompt(language: str, context_terms: list[str] | None = None) -> str | None:
    """Build a bounded Whisper initial_prompt with optional tutorial terms."""
    base = ZH_PROMPT if language == "zh" else ""
    if not context_terms:
        return base or None
    terms_part = ""
    budget = _WHISPER_PROMPT_MAX_CHARS - len(base) - len(_TERM_PROMPT_PREFIX) - 2
    if budget > 0:
        kept: list[str] = []
        used = 0
        for term in context_terms:
            t = (term or "").strip()
            if not t:
                continue
            cost = len(t) + (1 if kept else 0)
            if used + cost > budget:
                break
            kept.append(t)
            used += cost
        if kept:
            terms_part = _TERM_PROMPT_PREFIX + "、".join(kept) + "。"
    combined = f"{base}{terms_part}" if base else terms_part
    return combined or None


def _echoed_injected_terms(text: str, injected_terms: list[str] | None) -> bool:
    """Detect when ASR echoes the injected term list back instead of actual speech."""
    if not injected_terms:
        return False
    stripped = text.strip()
    if _TERM_PROMPT_PREFIX in stripped:
        return True
    # Normalize punctuation/spaces and check if the entire segment consists only of injected terms.
    tokens = [tok for tok in re.split(r"[\s,，、。;；:：]+", stripped) if tok]
    if len(tokens) < 2:
        return False
    injected_lower = {t.strip().lower() for t in injected_terms if t and t.strip()}
    matched = sum(1 for tok in tokens if tok.lower() in injected_lower)
    return matched == len(tokens)


_CLEAN_NORM_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")
_CLEAN_LEAD_TRIM_RE = re.compile(r"^[\s,，、。！？；;：:.!?]+")


def _norm_chars(text: str) -> tuple[str, list[int]]:
    chars, idx_map = [], []
    for i, ch in enumerate(text):
        if _CLEAN_NORM_RE.match(ch):
            chars.append(ch.lower())
            idx_map.append(i)
    return "".join(chars), idx_map


def _resolve_overlap_duplicate(out: list[Segment], start: float, end: float, text: str) -> tuple[float, float, str] | None:
    """Deduplicate or trim overlapping same-start ASR segments when word timings are absent (#213)."""
    cur_norm, cur_map = _norm_chars(text)
    if len(cur_norm) < 4:
        return start, end, text
    # Inspect trailing segments in chronological order so multi-segment prefix chains trim sequentially
    candidates = [p for p in out[-24:] if p.end >= start - 1.0]
    for prev in candidates:
        overlap = min(prev.end, end) - max(prev.start, start)
        min_dur = max(0.2, min(max(0.2, prev.end - prev.start), max(0.2, end - start)))
        same_origin = abs(start - prev.start) <= 2.0 and overlap > 0.0
        if not same_origin and overlap < 0.55 * min_dur:
            continue
        prev_norm, _ = _norm_chars(prev.text)
        if len(prev_norm) < 4:
            continue
        if cur_norm == prev_norm or (
            min(len(cur_norm), len(prev_norm)) >= 6
            and abs(len(cur_norm) - len(prev_norm)) <= max(3, int(max(len(cur_norm), len(prev_norm)) * 0.15))
            and SequenceMatcher(None, prev_norm, cur_norm).ratio() >= 0.86
        ):
            prev.end = max(prev.end, end)
            if len(cur_norm) > len(prev_norm):
                prev.text = text
            return None
        if len(cur_norm) <= len(prev_norm) and SequenceMatcher(None, cur_norm, prev_norm[:len(cur_norm)]).ratio() >= 0.85:
            return None
        if len(prev_norm) >= 6 and len(cur_norm) > len(prev_norm):
            best_len = len(prev_norm)
            ratio = SequenceMatcher(None, prev_norm, cur_norm[:best_len]).ratio()
            if ratio >= 0.84 and best_len < len(cur_norm):
                raw_cut = cur_map[best_len - 1] + 1
                tail = _CLEAN_LEAD_TRIM_RE.sub("", text[raw_cut:]).strip()
                if not tail:
                    prev.end = max(prev.end, end)
                    return None
                new_start = prev.end if start <= prev.end < end - 0.2 else round(
                    start + (end - start) * (raw_cut / max(1, len(text))), 3
                )
                start, text = new_start, tail
                cur_norm, cur_map = _norm_chars(text)
                if len(cur_norm) < 4:
                    break
    return start, end, text


def clean(raw: list[dict], *, injected_terms: list[str] | None = None) -> list[Segment]:
    """Drop likely non-speech and hallucinated segments; merge immediate repeats and overlapping prefixes."""
    out: list[Segment] = []
    for s in raw:
        text = (s.get("text") or "").strip()
        if not text or hallucinated(text) or _echoed_injected_terms(text, injected_terms):
            continue
        if s.get("no_speech_prob", 0) > 0.6 and s.get("avg_logprob", 0) < -1.0:
            continue
        if s.get("compression_ratio", 0) > 2.4:  # a phrase looping on itself
            continue
        start, end = float(s["start"]), float(s["end"])
        if out and out[-1].text == text and start - out[-1].end < 1.0:
            out[-1].end = max(out[-1].end, end)
            continue
        resolved = _resolve_overlap_duplicate(out, start, end, text)
        if resolved is None:
            continue
        r_start, r_end, r_text = resolved
        out.append(Segment(r_start, max(r_start, r_end), r_text))
    return out


class VadSilence(list[Segment]):
    """An empty transcript backed by a positive VAD decision, not an empty decode."""


def _run(
    path: Path,
    config: dict[str, str] | None = None,
    on_progress=None,
    *,
    use_internal_vad: bool = True,
    context_terms: list[str] | None = None,
) -> list[Segment]:
    if config is None:
        config = settings()
    language = config.get("ASR_LANGUAGE", "zh")
    name = model_name(config)
    prompt = build_whisper_prompt(language, context_terms)
    if backend_name(config) in ("faster-whisper", "paraformer"):  # paraformer here: its local fallback
        threads = settings_int("ASR_CPU_THREADS", 4, minimum=1, config=config)
        beam = settings_int("ASR_BEAM_SIZE", 2, minimum=1, config=config)
        segments, info = _cpu_model(name, threads).transcribe(
            str(path), language=None if language == "auto" else language,
            initial_prompt=prompt,
            condition_on_previous_text=False, vad_filter=use_internal_vad, beam_size=beam,
        )
        raw: list[dict] = []
        for s in segments:
            raw.append({"start": s.start, "end": s.end, "text": s.text,
                        "no_speech_prob": s.no_speech_prob, "avg_logprob": s.avg_logprob,
                        "compression_ratio": s.compression_ratio})
            if on_progress is not None and len(raw) % 15 == 0:
                on_progress(clean(raw, injected_terms=context_terms))
        if use_internal_vad and not raw:
            duration = getattr(info, "duration", None)
            remaining = getattr(info, "duration_after_vad", None)
            if (type(duration) in (int, float) and duration > 0
                    and type(remaining) in (int, float) and remaining == 0):
                return VadSilence()
        return clean(raw, injected_terms=context_terms)

    import mlx_whisper

    result = mlx_whisper.transcribe(
        str(path), path_or_hf_repo=name,
        language=None if language == "auto" else language,
        initial_prompt=prompt,
        condition_on_previous_text=False,  # keeps one bad segment from derailing the rest
    )
    return clean(result.get("segments") or [], injected_terms=context_terms)


_BACKEND_MAX_SECONDS = {
    "qwen-cloud": 180.0,
    "groq": 180.0,
    "paraformer": 180.0,
    "qwen-local": 180.0,
    "faster-whisper": 60.0,
    "mlx": 60.0,
}


def _run_segments(path: Path, config: dict[str, str], spans, on_progress=None, *, context_terms: list[str] | None = None) -> list[Segment]:
    from . import vad

    all_segments: list[Segment] = []
    part_path = path.with_suffix(".vad_part.wav")
    try:
        for span in spans:
            frames = vad.slice_wav_file(path, span.start, span.end, part_path)
            if frames <= 0:
                continue
            part_segs = (_run(part_path, config, use_internal_vad=False, context_terms=context_terms)
                         if context_terms else _run(part_path, config, use_internal_vad=False))
            for seg in part_segs:
                all_segments.append(Segment(round(seg.start + span.start, 3), round(seg.end + span.start, 3), seg.text))
            if on_progress is not None and all_segments:
                on_progress(list(all_segments))
    finally:
        part_path.unlink(missing_ok=True)
    return all_segments


async def _local_transcribe(
    path: Path,
    config: dict[str, str],
    backend: str,
    on_progress=None,
    *,
    spans=None,
    vad_filtered: bool = False,
    context_terms: list[str] | None = None,
) -> list[Segment]:
    async with _lock:
        if backend == "qwen-local":
            from . import qwen_local

            seg_tuples = [(s.start, s.end) for s in spans] if spans else None
            kwargs = {}
            if seg_tuples is not None:
                kwargs["segments"] = seg_tuples
            if context_terms:
                kwargs["context_terms"] = context_terms
            return clean(await qwen_local.transcribe(path, config=config, **kwargs), injected_terms=context_terms)
        cfg = {**config, "ASR_BACKEND": backend}
        if recovery.active() and not spans and on_progress is None:
            # A native worker can still hold the per-chunk WAV after cancellation. Keep the
            # model lock and temporary file until that single bounded decode has stopped.
            kwargs = {"context_terms": context_terms} if context_terms else {}
            if vad_filtered:
                kwargs["use_internal_vad"] = False
            worker = asyncio.create_task(asyncio.to_thread(_run, path, cfg, **kwargs))
            try:
                return await asyncio.shield(worker)
            except asyncio.CancelledError:
                await asyncio.gather(worker, return_exceptions=True)
                raise
        if spans:
            if context_terms:
                return await asyncio.to_thread(_run_segments, path, cfg, spans, on_progress, context_terms=context_terms)
            return await asyncio.to_thread(_run_segments, path, cfg, spans, on_progress)
        if context_terms:
            return await (asyncio.to_thread(_run, path, cfg, context_terms=context_terms) if on_progress is None
                          else asyncio.to_thread(_run, path, cfg, on_progress, context_terms=context_terms))
        return await (asyncio.to_thread(_run, path, cfg) if on_progress is None
                      else asyncio.to_thread(_run, path, cfg, on_progress))


async def local_ready(engine: str, config: dict[str, str]) -> bool:
    from . import qwen_local

    try:
        if engine == "qwen-local":
            return await asyncio.to_thread(qwen_local.available, config)
        return await asyncio.to_thread(_whisper_available, engine)
    except (OSError, ImportError, RuntimeError):
        return False


async def _local_fallback(path, config, backend, error, on_progress, spans, terms):
    """Legacy providers and errors before any chunk was attempted can still fall back once."""
    from modules.runtime import log
    from . import timing

    for engine in recovery.local_engines(config, backend):
        if not await local_ready(engine, config):
            continue
        diagnostics.whole_fallback(engine, error=getattr(error, "category", "unknown"),
                                   http_status=getattr(error, "http_status", None))
        log.event("asr.fallback", job_id=diagnostics.job_id(), source=backend, backend=engine)
        try:
            result = await _local_transcribe(path, config, engine, on_progress, spans=spans, context_terms=terms)
        except Exception:
            continue
        timing.note(asr_fallback=engine)
        return result
    return None


async def transcribe(path: Path, *, on_progress=None, context_terms: list[str] | None = None) -> list[Segment]:
    from . import vad

    config = settings()
    backend = backend_name(config)
    diagnostics.requested(backend)
    if backend == "offline":
        raise CloudASRError("已启用离线模式，请选择本机语音转写引擎")
    max_seconds = _BACKEND_MAX_SECONDS.get(backend, 180.0)
    vad_result = await asyncio.to_thread(vad.detect_speech, path, config=config, max_seconds=max_seconds)
    if vad_result.available and not vad_result.spans:
        diagnostics.whole_silence()
        return []
    spans = vad_result.spans if vad_result.available else None
    seg_tuples = [(s.start, s.end) for s in spans] if spans else None

    if backend in {"qwen-cloud", "groq"}:
        from . import groq_asr, qwen_asr

        provider = qwen_asr if backend == "qwen-cloud" else groq_asr
        kwargs: dict = {"config": config}
        if seg_tuples is not None:
            kwargs["segments"] = seg_tuples
        if context_terms:
            kwargs["context_terms"] = context_terms
        with recovery.session(path, config, backend, context_terms, on_progress) as run:
            try:
                return clean(await provider.transcribe(path, **kwargs), injected_terms=context_terms)
            except CloudASRError as error:
                if run.attempts or run.results:
                    # Never send the whole recording through a second engine once any
                    # interval has been scheduled. Surface gaps via the normal retry UI.
                    error.segments = run.segments()
                    raise
                if backend != "qwen-cloud":
                    raise
                result = await _local_fallback(path, config, backend, error, on_progress, spans, context_terms)
                if result is None:
                    raise
                return result
    if backend == "paraformer":
        from . import paraformer

        try:
            kwargs = {"config": config}
            if context_terms:
                kwargs["context_terms"] = context_terms
            return clean(await paraformer.transcribe(path, **kwargs), injected_terms=context_terms)
        except Exception as error:
            result = await _local_fallback(path, config, backend, error, on_progress, spans, context_terms)
            if result is None:
                raise
            return result
    return await _local_transcribe(path, config, backend, on_progress, spans=spans, context_terms=context_terms)
