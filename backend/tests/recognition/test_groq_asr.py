import asyncio
import io
import wave
from email import policy
from email.parser import BytesParser
from types import SimpleNamespace

import httpx
import pytest

from modules.frames.grabber import GrabResult
from modules.transcript import asr, groq_asr, task
from modules.transcript.audio import RATE
from modules.transcript.cloud import CloudASRError


def write_wav(path, seconds):
    with wave.open(str(path), "wb") as file:
        file.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        file.writeframes(b"\0\0" * (RATE * seconds))
    return path


def test_groq_wav_uploads_are_bounded_and_use_original_time(tmp_path, monkeypatch):
    path = write_wav(tmp_path / "long.wav", 365)
    durations, billable = [], []
    monkeypatch.setattr(groq_asr.spend, "asr", billable.append)

    def reply(request):
        assert request.method == "POST"
        assert str(request.url) == groq_asr.BASE_URL + groq_asr.ENDPOINT
        assert request.headers["authorization"] == "Bearer fixture-only"
        multipart = f"Content-Type: {request.headers['content-type']}\r\n\r\n".encode() + request.content
        parts = BytesParser(policy=policy.default).parsebytes(multipart).iter_parts()
        fields = {part.get_param("name", header="Content-Disposition"): part for part in parts}
        assert fields["model"].get_payload() == "whisper-large-v3"
        assert fields["response_format"].get_payload() == "verbose_json"
        assert fields["timestamp_granularities[]"].get_payload() == "segment"
        assert fields["language"].get_payload() == "zh"
        with wave.open(io.BytesIO(fields["file"].get_payload(decode=True))) as file:
            assert (file.getnchannels(), file.getsampwidth(), file.getframerate()) == (1, 2, RATE)
            durations.append(file.getnframes() / RATE)
        return httpx.Response(200, json={"segments": [{"start": 1.2, "end": 2.8, "text": " 调整视角。"}]})

    config = {
        "GROQ_ASR_API_KEY": "fixture-only",
        "GROQ_ASR_MODEL": "whisper-large-v3",
        "ASR_LANGUAGE": "zh",
        "ASR_PRICE_PER_HOUR": "0.8",
    }
    segments = asyncio.run(groq_asr.transcribe(path, config=config, transport=httpx.MockTransport(reply)))
    assert durations == [180, 180, 5]
    assert billable == [180, 180, 10]
    assert [segment["start"] for segment in segments] == pytest.approx([1.2, 181.2, 361.2])
    assert [segment["end"] for segment in segments] == pytest.approx([2.8, 182.8, 362.8])
    assert [segment["text"] for segment in segments] == ["调整视角。"] * 3


@pytest.mark.parametrize(("reply", "message"), [
    (httpx.Response(401, text="private upstream body"), "鉴权失败"),
    (httpx.Response(429, text="private upstream body"), "请求受限"),
    (httpx.Response(200, json={"text": "unsegmented"}), "未返回分段时间戳"),
    (httpx.Response(200, json={"text": "unsegmented", "segments": []}), "未返回分段时间戳"),
    (httpx.Response(200, json={"segments": [{"start": 6, "end": 8, "text": "outside the chunk"}]}), "无效的时间戳"),
])
def test_groq_errors_are_safe_and_require_real_timestamps(tmp_path, reply, message):
    path = write_wav(tmp_path / "short.wav", 2)
    with pytest.raises(CloudASRError, match=message) as error:
        asyncio.run(groq_asr.transcribe(path, config={"GROQ_ASR_API_KEY": "fixture-only"},
                                        transport=httpx.MockTransport(lambda _: reply)))
    assert "private upstream body" not in str(error.value)


def test_groq_routing_requires_a_separate_key_and_can_retry(tmp_path, monkeypatch):
    config = {"ASR_BACKEND": "groq", "LLM_API_KEY": "separate-provider-fixture"}
    monkeypatch.setattr(asr, "settings", lambda: config)
    assert not asr.available()
    assert asr.model_name(config) == groq_asr.DEFAULT_MODEL
    events = []
    job = SimpleNamespace(video=SimpleNamespace(audio_streams=[object()], duration=1),
                          transcript=task.Transcript(), root=tmp_path, emit=events.append)
    asyncio.run(task.run_transcript(job))
    assert job.transcript.status == "failed"
    assert events[-1]["message"] == groq_asr.MISSING_KEY

    config["GROQ_ASR_API_KEY"] = "groq-fixture-only"
    assert asr.available()

    async def read(_stream, path, _timeout):
        write_wav(path, 1)
        return GrabResult(True)

    async def recognize(path, *, config):
        assert path.is_file() and groq_asr.key(config) == "groq-fixture-only"
        return [{"start": 0.1, "end": 0.75, "text": "关键步骤。"}]

    monkeypatch.setattr(groq_asr, "transcribe", recognize)
    asyncio.run(task.run_transcript(job, read=read))
    assert job.transcript.as_dict()["segments"] == [{"start": 0.1, "end": 0.75, "text": "关键步骤。"}]
    assert events[-1]["status"] == "done"
    assert not (tmp_path / "audio.wav").exists()
