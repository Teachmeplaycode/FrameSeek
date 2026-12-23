"""A large file arrives in parts: each one can fail, repeat or wait, and the whole becomes one video."""
import json
import os
import time

import pytest
from fastapi.testclient import TestClient

from modules.accounts import members, visitors
from modules.media import uploads as parts
from modules.screentext import ScreenText
from modules.store import SessionStore
from modules.video_source import ResolvedVideo, Stream

BODY = bytes(range(256)) * 5  # 1280 bytes: two whole parts of 512 and one of 256


@pytest.fixture
def site(tmp_path, monkeypatch):
    """The public site with everything after the upload itself left out."""
    import app

    async def resolve_file(path, name):
        if path.read_bytes() != BODY:
            raise RuntimeError("the parts were put together wrongly")
        return ResolvedVideo("local", "j", "local://j", name, 6.0, [Stream(str(path), {}, "local-file")])

    async def nothing(*_args, **_kwargs):
        return None

    def start_sampling(job, _plan):
        job.screentext = ScreenText()
        return nothing()

    monkeypatch.setattr(parts, "PART", 512)
    monkeypatch.setattr("modules.routes.upload_routes.PART", 512)
    monkeypatch.setattr(app, "DATA_DIR", tmp_path / "jobs")
    monkeypatch.setattr(app, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    monkeypatch.setattr(app, "jobs", {})
    monkeypatch.setattr(app, "spawn", lambda coro: coro.close())
    monkeypatch.setattr(app, "resolve_file", resolve_file)
    monkeypatch.setattr(app, "start_sampling", start_sampling)
    for name in ("transcribe", "find_cuts", "read_screen"):
        monkeypatch.setattr(app, name, nothing)
    monkeypatch.setattr(app.chapter_service, "start", lambda job: None)
    monkeypatch.setattr(app, "warm_decider", lambda: None)
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("VISITOR_SECRET", "test-secret")
    monkeypatch.setenv("GUESTS_PER_ADDRESS", "50")
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(app.member_service, "limiter", members.Limiter())
    return app


def guest(app) -> TestClient:
    client = TestClient(app.app)
    assert client.post("/api/auth/guest").status_code == 200
    return client


def opened(client, size=len(BODY), name="课程.mp4") -> dict:
    response = client.post("/api/uploads", json={"name": name, "size": size})
    assert response.status_code == 200, response.text
    return response.json()


def send(client, upload, index, body=None):
    start = index * upload["part_size"]
    return client.put(f"/api/uploads/{upload['id']}/{index}", content=BODY[start:start + upload["part_size"]] if body is None else body)


def test_parts_arrive_in_any_order_and_become_one_video(site):
    client = guest(site)
    upload = opened(client)
    assert (upload["part_size"], upload["parts"], upload["have"]) == (512, 3, [])
    for index in (2, 0, 0):  # the same part twice does no harm
        assert send(client, upload, index).status_code == 200
    assert client.get(f"/api/uploads/{upload['id']}").json()["have"] == [0, 2]

    early = client.post("/api/videos", data={"upload_id": upload["id"]})
    assert early.status_code == 409 and "1 段" in early.json()["detail"]
    assert send(client, upload, 1).status_code == 200

    done = client.post("/api/videos", data={"upload_id": upload["id"], "task": "讲了什么"})
    assert done.status_code == 200, done.text
    job = done.json()
    assert job["video"]["title"] == "课程.mp4" and job["session_id"] == job["job_id"]
    assert (site.DATA_DIR / job["job_id"] / "source.mp4").read_bytes() == BODY


def test_asking_twice_makes_one_video_and_counts_once(site):
    client = guest(site)
    upload = opened(client)
    for index in range(3):
        send(client, upload, index)
    first = client.post("/api/videos", data={"upload_id": upload["id"]}).json()
    again = client.post("/api/videos", data={"upload_id": upload["id"]}).json()
    assert again["job_id"] == first["job_id"] and again["session_id"] == first["session_id"]
    assert len(client.get("/api/sessions").json()["sessions"]) == 1
    assert client.get("/api/health").json()["user"]["uploads"]["used"] == 1
    assert client.get(f"/api/uploads/{upload['id']}").json()["have"] == [0, 1, 2]
    assert send(client, upload, 1).status_code == 200  # a straggler


def test_a_cut_off_or_wrong_part_does_not_count(site):
    client = guest(site)
    upload = opened(client)
    assert send(client, upload, 0, BODY[:100]).status_code == 400
    assert send(client, upload, 0, BODY[:513]).status_code == 422
    assert send(client, upload, 3, b"x").status_code == 422
    assert client.get(f"/api/uploads/{upload['id']}").json()["have"] == []


def test_an_upload_belongs_to_whoever_opened_it(site):
    alice, bob = guest(site), guest(site)
    upload = opened(alice)
    assert send(bob, upload, 0).status_code == 404
    assert bob.get(f"/api/uploads/{upload['id']}").status_code == 404
    assert bob.post("/api/videos", data={"upload_id": upload["id"]}).status_code == 404
    assert bob.delete(f"/api/uploads/{upload['id']}").status_code == 404
    assert alice.get("/api/uploads/../../etc").status_code == 404
    assert alice.delete(f"/api/uploads/{upload['id']}").status_code == 200
    assert alice.get(f"/api/uploads/{upload['id']}").json()["detail"]["code"] == "upload_gone"
    signed_out = TestClient(site.app)
    assert signed_out.post("/api/uploads", json={"name": "a.mp4", "size": 5}).status_code == 401


def test_what_cannot_be_kept_is_refused_before_it_is_sent(site, monkeypatch):
    client = guest(site)
    assert client.post("/api/uploads", json={"name": "a.mp4", "size": 0}).status_code == 422
    assert client.post("/api/uploads", json={"name": "a.mp4", "size": (4 << 30) + 1}).status_code == 413
    monkeypatch.setattr(parts, "SPARE", 1 << 60)
    full = client.post("/api/uploads", json={"name": "a.mp4", "size": 5})
    assert full.status_code == 507 and "空间" in full.json()["detail"]
    assert client.post("/api/videos", data={"task": "没有文件"}).status_code == 422


def test_a_file_that_is_no_video_is_not_kept(site, monkeypatch):
    client = guest(site)
    upload = opened(client)
    for index in range(3):
        send(client, upload, index)

    async def broken(path, name):
        raise site.ResolveError("unsupported", "这个文件打不开")

    monkeypatch.setattr(site, "resolve_file", broken)
    assert client.post("/api/videos", data={"upload_id": upload["id"]}).status_code == 422
    assert client.get(f"/api/uploads/{upload['id']}").status_code == 404
    assert not any(site.DATA_DIR.glob("*/source.*"))


def test_uploads_outlive_a_restart_and_forgotten_ones_go(site, monkeypatch):
    client = guest(site)
    upload, old = opened(client), opened(client)
    send(client, upload, 0)
    # a new server process on the same data
    monkeypatch.setattr(site, "uploads", parts.Uploads(lambda: site.DATA_ROOT / "uploads", site.MAX_UPLOAD))
    assert client.get(f"/api/uploads/{upload['id']}").json()["have"] == [0]
    day_ago = time.time() - parts.KEEP - 1
    os.utime(site.DATA_ROOT / "uploads" / old["id"], (day_ago, day_ago))
    site.prune()
    assert sorted(f.name for f in (site.DATA_ROOT / "uploads").iterdir()) == [upload["id"]]


def test_one_person_cannot_fill_the_disk_with_unfinished_uploads(site):
    client = guest(site)
    ids = []
    for n in range(parts.OPEN + 2):
        ids.append(opened(client)["id"])
        os.utime(site.DATA_ROOT / "uploads" / ids[-1], (time.time() - 100 + n,) * 2)
    kept = {f.name for f in (site.DATA_ROOT / "uploads").iterdir()}
    assert kept == set(ids[-parts.OPEN:])
    assert json.loads((site.DATA_ROOT / "uploads" / ids[-1] / "meta.json").read_text())["size"] == len(BODY)
