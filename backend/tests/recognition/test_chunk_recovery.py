"""Replay the provider boundary against real mono PCM, without credentials or network."""
import asyncio
import base64
import io
import json
import wave
from collections import Counter

import httpx
import pytest

from modules.frames import FrameJob, GrabResult
from modules.transcript import Transcript, asr, cloud, qwen_local, run_transcript
from modules.transcript.audio import RATE
from modules.video_source import ResolvedVideo, Stream


def job_for(root):
    stream = Stream("https://example.invalid/media", {}, "source")
    video = ResolvedVideo("local", "fixture", "", "fixture", 4.0, [stream], audio_streams=[stream])
    job = FrameJob("audio-retry", video, None, root, count=1)
    job.transcript = Transcript()
    return job


async def read_track(_stream, path, _timeout):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        for n in range(1, 5):
            wav.writeframes(bytes([n, 1]) * RATE)
    return GrabResult(True)


def reply(n):
    sentence = {"sentence_id": 1, "begin_time": 100, "end_time": 750, "text": f"云端{n}",
                "sentence_end": True}
    return httpx.Response(200, json={"output": {"sentence": sentence, "text": sentence["text"]}})


def setup_cloud(monkeypatch, respond, **options):
    for name in ("ASR_LOCAL_FALLBACK", "OFFLINE_MODE", "HF_HUB_OFFLINE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ASR_BACKEND", "auto")
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setenv("QWEN_ASR_API_KEY", "offline-fixture")
    for key, value in options.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)

    async def send(_transport, request):
        data = json.loads(request.content)["input"]["messages"][0]["content"][0]["input_audio"]["data"]
        with wave.open(io.BytesIO(base64.b64decode(data.split(",", 1)[1]))) as wav:
            assert wav.getnframes() == RATE
            n = wav.readframes(1)[0]
        return await respond(n)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)
    monkeypatch.setattr(qwen_local, "available", lambda config: False)
    monkeypatch.setattr(asr, "_whisper_available", lambda backend: False)


def test_only_the_timed_out_interval_goes_to_local_qwen(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    calls, local = Counter(), []
    fourth = asyncio.Event()

    async def provider(n):
        calls[n] += 1
        if n == 3:
            await asyncio.wait_for(fourth.wait(), timeout=2)
            raise httpx.ReadTimeout("simulated")
        if n == 4:
            fourth.set()
        return reply(n)

    async def qwen(path, *, config, **_kwargs):
        with wave.open(str(path)) as wav:
            local.append((wav.readframes(1)[0], wav.getnframes()))
        return [{"start": 0.2, "end": 0.9, "text": "本机3"}]

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(qwen_local, "available", lambda config: True)
    monkeypatch.setattr(qwen_local, "transcribe", qwen)
    asyncio.run(run_transcript(job, read=read_track))
    assert local == [(3, RATE)]
    assert calls == {1: 1, 2: 1, 3: 2, 4: 1}
    assert job.transcript.status == "done"
    assert [(s.start, s.end, s.text) for s in job.transcript.segments] == [
        (0.1, 0.75, "云端1"), (1.1, 1.75, "云端2"), (2.2, 2.9, "本机3"), (3.1, 3.75, "云端4"),
    ]
    assert not list(tmp_path.glob("*.wav"))


def test_restart_refetches_only_a_real_gap_after_empty_and_confirmed_silence(tmp_path, monkeypatch):
    calls = Counter()

    async def provider(n):
        calls[n] += 1
        if n == 2 and calls[n] == 1:
            return httpx.Response(200, json={"output": {"text": ""}})
        if n == 3:
            return httpx.Response(400, json={"code": "CLIENT_ERROR", "message": "ASR_RESPONSE_HAVE_NO_WORDS"})
        return reply(n)

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="off")
    first = job_for(tmp_path)
    asyncio.run(run_transcript(first, read=read_track))
    assert first.transcript.status == "failed"
    assert [s.text for s in first.transcript.segments] == ["云端1", "云端4"]
    diag = first.transcript.as_dict()["diagnostics"]
    assert [x["status"] for x in diag["chunks"]] == ["success", "failed", "silence", "success"]
    assert diag["chunks"][1]["error"] == "empty"
    second = job_for(tmp_path)
    asyncio.run(run_transcript(second, read=read_track))
    assert second.transcript.status == "done"
    assert [s.start for s in second.transcript.segments] == [0.1, 1.1, 3.1]
    assert second.transcript.summary()["diagnostics"]["counts"]["cached"] == 3
    assert calls == {1: 1, 2: 2, 3: 1, 4: 1}


def test_rejected_key_and_long_wait_stop_more_cloud_requests(tmp_path, monkeypatch):
    for code in (401, 403, 429, 503):
        calls = []

        async def reject(n):
            calls.append(n)
            return httpx.Response(code, headers={"Retry-After": "75"}, text="private provider reply")

        setup_cloud(monkeypatch, reject, ASR_LOCAL_FALLBACK="off")
        monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
        monkeypatch.setattr(qwen_local, "available", lambda _: True)
        job = job_for(tmp_path / str(code))
        asyncio.run(run_transcript(job, read=read_track))
        assert job.transcript.status == "failed"
        assert calls == [1]
        detail = job.transcript.as_dict()
        assert "private provider reply" not in json.dumps(detail)
        diag = detail["diagnostics"]
        assert [chunk["attempts"] for chunk in diag["chunks"]] == [1, 0, 0, 0]
        assert diag["chunks"][0]["http_status"] == code
        assert diag["counts"]["failed"] == 4


def test_bad_timestamp_chunk_is_retryable_and_not_committed_as_silence(tmp_path, monkeypatch):
    calls = Counter()

    async def bad(n):
        calls[n] += 1
        if n == 1 and calls[n] == 1:
            return httpx.Response(200, json={"output": {"text": "missing",
                "sentence": {"begin_time": 300, "end_time": 300, "text": "missing", "sentence_end": True}}})
        return reply(n)

    setup_cloud(monkeypatch, bad)
    job = job_for(tmp_path)
    asyncio.run(run_transcript(job, read=read_track))
    assert job.transcript.status == "failed"
    assert job.transcript.as_dict()["diagnostics"]["chunks"][0]["error"] == "invalid_timestamp"
    assert [s.text for s in job.transcript.segments] == ["云端2", "云端3", "云端4"]
    asyncio.run(run_transcript(job, read=read_track))
    assert calls == {1: 2, 2: 1, 3: 1, 4: 1}
    assert [s.text for s in job.transcript.segments] == ["云端1", "云端2", "云端3", "云端4"]


def test_offline_or_explicit_local_never_sends_audio_even_with_a_configured_key(tmp_path, monkeypatch):
    async def no_upload(n):
        raise AssertionError("offline audio left the local engine")

    async def local(path, *, config, **kwargs):
        return [{"start": 0.25, "end": 1.25, "text": "离线句子"}]

    for key, value in [("OFFLINE_MODE", "1"), ("HF_HUB_OFFLINE", "true"), ("ASR_BACKEND", "local")]:
        with monkeypatch.context() as scoped:
            setup_cloud(scoped, no_upload, **{key: value})
            scoped.setattr(qwen_local, "available", lambda _: True)
            scoped.setattr(qwen_local, "transcribe", local)
            job = job_for(tmp_path / key)
            asyncio.run(run_transcript(job, read=read_track))
            assert job.transcript.status == "done"
            assert [s.text for s in job.transcript.segments] == ["离线句子"]
            assert job.transcript.as_dict()["diagnostics"]["engines"] == {"qwen-local": 4}


def test_cancel_while_waiting_to_retry_does_not_schedule_local_or_cloud_work(tmp_path, monkeypatch):
    attempts = []
    retry = asyncio.Event()

    async def provider(n):
        attempts.append(n)
        retry.set()
        return httpx.Response(429, headers={"Retry-After": "3"})

    async def cancel():
        job = job_for(tmp_path)
        task = asyncio.create_task(run_transcript(job, read=read_track))
        await asyncio.wait_for(retry.wait(), timeout=3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    monkeypatch.setattr(qwen_local, "available", lambda _: attempts.append("local"))
    asyncio.run(cancel())
    assert attempts == [1]
    assert not list(tmp_path.glob("*.wav"))


def test_provider_translating_cancel_to_timeout_must_not_retry_or_fall_back(tmp_path, monkeypatch):
    calls = []
    started = asyncio.Event()

    async def provider(n):
        calls.append(n)
        if len(calls) == 1:
            started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                raise httpx.ReadTimeout("transport shutdown") from None
        return reply(n)

    async def cancel():
        job = job_for(tmp_path)
        task = asyncio.create_task(run_transcript(job, read=read_track))
        await asyncio.wait_for(started.wait(), timeout=3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    asyncio.run(cancel())
    assert calls == [1]


@pytest.mark.parametrize(("policy", "expected"), [
    ("auto", ["qwen-local", "faster-whisper"]),
    ("qwen-local", ["qwen-local"]),
    ("whisper", ["faster-whisper"]),
    ("off", []),
])
def test_only_permitted_fallback_engines_see_the_failed_chunk(tmp_path, monkeypatch, policy, expected):
    local = []

    async def provider(n):
        return httpx.Response(400, text="bad audio") if n == 2 else reply(n)

    async def broken(path, *, config):
        local.append("qwen-local")
        raise qwen_local.LocalASRError("private loader output")

    class Whisper:
        def transcribe(self, path, **kwargs):
            from types import SimpleNamespace

            with wave.open(path) as wav:
                assert wav.getnframes() == RATE and wav.readframes(1)[0] == 2
            local.append("faster-whisper")
            return [SimpleNamespace(start=0.05, end=0.8, text="本机2", no_speech_prob=0, avg_logprob=0,
                                    compression_ratio=0)], None

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK=policy)
    monkeypatch.setattr(asr, "_platform_whisper", lambda: "faster-whisper")
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", broken)
    monkeypatch.setattr(asr, "_whisper_available", lambda _: True)
    monkeypatch.setattr(asr, "_cpu_model", lambda *args: Whisper())
    job = job_for(tmp_path)
    asyncio.run(run_transcript(job, read=read_track))
    assert local == expected
    assert "private loader" not in json.dumps(job.transcript.as_dict())
    assert not list(tmp_path.glob("*.wav"))
    if "faster-whisper" in expected:
        assert job.transcript.status == "done"
        assert job.transcript.segments[1] == asr.Segment(1.05, 1.8, "本机2")
        assert job.transcript.summary()["diagnostics"]["engines"] == {"qwen-cloud": 3, "faster-whisper": 1}
    else:
        assert job.transcript.status == "failed"
        assert [s.text for s in job.transcript.segments] == ["云端1", "云端3", "云端4"]


def test_parallel_request_rechecks_a_wait_extended_by_its_sibling(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from modules.transcript import recovery

    now = 10.0
    calls = []
    chunk = cloud.Chunk(0, RATE, b"")

    async def send():
        calls.append(now)
        return []

    async def sleep(delay):
        nonlocal now
        now += delay
        if now == 11:
            # While this request slept, another in-flight chunk got a later Retry-After.
            run.resume_at = 12

    monkeypatch.setattr(recovery, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(recovery, "asyncio", SimpleNamespace(current_task=asyncio.current_task, sleep=sleep))
    with recovery.session(tmp_path / "sample.wav", {}, "qwen-cloud", None, None) as run:
        run.resume_at = 11
        asyncio.run(recovery.request(chunk, send))
    assert calls == [12]


@pytest.mark.parametrize("engine", ["qwen-cloud", "groq"])
def test_network_interruption_is_retryable_without_replaying_neighbors(tmp_path, monkeypatch, engine):
    counts = Counter()

    async def provider(n):
        counts[n] += 1
        if n == 2 and counts[n] == 1:
            raise httpx.ReadError("dropped connection")
        if engine == "groq":
            return httpx.Response(200, json={"segments": [{"start": 0.1, "end": 0.75, "text": str(n)}]})
        return reply(n)

    setup_cloud(monkeypatch, provider, ASR_BACKEND=engine, GROQ_ASR_API_KEY="offline-fixture")
    if engine == "groq":
        async def send(_transport, request):
            body = await request.aread()
            start = body.index(b"RIFF")
            with wave.open(io.BytesIO(body[start:])) as wav:
                return await provider(wav.readframes(1)[0])
        monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)
    job = job_for(tmp_path)
    asyncio.run(run_transcript(job, read=read_track))
    assert counts == {1: 1, 2: 2, 3: 1, 4: 1}
    assert job.transcript.status == "done"
    gap = job.transcript.as_dict()["diagnostics"]["chunks"][1]
    assert gap["attempts"] == 2 and gap["events"][0]["error"] == "network"
    assert gap["events"][0]["http_status"] is None


def test_only_filtered_speech_is_a_gap_not_cacheable_silence(tmp_path, monkeypatch):
    calls = Counter()

    async def provider(n):
        calls[n] += 1
        if n == 2 and calls[n] == 1:
            return reply("请不吝点赞")
        return reply(n)

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="off")
    job = job_for(tmp_path)
    asyncio.run(run_transcript(job, read=read_track))
    assert job.transcript.status == "failed"
    assert [s.start for s in job.transcript.segments] == [0.1, 2.1, 3.1]
    assert job.transcript.as_dict()["diagnostics"]["chunks"][1]["error"] == "empty"
    asyncio.run(run_transcript(job, read=read_track))
    assert job.transcript.status == "done"
    assert calls == {1: 1, 2: 2, 3: 1, 4: 1}
    assert job.transcript.summary()["diagnostics"]["counts"]["cached"] == 3


def test_manual_qwen_context_only_invalidates_the_local_qwen_result(tmp_path, monkeypatch):
    calls, prompts = Counter(), []

    async def provider(n):
        calls[n] += 1
        return httpx.Response(400) if n == 2 else reply(n)

    async def local(path, *, config, **kwargs):
        prompts.append(config["QWEN_LOCAL_CONTEXT"])
        return [{"start": 0.1, "end": 0.8, "text": prompts[-1]}]

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="qwen-local")
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    job = job_for(tmp_path)
    for prompt in ("上下文甲", "上下文乙", "上下文乙"):
        monkeypatch.setenv("QWEN_LOCAL_CONTEXT", prompt)
        asyncio.run(run_transcript(job, read=read_track))
        assert job.transcript.status == "done"
        assert job.transcript.segments[1].text == prompt
    assert prompts == ["上下文甲", "上下文乙"]
    assert calls == {1: 1, 2: 2, 3: 1, 4: 1}
