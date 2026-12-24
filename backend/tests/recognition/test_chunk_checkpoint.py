"""Interruptions, provenance and isolation of job-scoped PCM checkpoints (#310)."""
import asyncio
import shutil
import sqlite3
import subprocess
import sys
import wave
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules.transcript import asr, checkpoint, cloud, timing
from modules.transcript.audio import RATE


@pytest.fixture(autouse=True)
def one_second_chunks(monkeypatch):
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.delenv("PUBLIC_DEMO", raising=False)


def fixture_job(root, frames=(1, 2, 3, 4), *, owner="fixture-visitor", job_id="test1"):
    root.mkdir(parents=True, exist_ok=True)
    with wave.open(str(root / "audio.wav"), "wb") as audio:
        audio.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        for n in frames:
            audio.writeframes(bytes([n, 0]) * RATE)
    video = SimpleNamespace(platform="local", video_id="same-name", duration=len(frames), part=1)
    return SimpleNamespace(root=root, id=job_id, import_owner=owner, video=video)


def result(chunk, text=None):
    return [{"start": chunk.offset, "end": chunk.offset + chunk.duration, "text": text or chunk.chunk_id}]


async def recognize(job, provider, *, segments=None, hints=None, **config):
    with checkpoint.session(job, {"ASR_BACKEND": "qwen-cloud", **config}, context_terms=hints):
        return await cloud.recognize_wav(job.root / "audio.wav", provider, segments=segments)


def replay(job, **options):
    calls = []

    async def provider(chunk):
        calls.append(chunk.offset)
        return result(chunk)

    rows = asyncio.run(recognize(job, provider, **options))
    return sorted(calls), rows


def test_one_gap_only_refetches_that_interval_and_keeps_later_out_of_order_results(tmp_path):
    job = fixture_job(tmp_path)
    calls = []
    fourth = asyncio.Event()

    async def provider(chunk):
        calls.append(chunk.offset)
        if chunk.offset == 1:
            raise cloud.CloudASRError("simulated timeout")
        if chunk.offset == 2:
            await asyncio.wait_for(fourth.wait(), timeout=3)
        if chunk.offset == 3:
            fourth.set()
        return result(chunk)

    with pytest.raises(cloud.CloudASRError, match="simulated timeout"):
        asyncio.run(recognize(job, provider, hints=["initial"]))
    assert checkpoint.current() is None
    assert sorted(calls) == [0, 1, 2, 3]

    stages = {}
    token = timing.STAGES.set(stages)
    try:
        # The retry can observe new OCR terms or a refreshed credential.
        retry, rows = replay(fixture_job(tmp_path), hints=["new"], QWEN_ASR_API_KEY="fixture-only")
    finally:
        timing.STAGES.reset(token)
    assert retry == [1]
    assert stages["asr_reused_chunks"] == 3
    assert [(r["start"], r["end"]) for r in rows] == [(0, 1), (1, 2), (2, 3), (3, 4)]
    assert replay(job) == ([], rows)


def test_abrupt_process_exit_keeps_already_committed_chunks(tmp_path):
    # Terminate a real worker as it starts the second batch; no session teardown,
    # final transcript save, in-process dict or "finally" block can help the retry.
    worker = """
import asyncio, os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from test_chunk_checkpoint import cloud, fixture_job, recognize, result
cloud.CHUNK_SECONDS = 1
async def provider(chunk):
    if chunk.offset >= 2:
        os._exit(73)
    return result(chunk)
asyncio.run(recognize(fixture_job(Path(sys.argv[2])), provider))
"""
    here = Path(__file__).resolve()
    child = subprocess.run([sys.executable, "-c", worker, str(here.parent), str(tmp_path)],
                           cwd=here.parents[2], timeout=30, capture_output=True, text=True)
    assert child.returncode == 73, child.stderr
    assert replay(fixture_job(tmp_path))[0] == [2, 3]


def test_cancellation_does_not_wait_for_a_failed_sibling_or_enqueue_another_batch(tmp_path, monkeypatch):
    job = fixture_job(tmp_path)
    calls = []
    original_save = checkpoint.Checkpoint.save

    async def run():
        saved = asyncio.Event()
        blocked = asyncio.Event()
        loop = asyncio.get_running_loop()

        def save(*args):
            original_save(*args)
            loop.call_soon_threadsafe(saved.set)

        async def provider(chunk):
            calls.append(chunk.offset)
            if chunk.offset == 1:
                blocked.set()
                await asyncio.Future()
            return result(chunk)

        monkeypatch.setattr(checkpoint.Checkpoint, "save", save)
        task = asyncio.create_task(recognize(job, provider))
        await asyncio.wait_for(asyncio.gather(saved.wait(), blocked.wait()), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        monkeypatch.setattr(checkpoint.Checkpoint, "save", original_save)

    asyncio.run(run())
    assert sorted(calls) == [0, 1]
    assert replay(job)[0] == [1, 2, 3]


def test_late_result_cannot_overwrite_a_new_run(tmp_path):
    job = fixture_job(tmp_path, (1,))

    async def run():
        started, release = asyncio.Event(), asyncio.Event()

        async def slow(chunk):
            started.set()
            await release.wait()
            return result(chunk, "old")

        async def fresh(chunk):
            return result(chunk, "new")

        pending = asyncio.create_task(recognize(job, slow))
        await asyncio.wait_for(started.wait(), timeout=3)
        try:
            await recognize(job, fresh)
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await pending

    asyncio.run(run())
    calls, rows = replay(job)
    assert calls == [] and rows[0]["text"] == "new"


def test_media_user_configuration_and_split_strategy_are_isolated(tmp_path):
    job = fixture_job(tmp_path, (1, 2))
    assert replay(job)[0] == [0, 1]
    assert replay(job)[0] == []
    assert replay(fixture_job(tmp_path, (1, 9)))[0] == [1]
    for option in ({"ASR_LANGUAGE": "en"}, {"QWEN_ASR_MODEL": "new"}, {"ASR_BACKEND": "groq"},
                   {"ASR_LOCAL_FALLBACK": "off"}, {"ASR_VAD_THRESHOLD": "0.6"}, {"segments": [(0, 1), (1, 2)]}):
        assert replay(job, **option)[0] == [0, 1]
        assert replay(job, **option)[0] == []
    job.video.part = 2
    assert replay(job)[0] == [0, 1]
    assert replay(fixture_job(tmp_path, (1, 9), owner="other"))[0] == [0, 1]
    assert replay(fixture_job(tmp_path, (1, 9), job_id="other"))[0] == [0, 1]
    assert replay(fixture_job(tmp_path / "elsewhere", (1, 9)))[0] == [0, 1]


def test_overlapping_vad_events_merge_in_original_time_and_do_not_repeat(tmp_path):
    job = fixture_job(tmp_path, (1, 2))
    calls = []
    spans = [(1, 4), (-2, 1.1), (-1, 1.1), (2, 2)]

    async def provider(chunk):
        calls.append(chunk.chunk_id)
        return result(chunk, "同一句话")

    rows = asyncio.run(recognize(job, provider, segments=spans))
    assert sorted(calls) == ["0-17600", "16000-32000"]
    assert asr.clean(rows) == [asr.Segment(0, 2, "同一句话")]
    assert replay(job, segments=spans) == ([], rows)


def test_only_confirmed_silence_is_cached_and_records_never_include_provider_extras(tmp_path):
    job = fixture_job(tmp_path)
    private = "private-test-payload"

    async def provider(chunk):
        if chunk.offset == 0:
            checkpoint.mark_result("qwen-cloud", silent=True)
            return []
        if chunk.offset == 1:
            return []
        if chunk.offset == 2:
            return [{"start": -1, "end": 8, "text": "invalid"}]
        checkpoint.mark_result("mlx")
        return [{**result(chunk)[0], "response": private, "no_speech_prob": 0.15}]

    asyncio.run(recognize(job, provider, QWEN_ASR_API_KEY=private, hints=[private]))
    path = job.root / checkpoint.CACHE_FILE
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT chunk_id, engine, status, version FROM chunks ORDER BY chunk_id").fetchall() == [
            ("0-16000", "qwen-cloud", "silence", checkpoint.VERSION),
            ("48000-64000", "mlx", "ok", checkpoint.VERSION),
        ]
    assert private.encode() not in path.read_bytes()
    assert job.import_owner.encode() not in path.read_bytes()
    calls, rows = replay(job)
    assert calls == [1, 2]
    assert rows[-1]["no_speech_prob"] == 0.15 and "response" not in rows[-1]


def test_corrupt_rows_are_replaced_without_repeating_the_entire_track(tmp_path):
    job = fixture_job(tmp_path, (1, 2))
    replay(job)
    with closing(sqlite3.connect(tmp_path / checkpoint.CACHE_FILE)) as db, db:
        db.execute("UPDATE chunks SET transcript='[broken' WHERE chunk_id='0-16000'")
    assert replay(job)[0] == [0]
    assert replay(job)[0] == []


def test_direct_calls_and_unowned_public_requests_never_write(tmp_path, monkeypatch):
    job = fixture_job(tmp_path, (1,), owner="")

    async def plain(chunk):
        return result(chunk)

    asyncio.run(cloud.recognize_wav(job.root / "audio.wav", plain))
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    assert replay(job)[0] == [0]
    assert not (tmp_path / checkpoint.CACHE_FILE).exists()


def test_deleted_job_is_not_recreated_by_late_writes(tmp_path):
    job = fixture_job(tmp_path / "deleted", (1,))

    async def remove(chunk):
        shutil.rmtree(job.root)
        return result(chunk)

    asyncio.run(recognize(job, remove))
    assert not job.root.exists()


def test_cache_follows_job_lifecycle_and_stays_out_of_backup_and_media_routes(isolated_app, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from modules.frames import FrameJob
    from modules.screentext import ScreenText
    from modules.store import backup
    from modules.transcript import Transcript
    from modules.video_source import ResolvedVideo

    app = isolated_app
    monkeypatch.delenv("ARCHIVE_DIR", raising=False)
    fixture = fixture_job(app.DATA_DIR / "test1", (1,), owner="")
    job = FrameJob("test1", ResolvedVideo("local", "same-name", "", "fixture", 1, []),
                   None, fixture.root, count=1)
    job.transcript, job.screentext = Transcript("failed"), ScreenText("disabled")
    app.store.create(job, "fixture")
    assert replay(job)[0] == [0]
    restored = app.store.restore(job.id, None, job.root)
    assert replay(restored)[0] == []
    saved = backup.run(app.DATA_ROOT, tmp_path / "backups")
    assert (saved / "sessions.sqlite3").exists()
    assert not list(saved.rglob(checkpoint.CACHE_FILE))
    assert (job.root / checkpoint.CACHE_FILE).is_file()
    with TestClient(app.app) as client:
        assert client.get(f"/api/link-jobs/{job.id}/{checkpoint.CACHE_FILE}").status_code == 404
        assert client.delete(f"/api/sessions/{job.id}").status_code == 200
    assert not job.root.exists()


def test_notified_success_is_already_committed_even_while_its_sibling_is_in_flight(tmp_path):
    from modules.transcript import diagnostics, recovery

    job = fixture_job(tmp_path, (1, 0))
    path = job.root / "audio.wav"
    notified = []

    def observe(event):
        if event["status"] not in {"success", "silence"}:
            return
        with closing(sqlite3.connect(job.root / checkpoint.CACHE_FILE)) as db:
            status, = db.execute("SELECT status FROM chunks WHERE chunk_id=?", (event["chunk_id"],)).fetchone()
        notified.append((event["chunk_id"], status))

    async def provider(chunk):
        assert chunk.offset == 0
        return result(chunk)

    config = {"ASR_BACKEND": "qwen-cloud"}
    with diagnostics.Run(job.id).bind(observe), recovery.bind_job(job):
        with recovery.session(path, config, "qwen-cloud", None, None):
            asyncio.run(cloud.recognize_wav(path, provider))
    assert sorted(notified) == [("0-16000", "ok"), ("16000-32000", "silence")]
    assert replay(job)[0] == []


def test_unwritable_checkpoint_does_not_discard_recognized_words(tmp_path):
    job = fixture_job(tmp_path, (1,))
    (job.root / checkpoint.CACHE_FILE).mkdir()
    stages = {}
    token = timing.STAGES.set(stages)
    try:
        calls, rows = replay(job)
    finally:
        timing.STAGES.reset(token)
    assert calls == [0] and rows[0]["text"] == "0-16000"
    assert stages["asr_checkpoint_error"] is True and stages["asr_reused_chunks"] == 0


def test_late_provider_ignoring_cancellation_cannot_commit_or_request_another_batch(tmp_path):
    job = fixture_job(tmp_path, (1, 2, 3))
    calls = []

    async def run():
        started = asyncio.Event()

        async def provider(chunk):
            calls.append(chunk.offset)
            started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                return result(chunk, "late")

        task = asyncio.create_task(recognize(job, provider))
        await asyncio.wait_for(started.wait(), timeout=3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(run())
    assert 2 not in calls
    assert replay(job)[0] == [0, 1, 2]


def test_groq_import_retries_only_the_missing_block_after_session_restore(tmp_path, monkeypatch):
    import io
    import httpx
    from modules.frames import FrameJob, GrabResult
    from modules.store import SessionStore
    from modules.transcript import Transcript, run_transcript
    from modules.video_source import ResolvedVideo, Stream

    monkeypatch.setenv("ASR_BACKEND", "groq")
    monkeypatch.setenv("ASR_VAD", "off")
    monkeypatch.setenv("ASR_LOCAL_FALLBACK", "off")
    monkeypatch.setenv("GROQ_ASR_API_KEY", "offline-fixture")
    monkeypatch.delenv("ASR_PRICE_PER_HOUR", raising=False)
    track = fixture_job(tmp_path / "track").root / "audio.wav"
    stream = Stream("https://example.invalid/content", {}, "fixture")
    video = ResolvedVideo("local", "fixture", "", "fixture", 4, [], audio_streams=[stream])
    job = FrameJob("fixture", video, None, tmp_path / "job", count=1)
    job.transcript = Transcript()
    history = [[], []]
    attempt = 0

    async def read(_stream, path, _timeout):
        shutil.copyfile(track, path)
        return GrabResult(True)

    async def send(_transport, request):
        payload = await request.aread()
        with wave.open(io.BytesIO(payload[payload.index(b"RIFF"):])) as wav:
            value = wav.readframes(1)[0]
        history[attempt].append(value)
        if attempt == 0 and value == 2:
            return httpx.Response(422)
        return httpx.Response(200, json={"segments": [{"start": .1, "end": .9, "text": f"片段{value}"}]})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)
    with closing(SessionStore(tmp_path / "sessions.sqlite3")) as store:
        store.create(job, "fixture")
        asyncio.run(run_transcript(job, read=read, checkpoint=store.save_transcript))
        store.save_transcript(job)
    assert job.transcript.status == "failed"
    assert [s.start for s in job.transcript.segments] == [.1, 2.1, 3.1]

    attempt = 1
    with closing(SessionStore(tmp_path / "sessions.sqlite3")) as store:
        restored = store.restore(job.id, None, job.root)
        restored.video.audio_streams = [stream]
        asyncio.run(run_transcript(restored, read=read, checkpoint=store.save_transcript))
        store.save_transcript(restored)
        final = store.restore(job.id, None, job.root).transcript
    assert sorted(history[0]) == [1, 2, 3, 4] and history[1] == [2]
    assert final.status == "done" and [s.start for s in final.segments] == [.1, 1.1, 2.1, 3.1]
    assert final.diagnostics.summary()["counts"]["cached"] == 3
    assert any("复用 3 块" in event.get("message", "") for event in restored.events)


def test_delayed_start_after_cancel_cannot_take_over_a_newer_job(tmp_path, monkeypatch):
    import threading

    job = fixture_job(tmp_path, (1,))
    started, release, finished = threading.Event(), threading.Event(), threading.Event()
    original_touch, original_begin = Path.touch, checkpoint.Checkpoint.begin

    def touch(path, *args, **kwargs):
        if path.name == checkpoint.CACHE_FILE and not started.is_set():
            started.set()
            if not release.wait(timeout=10):
                raise AssertionError("expected second run")
        return original_touch(path, *args, **kwargs)

    def begin(cache, *args):
        try:
            original_begin(cache, *args)
        finally:
            if not cache.active:
                finished.set()

    monkeypatch.setattr(Path, "touch", touch)
    monkeypatch.setattr(checkpoint.Checkpoint, "begin", begin)

    async def fresh(chunk):
        release.set()
        assert await asyncio.to_thread(finished.wait, 5)
        return result(chunk, "new")

    async def exercise():
        stale = asyncio.create_task(recognize(job, fresh))
        try:
            assert await asyncio.to_thread(started.wait, 5)
            stale.cancel()
            with pytest.raises(asyncio.CancelledError):
                await stale
            assert (await recognize(job, fresh))[0]["text"] == "new"
        finally:
            release.set()

    asyncio.run(exercise())
    assert replay(job)[0] == []
