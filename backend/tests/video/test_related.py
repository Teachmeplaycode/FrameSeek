"""对照's recommendations: the platform's related videos, closest in title first, this one left out."""
from contextlib import closing

from fastapi.testclient import TestClient

from modules.store import SessionStore
from modules.video_source.base import Resolver
from tests.frames.test_replay import job_for


def test_related_are_ranked_by_shared_words_and_say_which_are_imported(tmp_path, monkeypatch):
    import app

    job = job_for(tmp_path)
    job.video.title = "VLOOKUP函数使用方法详解"

    class Bili(Resolver):
        async def related(self, video):
            def item(bv, title, views):
                return {"url": f"https://www.bilibili.com/video/{bv}/", "title": title, "author": "u",
                        "duration": 60, "views": views, "cover": ""}

            return [item("BVa", "数据透视表入门", 9_000_000), item("BVb", "VLOOKUP函数的三种用法", 10),
                    item("BVc", "条件格式入门", 500), item("BVd", "数据清洗基础", 100),
                    item(video.video_id, "VLOOKUP函数使用方法详解", 1)]

    job.resolver = Bili()
    monkeypatch.setattr(app, "jobs", {job.id: job})
    with closing(SessionStore(tmp_path / "sessions.db")) as store:
        monkeypatch.setattr(app, "store", store)
        store.create(job, job.video.canonical_url)

        def save(session_id, video_id, parent_id=None):
            source = job_for(tmp_path / session_id)
            source.id, source.video.video_id = session_id, video_id
            store.create(source, source.video.canonical_url, parent_id=parent_id)
            app.jobs[source.id] = source

        save("standalone", "BVa")
        save("same-conversation", "BVc", job.id)
        save("another-conversation", "BVe")
        save("foreign-conversation-source", "BVd", "another-conversation")

        response = TestClient(app.app).get(f"/api/link-jobs/{job.id}/related")

    assert response.status_code == 200
    items = response.json()["items"]
    assert items[0]["title"] == "VLOOKUP函数的三种用法"
    assert {item["title"]: item["imported"] for item in items} == {
        "VLOOKUP函数的三种用法": False,
        "数据透视表入门": True,
        "条件格式入门": True,
        "数据清洗基础": False,
    }


def test_a_platform_without_recommendations_says_so(tmp_path, monkeypatch):
    import app

    job = job_for(tmp_path)
    job.resolver = Resolver()
    monkeypatch.setitem(app.jobs, "job1", job)
    assert TestClient(app.app).get("/api/link-jobs/job1/related").json()["status"] == "unavailable"
