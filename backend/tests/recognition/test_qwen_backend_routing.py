import asyncio

import pytest

from modules.transcript import asr, paraformer, qwen_asr, qwen_local, timing


def test_auto_prefers_only_ready_local_qwen(monkeypatch):
    monkeypatch.setattr(qwen_local, "available", lambda config: False)
    assert asr.backend_name({}) == asr._platform_whisper()
    monkeypatch.setattr(qwen_local, "available", lambda config: True)
    assert asr.backend_name({"ASR_BACKEND": "auto"}) == "qwen-local"
    assert asr.backend_name({"ASR_BACKEND": "faster-whisper"}) == "faster-whisper"
    assert asr.backend_name({"ASR_BACKEND": "qwen-cloud"}) == "qwen-cloud"


@pytest.mark.parametrize(("backend", "provider"), [
    ("qwen-cloud", qwen_asr), ("paraformer", paraformer),
])
def test_cloud_failure_prefers_local_qwen_and_cleans_segments(tmp_path, monkeypatch, backend, provider):
    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": backend})
    monkeypatch.setattr(qwen_local, "available", lambda config: True)

    async def fail(path, *, config):
        raise asr.CloudASRError("供应商识别失败")

    async def local(path, *, config):
        return [{"start": 1, "end": 2, "text": "有效语音"},
                {"start": 3, "end": 4, "text": "请不吝点赞"}]

    monkeypatch.setattr(provider, "transcribe", fail)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    stages = {}
    monkeypatch.setattr(timing, "STAGES", timing.ContextVar("test_transcript_stages", default=stages))
    assert asyncio.run(asr.transcribe(tmp_path / "audio.wav")) == [asr.Segment(1, 2, "有效语音")]
    assert stages["asr_fallback"] == "qwen-local"


def test_qwen_cloud_failure_with_no_local_backend_surfaces_original_error(tmp_path, monkeypatch):
    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": "qwen-cloud"})
    monkeypatch.setattr(qwen_local, "available", lambda config: False)
    monkeypatch.setattr(asr, "_whisper_available", lambda backend: False)

    async def fail(path, *, config):
        raise qwen_asr.QwenASRError("千问语音转写返回了无效的时间戳")

    monkeypatch.setattr(qwen_asr, "transcribe", fail)
    with pytest.raises(qwen_asr.QwenASRError, match="无效的时间戳"):
        asyncio.run(asr.transcribe(tmp_path / "audio.wav"))
