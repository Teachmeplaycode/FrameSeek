"""Test the actual browser contract and signed account cookie through the FastAPI host."""
import asyncio
import base64
import secrets

from fastapi.testclient import TestClient
import httpx
import pytest

from modules.accounts import spend, visitors

PREFIX = "/api/library/"


@pytest.fixture
def site(request, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("PUBLIC_PATH", "")
    monkeypatch.setenv("PUBLIC_URL", "")
    monkeypatch.setenv("OWNER_ACCOUNTS", "")
    monkeypatch.setenv("VISITOR_SECRET", secrets.token_hex(32))
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(spend, "_path", None)
    host = request.getfixturevalue("isolated_app")
    yield host.app
    host.store.close()
    for users in host.member_service._users.values():
        users.db.close()


def _request(client, method, *args, status=200):
    reply = client.post(PREFIX + method, json={"args": args})
    assert reply.status_code == status, (method, reply.status_code)
    assert "no-store" in reply.headers["cache-control"]
    assert reply.headers["x-content-type-options"] == "nosniff"
    return reply.json()


def _register(client, name):
    credentials = {"name": name, "password": secrets.token_urlsafe(16)}
    assert client.post("/api/auth/register", json=credentials).status_code == 200
    health = client.get("/api/health").json()
    assert health["library_enabled"] is True
    client.headers["X-Study-Scope"] = health["study_scope"]
    return credentials


def test_members_only_and_stale_tab_after_changing_accounts(site, tmp_path, monkeypatch):
    client = TestClient(site)
    assert not client.get("/api/health").json()["library_enabled"]
    _request(client, "pickRoots", "匿名", status=401)
    assert client.post("/api/auth/guest").status_code == 200
    guest = client.get("/api/health").json()
    assert not guest["library_enabled"]
    client.headers["X-Study-Scope"] = guest["study_scope"]
    _request(client, "listRoots", status=401)
    assert not (tmp_path / "library").exists()

    _register(client, "甲同学")
    first_scope = client.headers["X-Study-Scope"]
    _request(client, "pickRoots", "甲的笔记")
    assert client.post("/api/auth/logout").status_code == 200
    _request(client, "listRoots", status=401)
    _register(client, "乙同学")
    assert _request(client, "listRoots") == []
    client.headers["X-Study-Scope"] = first_scope
    assert "ACCOUNT_CHANGED" in _request(client, "pickRoots", "旧窗口", status=409)["detail"]
    del client.headers["X-Study-Scope"]
    _request(client, "listRoots", status=409)
    client.headers["X-Study-Scope"] = client.get("/api/health").json()["study_scope"]
    assert _request(client, "listRoots") == []

    monkeypatch.setenv("PUBLIC_DEMO", "off")
    _request(client, "listRoots", status=404)


def test_two_accounts_cannot_read_change_or_search_each_others_library(site):
    alice = TestClient(site)
    bob = TestClient(site)
    credentials = _register(alice, "甲同学")
    _register(bob, "乙同学")
    a = _request(alice, "pickRoots", "课程")[0]["id"]
    bob_root = _request(bob, "pickRoots", "课程")[0]
    b = bob_root["id"]
    assert a != b
    path, image = "笔记.md", "参考.svg"
    attachment = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"/>').decode()
    _request(alice, "create", a, path, "file")
    original = _request(alice, "read", a, path)
    latest = _request(alice, "save", a, path, "甲的独立标记", original["revision"])
    doc_id = original["documentId"]
    _request(alice, "importFile", a, image, attachment)
    entry = _request(alice, "readAsset", a, image)
    assert entry["mime"] == "image/svg+xml" and entry["base64"] == attachment
    assert _request(alice, "search", "独立标记")[0]["documentId"] == doc_id
    assert _request(bob, "search", "独立标记") == []
    assert _request(bob, "listRoots") == [bob_root]
    guards = {row["path"]: row["guard"] for row in _request(alice, "list", a)}
    root_guard = _request(alice, "listRoots")[0]["guard"]

    for method, *args in (
        ("list", a), ("read", a, path), ("readById", a, doc_id), ("readById", a, doc_id, original["revision"]),
        ("readAsset", a, image), ("history", a, doc_id), ("history", b, doc_id), ("readById", b, doc_id),
        ("save", a, path, "替换", latest["revision"]), ("move", a, path, "乙.md", guards[path]),
        ("copy", a, path, "乙.md", guards[path]), ("importFile", a, "新.svg", attachment),
        ("create", a, "新增.md"), ("trash", a, image, guards[image]),
        ("search", "独立标记", a), ("forgetRoot", a, root_guard),
    ):
        denied = _request(bob, method, *args, status=404)
        assert "甲" not in denied["detail"]

    _request(bob, "create", b, path)
    other = _request(bob, "read", b, path)
    _request(bob, "readById", b, other["documentId"], latest["revision"], status=404)
    _request(bob, "save", b, path, "跨目录", latest["revision"], status=409)
    assert _request(bob, "read", b, path)["text"] == ""
    assert _request(alice, "readAsset", a, image) == entry
    assert _request(alice, "readById", a, doc_id, original["revision"]) == original
    assert _request(alice, "readById", a, doc_id) == latest
    assert len(_request(alice, "history", a, doc_id)) == 2
    phone = TestClient(site)
    assert phone.post("/api/auth/login", json=credentials).status_code == 200
    phone.headers["X-Study-Scope"] = phone.get("/api/health").json()["study_scope"]
    assert _request(phone, "read", a, path) == latest
    _request(phone, "save", a, path, "新版本", latest["revision"])
    assert _request(alice, "save", a, path, "过期", latest["revision"], status=409)["detail"].startswith("CONFLICT")
    assert _request(alice, "read", a, path)["text"] == "新版本"


def test_stale_tab_cannot_change_a_replacement_file_or_delete_its_root(site):
    a, b = TestClient(site), TestClient(site)
    credentials = _register(a, "两个窗口")
    assert b.post("/api/auth/login", json=credentials).status_code == 200
    b.headers["X-Study-Scope"] = b.get("/api/health").json()["study_scope"]
    root = _request(a, "pickRoots", "课程")[0]["id"]
    path = "笔记.md"
    _request(a, "create", root, path)
    old_file = _request(a, "list", root)[0]["guard"]
    old_root = _request(a, "listRoots")[0]["guard"]
    _request(b, "move", root, path, "原笔记.md", _request(b, "list", root)[0]["guard"])
    _request(a, "trash", root, path, old_file, status=409)
    _request(b, "create", root, path)
    replacement = _request(b, "read", root, path)
    assert replacement["documentId"] != _request(b, "read", root, "原笔记.md")["documentId"]
    for method, args, guard in (
        ("trash", [root, path], old_file),
        ("move", [root, path, "误移动.md"], old_file),
        ("copy", [root, path, "误复制.md"], old_file),
        ("forgetRoot", [root], old_root),
    ):
        for suffix in ([], [""], [guard]):
            reply = _request(a, method, *args, *suffix, status=409)
            assert reply["detail"] == "STALE_ENTRY 目录内容已变动，请刷新后重新操作"

    assert _request(a, "read", root, path) == replacement
    fresh = {row["path"]: row["guard"] for row in _request(a, "list", root)}
    assert set(fresh) == {path, "原笔记.md"}
    _request(a, "copy", root, path, "副本.md", fresh[path])
    _request(a, "trash", root, path, fresh[path])
    assert _request(a, "forgetRoot", root, _request(a, "listRoots")[0]["guard"]) == []


def test_only_the_public_contract_is_exposed(site, tmp_path):
    client = TestClient(site)
    _register(client, "文件审查")
    _request(client, "_root", "a", status=404)
    _request(client, "pickRoots", {"owner": "u1"}, status=422)
    _request(client, "pickRoots", "x", "u1", status=422)
    _request(client, "pickRoots", None, status=422)
    _request(client, "pickRoots", "../", status=422)
    _request(client, "search", " ", status=422)
    _request(client, "search", "a" * 257, status=422)
    _request(client, "search", "x" * 8192, status=413)
    route = PREFIX + "pickRoots"
    assert client.post(route, json={"args": ["目录"], "owner": "u1"}).status_code == 422
    assert client.post(route, json={"args": []}).status_code == 422
    assert client.post(route, content="{}").status_code == 415
    for body in (b"{", b'{"args":["\xed\xa0\x80"]}', rb'{"args":["\ud800"]}'):
        reply = client.post(route, headers={"Content-Type": "application/json"}, content=body)
        assert reply.status_code == 422
    assert _request(client, "listRoots") == []
    # The general automatic backup grabs top-level *.sqlite3 files. Hosted notes stay separate.
    assert (tmp_path / "library/library.sqlite3").exists()
    assert not (tmp_path / "library.sqlite3").exists()


def test_file_requests_limited_before_decoding_and_slots_released_on_failure(site, monkeypatch):
    from modules.library import router

    clients = [TestClient(site) for _ in range(3)]
    for i, client in enumerate(clients):
        _register(client, f"并发测试{i}")

    async def run():
        transport = httpx.ASGITransport(app=site)
        pauses = [asyncio.Event() for _ in range(4)]
        release = asyncio.Event()
        body = router._body

        async def wait_for_upload(request, method):
            if "x-test-pause" in request.headers:
                pauses[int(request.headers["x-test-pause"])].set()
                await release.wait()
            return await body(request, method)

        monkeypatch.setattr(router, "_body", wait_for_upload)

        async def post(account, method, pause=None):
            client = clients[account]
            headers = {"X-Study-Scope": client.headers["X-Study-Scope"]}
            if pause is not None:
                headers["X-Test-Pause"] = str(pause)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver",
                                         cookies=dict(client.cookies)) as session:
                reply = await session.post(PREFIX + method, headers=headers, json={"args": []})
                return reply.status_code

        waiting = []
        try:
            for i, account in enumerate([0, 0, 1, 1]):
                waiting.append(asyncio.create_task(post(account, "importFile", i)))
                await asyncio.wait_for(pauses[i].wait(), timeout=5)
                if i == 1:
                    assert await post(0, "save") == 429
            assert await post(2, "save") == 429
            assert await post(2, "listRoots") == 200
        finally:
            release.set()
            results = await asyncio.gather(*waiting)
        # Invalid upload arguments fail parsing after admission. A new request can be admitted again.
        assert results == [422] * 4
        assert await post(0, "save") == 422

    asyncio.run(run())
