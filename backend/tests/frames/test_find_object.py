"""Find a small item without OCR. Time and crop location must both match."""
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from modules.accounts import visitors
from modules.agent import locate
from modules.frames import object_index as index
from modules.frames.job import FrameJob, Slot
from modules.frames.object_search import REFINE_LIMIT
from modules.media import cv_compat as images
from modules.storage import config, object_indexes, router
from modules.storage.base import StorageError
from modules.storage.local import LocalStorage
from modules.video_source import ResolvedVideo


def scene(path: Path, count=18):
    rng = np.random.default_rng(341)
    floor = rng.integers(150, 173, (360, 640, 3), dtype=np.uint8)
    for x in range(0, 640, 65):
        cv2.line(floor, (x, 0), (x + 30, 359), (115, 110, 120), 2)
    bag = np.full((36, 30, 3), (38, 37, 26), np.uint8)
    cv2.rectangle(bag, (4, 5), (24, 16), (168, 152, 127), 2)
    cv2.line(bag, (3, 22), (25, 24), (137, 100, 48), 3)
    slots = [Slot(i, i * 3.0, 'ok') for i in range(count)]
    for s in slots:
        frame = floor.copy()
        if s.index in (5, 6, 7, 12, 13, 14, 15):
            x = 75 if s.index < 10 else 409
            frame[196:232, x:x + 30] = bag
        assert images.imwrite(path / f'{s.index:03d}.jpg', frame)
    assert images.imwrite(path / 'item.jpg', bag)
    return slots, lambda i: path / f'{i:03d}.jpg'


def test_small_attachment_has_correct_region_and_rejects_similar_background(tmp_path):
    slots, frame = scene(tmp_path)
    shot = tmp_path / 'item.jpg'
    found = locate.rank('', shot, slots, frame, [])
    assert found and found[0].slot.index in (5, 6, 7, 12, 13, 14, 15)
    for hit in found:
        x = 75 if hit.slot.index < 10 else 409
        assert hit.bbox == pytest.approx((x / 640, 196 / 360, (x + 30) / 640, 232 / 360), abs=.012)
    assert not locate.rank('', shot, slots[:5], frame, [])
    crops = locate.build_refinement_crops(found, frame)
    assert crops and crops[0][1]


def test_moved_between_different_backgrounds_and_not_present_in_between(tmp_path):
    """Do not spend the entire refinement budget on adjacent copies of the original."""
    from modules.routes.object_routes import find

    job = FrameJob("relocated", ResolvedVideo("local", "cup", "", "Cup", 24, []), None, tmp_path)
    for slot in job.slots:
        frame = np.full((360, 640, 3), (175, 195, 210), np.uint8)
        frame[:200, 200:560] = (78, 83, 63)
        if slot.time < 7 or 12 <= slot.time < 19:
            point = (105, 255) if slot.time < 7 else (402, 112)
            cv2.circle(frame, point, 22, (245, 246, 252), -1)
            cv2.circle(frame, point, 16, (26, 29, 66), -1)
            cv2.circle(frame, (point[0] + 21, point[1]), 7, (240, 244, 248), 3)
        assert images.imwrite(job.frame_path(slot.index), frame)
        slot.status = "ok"
    result = find(job, dict(frame=0, period="later", box=[81/640, 230/360, 137/640, 280/360]))
    assert any(12 <= m["time"] < 19 and abs(m["box"][0] - .59) < .02 for m in result["matches"])
    assert all(m["time"] < 7 or 12 <= m["time"] < 19 for m in result["matches"])


URL = "/api/link-jobs/moving/object-search"
QUERY = {"frame": 6, "box": [75 / 640, 196 / 360, 105 / 640, 232 / 360], "period": "all", "cloud": False}


@pytest.fixture
def job(tmp_path):
    video = ResolvedVideo("local", "example", "", "Synthetic object", 54, [])
    job = FrameJob("moving", video, None, tmp_path / "video")
    job.slots, _ = scene(job.root)
    return job


class PrivateStore:
    target = "unit"

    def __init__(self):
        self.calls = []
        self.objects = {}
        self.offline = False

    def upload(self, owner, item, data):
        self.calls.append("put")
        if self.offline:
            raise StorageError(503, "offline")
        self.objects[owner, item.id] = data
        return replace(item, mode="obs", target=self.target)

    def download(self, owner, item):
        self.calls.append("get")
        return self.objects[owner, item.id]

    def remove(self, owner, item):
        self.calls.append("delete")
        del self.objects[owner, item.id]


@pytest.fixture
def client(tmp_path, monkeypatch, job):
    """The database and network are doubles. Exercise the real ownership and removal routes."""
    app = FastAPI()
    remote = PrivateStore()
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setattr(visitors, "owner", lambda: remote.user)
    users = {1: {"plan": "free", "created": 10}, 2: {"plan": "free", "created": 11}}
    remote.user = "u1"

    def lookup(job_id):
        if job_id != job.id:
            raise HTTPException(404)
        return job

    def resolved(*args, **kwargs):
        return config.ResolvedStorage(remote, "obs", "ready", "huawei_obs", "OBS", "postgres", "site")

    for module in (router, object_indexes):
        monkeypatch.setattr(module, "resolve_catalog_store", LocalStorage)
        monkeypatch.setattr(module, "resolve_storage", resolved)
    app.include_router(router.create_router(
        lambda: tmp_path / "sync", lambda: SimpleNamespace(users=users), lambda: remote.user,
        get_job=lookup, own_job=lookup,
    ))
    with TestClient(app, headers={"X-Study-Scope": "u1"}) as c:
        c.remote = remote
        yield c


def test_period_and_bounded_refinement_with_missing_and_out_of_order_slots(client, job):
    job.slots[0].status = "missing"
    job.slots.reverse()
    job.frame_path(1).unlink()
    for period, n in [("earlier", 4), ("later", 11), ("all", 15)]:
        response = client.post(URL, json={**QUERY, "period": period})
        assert response.status_code == 200, response.text
        assert "no-store" in response.headers["cache-control"]
        result = response.json()
        assert result["stats"]["source"] == ("built" if period == "earlier" else "session")
        assert result["stats"]["cloud"] == "off"
        assert result["stats"]["indexed"] == 16
        assert result["stats"]["skipped"] == 2
        assert result["stats"]["scanned"] == n
        assert 0 < result["stats"]["refined"] <= min(n, REFINE_LIMIT)
        assert 0 < len(result["matches"]) <= 5
        for hit in result["matches"]:
            assert hit["index"] in (5, 7, 12, 13, 14, 15)
            assert hit["time"] == hit["index"] * 3
            if period != "all":
                assert (hit["time"] < 18) == (period == "earlier")
            x = 75 if hit["index"] < 10 else 409
            assert hit["box"][0] == pytest.approx(x / 640, abs=.012)
    assert not client.remote.calls


def test_cache_invalidation_and_repair(client, job):
    assert client.post(URL, json=QUERY).json()["matches"]
    cache = job.root / index.CACHE
    cache.write_bytes(cache.read_bytes()[:-3])
    assert client.post(URL, json=QUERY).json()["stats"]["source"] == "built"
    # Even a same-length change must invalidate prior content.
    original = job.frame_path(0).read_bytes()
    job.frame_path(0).write_bytes(original[:10] + b"\x01" + original[11:])
    assert client.post(URL, json=QUERY).json()["stats"]["source"] == "built"
    job.slots[0].time += .1
    assert client.post(URL, json=QUERY).json()["stats"]["source"] == "built"


def test_cloud_reuse_is_explicit_bound_to_content_and_account_and_deletable(client, job, monkeypatch):
    remote = client.remote
    cloud = {**QUERY, "cloud": True}
    first = client.post(URL, json=cloud).json()
    assert first["stats"]["cloud"] == "saved"
    assert len(remote.objects) == 1
    item = client.post("/api/storage/list", json={}).json()["items"][0]
    assert item["name"].startswith("寻物索引-") and item["mode"] == "obs"
    assert item["size"] == first["stats"]["bytes"]
    hot = client.post(URL, json=cloud).json()
    assert hot["stats"]["cloud"] == "cached" and hot["matches"] == first["matches"]
    assert remote.calls == ["put"]
    (job.root / index.CACHE).unlink()
    with monkeypatch.context() as isolated:
        isolated.setattr(index, "build", lambda *args: pytest.fail("the OBS sheet must supply this lookup"))
        other = client.post(URL, json={**cloud, "period": "later"}).json()
        assert other["stats"]["source"] == "obs" and other["stats"]["cloud"] == "reused"
        assert other["matches"]
    assert client.post(URL, json=QUERY).json()["stats"]["source"] == "session"
    assert remote.calls == ["put", "get"]
    remote.user = "u2"
    assert client.post(URL, json=cloud).status_code == 409
    client.headers.update({"X-Study-Scope": "u2"})
    assert client.post("/api/storage/list", json={}).json()["items"] == []
    assert client.post("/api/storage/remove", json={"id": item["id"]}).status_code == 404
    assert client.post(URL, json=cloud).json()["stats"]["cloud"] == "saved"
    assert len(remote.objects) == 2
    remote.user = "u1"
    client.headers.update({"X-Study-Scope": "u1"})
    assert client.post("/api/storage/remove", json={"id": item["id"]}).is_success
    assert len(remote.objects) == 1
    assert client.post("/api/storage/list", json={}).json()["items"] == []
    assert client.post(URL, json=QUERY).is_success
    assert remote.calls == ["put", "get", "put", "delete"]


def test_failed_upload_retries_same_copy_and_corruption_does_not_overwrite(client, job):
    remote = client.remote
    cloud = {**QUERY, "cloud": True}
    remote.offline = True
    first = client.post(URL, json=cloud).json()
    assert first["matches"] and first["stats"]["cloud"] == "pending"
    remote.offline = False
    assert client.post(URL, json=cloud).json()["stats"]["cloud"] == "saved"
    assert len(client.post("/api/storage/list", json={}).json()["items"]) == 1
    (job.root / index.CACHE).unlink()
    remote.objects[next(iter(remote.objects))] = b"wrong"
    result = client.post(URL, json=cloud).json()
    assert result["stats"]["cloud"] == "unavailable" and result["stats"]["source"] == "built"
    assert result["matches"] == first["matches"]
    assert remote.calls == ["put", "put", "get"]


@pytest.mark.parametrize("committed", [False, True])
def test_catalogue_write_interruption_and_version_change(client, job, monkeypatch, committed):
    remote = client.remote
    cloud = {**QUERY, "cloud": True}
    reference = client.post(URL, json=cloud).json()
    monkeypatch.setattr(index, "VERSION", index.VERSION + b"-changed")
    original = LocalStorage.mark_synced

    def interrupted(store, owner, item):
        if committed:
            original(store, owner, item)
        raise StorageError(503, "lost acknowledgement")

    with monkeypatch.context() as fault:
        fault.setattr(LocalStorage, "mark_synced", interrupted)
        result = client.post(URL, json=cloud).json()
    assert result["matches"] == reference["matches"]
    assert result["stats"]["source"] == "built"
    assert result["stats"]["cloud"] == ("saved" if committed else "pending")
    assert remote.calls == (["put", "put"] if committed else ["put", "put", "delete"])
    assert len(remote.objects) == (2 if committed else 1)
    # A retry after a rollback must reuse the verified copy, never compute a third sheet.
    monkeypatch.setattr(index, "build", lambda *a: pytest.fail("unexpected rebuild"))
    again = client.post(URL, json=cloud).json()
    assert again["stats"]["cloud"] == ("cached" if committed else "saved")
    assert len(remote.objects) == 2
    rows = client.post("/api/storage/list", json={}).json()["items"]
    assert len(rows) == 2 and all(row["mode"] == "obs" for row in rows)
    (job.root / index.CACHE).unlink()
    assert client.post(URL, json=cloud).json()["stats"]["source"] == "obs"


def test_rolled_back_insert_reuses_only_an_identical_completed_copy(monkeypatch, tmp_path):
    from contextlib import contextmanager
    from modules.storage import rds

    @contextmanager
    def transaction():
        yield SimpleNamespace(execute=lambda *args: SimpleNamespace(fetchone=lambda: (0, 0)))
        if fail:
            raise StorageError(503, "rolled back")

    monkeypatch.setattr(rds, "connection", transaction)
    catalog = rds.RdsStorage(tmp_path)
    owner = "3" * 32
    data = b"thumbnail"
    item = rds.Item.create("sheet.jpg", data)
    fail = True
    with pytest.raises(StorageError):
        catalog.upload(owner, item, data)
    fail = False
    assert catalog.upload(owner, item, data) == item
    assert catalog.download(owner, item) == data
    path = catalog.root / owner / item.id
    path.write_bytes(b"different")
    with pytest.raises(StorageError):
        catalog.upload(owner, item, data)
    assert path.read_bytes() == b"different"


def test_validation_missing_or_blank_reference_and_no_candidate(client, job):
    for patch in [{"box": [0, 0, 1, 1]}, {"box": [0, 0, 0, .1]}, {"box": [0, True, .3, .4]},
                  {"box": [0, 0, .001, .001]}, {"frame": True}, {"cloud": 1}, {"x": 1},
                  {"period": "last"}, {"frame": 0, "period": "earlier"}]:
        assert client.post(URL, json={**QUERY, **patch}).status_code == 422
    assert client.post(URL, data={"k": "v"}).status_code == 415
    assert client.post(URL, json={"data": "a" * 2050}).status_code == 413
    assert client.post(URL.replace("moving", "hidden"), json=QUERY).status_code == 404
    job.running = True
    assert client.post(URL, json=QUERY).status_code == 409
    job.running = False
    job.slots[6].status = "missing"
    assert client.post(URL, json=QUERY).status_code == 409
    job.slots[6].status = "ok"
    assert client.post(URL, json={**QUERY, "frame": 5, "period": "earlier"}).json()["matches"] == []
    images.imwrite(job.frame_path(6), np.zeros((360, 640, 3), np.uint8))
    assert client.post(URL, json=QUERY).status_code == 422
    job.video.extra["kind"] = "images"
    assert client.post(URL, json=QUERY).status_code == 422
    assert not client.remote.calls


def test_private_video_hidden_and_shared_example_read_only(isolated_app, job, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("SAMPLE_SESSIONS", "")
    isolated_app.store.create(job, "sample", owner="unrelated")
    isolated_app.jobs[job.id] = job
    with TestClient(isolated_app.app) as client:
        assert client.post(URL, json=QUERY).status_code == 404
        monkeypatch.setenv("SAMPLE_SESSIONS", job.id)
        assert client.post(URL, json=QUERY).status_code == 200
        assert client.post(URL, json={**QUERY, "cloud": True}).status_code == 403


def test_guest_and_wrong_config_never_use_remote(client, monkeypatch):
    client.remote.user = "anonymous"
    assert client.post(URL, json={**QUERY, "cloud": True}).status_code == 401
    client.remote.user = "u1"
    for provider, catalog in [("huawei_obs", "sqlite"), ("other", "postgres")]:
        monkeypatch.setattr(object_indexes, "resolve_storage", lambda *a, **kw: config.ResolvedStorage(
            client.remote, "obs", "ready", provider, "unit", catalog, "site",
        ))
        result = client.post(URL, json={**QUERY, "cloud": True}).json()
        assert result["matches"] and result["stats"]["cloud"] == "unavailable"
    assert client.remote.calls == []


def test_quota_and_database_outage_do_not_block_finding(client, monkeypatch):
    def quota(*args):
        raise StorageError(413, "full")

    def unavailable(*args):
        raise StorageError(503, "unavailable")

    monkeypatch.setattr(LocalStorage, "upload", quota)
    result = client.post(URL, json={**QUERY, "cloud": True}).json()
    assert result["matches"] and result["stats"]["cloud"] == "full"
    monkeypatch.setattr(LocalStorage, "get", unavailable)
    fallback = client.post(URL, json={**QUERY, "cloud": True}).json()
    assert fallback["matches"] == result["matches"] and fallback["stats"]["cloud"] == "unavailable"
    assert client.remote.calls == []


def test_cloud_write_cannot_race_with_delete_or_duplicate_search(client, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    started, release = Event(), Event()
    upload = client.remote.upload

    def hold(*args):
        started.set()
        assert release.wait(8)
        return upload(*args)

    monkeypatch.setattr(client.remote, "upload", hold)
    with ThreadPoolExecutor(1) as pool:
        request = pool.submit(client.post, URL, json={**QUERY, "cloud": True})
        try:
            assert started.wait(5)
            item, = client.post("/api/storage/list", json={}).json()["items"]
            assert client.post("/api/storage/remove", json={"id": item["id"]}).status_code == 409
            assert client.post(URL, json=QUERY).status_code == 429
        finally:
            release.set()
        assert request.result().json()["stats"]["cloud"] == "saved"
    assert client.remote.calls == ["put"]


def test_same_video_in_another_session_reuses_but_changed_pixels_rebuild(client, job, tmp_path):
    from shutil import copytree

    cloud = {**QUERY, "cloud": True}
    result = client.post(URL, json=cloud).json()
    previous = job.root
    job.root = tmp_path / "new"
    copytree(previous, job.root)
    (job.root / index.CACHE).unlink()
    for s in job.slots:
        job.frame_path(s.index).rename(job.frame_path(100 + s.index))
        s.index += 100
    second = client.post(URL, json={**cloud, "frame": 106}).json()
    assert second["stats"]["source"] == "obs"
    assert [i["time"] for i in result["matches"]] == [i["time"] for i in second["matches"]]
    assert all(m["index"] > 100 for m in second["matches"])
    job.frame_path(100).write_bytes(job.frame_path(106).read_bytes())
    assert client.post(URL, json={**cloud, "frame": 106}).json()["stats"]["cloud"] == "saved"
    assert client.remote.calls == ["put", "get", "put"]
    assert len(client.post("/api/storage/list", json={}).json()["items"]) == 2
