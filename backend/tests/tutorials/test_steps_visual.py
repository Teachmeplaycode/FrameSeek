"""Build and review step cards from keyframes after transcript failure with OCR disabled."""
import asyncio
import time

import cv2
import numpy as np
from fastapi.testclient import TestClient

from modules.tutorials import step_marks, steps, steps_pipeline, steps_review
from modules.screentext import ScreenText
from modules.store import SessionStore
from modules.transcript import Transcript
from tests.frames.test_replay import job_for


def visual_job(tmp_path, monkeypatch):
    job = job_for(tmp_path)
    job.id = "visual-steps-job"
    job.transcript = Transcript("failed", "千问语音转写请求失败（HTTP 400）")
    job.screentext = ScreenText("disabled", "画面文字识别已关闭")
    for index, (slot, seconds) in enumerate(zip(job.slots, (12.25, 40.67))):
        slot.time, slot.status = seconds, "ok"
        assert cv2.imwrite(str(job.frame_path(slot.index)), np.full((32, 64, 3), 50 + 50 * index, np.uint8))
    monkeypatch.setattr(step_marks.ocr, "available", lambda: False)
    return job


ANSWER = "类型|操作\n00:12|选择电视机外壳的面|\n00:26|未在画面出现的动作|\n40.7|向内挤压屏幕边缘|"


def test_visual_steps_only_keep_times_backed_by_real_frames(tmp_path, monkeypatch):
    job = visual_job(tmp_path, monkeypatch)
    job.add_slots([26])
    job.slots[-1].status = "ok"
    job.frame_path(job.slots[-1].index).write_bytes(b"not a jpeg")

    async def complete(messages):
        parts = messages[1]["content"]
        assert [part["type"] for part in parts].count("image_url") == 2
        assert any("12.2" in part.get("text", "") for part in parts)
        assert any("40.7" in part.get("text", "") for part in parts)
        return ANSWER

    record = asyncio.run(steps.build(job, complete))
    assert record["status"] == "done"
    assert [(step["time"], step["frame"], step["action"]) for step in record["steps"]] == [
        (12.2, 0, "选择电视机外壳的面"), (40.7, 1, "向内挤压屏幕边缘"),
    ]
    assert record["material"]["transcript"] == record["material"]["screentext"] == 0
    assert steps.load(job.root) == record
    assert steps_pipeline.complete_cards(record, job)
    extra = job.add_slots([51])[0]
    job.slots[extra].status = "ok"
    assert not steps_pipeline.complete_cards(record, job)


def test_visual_fallback_samples_across_the_video_with_the_model_image_limit(tmp_path, monkeypatch):
    job = visual_job(tmp_path, monkeypatch)
    sample = job.frame_path(0).read_bytes()
    for index in job.add_slots(list(range(50, 300, 5))):
        job.slots[index].status = "ok"
        job.frame_path(index).write_bytes(sample)
    monkeypatch.setattr(steps, "settings_int", lambda *args, **kwargs: 6)

    frames = asyncio.run(steps.visual_inputs(job, True))
    assert len(frames) == 6
    assert frames[0].time == 12.2 and frames[-1].time == 295
    assert sorted(frame.time for frame in frames) == [frame.time for frame in frames]


def test_visual_steps_wait_for_member_to_enable_vision(tmp_path, monkeypatch):
    job = visual_job(tmp_path, monkeypatch)

    async def complete(_):
        raise AssertionError("A text-only model must not receive an image request")

    record = asyncio.run(steps.build(job, complete, visual=False))
    assert record["status"] == "empty"
    assert "启用视觉模型" in record["message"]


def test_retry_automatic_steps_replaces_legacy_empty_result_with_frame_cards(tmp_path, monkeypatch):
    import app

    job = visual_job(tmp_path, monkeypatch)
    steps.save(job.root, {"status": "empty", "steps": [], "message": "这个视频没有语音和画面文字，整理不出步骤"})
    monkeypatch.setitem(app.jobs, job.id, job)
    monkeypatch.setattr(app.AgentTools, "sharp", lambda *_: asyncio.sleep(0, False))
    calls = []

    class Model:
        async def stream(self, messages, usage, **kwargs):
            calls.append(messages)
            assert any(part["type"] == "image_url" for part in messages[1]["content"])
            yield ANSWER if len(calls) == 1 else "缺参数|40.7|2|补上画面可见的挤压距离"

    monkeypatch.setattr(app, "all_settings", lambda: {"VISION_MODE": "same"})
    monkeypatch.setattr(app, "get_llm", lambda: Model())
    test_store = SessionStore(tmp_path / "sessions.sqlite3")
    monkeypatch.setattr(app, "store", test_store)
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    try:
        with TestClient(app.app) as client:
            first = client.post(f"/api/link-jobs/{job.id}/steps/auto")
            assert first.status_code == 200
            deadline = time.monotonic() + 5
            while (state := client.get(f"/api/link-jobs/{job.id}/steps/auto").json())["run"]["stage"] not in (
                    "done", "failed") and time.monotonic() < deadline:
                time.sleep(0.03)
    finally:
        test_store.close()

    assert state["steps"]["status"] == "done"
    assert [(step["time"], step["frame"]) for step in state["steps"]["steps"]] == [(12.2, 0), (40.7, 1)]
    assert state["review"]["status"] == "done"
    assert steps_review.load(job.root)["issues"][0]["time"] == 40.7
    assert len(calls) == 2


def test_speech_with_no_steps_falls_back_to_the_keyframes(tmp_path, monkeypatch):
    """A tutorial shown silently over a song: the lyrics hold no step, the frames do."""
    from modules.transcript.asr import Segment

    job = visual_job(tmp_path, monkeypatch)
    job.transcript = Transcript("done", "已转写", [Segment(26, 33, "Once upon a younger year."),
                                                Segment(200, 207, "I'm in a sweet spot. I'm feeling good.")])
    asked = []

    async def complete(messages):
        parts = messages[1]["content"]
        asked.append("frames" if isinstance(parts, list) else "text")
        return ANSWER if isinstance(parts, list) else "无"

    record = asyncio.run(steps.build(job, complete))
    assert asked == ["text", "frames"]
    assert record["status"] == "done"
    assert [step["action"] for step in record["steps"]] == ["选择电视机外壳的面", "向内挤压屏幕边缘"]
    assert record["material"] == {"transcript": 2, "screentext": 0, "frames": 2}


def test_speech_with_no_steps_stays_empty_without_vision(tmp_path, monkeypatch):
    from modules.transcript.asr import Segment

    job = visual_job(tmp_path, monkeypatch)
    job.transcript = Transcript("done", "已转写", [Segment(26, 33, "Once upon a younger year.")])
    asked = []

    async def complete(messages):
        asked.append(messages[1]["content"])
        return "无"

    record = asyncio.run(steps.build(job, complete, visual=False))
    assert len(asked) == 1 and isinstance(asked[0], str)
    assert record["status"] == "empty"
