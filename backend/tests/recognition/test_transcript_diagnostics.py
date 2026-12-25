"""The transcript shown after a restart must still explain how the words were obtained (#311)."""
import asyncio
import json
import wave

import httpx
import pytest
from fastapi import HTTPException

from modules.frames import FrameJob, GrabResult
from modules.runtime import log
from modules.screentext import ScreenText
from modules.store import SessionStore
from modules.transcript import Segment, Transcript, run_transcript, timing
from modules.transcript.audio import RATE
from modules.transcript.cloud import Chunk, CloudASRError
from tests.recognition.test_transcript import video


def make_job(root, name):
    job = FrameJob(name, video(), None, root / name, count=1)
    job.transcript = Transcript()
    job.screentext = ScreenText("failed")
    return job


async def read_audio(_stream, path, _timeout):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        wav.writeframes(b"\0\0" * RATE * 4)
    return GrabResult(True)


def test_concurrent_failures_and_switches_remain_attributed_on_reopen(tmp_path, monkeypatch):
    from modules.transcript import diagnostics as d

    jobs = [make_job(tmp_path, name) for name in ("cloud-timeout", "auth-denied")]
    store = SessionStore(tmp_path / "sessions.sqlite")
    events = []
    monkeypatch.setattr(log, "event", lambda kind, **fields: events.append((kind, fields)))
    block = Chunk(2.5, RATE, b"audio-never-logged")

    async def recognize(path):
        assert d.job_id() == path.parent.name
        d.requested("qwen-cloud")
        d.plan(2)
        d.record(block, "preparing")
        d.record(block, "running", engine="qwen-cloud", attempts=1)
        await asyncio.sleep(0)
        assert d.job_id() == path.parent.name
        if d.job_id() == "cloud-timeout":
            d.record(block, "retry", error="timeout", attempts=1)
            d.record(block, "fallback", engine="qwen-local", error="timeout", attempts=2)
            d.record(block, "success", engine="qwen-local", elapsed_ms=324, attempts=3)
            d.record(Chunk(0, 2 * RATE, b""), "cached", engine="qwen-cloud", attempts=0)
            return [Segment(0, 1, "private subtitle"), Segment(2.5, 3.5, "other text")]
        d.record(block, "failed", engine="qwen-cloud", error="auth", http_status=403, attempts=1, elapsed_ms=123)
        raise CloudASRError("鉴权失败")

    async def run():
        for job in jobs:
            store.create(job, "fixture")
        outer = timing.STAGES.get()
        await asyncio.gather(*(run_transcript(job, read=read_audio, transcribe=recognize) for job in jobs))
        assert d.job_id() is None and timing.STAGES.get() is outer

    asyncio.run(run())
    for job in jobs:
        store.save_transcript(job)
        info = job.transcript.summary()["diagnostics"]
        assert info["job_id"] == job.id and info["requested_engine"] == "qwen-cloud"
        assert "chunks" not in info
        assert info["read"]["end"] == 4 and info["read"]["attempts"] == 1
        assert info["read"]["elapsed_ms"] >= 0
        assert all(event["diagnostics"]["job_id"] == job.id for event in job.events if event["type"] == "transcript")
        assert "private subtitle" not in json.dumps(job.events)
    store.close()
    store = SessionStore(tmp_path / "sessions.sqlite")
    first, second = [store.restore(job.id, None, job.root).transcript.as_dict() for job in jobs]
    store.close()
    assert first == jobs[0].transcript.as_dict() and second == jobs[1].transcript.as_dict()
    a, b = first["diagnostics"], second["diagnostics"]
    assert a["engines"] == {"qwen-cloud": 2, "qwen-local": 1}
    assert a["counts"]["success"] == 2 and a["counts"]["cached"] == 1
    assert [row["start"] for row in a["chunks"]] == [0, 2.5]
    part = a["chunks"][1]
    assert part["end"] == 3.5 and part["chunk_id"] == "40000-56000"
    assert part["error"] == "timeout" and part["http_status"] is None
    assert part["attempts"] == 3 and part["elapsed_ms"] == 324
    assert [step["status"] for step in part["events"]] == ["retry", "fallback"]
    assert b["counts"]["pending"] == b["counts"]["failed"] == 1
    assert b["chunks"][0]["http_status"] == 403 and b["chunks"][0]["error"] == "auth"
    assert b["engines"] == {}
    assert {(row["job_id"], row["run_id"], row["chunk_id"]) for name, row in events if name == "asr.read"} == {
        ("cloud-timeout", a["run_id"], "0-64000"), ("auth-denied", b["run_id"], "0-64000")
    }
    assert any(name == "asr.chunk" and row["job_id"] == "auth-denied"
               and row["chunk_id"] == "40000-56000" for name, row in events)
    assert "private subtitle" not in json.dumps([a, b, events])
    assert "audio-never-logged" not in json.dumps([a, b, events])


def test_partial_resume_is_persisted_and_late_events_do_not_mutate_it(tmp_path):
    from modules.transcript import diagnostics as d

    store = SessionStore(tmp_path / "sessions.sqlite")
    job = make_job(tmp_path, "interrupted")
    store.create(job, "fixture")
    a, b = Chunk(0, RATE, b""), Chunk(1, RATE, b"")
    late = asyncio.Event()
    workers = []

    async def late_result():
        await late.wait()
        d.record(Chunk(2, RATE, b""), "success", engine="groq", attempts=1)

    async def recognize(path):
        d.requested("groq")
        d.plan(4)
        d.record(a, "success", engine="groq", attempts=1)
        d.record(a, "success", engine="groq", attempts=1)
        d.record(b, "silence", cached=True, attempts=0)
        d.record(Chunk(2, RATE, b""), "running", engine="groq", attempts=1)
        workers.append(asyncio.create_task(late_result()))
        raise asyncio.CancelledError

    async def run():
        with pytest.raises(asyncio.CancelledError):
            await run_transcript(job, read=read_audio, transcribe=recognize, checkpoint=store.save_transcript)
        saved = job.transcript.as_dict()
        late.set()
        await asyncio.gather(*workers)
        assert job.transcript.as_dict() == saved

    asyncio.run(run())
    restored = store.restore(job.id, None, job.root).transcript.as_dict()
    store.close()
    detail = restored["diagnostics"]
    assert restored["status"] == "failed"
    assert detail["engines"] == {"groq": 1}
    assert detail["counts"] == {"total": 4, "success": 1, "silence": 1, "pending": 2, "failed": 0,
                                "preparing": 0, "running": 0, "cached": 1}
    assert detail["chunks"][2]["error"] == "interrupted"


def test_cancellation_flushes_completed_sentences_before_restarting(tmp_path, monkeypatch):
    from modules.transcript import cloud
    from tests.recognition.test_chunk_recovery import read_track, reply, setup_cloud

    db_path = tmp_path / "sessions.sqlite"
    store = SessionStore(db_path)
    job = make_job(tmp_path, "cancel-after-two")
    store.create(job, "fixture")
    started = asyncio.Event()

    async def provider(n):
        if n == 2:
            # The first decoded sentence must be saved with the first successful interval.
            other = SessionStore(db_path)
            try:
                saved = other.restore(job.id, None, job.root).transcript
                assert [s.text for s in saved.segments] == ["云端1"]
                assert saved.summary()["diagnostics"]["counts"]["success"] == 1
            finally:
                other.close()
        if n == 3:
            started.set()
            await asyncio.Future()
        return reply(n)

    async def cancel():
        task = asyncio.create_task(run_transcript(job, read=read_track, checkpoint=store.save_transcript))
        await asyncio.wait_for(started.wait(), timeout=3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    asyncio.run(cancel())
    store.close()
    store = SessionStore(db_path)
    restored = store.restore(job.id, None, job.root).transcript
    store.close()
    assert restored.status == "failed"
    assert [s.text for s in restored.segments] == ["云端1", "云端2"]
    counts = restored.summary()["diagnostics"]["counts"]
    assert counts["success"] == counts["pending"] == 2


@pytest.mark.parametrize("nested", [False, True], ids=["link", "upload"])
def test_lifespan_waits_for_cancelled_transcript_to_checkpoint_before_closing(isolated_app, monkeypatch, nested):
    from modules.transcript import cloud
    from tests.recognition.test_chunk_recovery import read_track, reply, setup_cloud

    app = isolated_app
    monkeypatch.delenv("ARCHIVE_DIR", raising=False)
    job = make_job(app.DATA_DIR, "shutdown")
    app.store.create(job, "fixture")
    started = asyncio.Event()

    async def provider(n):
        if n == 2:
            started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                # Let a sibling finish before the delayed transcription cleanup.
                await asyncio.sleep(0.02)
                raise
        return reply(n)

    setup_cloud(monkeypatch, provider)
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    monkeypatch.setattr(app, "run_transcript", lambda job, **kwargs: run_transcript(job, read=read_track, **kwargs))

    async def shutdown():
        worker = None

        async def process():
            # Uploads group sampling and speech under one spawned parent.
            nonlocal worker
            worker = asyncio.create_task(app.transcribe(job))
            await asyncio.gather(asyncio.sleep(100), worker)

        async with app.lifespan(app.app):
            if nested:
                app.spawn(process())
            else:
                app.spawn(app.transcribe(job))
                worker = next(iter(app.tasks))
            await asyncio.wait_for(started.wait(), timeout=4)
        with pytest.raises(asyncio.CancelledError):
            await worker
        assert not app.tasks

    asyncio.run(shutdown())
    reopened = SessionStore(app.DB_PATH)
    try:
        saved = reopened.restore(job.id, None, job.root).transcript
    finally:
        reopened.close()
    assert saved.status == "failed" and [s.text for s in saved.segments] == ["云端1"]
    report = saved.as_dict()["diagnostics"]
    assert report["counts"]["pending"] == 3
    assert report["chunks"][1]["error"] == "interrupted"


def test_shutdown_handles_previous_loops_and_slow_finalizers_without_masking_errors(isolated_app, monkeypatch):
    app = isolated_app
    monkeypatch.delenv("ARCHIVE_DIR", raising=False)
    monkeypatch.setattr(app, "BACKGROUND_STOP_SECONDS", 0.01)
    events = []
    monkeypatch.setattr(log, "event", lambda kind, **fields: events.append((kind, fields)))

    async def previous():
        task = asyncio.create_task(asyncio.sleep(0))
        await task
        return task

    app.tasks.add(asyncio.run(previous()))

    async def exercise():
        entered, release = asyncio.Event(), asyncio.Event()
        closed = asyncio.Event()
        close = app.store.close

        def close_store():
            close()
            closed.set()

        monkeypatch.setattr(app.store, "close", close_store)

        async def slow():
            try:
                entered.set()
                await asyncio.Future()
            finally:
                # A native operation can finish later. Its cleanup still owns the database.
                await release.wait()
                app.store.ids()
                raise RuntimeError("private worker details")

        async with asyncio.timeout(3):
            async with app.lifespan(app.app):
                worker = asyncio.create_task(slow())
                app.tasks.add(worker)
                await entered.wait()
            assert not closed.is_set() and not worker.done()
            release.set()
            with pytest.raises(RuntimeError, match="private worker details"):
                await worker
            await closed.wait()
        assert not app.tasks

    asyncio.run(exercise())
    assert "private worker details" not in json.dumps(events)
    assert any(fields.get("type") == "RuntimeError" for _, fields in events)


def test_concurrent_http_failures_do_not_cross_jobs_or_leak_responses(tmp_path, monkeypatch):
    from modules.transcript import cloud, diagnostics as d
    from tests.recognition.test_chunk_recovery import read_track, reply, setup_cloud

    jobs = [make_job(tmp_path, name) for name in ("slow", "denied")]
    db_path = tmp_path / "sessions.sqlite"
    store = SessionStore(db_path)
    for job in jobs:
        store.create(job, "fixture")
    denied = asyncio.Event()

    async def provider(n):
        if d.job_id() == "denied":
            denied.set()
            return httpx.Response(401, text="private provider reply")
        if n == 1:
            await asyncio.wait_for(denied.wait(), timeout=2)
            raise httpx.ReadTimeout("private connection details")
        return reply(n)

    async def concurrent():
        await asyncio.gather(*(run_transcript(job, read=read_track, checkpoint=store.save_transcript) for job in jobs))

    setup_cloud(monkeypatch, provider, ASR_LOCAL_FALLBACK="off")
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    asyncio.run(concurrent())
    for job in jobs:
        store.save_transcript(job)
    store.close()
    store = SessionStore(db_path)
    slow, denied = [store.restore(job.id, None, job.root).transcript.as_dict() for job in jobs]
    store.close()
    assert slow["status"] == denied["status"] == "failed"
    assert "private" not in json.dumps([slow, denied, *(job.events for job in jobs)])
    assert [s["text"] for s in slow["segments"]] == ["云端2", "云端3", "云端4"]
    a, b = slow["diagnostics"], denied["diagnostics"]
    assert a["job_id"] == "slow" and b["job_id"] == "denied" and a["run_id"] != b["run_id"]
    assert a["chunks"][0]["error"] == "timeout" and a["chunks"][0]["attempts"] == 2
    assert [row["error"] for row in b["chunks"]] == ["auth"] * 4
    assert [row["blocked"] for row in b["chunks"]] == [False, True, True, True]
    assert b["chunks"][0]["http_status"] == 401


def test_progress_storage_errors_do_not_change_the_outcome_or_expose_paths(tmp_path):
    from modules.transcript import diagnostics as d

    job = make_job(tmp_path, "no-space")

    def broken_store(_job):
        raise OSError("private database path")

    async def recognize(_path):
        timing.note(asr_checkpoint_error=True)
        d.record(Chunk(0, RATE, b""), "success", engine="groq", attempts=1)
        return [Segment(0, 1, "已识别")]

    asyncio.run(run_transcript(job, read=read_audio, transcribe=recognize, checkpoint=broken_store))
    assert job.transcript.status == "done"
    assert "进度未能保存" in job.transcript.message and "分块未能保存" in job.transcript.message
    assert "private" not in json.dumps([job.transcript.as_dict(), job.events])


def test_explicit_cloud_engine_when_offline_never_reads_audio(tmp_path, monkeypatch):
    job = make_job(tmp_path, "offline")
    monkeypatch.setenv("OFFLINE_MODE", "1")
    monkeypatch.setenv("ASR_BACKEND", "qwen-cloud")

    async def never(*_args):
        pytest.fail("Offline mode should reject cloud recognition before touching the audio")

    asyncio.run(run_transcript(job, read=never))
    assert job.transcript.status == "unavailable" and "离线模式" in job.transcript.message
    assert job.transcript.summary()["diagnostics"]["requested_engine"] == "qwen-cloud"


def test_diagnostics_are_closed_to_arbitrary_fields_or_other_jobs(tmp_path, monkeypatch):
    from modules.transcript import diagnostics as d

    events = []
    monkeypatch.setattr(log, "event", lambda kind, **fields: events.append((kind, fields)))
    private = "private-response /Users/mock/data?signature=private-url"
    job = make_job(tmp_path, "safe")

    async def recognize(path):
        d.requested(private)
        d.record(Chunk(0, RATE, b""), "failed", engine=private, error=private, http_status=private)
        raise RuntimeError(private)

    asyncio.run(run_transcript(job, read=read_audio, transcribe=recognize))
    detail = job.transcript.as_dict()
    assert private not in json.dumps([detail, events, job.events])
    payload = detail["diagnostics"]
    payload["chunks"][0].update(secret=private, error=private, engine=private, http_status=private)
    payload["engines"] = {private: 1000}
    payload["read"]["raw"] = private
    assert private not in json.dumps(Transcript.from_dict(detail).as_dict())
    assert "diagnostics" not in Transcript.from_dict(detail, job_id="another").as_dict()
    legacy = Transcript.from_dict({"status": "done", "message": "已回退", "segments": []})
    assert "diagnostics" not in legacy.as_dict()


def test_retry_only_speech_preserves_partial_and_skips_failed_ocr_and_frames(tmp_path, monkeypatch):
    import app

    job = make_job(tmp_path, "partial")
    job.slots[0].status = "missing"
    job.transcript = Transcript("failed", "上次识别中断", [Segment(1, 2, "保留")],
                                coverage={"run_id": "previous", "indexed": [[0, 10]]})
    monkeypatch.setattr(app, "own_job", lambda _: job)
    monkeypatch.setattr(app.chapter_service, "invalidate", lambda _: None)
    tasks = []
    monkeypatch.setattr(app, "spawn", tasks.append)

    async def offline(*_):
        return GrabResult(False, "timeout")

    async def never(_):
        pytest.fail("Never reached after a failed read")

    async def run():
        monkeypatch.setattr(app, "transcribe", lambda j: run_transcript(j, read=offline, transcribe=never))
        result = await app.retry_missing(job.id, transcript_only=True)
        assert result == {"retrying": 0, "transcript": True, "screentext": False, "since": 0}
        assert job.transcript.coverage is None and "coverage" not in job.events[0]
        with pytest.raises(HTTPException) as exc:
            await app.retry_missing(job.id, transcript_only=True)
        assert exc.value.status_code == 409 and len(tasks) == 1
        await tasks[0]

    asyncio.run(run())
    assert job.slots[0].status == "missing" and job.screentext.status == "failed"
    assert job.transcript.status == "failed" and job.transcript.segments[0].text == "保留"
    assert job.transcript.as_dict()["diagnostics"]["retained"] is True
    assert job.transcript.as_dict()["diagnostics"]["read"]["error"] == "timeout"
