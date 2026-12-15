"""Retry a failed track without repeating completed or active import work."""
import asyncio

from fastapi import HTTPException

from modules.transcript import Transcript
from tests.recognition.test_screentext import make_job


def test_failed_transcript_can_retry_while_ocr_is_running(tmp_path, monkeypatch):
    import app

    job = make_job(tmp_path)
    job.transcript = Transcript("failed", "千问语音转写请求失败（HTTP 400）")
    job.screentext.status = "running"
    for frame in job.slots:
        frame.status = "ok"
    monkeypatch.setattr(app, "own_job", lambda _: job)
    monkeypatch.setattr(app.chapter_service, "invalidate", lambda _: None)
    attempts = []

    async def transcribe(source):
        attempts.append(source.id)
        source.transcript.status = "done"
        source.emit({"type": "transcript", **source.transcript.summary()})

    monkeypatch.setattr(app, "transcribe", transcribe)
    scheduled = []
    monkeypatch.setattr(app, "spawn", scheduled.append)

    async def run():
        result = await app.retry_missing(job.id)
        assert result == {"retrying": 0, "transcript": True, "screentext": False, "since": 0}
        try:
            assert job.events[-1]["status"] == "running"
            assert "HTTP 400" not in job.events[-1]["message"]
        finally:
            await scheduled[0]

    asyncio.run(run())
    assert attempts == [job.id]
    assert job.screentext.status == "running"
    assert job.coverage()["ok"] == 2


def test_concurrent_retries_of_restored_transcript_resolve_and_transcribe_once(tmp_path, monkeypatch):
    import app

    job = make_job(tmp_path)
    job.restored = True
    job.transcript = Transcript("failed", "此前转写中断")
    for frame in job.slots:
        frame.status = "ok"
    monkeypatch.setattr(app, "own_job", lambda _: job)
    monkeypatch.setattr(app.chapter_service, "invalidate", lambda _: None)
    scheduled = []
    monkeypatch.setattr(app, "spawn", scheduled.append)

    async def run():
        started, ready = asyncio.Event(), asyncio.Event()
        resolutions = []

        async def resolve(*_args):
            resolutions.append(job.id)
            started.set()
            await ready.wait()
            return None, job.video

        monkeypatch.setattr(app.registry, "resolve", resolve)
        first = asyncio.create_task(app.retry_missing(job.id))
        await started.wait()
        second = asyncio.create_task(app.retry_missing(job.id))
        await asyncio.sleep(0)
        ready.set()
        results = await asyncio.gather(first, second, return_exceptions=True)
        try:
            assert len(resolutions) == len(scheduled) == 1
            assert sum(isinstance(result, dict) and result["transcript"] for result in results) == 1
            assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in results) == 1
        finally:
            for pending in scheduled:
                pending.close()

    asyncio.run(run())
