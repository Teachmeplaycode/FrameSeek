"""Sampling presets and overrides chosen on import, and what they change."""
import asyncio
import io
import json

import pytest
from fastapi import UploadFile
from fastapi.testclient import TestClient

from modules.frames import FrameJob, sampling
from modules.screentext import task as screen
from modules.screentext.task import ScreenText
from modules.video_source import ResolvedVideo, Stream


def test_presets():
    assert sampling.plan(None, 600).as_dict() == {"preset": "auto", "frames": 64, "shots": True, "cap": 88, "ocr_fps": 0, "ocr_mode": "server"}
    assert sampling.plan({"preset": "standard"}, 300).as_dict() == {"preset": "standard", "frames": 64, "shots": True, "cap": 128, "ocr_fps": 0, "ocr_mode": "server"}
    assert sampling.plan({"preset": "quick"}, 600).as_dict() == {"preset": "quick", "frames": 32, "shots": False, "cap": 32, "ocr_fps": 0, "ocr_mode": "server"}
    assert sampling.plan({"preset": "fine"}, 2523).as_dict() == {"preset": "fine", "frames": 128, "shots": True, "cap": 256, "ocr_fps": 0, "ocr_mode": "server"}
    assert sampling.plan({"preset": "fine"}, 90).frames == 90  # about one a second


def test_overrides_are_bounded_and_bad_ones_ignored():
    p = sampling.plan({"preset": "standard", "frames": 999, "shots": False, "ocr_fps": 0}, 600)
    assert (p.frames, p.shots, p.cap, p.ocr_fps) == (256, False, 256, 0)
    p = sampling.plan({"preset": "nope", "frames": "x", "shots": "yes", "ocr_fps": 3}, 600)
    assert (p.preset, p.frames, p.shots, p.ocr_fps) == ("standard", 64, True, 0)
    assert sampling.plan({"frames": 200}, 600).cap == 200  # never fewer in all than asked for
    assert sampling.plan({"ocr_fps": "0.5"}, 600).ocr_fps == 0.5


def video(**extra):
    return ResolvedVideo("bilibili", "BV1", "u", "t", 6.0, [Stream("https://a/480", {}, "s", 480)], extra=extra)


def test_on_screen_text_follows_the_saved_rate_or_is_off(tmp_path):
    asked = []

    async def read(stream, folder, timeout, fps=1):
        asked.append(fps)
        folder.mkdir(parents=True, exist_ok=True)
        return screen.GrabResult(False, "error", "stop here")

    job = FrameJob("j", video(sampling={"ocr_fps": 2, "ocr_mode": "server"}), None, tmp_path / "j", count=2)
    job.screentext = ScreenText()
    asyncio.run(screen.run_screentext(job, read=read, recognize=lambda p: []))
    assert asked == [2.0]

    job = FrameJob("k", video(sampling={"ocr_fps": 0}), None, tmp_path / "k", count=2)
    job.screentext = ScreenText()
    asyncio.run(screen.run_screentext(job, read=read, recognize=lambda p: []))
    assert job.screentext.status == "disabled" and "关闭" in job.screentext.message and asked == [2.0]


@pytest.mark.parametrize("rate", [None, 1])
def test_the_import_uses_and_saves_the_plan(tmp_path, monkeypatch, rate):
    import app
    from modules.store import SessionStore

    v = ResolvedVideo("bilibili", "BV1", "https://www.bilibili.com/video/BV1", "t", 600.0, [Stream("https://a/480", {}, "s", 480)])

    async def resolve(url, part=None):
        return None, v

    started = []
    monkeypatch.setattr(app.registry, "resolve", resolve)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    monkeypatch.setattr(app, "spawn", lambda coro: (started.append(coro.__name__), coro.close()))
    monkeypatch.setattr(app.chapter_service, "start", lambda job: None)
    monkeypatch.setattr(app, "warm_decider", lambda: None)
    spec = {"preset": "quick"}
    if rate is not None:
        spec["ocr_fps"] = rate
    client = TestClient(app.app)
    body = client.post("/api/link-jobs", json={"url": v.canonical_url, "sampling": spec}).json()
    assert len(body["slots"]) == 32 and started[0] == "sample"  # quick: no shot fill
    job_id = body["job_id"]
    saved = json.loads(app.store.get(job_id)["video"])["extra"]["sampling"]
    assert saved["preset"] == "quick" and saved["ocr_fps"] == (rate or 0)
    assert ("read_screen" in started) == bool(rate)
    if rate:
        assert body["screentext"]["status"] == "pending"
    else:
        assert body["screentext"]["status"] == "disabled"
        assert json.loads(app.store.get(job_id)["screentext"])["status"] == "disabled"
        restored = app.store.restore(job_id, None, tmp_path / "jobs" / job_id)
        assert restored.screentext.summary() == body["screentext"]
        claim = client.post(f"/api/link-jobs/{job_id}/ocr/claim", json={"client_id": "test"})
        assert claim.is_success and claim.json()["state"] == "done"
        with app.store.db:
            app.store.db.execute("UPDATE sessions SET screentext = NULL WHERE id = ?", (job_id,))
        assert app.store.restore(job_id, None, restored.root).screentext.status == "disabled"
        app.jobs[job_id].screentext = ScreenText("failed")  # a past opt-out interrupted before it was saved
        started.clear()
        response = client.post(f"/api/link-jobs/{job_id}/retry")
        assert response.is_success and not response.json()["screentext"]
        assert "read_screen" not in started


@pytest.mark.parametrize("rate", [None, 0.5])
def test_uploaded_video_only_runs_ocr_if_requested(tmp_path, monkeypatch, rate):
    import app
    from modules.store import SessionStore

    async def resolve_file(path, name):
        return ResolvedVideo("local", "j", "local://j", name, 6.0, [Stream(str(path), {}, "local-file")])

    ran = []

    async def sample_frames(job, cap):
        ran.append("frames")

    async def transcribe(job):
        ran.append("transcript")

    async def find_cuts(job):
        ran.append("cuts")

    async def read_screen(job):
        ran.append("ocr")

    work = []
    monkeypatch.setattr(app, "resolve_file", resolve_file)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    monkeypatch.setattr(app, "spawn", work.append)
    monkeypatch.setattr(app, "sample_with_shots", sample_frames)
    monkeypatch.setattr(app, "transcribe", transcribe)
    monkeypatch.setattr(app, "find_cuts", find_cuts)
    monkeypatch.setattr(app, "read_screen", read_screen)
    monkeypatch.setattr(app.chapter_service, "start", lambda job: None)
    monkeypatch.setattr(app, "warm_decider", lambda: None)
    data = {} if rate is None else {"sampling": json.dumps({"ocr_fps": rate})}
    response = TestClient(app.app).post("/api/videos", data=data, files={"file": ("test.mp4", b"media", "video/mp4")})
    assert response.is_success
    assert response.json()["screentext"]["status"] == ("pending" if rate else "disabled")
    assert len(work) == 1
    asyncio.run(work[0])
    assert sorted(ran) == (["cuts", "frames", "ocr", "transcript"] if rate else ["cuts", "frames", "transcript"])


def test_upload_generates_chapters_during_import_with_one_cut_scan(tmp_path, monkeypatch):
    import app
    from modules.chapters import load
    from modules.chapters.router import ChapterService
    from modules.store import SessionStore
    from modules.transcript import Segment

    tasks, scans = [], []
    finish = asyncio.Event()

    def spawn(coro):
        tasks.append(asyncio.create_task(coro))

    async def resolve_file(path, name):
        return ResolvedVideo("local", "j", "local://j", name, 40.0, [Stream(str(path), {}, "local-file")])

    async def sample_frames(job, cap):
        await finish.wait()

    async def transcribe(job):
        job.transcript.segments.append(Segment(0, 40, "已经有可用语音"))
        await finish.wait()

    async def scan(root, *args, **kwargs):
        scans.append(root)
        await finish.wait()
        return app.cuts.save(root, "done", [])

    class Client:
        async def stream(self, *args, **kwargs):
            yield "教程|已看到的操作"

    cutting = set()
    service = ChapterService(app.get_job, spawn, Client, cutting, app.find_cuts)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    monkeypatch.setattr(app, "resolve_file", resolve_file)
    monkeypatch.setattr(app, "spawn", spawn)
    monkeypatch.setattr(app, "sample_with_shots", sample_frames)
    monkeypatch.setattr(app, "transcribe", transcribe)
    monkeypatch.setattr(app, "cutting", cutting)
    monkeypatch.setattr(app.cuts, "run", scan)
    monkeypatch.setattr(app, "chapter_service", service)
    monkeypatch.setattr(app, "warm_decider", lambda: None)

    async def run():
        try:
            response = await app.upload_video(UploadFile(io.BytesIO(b"media"), filename="test.mp4"), "",
                                              json.dumps({"preset": "standard"}))
            job = app.jobs[response["job_id"]]
            while not tasks[0].done() and load(job.root) is None:
                await asyncio.sleep(0)
            record = load(job.root)
            assert record and record["provisional"] and record["chapters"]
            assert not tasks[0].done() and scans == [job.root]
        finally:
            finish.set()
            await asyncio.gather(*tasks)

    asyncio.run(asyncio.wait_for(run(), timeout=2))
