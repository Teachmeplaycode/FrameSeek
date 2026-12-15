"""The automatic step cards: queued until the video is read, then cards and their check, without asking twice."""
import asyncio
import time

from fastapi.testclient import TestClient

from modules.tutorials import steps, steps_pipeline, steps_review
from modules.screentext.merge import Caption
from modules.store.sessions import SessionStore
from tests.tutorials.test_steps import ANSWER, tutorial

REVIEW = "缺参数|00:40|2|来源要写 A1:D1"


def fakes(calls):
    async def build(job):
        calls.append("build")
        return steps.save(job.root, {"status": "done", "kind": "operation", "message": "2 步",
                                     "steps": [{"n": 1, "time": 12.0, "action": "点「数据验证」", "detail": ""},
                                               {"n": 2, "time": 40.5, "action": "改成「序列」", "detail": ""}],
                                     "material": steps_pipeline.material(job)})

    async def review(job, cards):
        calls.append("review")
        return await steps_review.build(job, cards, lambda m: asyncio.sleep(0, REVIEW))

    return build, review


def test_it_waits_for_the_screen_text_then_builds_and_checks(tmp_path):
    job = tutorial(tmp_path)
    job.screentext.status = "running"
    calls, seen = [], []
    build, review = fakes(calls)
    state = steps_pipeline.Run()

    async def go():
        task = asyncio.create_task(steps_pipeline.run(job, state, build, review, poll=0.01))
        await asyncio.sleep(0.05)
        seen.append((state.stage, dict(state.waiting), list(calls)))
        job.screentext.status = "done"
        return await task

    asyncio.run(go())
    assert seen == [("queued", {"screentext": "running"}, [])]  # nothing built on half the material
    assert calls == ["build", "review"] and state.stage == "done" and not state.rebuilt
    assert steps_review.load(job.root)["issues"][0]["kind"] == "param"


def test_cards_on_complete_material_are_kept_and_only_checked(tmp_path):
    job = tutorial(tmp_path)
    calls = []
    build, review = fakes(calls)
    asyncio.run(build(job))
    calls.clear()
    state = asyncio.run(steps_pipeline.run(job, steps_pipeline.Run(), build, review, poll=0.01))
    assert calls == ["review"] and state.stage == "done"
    calls.clear()  # checked too: nothing to do
    asyncio.run(steps_pipeline.run(job, steps_pipeline.Run(), build, review, poll=0.01))
    assert calls == []


def test_cards_made_before_the_screen_text_came_in_are_made_again(tmp_path):
    job = tutorial(tmp_path)
    calls = []
    build, review = fakes(calls)
    asyncio.run(build(job))
    job.screentext.segments.append(Caption(30, 32, "序列", "top"))  # read after the cards were made
    calls.clear()
    state = asyncio.run(steps_pipeline.run(job, steps_pipeline.Run(), build, review, poll=0.01))
    assert calls == ["build", "review"] and state.rebuilt


def test_content_videos_are_not_checked_and_a_failure_is_shown(tmp_path):
    job = tutorial(tmp_path)
    calls = []

    async def content(j):
        calls.append("build")
        return steps.save(j.root, {"status": "done", "kind": "content", "steps": [], "message": "0 步",
                                   "material": steps_pipeline.material(j)})

    async def broken(j):
        raise RuntimeError("模型服务没有回应")

    state = asyncio.run(steps_pipeline.run(job, steps_pipeline.Run(), content, fakes(calls)[1], poll=0.01))
    assert calls == ["build"] and state.stage == "done"
    (job.root / steps.FILE).unlink()  # forget the cards
    state = asyncio.run(steps_pipeline.run(job, steps_pipeline.Run(), broken, fakes(calls)[1], poll=0.01))
    assert state.stage == "failed" and "没有回应" in state.message


def test_frames_still_sampling_count_as_reading():
    class Job:
        running = True
        transcript = screentext = None
        root = None

    assert steps_pipeline.still_reading(Job()) == {"frames": "running"}


def test_endpoints_start_once_follow_along_and_charge_only_for_new_cards(tmp_path, monkeypatch):
    import app

    job = tutorial(tmp_path)
    monkeypatch.setitem(app.jobs, "job1", job)
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    answers = iter([ANSWER, REVIEW])
    charged = []

    class Model:
        async def stream(self, messages, usage, **kwargs):
            yield next(answers)

    monkeypatch.setattr(app, "get_llm", lambda: Model())
    monkeypatch.setattr(app.member_service, "charge", lambda kind, count=True: charged.append(kind))
    client = TestClient(app.app)
    assert client.get("/api/link-jobs/job1/steps/auto").json()["run"]["stage"] == "idle"
    with client:  # one event loop for the background run
        first = client.post("/api/link-jobs/job1/steps/auto").json()
        assert first["run"]["stage"] in ("queued", "steps", "review", "done")
        deadline = time.time() + 5
        while (state := client.get("/api/link-jobs/job1/steps/auto").json())["run"]["stage"] != "done" and time.time() < deadline:
            time.sleep(0.05)
    assert state["steps"]["status"] == "done" and len(state["steps"]["steps"]) == 2
    assert state["review"]["status"] == "done" and state["review"]["message"] == "1 处缺参数"
    assert charged == ["questions"]
    again = client.post("/api/link-jobs/job1/steps/auto").json()  # all there: nothing runs, nothing charged
    assert again["run"]["stage"] == "done" and charged == ["questions"]
