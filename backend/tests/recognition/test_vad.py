"""Tests for backend-agnostic VAD speech pre-segmentation (#167)."""
from __future__ import annotations

import asyncio
import wave
from pathlib import Path

import numpy as np
import pytest

from modules.transcript import asr, cloud, timing, vad
from modules.transcript.audio import RATE
from modules.transcript.vad import SpeechSpan, VadResult


def _write_wav(path: Path, seconds: float, *, amplitude: int = 0) -> Path:
    n_frames = int(round(seconds * RATE))
    samples = np.full(n_frames, amplitude, dtype=np.int16)
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        out.writeframes(samples.tobytes())
    return path


def test_merge_speech_segments_filters_blips_bridges_short_pauses_and_pads():
    raw = [
        SpeechSpan(1.0, 1.1),   # 0.1s blip -> dropped (< 0.25s)
        SpeechSpan(3.0, 4.0),
        SpeechSpan(4.2, 5.5),   # 0.2s pause (< 0.3s) -> bridged with previous
        SpeechSpan(8.0, 9.0),   # 2.5s pause -> separate segment
    ]
    merged = vad.merge_speech_segments(raw, duration=10.0, min_speech_s=0.25, min_silence_s=0.3, pad_s=0.15)
    assert len(merged) == 2
    assert merged[0] == SpeechSpan(2.85, 5.65)
    assert merged[1] == SpeechSpan(7.85, 9.15)


def test_pack_segments_merges_to_target_and_respects_backend_cap():
    spans = [
        SpeechSpan(0.0, 12.0),
        SpeechSpan(14.0, 28.0),
        SpeechSpan(30.0, 42.0),
        SpeechSpan(50.0, 75.0),
    ]
    packed = vad.pack_segments(spans, target_seconds=45.0, max_seconds=60.0)
    assert packed == [SpeechSpan(0.0, 42.0), SpeechSpan(50.0, 75.0)]
    assert all(s.duration <= 60.0 for s in packed)


def test_pack_segments_splits_overlong_speech_at_longest_internal_pause():
    # One continuous 100s span with a 60s backend cap and two internal pauses at ~38s (0.2s) and ~48s (0.9s).
    overlong = [SpeechSpan(0.0, 100.0)]
    pauses = [(38.0, 38.2), (47.55, 48.45), (85.0, 85.4)]
    packed = vad.pack_segments(overlong, target_seconds=45.0, max_seconds=60.0, internal_pauses=pauses)
    assert len(packed) == 2
    assert packed[0] == SpeechSpan(0.0, 48.0)
    assert packed[1] == SpeechSpan(48.0, 100.0)
    assert all(s.duration <= 60.0 for s in packed)


def test_pack_segments_splits_overlong_speech_at_energy_dip_without_pauses():
    # 90s audio with a quiet window around 45s.
    samples = np.full(int(90 * RATE), 0.5, dtype=np.float32)
    samples[int(44.5 * RATE) : int(45.5 * RATE)] = 0.0
    packed = vad.pack_segments([SpeechSpan(0.0, 90.0)], target_seconds=45.0, max_seconds=60.0, samples=samples, rate=RATE)
    assert len(packed) == 2
    assert 44.0 <= packed[0].end <= 46.0
    assert packed[1].start == packed[0].end
    assert all(s.duration <= 60.0 for s in packed)


def test_cloud_recognize_wav_uses_vad_segments_and_offsets(tmp_path):
    wav_path = _write_wav(tmp_path / "sample.wav", 30.0, amplitude=500)
    seen: list[tuple[float, float]] = []

    async def fake_recognize(chunk: cloud.Chunk) -> list[dict]:
        seen.append((chunk.offset, chunk.duration))
        return [{"start": chunk.offset + 0.5, "end": chunk.offset + 1.5, "text": f"at-{chunk.offset:.1f}"}]

    stages: dict = {}
    timing.STAGES.set(stages)
    rows = asyncio.run(cloud.recognize_wav(wav_path, fake_recognize, segments=[(2.0, 6.0), (15.0, 20.0), (24.0, 28.0)]))
    assert seen == [(2.0, 4.0), (15.0, 5.0), (24.0, 4.0)]
    assert [r["text"] for r in rows] == ["at-2.0", "at-15.0", "at-24.0"]
    assert stages["parts"] == 3


def test_detect_speech_records_vad_timing_and_handles_no_speech(tmp_path):
    wav_path = _write_wav(tmp_path / "silent.wav", 12.0)
    stages: dict = {}
    timing.STAGES.set(stages)

    result = vad.detect_speech(wav_path, config={"ASR_VAD": "1"}, detector=lambda _p, _c: [])
    assert result == VadResult([], available=True, reason="no_speech")
    assert "vad_ms" in stages
    assert stages["vad_reason"] == "no_speech"
    assert stages["vad_segments"] == 0


def test_asr_transcribe_skips_backend_when_vad_finds_no_speech(tmp_path, monkeypatch):
    wav_path = _write_wav(tmp_path / "music.wav", 10.0)
    called = False

    async def fail_if_called(*_args, **_kwargs):
        nonlocal called
        called = True
        return [{"start": 0.0, "end": 1.0, "text": "should not run"}]

    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": "qwen-cloud", "ASR_VAD": "1"})
    monkeypatch.setattr(vad, "detect_speech", lambda *_a, **_kw: VadResult([], available=True, reason="no_speech"))
    from modules.transcript import qwen_asr
    monkeypatch.setattr(qwen_asr, "transcribe", fail_if_called)

    result = asyncio.run(asr.transcribe(wav_path))
    assert result == []
    assert not called


def test_asr_transcribe_falls_back_to_fixed_chunking_when_vad_unavailable(tmp_path, monkeypatch):
    wav_path = _write_wav(tmp_path / "speech.wav", 10.0)
    captured_segments = ["sentinel"]

    async def fake_qwen(path, *, config, segments=None, **_kwargs):
        captured_segments[0] = segments
        return [{"start": 0.5, "end": 2.0, "text": "正常转写"}]

    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": "qwen-cloud", "ASR_VAD": "1"})
    monkeypatch.setattr(vad, "detect_speech", lambda *_a, **_kw: VadResult(None, available=False, reason="unavailable"))
    from modules.transcript import qwen_asr
    monkeypatch.setattr(qwen_asr, "transcribe", fake_qwen)

    result = asyncio.run(asr.transcribe(wav_path))
    assert captured_segments[0] is None
    assert len(result) == 1 and result[0].text == "正常转写"


def test_local_whisper_uses_vad_segments_shifts_timestamps_and_disables_internal_vad(tmp_path, monkeypatch):
    wav_path = _write_wav(tmp_path / "local.wav", 25.0, amplitude=300)
    internal_vad_flags: list[bool] = []

    def fake_run(part_path, config=None, on_progress=None, *, use_internal_vad=True):
        internal_vad_flags.append(use_internal_vad)
        return [asr.Segment(0.2, 1.4, f"seg-{len(internal_vad_flags)}")]

    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": "faster-whisper", "ASR_VAD": "1"})
    monkeypatch.setattr(
        vad,
        "detect_speech",
        lambda *_a, **_kw: VadResult([SpeechSpan(5.0, 9.0), SpeechSpan(18.0, 22.0)], available=True, reason="ok"),
    )
    monkeypatch.setattr(asr, "_run", fake_run)

    result = asyncio.run(asr.transcribe(wav_path))
    assert internal_vad_flags == [False, False]
    assert [(s.start, s.end, s.text) for s in result] == [
        (5.2, 6.4, "seg-1"),
        (18.2, 19.4, "seg-2"),
    ]
