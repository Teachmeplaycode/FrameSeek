"""Backend-agnostic speech pre-segmentation using Silero VAD (ONNX Runtime, no torch).

Finds speech spans on 16 kHz mono WAV audio, merges across short pauses up to a
target chunk length while respecting each ASR backend's duration cap, and splits
overlong continuous speech at the longest internal pause (or quietest energy dip).

When ONNX Runtime or the Silero VAD model file is unavailable, `detect_speech()`
returns `VadResult(spans=None, available=False)` so callers transparently fall
back to their existing fixed-window chunking.
"""
from __future__ import annotations

import io
import math
import os
import wave
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np

from modules.config.settings import settings
from . import timing
from .audio import RATE, wav_seconds

DEFAULT_THRESHOLD = 0.5
DEFAULT_MIN_SPEECH_MS = 250
DEFAULT_MIN_SILENCE_MS = 300
DEFAULT_PAD_MS = 150
DEFAULT_TARGET_SECONDS = 45.0
DEFAULT_MAX_SECONDS = 180.0
_SILERO_WINDOW = 512  # 32 ms at 16 kHz
_SILERO_CONTEXT = 64  # Silero v5 context samples prepended to each 512-sample frame

_TRUE_VALUES = {"1", "true", "yes", "on"}
_FALSE_VALUES = {"0", "false", "no", "off"}


@dataclass(frozen=True)
class SpeechSpan:
    start: float
    end: float

    @property
    def duration(self) -> float:
        return max(0.0, self.end - self.start)


@dataclass(frozen=True)
class VadResult:
    """Result of VAD pre-segmentation.

    - `available=False` (`spans=None`): VAD disabled or unavailable -> fall back.
    - `available=True` and `spans=[]`: VAD ran and found no speech -> skip ASR.
    - `available=True` and `spans=[...]`: Packed speech segments ready for ASR.
    """

    spans: list[SpeechSpan] | None
    available: bool
    reason: str = ""


def _setting_bool(key: str, default: bool, config: dict[str, str]) -> bool:
    raw = config.get(key, "").strip().lower()
    if raw in _TRUE_VALUES:
        return True
    if raw in _FALSE_VALUES:
        return False
    return default


def _setting_float(key: str, default: float, config: dict[str, str], *, minimum: float = 0.0) -> float:
    raw = config.get(key, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return max(minimum, value) if math.isfinite(value) else default


def vad_enabled(config: dict[str, str] | None = None) -> bool:
    cfg = settings() if config is None else config
    return _setting_bool("ASR_VAD", True, cfg)


def smart_turn_enabled(config: dict[str, str] | None = None) -> bool:
    """Optional stage-2 semantic turn splitting; disabled by default until evaluated."""
    cfg = settings() if config is None else config
    return _setting_bool("ASR_VAD_SMART_TURN", False, cfg)


def model_path(config: dict[str, str] | None = None) -> Path | None:
    cfg = settings() if config is None else config
    explicit = cfg.get("ASR_VAD_MODEL", "").strip()
    if explicit:
        candidate = Path(explicit).expanduser()
        return candidate if candidate.is_file() else None
    data_dir = Path(os.environ.get("GONGJING_DATA_DIR") or (Path(__file__).resolve().parents[2] / "data"))
    default_candidate = data_dir / "models" / "silero_vad.onnx"
    return default_candidate if default_candidate.is_file() else None


def onnx_available() -> bool:
    try:
        import onnxruntime  # noqa: F401
    except ImportError:
        return False
    return True


def available(config: dict[str, str] | None = None) -> bool:
    cfg = settings() if config is None else config
    return vad_enabled(cfg) and onnx_available() and model_path(cfg) is not None


@lru_cache(maxsize=2)
def _load_session(path_str: str):
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(path_str, sess_options=opts, providers=["CPUExecutionProvider"])


def _read_pcm_float32(wav_path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(wav_path)) as source:
        rate = source.getframerate()
        channels = source.getnchannels()
        width = source.getsampwidth()
        raw = source.readframes(source.getnframes())
    if width != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got sampwidth={width}")
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples, rate


def _silero_speech_probs(samples: np.ndarray, session) -> list[float]:
    """Run Silero VAD ONNX (v4 or v5 input signature) over 512-sample frames at 16 kHz."""
    input_names = {inp.name for inp in session.get_inputs()}
    probs: list[float] = []
    sr = np.array(RATE, dtype=np.int64)

    if "state" in input_names:
        # Silero VAD v5 signature: input (1, 512+64), state (2, 1, 128), sr ()
        state = np.zeros((2, 1, 128), dtype=np.float32)
        context = np.zeros((1, _SILERO_CONTEXT), dtype=np.float32)
        for offset in range(0, len(samples), _SILERO_WINDOW):
            chunk = samples[offset : offset + _SILERO_WINDOW]
            if len(chunk) < _SILERO_WINDOW:
                chunk = np.pad(chunk, (0, _SILERO_WINDOW - len(chunk)))
            frame = np.concatenate([context, chunk.reshape(1, -1)], axis=1)
            out, state = session.run(None, {"input": frame, "state": state, "sr": sr})
            probs.append(float(np.asarray(out).reshape(-1)[0]))
            context = frame[:, -_SILERO_CONTEXT:]
    else:
        # Silero VAD v4 signature: input (1, 512), h (2, 1, 64), c (2, 1, 64), sr ()
        h = np.zeros((2, 1, 64), dtype=np.float32)
        c = np.zeros((2, 1, 64), dtype=np.float32)
        for offset in range(0, len(samples), _SILERO_WINDOW):
            chunk = samples[offset : offset + _SILERO_WINDOW]
            if len(chunk) < _SILERO_WINDOW:
                chunk = np.pad(chunk, (0, _SILERO_WINDOW - len(chunk)))
            out, h, c = session.run(None, {"input": chunk.reshape(1, -1), "h": h, "c": c, "sr": sr})
            probs.append(float(np.asarray(out).reshape(-1)[0]))
    return probs


def probs_to_spans(probs: list[float], *, threshold: float = DEFAULT_THRESHOLD,
                   frame_seconds: float = _SILERO_WINDOW / RATE) -> list[SpeechSpan]:
    """Convert per-frame speech probabilities into raw speech spans with hysteresis."""
    neg_threshold = max(0.05, threshold - 0.15)
    spans: list[SpeechSpan] = []
    active_start: float | None = None
    for index, prob in enumerate(probs):
        t = index * frame_seconds
        if active_start is None and prob >= threshold:
            active_start = t
        elif active_start is not None and prob < neg_threshold:
            spans.append(SpeechSpan(active_start, t))
            active_start = None
    if active_start is not None:
        spans.append(SpeechSpan(active_start, len(probs) * frame_seconds))
    return spans


def merge_speech_segments(
    spans: list[SpeechSpan],
    *,
    duration: float,
    min_speech_s: float = DEFAULT_MIN_SPEECH_MS / 1000.0,
    min_silence_s: float = DEFAULT_MIN_SILENCE_MS / 1000.0,
    pad_s: float = DEFAULT_PAD_MS / 1000.0,
    keep_edges: bool = False,
) -> list[SpeechSpan]:
    """Drop tiny blips, bridge short pauses, pad boundaries, and merge overlaps."""
    if not spans or duration <= 0:
        return []
    ordered = sorted(
        (SpeechSpan(max(0.0, s.start), min(duration, s.end)) for s in spans if s.end > s.start),
        key=lambda s: (s.start, s.end),
    )
    if not ordered:
        return []

    # 1. Merge adjacent regions separated by less than min_silence_s.
    bridged: list[SpeechSpan] = [ordered[0]]
    for span in ordered[1:]:
        prev = bridged[-1]
        if span.start - prev.end < min_silence_s:
            bridged[-1] = SpeechSpan(prev.start, max(prev.end, span.end))
        else:
            bridged.append(span)

    # 2. Filter out segments shorter than min_speech_s.
    # A real utterance can span two decoder windows with both fragments shorter than
    # the normal minimum. Keep those fragments without admitting isolated short blips.
    kept = [s for s in bridged if s.duration >= min_speech_s or (keep_edges and (s.start == 0 or s.end == duration))]
    if not kept:
        return []

    # 3. Pad edges and merge any newly overlapping intervals.
    padded: list[SpeechSpan] = []
    for s in kept:
        a = max(0.0, round(s.start - pad_s, 3))
        b = min(duration, round(s.end + pad_s, 3))
        if padded and a <= padded[-1].end:
            padded[-1] = SpeechSpan(padded[-1].start, max(padded[-1].end, b))
        else:
            padded.append(SpeechSpan(a, b))
    return padded


def _find_energy_split(samples: np.ndarray, rate: int, start: float, end: float, max_seconds: float) -> float:
    """Pick the quietest 100 ms window inside the latter half of [start, start + max_seconds]."""
    search_lo = start + max_seconds * 0.5
    search_hi = min(end - 0.5, start + max_seconds)
    if search_hi <= search_lo or samples is None or len(samples) == 0:
        return min(end, start + max_seconds)
    win = max(1, int(0.1 * rate))
    lo_idx = max(0, int(search_lo * rate))
    hi_idx = min(len(samples) - win, int(search_hi * rate))
    if hi_idx <= lo_idx:
        return min(end, start + max_seconds)
    best_idx = hi_idx
    best_energy = float("inf")
    step = max(1, win // 2)
    for idx in range(lo_idx, hi_idx + 1, step):
        seg = samples[idx : idx + win]
        energy = float(np.mean(seg * seg))
        if energy < best_energy:
            best_energy = energy
            best_idx = idx
    return round((best_idx + win / 2) / rate, 3)


def _split_overlong_span(
    span: SpeechSpan,
    *,
    max_seconds: float,
    internal_pauses: list[tuple[float, float]] | None = None,
    samples: np.ndarray | None = None,
    rate: int = RATE,
) -> list[SpeechSpan]:
    """Split a single span exceeding `max_seconds` at the longest internal pause or quietest dip."""
    if span.duration <= max_seconds:
        return [span]
    out: list[SpeechSpan] = []
    cursor = span.start
    pauses = sorted(internal_pauses or [], key=lambda p: p[0])
    while span.end - cursor > max_seconds:
        limit = cursor + max_seconds
        # Prefer the longest pause inside (cursor + 0.3 * max_seconds, limit].
        candidates = [
            p for p in pauses
            if cursor + max_seconds * 0.3 <= (p[0] + p[1]) / 2 <= limit and p[1] > p[0]
        ]
        if candidates:
            longest = max(candidates, key=lambda p: p[1] - p[0])
            cut = round((longest[0] + longest[1]) / 2, 3)
        elif samples is not None and len(samples) > 0:
            cut = _find_energy_split(samples, rate, cursor, span.end, max_seconds)
        else:
            cut = round(limit, 3)
        if cut <= cursor + 0.1 or cut >= span.end - 0.1:
            cut = round(limit, 3)
        out.append(SpeechSpan(round(cursor, 3), cut))
        cursor = cut
    if span.end - cursor > 0.05:
        out.append(SpeechSpan(round(cursor, 3), round(span.end, 3)))
    return out


def pack_segments(
    spans: list[SpeechSpan],
    *,
    target_seconds: float = DEFAULT_TARGET_SECONDS,
    max_seconds: float = DEFAULT_MAX_SECONDS,
    internal_pauses: list[tuple[float, float]] | None = None,
    samples: np.ndarray | None = None,
    rate: int = RATE,
) -> list[SpeechSpan]:
    """Pack speech spans into ASR chunks up to `target_seconds` and strictly <= `max_seconds`.

    Merges neighboring speech spans across pauses while staying within `target_seconds`
    (and never exceeding `max_seconds`). If an individual span exceeds `max_seconds`,
    it is split at the longest internal pause or lowest-energy point.
    """
    if not spans:
        return []
    cap = max(1.0, float(max_seconds))
    target = min(cap, max(1.0, float(target_seconds)))

    normalized: list[SpeechSpan] = []
    for span in sorted(spans, key=lambda s: (s.start, s.end)):
        if span.end <= span.start:
            continue
        if span.duration > cap:
            normalized.extend(
                _split_overlong_span(
                    span,
                    max_seconds=cap,
                    internal_pauses=internal_pauses,
                    samples=samples,
                    rate=rate,
                )
            )
        else:
            normalized.append(SpeechSpan(round(span.start, 3), round(span.end, 3)))

    if not normalized:
        return []

    packed: list[SpeechSpan] = [normalized[0]]
    for span in normalized[1:]:
        current = packed[-1]
        combined_duration = span.end - current.start
        if combined_duration <= target and combined_duration <= cap:
            packed[-1] = SpeechSpan(current.start, span.end)
        else:
            packed.append(span)
    return packed


def slice_wav_bytes(path: Path, start: float, end: float) -> tuple[bytes, int]:
    """Return `(wav_bytes, frame_count)` for `[start, end]` of a 16 kHz mono 16-bit WAV."""
    with wave.open(str(path)) as source:
        rate = source.getframerate()
        total = source.getnframes()
        start_frame = max(0, min(total, int(round(start * rate))))
        end_frame = max(start_frame, min(total, int(round(end * rate))))
        frames = end_frame - start_frame
        source.setpos(start_frame)
        raw = source.readframes(frames)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as out:
            out.setparams((source.getnchannels(), source.getsampwidth(), rate, 0, "NONE", "not compressed"))
            out.writeframes(raw)
        return buffer.getvalue(), frames


def slice_wav_file(path: Path, start: float, end: float, out_path: Path) -> int:
    """Write `[start, end]` of `path` to `out_path`; return number of frames written."""
    data, frames = slice_wav_bytes(path, start, end)
    out_path.write_bytes(data)
    return frames


Detector = Callable[[Path | bytes, dict[str, str]], list[SpeechSpan]]


def detect_speech(
    wav_path: Path | bytes,
    *,
    config: dict[str, str] | None = None,
    max_seconds: float = DEFAULT_MAX_SECONDS,
    detector: Detector | None = None,
) -> VadResult:
    """Run VAD on a WAV file or a bounded window of mono 16 kHz little-endian PCM.

    Returns:
      - `VadResult(None, available=False, reason=...)` when disabled or unavailable
      - `VadResult([], available=True, reason="no_speech")` when no speech was detected
      - `VadResult(packed, available=True, reason="ok")` otherwise
    """
    cfg = settings() if config is None else config
    if not vad_enabled(cfg):
        timing.note(vad_reason="disabled")
        return VadResult(None, available=False, reason="disabled")

    model = None if detector is not None else model_path(cfg)
    if detector is None and (not onnx_available() or model is None):
        timing.note(vad_reason="unavailable")
        return VadResult(None, available=False, reason="unavailable")

    duration = len(wav_path) / (2 * RATE) if isinstance(wav_path, bytes) else wav_seconds(wav_path)
    if duration <= 0:
        timing.note(vad_reason="empty_audio", vad_segments=0)
        return VadResult([], available=True, reason="no_speech")

    threshold = _setting_float("ASR_VAD_THRESHOLD", DEFAULT_THRESHOLD, cfg, minimum=0.05)
    min_speech_s = _setting_float("ASR_VAD_MIN_SPEECH_MS", DEFAULT_MIN_SPEECH_MS, cfg, minimum=0.0) / 1000.0
    min_silence_s = _setting_float("ASR_VAD_MIN_SILENCE_MS", DEFAULT_MIN_SILENCE_MS, cfg, minimum=0.0) / 1000.0
    pad_s = _setting_float("ASR_VAD_PAD_MS", DEFAULT_PAD_MS, cfg, minimum=0.0) / 1000.0
    target_s = _setting_float("ASR_VAD_TARGET_SECONDS", DEFAULT_TARGET_SECONDS, cfg, minimum=5.0)

    samples: np.ndarray | None = None
    rate = RATE
    raw_spans: list[SpeechSpan]

    with timing.stage("vad"):
        if detector is not None:
            raw_spans = detector(wav_path, cfg)
        else:
            try:
                if isinstance(wav_path, bytes):
                    samples = np.frombuffer(wav_path, dtype="<i2").astype(np.float32) / 32768.0
                else:
                    samples, rate = _read_pcm_float32(wav_path)
                session = _load_session(str(model))
                probs = _silero_speech_probs(samples, session)
                raw_spans = probs_to_spans(probs, threshold=threshold)
            except Exception:  # noqa: BLE001 — fall back cleanly when VAD runtime fails
                timing.note(vad_reason="error")
                return VadResult(None, available=False, reason="error")

        # Record internal pauses between raw spans before bridging, so overlong spans can split there.
        ordered_raw = sorted((s for s in raw_spans if s.end > s.start), key=lambda s: (s.start, s.end))
        internal_pauses = [
            (ordered_raw[i].end, ordered_raw[i + 1].start)
            for i in range(len(ordered_raw) - 1)
            if ordered_raw[i + 1].start > ordered_raw[i].end
        ]

        merged = merge_speech_segments(
            ordered_raw,
            duration=duration,
            min_speech_s=min_speech_s,
            min_silence_s=min_silence_s,
            pad_s=pad_s,
            keep_edges=isinstance(wav_path, bytes),
        )
        if not merged:
            timing.note(vad_reason="no_speech", vad_segments=0, vad_speech_s=0.0)
            return VadResult([], available=True, reason="no_speech")

        packed = pack_segments(
            merged,
            target_seconds=target_s,
            max_seconds=max_seconds,
            internal_pauses=internal_pauses,
            samples=samples,
            rate=rate,
        )
        speech_s = round(sum(s.duration for s in packed), 2)
        timing.note(vad_reason="ok", vad_segments=len(packed), vad_speech_s=speech_s)
        return VadResult(packed, available=True, reason="ok")
