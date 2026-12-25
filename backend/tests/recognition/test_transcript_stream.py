"""Streaming transport, publication, replay and cancellation without external services (#313)."""
import asyncio
import io
import shutil
import wave
from collections import Counter

import httpx
import pytest

from modules.agent.tools import AgentTools
from modules.frames import GrabResult
from modules.store import SessionStore
from modules.transcript import Transcript, asr, audio, cloud, qwen_local, run_transcript
from modules.transcript.audio import RATE
from tests.recognition.test_chunk_recovery import job_for, reply, setup_cloud


def pcm(number, frames=RATE):
    return bytes([number, 1]) * frames


def write_track(path, rows):
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        for row in rows:
            out.writeframes(row)


async def wait_until(job, predicate):
    seq = 0
    async with asyncio.timeout(4):
        while not predicate():
            assert job.transcript.status in {"pending", "running"}, job.transcript.message
            seq += len(await job.wait_events(seq, timeout=0.2))


@pytest.mark.parametrize("engine", ["qwen-cloud", "qwen-local", "faster-whisper"])
def test_search_read_and_replay_before_last_audio_is_available(tmp_path, monkeypatch, engine):
    job = job_for(tmp_path)
    release = asyncio.Event()

    async def read(_stream, _timeout, frames, send):
        assert frames == RATE
        await send(0, pcm(1))
        await release.wait()
        await send(RATE, pcm(2))
        return GrabResult(True)

    async def provider(n):
        assert engine == "qwen-cloud"
        return reply(n)

    async def local(path, config, backend, **_kwargs):
        assert engine == backend
        with wave.open(str(path)) as wav:
            n = wav.readframes(1)[0]
        return [asr.Segment(0.1, 0.75, f"云端{n}")]

    setup_cloud(monkeypatch, provider, ASR_BACKEND=engine)
    monkeypatch.setattr(asr, "available", lambda: True)
    monkeypatch.setattr(asr, "_local_transcribe", local)
    monkeypatch.setattr(audio, "read_chunks", read)

    async def run():
        task = asyncio.create_task(run_transcript(job))
        try:
            await wait_until(job, lambda: bool(job.transcript.segments))
            assert not task.done() and job.transcript.running
            assert job.transcript.coverage["read"] == job.transcript.coverage["indexed"] == [[0, 1]]
            assert job.transcript.diagnostics.read["status"] == "running"
            tools = AgentTools(job, enable_multimodal_embedding=False)
            hit = (await tools.search_transcript("云端1")).data["hits"][0]
            assert hit["source"] == "speech" and hit["t"] == 0.1
            assert "云端1" in (await tools.read_transcript(0, 1)).text
            assert "尚未就绪" in (await tools.read_transcript(1, 2)).text
            first = next(event["patch"] for event in job.events if event.get("patch"))
            assert first["segments"] == job.transcript.as_dict()["segments"]
            assert first["start"] == 0 and first["end"] == 1 and first["job_id"] == job.id
        finally:
            release.set()
            await task

    asyncio.run(run())
    assert job.transcript.status == "done"
    assert job.transcript.coverage["indexed"] == [[0, 2]]
    assert [segment.start for segment in job.transcript.segments] == [0.1, 1.1]
    assert not list(tmp_path.glob("*.wav"))


def test_third_then_first_keeps_middle_gap_and_restart_only_retries_middle(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    store = SessionStore(tmp_path / "sessions.sqlite")
    store.create(job, "fixture")
    calls = Counter()
    release = asyncio.Event()

    async def provider(n):
        calls[n] += 1
        if n == 1:
            await release.wait()
        if n == 2 and calls[n] == 1:
            return httpx.Response(400)
        return reply(n)

    async def read(_stream, _timeout, frames, send):
        for i in range(3):
            await send(i * frames, pcm(i + 1))
        await send(3 * frames, bytes(2 * frames))
        return GrabResult(True)

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="off")
    monkeypatch.setattr(audio, "read_chunks", read)

    async def run():
        task = asyncio.create_task(run_transcript(job, checkpoint=store.save_transcript))
        try:
            await wait_until(job, lambda: bool(job.transcript.segments))
            coverage = job.transcript.summary()["coverage"]
            assert coverage["transcribed"] == coverage["indexed"] == [[2, 3]]
            assert coverage["failed"] == [[1, 2]]
            assert [s.start for s in job.transcript.segments] == [2.1]
        finally:
            release.set()
            await task

    asyncio.run(run())
    assert job.transcript.status == "failed"
    info = job.transcript.as_dict()["coverage"]
    assert info["read"] == [[0, 4]] and info["indexed"] == [[0, 1], [2, 3]]
    assert info["silence"] == [[3, 4]] and info["failed"] == [[1, 2]]
    updates = [event["patch"] for event in job.events if event.get("patch")]
    assert [row["start"] for row in updates if row["segments"]] == [2, 0]
    assert all(len(row["segments"]) <= 1 for row in updates)
    assert [row["revision"] for row in updates] == list(range(1, len(updates) + 1))
    reopened = store.restore(job.id, None, job.root).transcript
    store.close()
    assert reopened.coverage == info
    assert reopened.status == "failed"
    assert Transcript.from_dict(job.transcript.as_dict(), job_id="unrelated").coverage is None
    job.transcript = reopened
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "done"
    assert job.transcript.coverage["indexed"] == [[0, 3]]
    assert job.transcript.coverage["run_id"] != info["run_id"]
    assert calls == {1: 1, 2: 2, 3: 1}


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg is not installed")
def test_pipe_preserves_samples_and_final_partial_block(tmp_path):
    path = tmp_path / "source.wav"
    rows = [pcm(1), pcm(2), pcm(3, RATE - 17)]
    write_track(path, rows)
    stream = job_for(tmp_path).video.audio_streams[0]
    stream = type(stream)(str(path), {}, "fixture")
    seen = []

    async def send(start, data):
        seen.append((start, data))

    result = asyncio.run(audio.read_chunks(stream, 5, RATE, send))
    assert result.ok and seen == [(index * RATE, row) for index, row in enumerate(rows)]


def test_cancel_with_a_full_queue_flushes_only_successes_and_reuses_them(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    store = SessionStore(tmp_path / "sessions.sqlite")
    store.create(job, "fixture")
    calls, read_offsets = Counter(), []
    reading = asyncio.Event()
    cleanup = asyncio.Event()

    async def read(_stream, _timeout, frames, send):
        try:
            for i in range(12):
                read_offsets.append(i)
                await send(i * frames, pcm(i + 1))
        finally:
            cleanup.set()
        return GrabResult(True)

    async def provider(n):
        calls[n] += 1
        if n == 2 and calls[n] == 1:
            reading.set()
            await asyncio.Future()
        return reply(n)

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    monkeypatch.setattr(audio, "read_chunks", read)

    async def cancel():
        task = asyncio.create_task(run_transcript(job, checkpoint=store.save_transcript))
        await asyncio.wait_for(reading.wait(), timeout=3)
        await wait_until(job, lambda: len(read_offsets) >= 5)
        assert len(read_offsets) == 5  # one success, one running, two waiting and one blocked write
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 3)
        assert cleanup.is_set()

    asyncio.run(cancel())
    assert calls == {1: 1, 2: 1}
    restored = store.restore(job.id, None, job.root).transcript
    store.close()
    assert restored.status == "failed" and restored.coverage["indexed"] == [[0, 1]]
    assert restored.diagnostics.read["error"] == "interrupted"
    job.transcript = restored
    asyncio.run(run_transcript(job))
    assert calls == {i: 2 if i == 2 else 1 for i in range(1, 13)}
    assert job.transcript.coverage["indexed"] == [[0, 12]]


def test_replaced_job_cannot_be_mutated_by_late_read_or_provider_events(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    gate, started = asyncio.Event(), asyncio.Event()
    order = []

    async def read(_stream, _timeout, frames, send):
        order.append(len(order) + 1)
        await send(0, pcm(order[-1]))
        return GrabResult(True)

    async def provider(n):
        if n == 1:
            started.set()
            await gate.wait()
        return reply(n)

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(audio, "read_chunks", read)

    async def run():
        old = asyncio.create_task(run_transcript(job))
        await asyncio.wait_for(started.wait(), timeout=3)
        await run_transcript(job)
        saved = job.transcript.as_dict()
        count = len(job.events)
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await old
        assert job.transcript.as_dict() == saved and len(job.events) == count

    asyncio.run(run())
    assert job.transcript.segments == [asr.Segment(0.1, 0.75, "云端2")]


def test_source_resume_and_unread_jump_are_not_silence(tmp_path, monkeypatch):
    calls = []

    async def pipe(_stream, offset, _timeout, consume):
        calls.append(offset)
        if offset == 0:
            await consume(pcm(1, RATE + 4000))
        if offset == 1.25:
            await consume(pcm(2, 12000))
        if offset == 5:
            await consume(pcm(3, 4 * RATE))
        return 0, "Duration: 00:00:09.00"

    seen = []

    async def send(first, raw):
        seen.append((first, raw))

    monkeypatch.setattr(audio, "_pipe_pcm", pipe)
    monkeypatch.setattr(audio.resume, "STALL_PLAN", [(0, 3)])
    result = asyncio.run(audio.read_chunks(job_for(tmp_path).video.audio_streams[0], 2, RATE, send))
    assert result.ok and result.kind == "gaps"
    assert calls == [0, 1.25, 2, 5]
    assert [start / RATE for start, _ in seen] == [0, 1, 5, 6, 7, 8]
    assert seen[1][1] == pcm(1, 4000) + pcm(2, 12000)


def test_source_refresh_and_recovered_mixed_engine_publish_only_one_final_patch(tmp_path, monkeypatch):
    from tests.recognition.test_transcript import make_job

    job = make_job(tmp_path)
    seen = []

    async def read(stream, _timeout, _frames, send):
        if stream.url != "https://fresh":
            return GrabResult(False, "forbidden")
        await send(0, pcm(1))
        return GrabResult(True)

    async def provider(n):
        seen.append(n)
        return httpx.Response(503, headers={"Retry-After": "0"})

    async def local(path, **kwargs):
        return [{"start": .05, "end": .9, "text": "补齐"}]

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="qwen-local")
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "done"
    assert seen == [1, 1] and job.resolver.refreshes == 1
    assert job.transcript.diagnostics.read["attempts"] == 3
    patches = [event["patch"] for event in job.events if event.get("patch")]
    assert len(patches) == 1 and patches[0]["segments"][0]["text"] == "补齐"
    assert [event["status"] for event in job.transcript.as_dict()["diagnostics"]["chunks"][0]["events"]] == [
        "retry", "fallback",
    ]


def test_vad_gaps_and_words_keep_the_same_absolute_offsets_with_user_choices(tmp_path, monkeypatch):
    from modules.transcript import vad

    job = job_for(tmp_path)
    evidence = []

    async def read(_stream, _timeout, frames, send):
        await send(0, pcm(1))
        await send(frames, pcm(2))
        return GrabResult(True)

    def detect(raw, **kwargs):
        spans = [] if raw[0] == 1 else [vad.SpeechSpan(0.125, 0.875)]
        return vad.VadResult(spans, True)

    async def local(path, **_kwargs):
        with wave.open(str(path)) as source:
            assert source.getnframes() == .75 * RATE
        return [{"start": .125, "end": .625, "text": "原文"}]

    def apply(rows):
        assert isinstance(rows[0], asr.Segment)
        evidence.append((rows[0].start, rows[0].end))
        rows[0].original_text = rows[0].text
        rows[0].text = "用户选择"

    job.apply_transcript_choices = apply
    monkeypatch.setenv("ASR_BACKEND", "qwen-local")
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(vad, "available", lambda _: True)
    monkeypatch.setattr(vad, "detect_speech", detect)
    asyncio.run(run_transcript(job))
    coverage = job.transcript.coverage
    assert coverage["indexed"] == [[1.125, 1.875]]
    assert coverage["silence"] == [[0, 1.125], [1.875, 2]]
    assert evidence == [(1.25, 1.75)]
    rows = [row for ev in job.events if ev.get("patch") for row in ev["patch"]["segments"]]
    assert rows == [{"start": 1.25, "end": 1.75, "text": "用户选择", "original_text": "原文"}]


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg is not installed")
def test_batch_and_streaming_preserve_boundary_duplicates_and_fractional_tail(tmp_path, monkeypatch):
    path = tmp_path / "source.wav"
    write_track(path, [pcm(1), pcm(2), pcm(3, RATE - 2000)])
    calls = []

    async def fake(_client, _model, _language, chunk, **_kwargs):
        start = chunk.offset
        calls.append(chunk.chunk_id)
        text = "跨界同一句" if start < 2 else "结尾"
        return [{"start": start + .1, "end": start + chunk.duration, "text": text}], 0

    from modules.transcript import qwen_asr
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setenv("ASR_BACKEND", "qwen-cloud")
    monkeypatch.setenv("QWEN_ASR_API_KEY", "offline-fixture")
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(qwen_asr, "_recognize", fake)

    def run(mode):
        monkeypatch.setenv("ASR_STREAMING", mode)
        job = job_for(tmp_path / mode)
        stream = job.video.audio_streams[0]
        job.video.audio_streams = [type(stream)(str(path), {}, "fixture")]
        asyncio.run(run_transcript(job))
        assert job.transcript.status == "done"
        return job

    batch = run("off")
    live = run("auto")
    assert batch.transcript.coverage is None
    assert live.transcript.coverage["indexed"] == [[0, 2.875]]
    assert batch.transcript.segments == live.transcript.segments == [
        asr.Segment(.1, 2, "跨界同一句"), asr.Segment(2.1, 2.875, "结尾"),
    ]
    assert sorted(calls[:3]) == sorted(calls[3:])
    replay = []
    for event in live.events:
        if patch := event.get("patch"):
            replay = [row for row in replay if not patch["start"] <= row["start"] < patch["end"]]
            replay.extend(patch["segments"])
    assert sorted(replay, key=lambda row: row["start"]) == live.transcript.as_dict()["segments"]


def test_actual_read_gaps_never_claim_silence_and_remain_retryable(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    job.video.duration = 12.0
    attempts = []

    async def pipe(_stream, offset, _timeout, consume):
        attempts.append(offset)
        if offset == 0:
            await consume(pcm(1))
        if offset == 3:
            await consume(pcm(2))
        return 0, "Duration: 00:00:12.00"

    async def provider(n):
        return reply(n)

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(audio, "_pipe_pcm", pipe)
    monkeypatch.setattr(audio.resume, "STALL_PLAN", [(0, 2)])
    asyncio.run(run_transcript(job))
    assert attempts == [0, 1, 3, 4, 6]
    assert job.transcript.status == "failed"
    coverage = job.transcript.coverage
    assert coverage["read"] == coverage["indexed"] == [[0, 1], [3, 4]]
    assert coverage["silence"] == []
    assert coverage["failed"] == [[1, 3], [4, 12]]
    assert [segment.start for segment in job.transcript.segments] == [.1, 3.1]
    failed = [row for row in job.transcript.as_dict()["diagnostics"]["chunks"] if row["status"] == "failed"]
    assert len(failed) == 2 and all(row["error"] == "read" and row["attempts"] == 0 for row in failed)


def test_vad_keeps_short_speech_split_across_two_pcm_windows(monkeypatch):
    from modules.transcript import vad

    cfg = {"ASR_VAD_MIN_SPEECH_MS": "250"}
    ending = vad.detect_speech(pcm(1), config=cfg, detector=lambda *_: [vad.SpeechSpan(.84, 1.0)])
    beginning = vad.detect_speech(pcm(2), config=cfg, detector=lambda *_: [vad.SpeechSpan(0, .16)])
    blip = vad.detect_speech(pcm(3), config=cfg, detector=lambda *_: [vad.SpeechSpan(.4, .56)])
    assert ending.spans and beginning.spans and not blip.spans


def test_invalid_timestamp_recovered_locally_does_not_fail_the_stream(tmp_path, monkeypatch):
    job = job_for(tmp_path)

    async def read(_stream, _timeout, _frames, send):
        await send(0, pcm(1))
        return GrabResult(True)

    async def provider(_n):
        sentence = {"sentence_id": 1, "begin_time": 100, "end_time": 100, "text": "无效", "sentence_end": True}
        return httpx.Response(200, json={"output": {"sentence": sentence, "text": "无效"}})

    async def local(path, **_):
        return [{"start": .1, "end": .75, "text": "本机恢复"}]

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="qwen-local")
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "done"
    assert job.transcript.coverage["indexed"] == [[0, 1]]
    assert job.transcript.segments == [asr.Segment(.1, .75, "本机恢复")]


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg is not installed")
def test_real_resume_seeks_to_an_exact_sample_and_cancel_reaps_blocked_decoder(tmp_path, monkeypatch):
    path = tmp_path / "source.wav"
    raw = bytes(range(256)) * (RATE * 2 * 12 // 256)
    write_track(path, [raw])
    stream = type(job_for(tmp_path).video.audio_streams[0])(str(path), {}, "fixture", audio_duration=12.0)
    original = audio._pipe_pcm
    split = RATE + 3
    calls, seen = [], []

    async def cutoff(source, offset, timeout, consume):
        calls.append(offset)
        if offset == 0:
            await consume(raw[:2 * split])
            return 0, ""
        return await original(source, offset, timeout, consume)

    async def send(_start, data):
        seen.append(data)

    monkeypatch.setattr(audio, "_pipe_pcm", cutoff)
    assert asyncio.run(audio.read_chunks(stream, 5, RATE, send)).ok
    assert calls == [0, split / RATE]
    assert len(b"".join(seen)) == len(raw) and b"".join(seen) == raw

    entered, processes = asyncio.Event(), []
    spawn = asyncio.create_subprocess_exec

    async def remember(*args, **kwargs):
        process = await spawn(*args, **kwargs)
        processes.append(process)
        return process

    async def blocked(_data):
        entered.set()
        await asyncio.Future()

    async def cancel():
        task = asyncio.create_task(original(stream, 0, 5, blocked))
        await asyncio.wait_for(entered.wait(), 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 3)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", remember)
    asyncio.run(cancel())
    assert len(processes) == 1 and processes[0].returncode is not None


def test_groq_streaming_uses_absolute_time_for_retried_blocks(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    calls = Counter()

    async def read(_stream, _timeout, frames, send):
        for n in range(3):
            await send(n * frames, pcm(n + 1))
        return GrabResult(True)

    async def provider(_transport, request):
        body = await request.aread()
        with wave.open(io.BytesIO(body[body.index(b"RIFF"):])) as part:
            n = part.readframes(1)[0]
        calls[n] += 1
        if n == 2 and calls[n] == 1:
            raise httpx.ReadTimeout("provider timed out")
        return httpx.Response(200, json={"segments": [{"start": .25, "end": .5, "text": str(n)}]})

    monkeypatch.setenv("ASR_BACKEND", "groq")
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setenv("ASR_LOCAL_FALLBACK", "off")
    monkeypatch.setenv("GROQ_ASR_API_KEY", "offline-fixture")
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", provider)
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "done" and calls == {1: 1, 2: 2, 3: 1}
    assert job.transcript.coverage["indexed"] == [[0, 3]]
    assert [s.start for s in job.transcript.segments] == [.25, 1.25, 2.25]


def test_invalid_cloud_model_uses_local_only_when_allowed(tmp_path, monkeypatch):
    job = job_for(tmp_path)

    async def provider(_n):
        pytest.fail("invalid model must not start a network request")

    async def read(_stream, _timeout, _frames, send):
        await send(0, pcm(1))
        return GrabResult(True)

    async def local(path, **_):
        return [{"start": .1, "end": .75, "text": "本机恢复"}]

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="off", QWEN_ASR_MODEL="unsupported")
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(qwen_local, "available", lambda _: True)
    monkeypatch.setattr(qwen_local, "transcribe", local)
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "failed" and not job.transcript.segments
    assert job.transcript.diagnostics.read["attempts"] == 0
    monkeypatch.setenv("ASR_LOCAL_FALLBACK", "qwen-local")
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "done"
    assert job.transcript.diagnostics.summary()["engines"] == {"qwen-local": 1}


def test_local_cancellation_waits_for_open_chunk_without_publishing_late_words(tmp_path, monkeypatch):
    import threading

    job = job_for(tmp_path)
    release = threading.Event()
    paths = []

    async def read(_stream, _timeout, frames, send):
        await send(0, pcm(1))
        await send(frames, pcm(2))
        return GrabResult(True)

    def run_native(path, _config):
        paths.append(path)
        assert release.wait(3)
        return [asr.Segment(.2, .8, "过期回复")]

    async def run():
        task = asyncio.create_task(run_transcript(job))
        try:
            async with asyncio.timeout(3):
                while not paths:
                    await asyncio.sleep(.005)
            task.cancel()
            await asyncio.sleep(.01)
            assert paths[0].exists() and not task.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    monkeypatch.setenv("ASR_BACKEND", "faster-whisper")
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setattr(asr, "available", lambda: True)
    monkeypatch.setattr(asr, "_run", run_native)
    monkeypatch.setattr(audio, "read_chunks", read)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    asyncio.run(run())
    assert len(paths) == 1 and not paths[0].exists()
    assert not job.transcript.segments and not job.transcript.coverage["indexed"]


@pytest.mark.parametrize("engine", ["faster-whisper", "qwen-cloud"])
def test_whisper_confirmed_silence_is_reused_on_direct_and_fallback_chunks(tmp_path, monkeypatch, engine):
    from types import SimpleNamespace

    job = job_for(tmp_path)
    calls, remote = [], []

    async def read(_stream, _timeout, frames, send):
        for n in (1, 2, 3):
            await send((n - 1) * frames, pcm(n))
        return GrabResult(True)

    async def provider(n):
        remote.append(n)
        return httpx.Response(400) if n == 2 else reply(n)

    def recognize(path, **options):
        with wave.open(path) as wav:
            n = wav.readframes(1)[0]
        calls.append(n)
        assert options["vad_filter"]
        if n == 2:
            return iter([]), SimpleNamespace(duration=1.0, duration_after_vad=0.0)
        segment = SimpleNamespace(start=.1, end=.75, text=f"句子{n}", no_speech_prob=0,
                                  avg_logprob=0, compression_ratio=1)
        return iter([segment]), SimpleNamespace(duration=1, duration_after_vad=.75)

    setup_cloud(monkeypatch, provider, ASR_BACKEND=engine, ASR_LOCAL_FALLBACK="whisper")
    monkeypatch.setattr(asr, "_platform_whisper", lambda: "faster-whisper")
    monkeypatch.setattr(asr, "_whisper_available", lambda _: True)
    monkeypatch.setattr(asr, "_cpu_model", lambda *_: SimpleNamespace(transcribe=recognize))
    monkeypatch.setattr(audio, "read_chunks", read)
    for attempt in range(2):
        asyncio.run(run_transcript(job))
        transcript = job.transcript
        assert transcript.status == "done"
        assert transcript.coverage["silence"] == [[1, 2]]
        assert transcript.coverage["indexed"] == [[0, 1], [2, 3]]
        assert transcript.coverage["failed"] == []
        middle = transcript.as_dict()["diagnostics"]["chunks"][1]
        assert middle["status"] == "silence" and middle["engine"] == "faster-whisper"
        assert middle["cached"] is bool(attempt)
        assert calls == ([1, 2, 3] if engine == "faster-whisper" else [2])
        assert sorted(remote) == ([] if engine == "faster-whisper" else [1, 2, 3])


@pytest.mark.parametrize(("duration", "remaining", "filtered"), [
    (1, None, False), (1, False, False), (1, .5, False), (0, 0, False), (1, 0, True),
])
def test_whisper_ambiguous_or_filtered_empty_is_still_retryable(tmp_path, monkeypatch, duration, remaining, filtered):
    from types import SimpleNamespace

    job = job_for(tmp_path)

    async def read(_stream, _timeout, frames, send):
        await send(0, pcm(1))
        return GrabResult(True)

    def recognize(path, **options):
        rows = [SimpleNamespace(start=0, end=.5, text="字幕志愿者", no_speech_prob=0,
                                avg_logprob=0, compression_ratio=1)] if filtered else []
        return iter(rows), SimpleNamespace(duration=duration, duration_after_vad=remaining)

    monkeypatch.setenv("ASR_BACKEND", "faster-whisper")
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(asr, "_whisper_available", lambda _: True)
    monkeypatch.setattr(asr, "_cpu_model", lambda *_: SimpleNamespace(transcribe=recognize))
    monkeypatch.setattr(audio, "read_chunks", read)
    asyncio.run(run_transcript(job))
    assert job.transcript.status == "failed"
    assert job.transcript.coverage["failed"] == [[0, 1]]
    assert job.transcript.coverage["silence"] == []
    assert job.transcript.as_dict()["diagnostics"]["chunks"][0]["error"] == "empty"


def test_whisper_does_not_redetect_an_external_vad_edge_slice(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from modules.transcript import vad

    job = job_for(tmp_path)
    filtering = []

    async def read(_stream, _timeout, frames, send):
        await send(0, pcm(1))
        return GrabResult(True)

    def recognize(path, **options):
        filtering.append(options["vad_filter"])
        with wave.open(path) as wav:
            assert wav.getnframes() == RATE // 8
        row = SimpleNamespace(start=0, end=.125, text="好", no_speech_prob=0, avg_logprob=0, compression_ratio=1)
        return iter([row]), None

    monkeypatch.setenv("ASR_BACKEND", "faster-whisper")
    monkeypatch.setattr(vad, "available", lambda _: True)
    monkeypatch.setattr(vad, "detect_speech", lambda *_a, **_kw: vad.VadResult([vad.SpeechSpan(.875, 1)], True))
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(asr, "_whisper_available", lambda _: True)
    monkeypatch.setattr(asr, "_cpu_model", lambda *_: SimpleNamespace(transcribe=recognize))
    monkeypatch.setattr(audio, "read_chunks", read)
    asyncio.run(run_transcript(job))
    assert filtering == [False]
    assert job.transcript.status == "done"
    assert job.transcript.coverage["silence"] == [[0, .875]]
    assert job.transcript.segments == [asr.Segment(.875, 1, "好")]
