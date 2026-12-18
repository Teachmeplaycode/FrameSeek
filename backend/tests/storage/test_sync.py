"""Synthetic snapshots and a transport double. These tests never connect to OBS."""
import base64
import hashlib
import hmac
import io
import json
import os
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, unquote, urlsplit
from zipfile import ZipFile

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from modules.accounts import visitors
from modules.config import local_config, settings
from modules.storage import obs
from modules.storage.router import create_router

BASE = "/api/storage/"
CONFIG = {
    "OBS_ENABLED": "1", "OBS_ENDPOINT": "https://obs.cn-north-4.myhuaweicloud.com",
    "OBS_BUCKET": "test-bucket", "OBS_PREFIX": "demo/v1",
    "OBS_ACCESS_KEY": "fixture-access", "OBS_SECRET_KEY": "fixture-secret",
}
NOTE = "# 高等数学\n\n微分".encode()


def _body(name="数学.md", data=NOTE, mode="obs"):
    return {"name": name, "mode": mode, "base64": base64.b64encode(data).decode()}


def _request(client, method, data=None, status=200):
    response = client.post(BASE + method, json=data or {})
    assert response.status_code == status, (method, response.status_code)
    if response.headers.get("content-type", "").startswith("application/json"):
        assert CONFIG["OBS_ACCESS_KEY"] not in response.text
        assert CONFIG["OBS_SECRET_KEY"] not in response.text
        return response.json()
    return response


def _signature(canonical):
    return base64.b64encode(hmac.digest(CONFIG["OBS_SECRET_KEY"].encode(), canonical.encode(), "sha1")).decode()


@pytest.fixture
def remote(monkeypatch):
    for key in CONFIG:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("PUBLIC_DEMO", "0")
    state = SimpleNamespace(objects={}, requests=[], offline=False, status=None)

    class Connection:
        def __init__(self, host, timeout):
            assert host == "test-bucket.obs.cn-north-4.myhuaweicloud.com"
            assert 0 < timeout <= 30

        def request(self, method, path, body, headers):
            state.requests.append(method)
            if method == "PUT" and getattr(state, "on_put", None):
                state.on_put()
            if state.offline:
                raise OSError("fixture failure")
            url = urlsplit(path)
            assert url.path.startswith("/demo/v1/") and "数学" not in url.path
            self.data = b""
            self.status = 200
            resource = "/test-bucket" + url.path
            if method == "GET":
                query = parse_qs(url.query)
                assert query["AccessKeyId"] == [CONFIG["OBS_ACCESS_KEY"]]
                deadline = query["Expires"][0]
                assert int(deadline) > time.time()
                assert query["Signature"] == [_signature(f"GET\n\n\n{deadline}\n{resource}")]
                if url.path not in state.objects:
                    self.status = 404
                self.data = state.objects.get(url.path, b"")
            else:
                canonical = "\n".join([method, headers.get("Content-MD5", ""), headers.get("Content-Type", ""),
                                       headers["Date"], resource])
                assert headers["Authorization"] == f"OBS fixture-access:{_signature(canonical)}"
                if method == "PUT":
                    assert headers["Content-MD5"] == base64.b64encode(hashlib.md5(body, usedforsecurity=False).digest()).decode()
                    if state.status is None:
                        state.objects[url.path] = body
                elif method == "DELETE":
                    state.objects.pop(url.path, None)
                    self.status = 204
                else:
                    raise AssertionError(method)

        def getresponse(self):
            return SimpleNamespace(status=state.status or self.status, read=lambda n: self.data[:n])

        def close(self):
            pass

    monkeypatch.setattr(obs, "HTTPSConnection", Connection)
    return state


@pytest.fixture
def client(remote, tmp_path, monkeypatch):
    app = FastAPI()
    users = {1: {"plan": "free", "created": 10}, 2: {"plan": "free", "created": 20},
             3: {"plan": "guest", "created": 30}}
    monkeypatch.setattr(visitors, "owner", lambda: remote.user)
    remote.user = ""
    app.include_router(create_router(lambda: tmp_path / "sync", lambda: SimpleNamespace(users=users),
                                     lambda: "scope-" + remote.user))
    return TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 5000))


def test_default_local_is_offline_and_integrity_checked(client, remote):
    assert _request(client, "status") == {
        "mode": "local", "reason": "disabled",
        "provider": "local", "provider_label": "本机存储", "catalog": "sqlite", "managed_by": "user",
    }
    assert _request(client, "list")["items"] == []
    item = _request(client, "upload", _body())["item"]
    assert item["mode"] == "local" and item["size"] == len(NOTE)
    assert item["sha256"] == hashlib.sha256(NOTE).hexdigest()
    assert _request(client, "list")["items"] == [item]
    ref = {"mode": "local", "id": item["id"]}
    result = _request(client, "download", ref)
    assert result.content == NOTE
    assert unquote(result.headers["X-File-Name"]) == "数学.md"
    assert result.headers["X-Content-Sha256"] == item["sha256"]
    assert "no-store" in result.headers["Cache-Control"]
    _request(client, "share", {**ref, "expires": 60}, 409)
    _request(client, "remove", {"id": item["id"]})
    _request(client, "download", ref, 404)
    assert not remote.requests


@pytest.mark.parametrize("name,value", [
    ("OBS_ENDPOINT", "http://obs.cn-north-4.myhuaweicloud.com"),
    ("OBS_ENDPOINT", "https://obs.cn-north-4.myhuaweicloud.com/path"),
    ("OBS_ENDPOINT", "https://obs.cn-north-4.myhuaweicloud.com.other.invalid"),
    ("OBS_ENDPOINT", "https://127.0.0.1"),
    ("OBS_BUCKET", "../other"), ("OBS_PREFIX", "../demo"), ("OBS_ACCESS_KEY", "too short"),
])
def test_invalid_settings_and_unconfigured_mode(client, remote, name, value):
    settings.write_local({**CONFIG, "OBS_SECRET_KEY": None})
    assert _request(client, "status") == {
        "mode": "local", "reason": "incomplete",
        "provider": "local", "provider_label": "本机存储", "catalog": "sqlite", "managed_by": "user",
    }
    settings.write_local({**CONFIG, name: value})
    assert _request(client, "status") == {
        "mode": "local", "reason": "invalid",
        "provider": "local", "provider_label": "本机存储", "catalog": "sqlite", "managed_by": "user",
    }
    with pytest.raises(HTTPException):
        local_config.validate({name: value}, [])
    assert not remote.requests


def test_settings_redaction_and_explicit_enable(client):
    settings.write_local(local_config.validate(CONFIG, []))
    view = local_config.view()
    for key in ("OBS_ACCESS_KEY", "OBS_SECRET_KEY"):
        assert view[key]["configured"] and "value" not in view[key]
        assert CONFIG[key] not in str(view)
        assert CONFIG[key] not in repr(obs.HuaweiOBSStorage.configure(CONFIG))
    settings.write_local({"OBS_ENABLED": "0"})
    assert _request(client, "status")["mode"] == "local"


def test_obs_signed_round_trip_and_expiring_proxy(client, remote, monkeypatch):
    settings.write_local(CONFIG)
    assert _request(client, "status") == {
        "mode": "obs", "reason": "ready",
        "provider": "huawei_obs", "provider_label": "华为云 OBS", "catalog": "sqlite", "managed_by": "user",
    }
    item = _request(client, "upload", _body())["item"]
    assert item["mode"] == "obs"
    ref = {"mode": "obs", "id": item["id"]}
    assert _request(client, "download", ref).content == NOTE
    for bad in [True, "60", 59, 86401]:
        _request(client, "share", {**ref, "expires": bad}, 422)
    share = _request(client, "share", {**ref, "expires": 60})
    assert share["local_only"] and share["url"] == BASE + "shared#" + share["token"]
    page = client.get(share["url"])
    assert page.status_code == 200 and share["token"] not in page.text
    assert "no-store" in page.headers["cache-control"]
    token = share["token"]
    assert _request(client, "shared", {"token": token}).content == NOTE
    _request(client, "shared", {"token": "bad" + token}, 403)
    settings.write_local({"OBS_PREFIX": "other"})
    _request(client, "download", {"token": token}, 403)
    settings.write_local(CONFIG)
    with monkeypatch.context() as m:
        future = time.time() + 80
        m.setattr(time, "time", lambda: future)
        _request(client, "shared", {"token": token}, 403)
    _request(client, "remove", {"id": item["id"]})
    _request(client, "shared", {"token": token}, 404)
    assert remote.objects == {} and remote.requests == ["PUT", "GET", "GET", "DELETE", "GET"]


def test_cloud_failure_local_fallback_and_corrupt_object(client, remote):
    settings.write_local(CONFIG)
    remote.offline = True
    failed = _request(client, "upload", _body())
    assert failed["item"]["mode"] == failed["mode"] == "local" and failed["reason"] == "unavailable"
    assert _request(client, "download", {"mode": "local", "id": failed["item"]["id"]}).content == NOTE
    remote.offline = False
    remote.status = 403
    assert _request(client, "upload", _body())["mode"] == "local"
    remote.status = None
    item = _request(client, "upload", _body())["item"]
    ref = {"id": item["id"], "mode": "obs"}
    remote.offline = True
    fallback = _request(client, "download", ref)
    assert fallback.content == NOTE and fallback.headers["X-Storage-Mode"] == "local"
    _request(client, "remove", {"id": item["id"]}, 503)
    remote.offline = False
    remote.objects[next(iter(remote.objects))] = b"corrupt"
    _request(client, "download", ref, 502)
    token = _request(client, "share", {**ref, "expires": 600})["token"]
    remote.objects.clear()  # Bucket lifecycle expired an object.
    recovered = _request(client, "download", ref)
    assert recovered.content == NOTE and recovered.headers["X-Storage-Mode"] == "local"
    _request(client, "shared", {"token": token}, 404)


def test_member_isolation_and_explicit_limited_sharing(client, remote, monkeypatch):
    settings.write_local(CONFIG)
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    _request(client, "status", status=401)
    remote.user = "u3"
    _request(client, "list", status=401)
    remote.user = "u1"
    _request(client, "upload", _body(), 409)
    client.headers["X-Study-Scope"] = "scope-u1"
    item = _request(client, "upload", _body())["item"]
    ref = {"id": item["id"], "mode": "obs"}
    share = _request(client, "share", {**ref, "expires": 60})
    assert not share["local_only"]
    remote.user = "u2"
    _request(client, "list", status=409)
    client.headers["X-Study-Scope"] = "scope-u2"
    assert _request(client, "list")["items"] == []
    _request(client, "download", ref, 404)
    _request(client, "remove", {"id": item["id"]}, 404)
    _request(client, "share", {**ref, "expires": 60}, 404)
    _request(client, "download", {**ref, "owner": "u1"}, 422)
    assert _request(client, "download", {"token": share["token"]}).content == NOTE
    remote.user = ""
    _request(client, "download", {"token": share["token"]}, 401)
    assert _request(client, "shared", {"token": share["token"]}).content == NOTE
    assert remote.requests == ["PUT", "GET", "GET"]


def test_accept_only_export_formats(client):
    bank = {"format": "frameseek-study-bank", "version": 1, "exportedAt": 1,
            "studySet": {"questions": [{"id": "q"}]}, "assets": []}
    _request(client, "upload", _body("课程.frameseek.json", json.dumps(bank).encode()))
    bank["studySet"]["questions"][0]["noteSource"] = {}
    _request(client, "upload", _body("课程.frameseek.json", json.dumps(bank).encode()), 422)
    for name in ("../课程.md", "db.sqlite3", "笔记.frameseek.json", "fake.zip", "photo.png"):
        _request(client, "upload", _body(name), 422)
    for name, content in [("图.png", b"\x89PNG\r\n\x1a\nfixture"), ("笔记.pdf", b"%PDF-mock")]:
        _request(client, "upload", _body(name, content))
    _request(client, "upload", _body("课程.md", b"SQLite format 3\x00"), 422)
    _request(client, "upload", {"name": "课程.md", "base64": "*", "mode": "local"}, 422)
    _request(client, "download", {"id": "../other", "mode": "local"}, 422)
    for filename, expected in [("images/frame_1.jpg", 200), ("../frame_1.jpg", 422), ("db.sqlite", 422)]:
        buffer = io.BytesIO()
        with ZipFile(buffer, "w") as archive:
            archive.writestr("笔记.md", NOTE)
            archive.writestr(filename, b"\xff\xd8\xfftest")
        _request(client, "upload", _body("笔记.zip", buffer.getvalue()), expected)


def test_wrong_origin_local_storage_closed(client):
    response = client.post(BASE + "status", json={}, headers={"Origin": "https://other.example"})
    assert response.status_code == 403


@pytest.mark.parametrize("key,value", [
    ("OBS_BUCKET", "other-bucket"), ("OBS_PREFIX", "demo/v2"),
    ("OBS_ENDPOINT", "https://obs.cn-east-3.myhuaweicloud.com"),
])
def test_local_consent_and_changed_cloud_destination_do_not_make_requests(client, remote, key, value):
    settings.write_local(CONFIG)
    result = _request(client, "upload", _body(mode="local"))
    assert result["mode"] == "local" and not remote.requests
    _request(client, "upload", _body(mode="unknown"), 422)
    _request(client, "upload", {"name": "笔记.md", "base64": "YWJj"}, 422)
    item = _request(client, "upload", _body())["item"]
    assert item["mode"] == "obs" and "target" not in item
    ref = {"id": item["id"], "mode": "obs"}
    settings.write_local({key: value})
    fallback = _request(client, "download", ref)
    assert fallback.content == NOTE and fallback.headers["X-Storage-Mode"] == "local"
    _request(client, "remove", {"id": item["id"]}, 409)
    _request(client, "share", {**ref, "expires": 600}, 409)
    assert remote.requests == ["PUT"]
    settings.write_local(CONFIG)
    assert _request(client, "download", ref).headers["X-Storage-Mode"] == "obs"
    assert remote.requests == ["PUT", "GET"]


def test_real_fastapi_host_checks_signed_in_member_and_scope(remote, request, monkeypatch):
    import secrets
    from modules.accounts import spend

    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("PUBLIC_PATH", "")
    monkeypatch.setenv("PUBLIC_URL", "")
    monkeypatch.setenv("VISITOR_SECRET", secrets.token_hex(32))
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(spend, "_path", None)
    host = request.getfixturevalue("isolated_app")
    try:
        alice, bob = TestClient(host.app), TestClient(host.app)
        _request(alice, "status", status=401)
        for client, name in ((alice, "备份甲"), (bob, "备份乙")):
            data = {"name": name, "password": secrets.token_urlsafe(16)}
            assert client.post("/api/auth/register", json=data).status_code == 200
            client.headers["X-Study-Scope"] = client.get("/api/health").json()["study_scope"]
        item = _request(alice, "upload", _body(mode="local"))["item"]
        assert _request(alice, "list")["items"] == [item]
        assert _request(bob, "list")["items"] == []
        _request(bob, "download", {"id": item["id"], "mode": "local"}, 404)
        _request(bob, "remove", {"id": item["id"]}, 404)
        bob.headers["X-Study-Scope"] = alice.headers["X-Study-Scope"]
        _request(bob, "status", status=409)
        assert not remote.requests
    finally:
        host.store.close()
        for users in host.member_service._users.values():
            users.db.close()


def test_remove_cannot_race_an_inflight_upload(client, remote):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    settings.write_local(CONFIG)
    entered, release = Event(), Event()

    def hold():
        entered.set()
        assert release.wait(5)

    remote.on_put = hold
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(_request, client, "upload", _body())
        try:
            assert entered.wait(5)
            item = _request(client, "list")["items"][0]
            _request(client, "remove", {"id": item["id"]}, 409)
        finally:
            release.set()
        assert pending.result()["item"]["mode"] == "obs"
    assert _request(client, "list")["items"][0]["mode"] == "obs"
    assert remote.requests == ["PUT"]


@pytest.mark.skipif(os.getenv("FRAMESEEK_TEST_POSTGRES") != "1",
                    reason="requires a disposable PostgreSQL database")
def test_postgres_obs(client, remote, monkeypatch, tmp_path):
    from modules.storage import rds

    settings.write_local(CONFIG)
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("FRAMESEEK_CATALOG", "postgres")
    assert rds.probe() == ""
    remote.user = "u1"
    client.headers["X-Study-Scope"] = "scope-u1"
    item = _request(client, "upload", _body())["item"]
    ref = {"id": item["id"], "mode": "obs"}
    assert item["mode"] == "obs"
    assert item in _request(client, "list")["items"]
    assert not (tmp_path / "sync/snapshots.sqlite3").exists()
    result = _request(client, "download", ref)
    assert result.content == NOTE and result.headers["X-Storage-Mode"] == "obs"
    remote.user = "u2"
    client.headers["X-Study-Scope"] = "scope-u2"
    _request(client, "download", ref, 404)
    _request(client, "remove", {"id": item["id"]}, 404)
    remote.user = "u1"
    client.headers["X-Study-Scope"] = "scope-u1"
    remote.offline = True
    result = _request(client, "download", ref)
    assert result.content == NOTE and result.headers["X-Storage-Mode"] == "local"
    copy = next((tmp_path / "sync/rds-copies").glob("*/" + item["id"]))
    copy.write_bytes(b"bad")
    _request(client, "download", ref, 502)
    remote.offline = False
    _request(client, "remove", {"id": item["id"]})
    assert not copy.exists()
    _request(client, "download", ref, 404)


def test_unreachable_catalog_does_not_fork_to_sqlite(client, tmp_path, monkeypatch):
    monkeypatch.setenv("PGSERVICEFILE", str(tmp_path / "absent"))
    monkeypatch.setenv("FRAMESEEK_CATALOG", "postgres")
    _request(client, "list", status=503)
    _request(client, "upload", _body(mode="local"), 503)
    assert not (tmp_path / "sync/snapshots.sqlite3").exists()


@pytest.mark.skipif(os.getenv("FRAMESEEK_TEST_POSTGRES") != "1",
                    reason="requires a disposable PostgreSQL database")
def test_rds_smoke_path_and_quota(remote, monkeypatch, tmp_path):
    import runpy
    import secrets
    from pathlib import Path
    from modules.storage import rds

    settings.write_local(CONFIG)
    monkeypatch.setenv("FRAMESEEK_CATALOG", "postgres")
    script = Path(__file__).resolve().parents[3] / "deploy/huawei/storage_smoke.py"
    runpy.run_path(str(script), run_name="__main__")
    assert remote.requests == ["PUT", "GET", "DELETE"]
    monkeypatch.setattr(rds, "MAX_ITEMS", 1)
    store = rds.RdsStorage(tmp_path)
    owner = secrets.token_hex(16)
    item = store.upload(owner, rds.Item.create("note.md", NOTE), NOTE)
    try:
        with pytest.raises(rds.StorageError) as error:
            store.upload(owner, rds.Item.create("note.md", NOTE), NOTE)
        assert error.value.status == 413
        assert store.list(owner) == [item]
    finally:
        store.remove(owner, item)


def test_storage_provider_config_switching_and_managed_by(client, remote, monkeypatch):
    settings.write_local(CONFIG)
    # Default auto mode picks Huawei OBS when OBS_ENABLED=1, local mode is user-managed.
    status_obs = _request(client, "status")
    assert status_obs["mode"] == "obs"
    assert status_obs["provider"] == "huawei_obs"
    assert status_obs["provider_label"] == "华为云 OBS"
    assert status_obs["catalog"] == "sqlite"
    assert status_obs["managed_by"] == "user"

    # Switching STORAGE_PROVIDER=local disables Huawei OBS without touching business routes or deleting OBS_* keys.
    monkeypatch.setenv("STORAGE_PROVIDER", "local")
    status_local = _request(client, "status")
    assert status_local["mode"] == "local"
    assert status_local["provider"] == "local"
    assert status_local["reason"] == "disabled"
    assert status_local["managed_by"] == "user"
    uploaded = _request(client, "upload", _body(mode="local"))
    assert uploaded["item"]["mode"] == "local" and not remote.requests

    # Unknown provider fails safe to local with reason=unsupported.
    monkeypatch.setenv("STORAGE_PROVIDER", "future_s3")
    status_unknown = _request(client, "status")
    assert status_unknown["mode"] == "local"
    assert status_unknown["reason"] == "unsupported"

    # Web mode reports site-managed storage and enforces formal-account isolation.
    monkeypatch.setenv("STORAGE_PROVIDER", "huawei_obs")
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    remote.user = "u1"
    client.headers["X-Study-Scope"] = "scope-u1"
    status_web = _request(client, "status")
    assert status_web["mode"] == "obs"
    assert status_web["provider"] == "huawei_obs"
    assert status_web["managed_by"] == "site"


def test_register_rejects_whitespace_only_password(request, monkeypatch):
    import secrets
    from modules.accounts import spend

    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("PUBLIC_PATH", "")
    monkeypatch.setenv("PUBLIC_URL", "")
    monkeypatch.setenv("VISITOR_SECRET", secrets.token_hex(32))
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(spend, "_path", None)
    host = request.getfixturevalue("isolated_app")
    web = TestClient(host.app)
    resp = web.post("/api/auth/register", json={"name": "测试空格", "password": "      "})
    assert resp.status_code == 422
