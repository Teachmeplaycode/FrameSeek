"""Account bank contract against real session cookies and isolated, persistent storage."""
import hashlib
import json
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
import pytest

from modules.accounts import spend, visitors
from modules.storage import banks

ROOT = "/api/study/banks"
BANK = ROOT + "/set_math"
NEW = {"If-None-Match": "*", "Content-Type": "application/json"}


@pytest.fixture
def site(request, monkeypatch):
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    for key in ("PUBLIC_PATH", "PUBLIC_URL", "OWNER_ACCOUNTS"):
        monkeypatch.setenv(key, "")
    monkeypatch.setenv("VISITOR_SECRET", secrets.token_hex(32))
    monkeypatch.setattr(visitors, "_keys", {})
    monkeypatch.setattr(spend, "_path", None)
    host = request.getfixturevalue("isolated_app")
    yield host.app
    host.store.close()
    for users in host.member_service._users.values():
        users.db.close()


def sign_in(client, credentials=None, name="同步甲"):
    action = "login" if credentials else "register"
    credentials = credentials or {"name": name, "password": secrets.token_urlsafe(16)}
    assert client.post(f"/api/auth/{action}", json=credentials).status_code == 200
    health = client.get("/api/health").json()
    assert health["study_bank_sync"] is True
    client.headers["X-Study-Scope"] = health["study_scope"]
    return credentials


def archive(title="数学"):
    return {"format": "frameseek-study-bank", "version": 1, "exportedAt": 123,
            "studySet": {"title": title, "sourceFile": "课后习题.docx",
                         "questions": [{"id": "q1", "type": "choice", "stem": "例题", "answer": "A",
                                        "explanation": "解析", "figureAssetIds": ["fig"]}],
                         "knowledge": [{"id": "kp1", "title": "微分"}]},
            "assets": [{"id": "fig", "mimeType": "image/png", "dataUrl": "data:image/png;base64,iVBORw0KGgo="}]}


def match(item):
    return {"If-Match": '"' + item["revision"] + '"', "Content-Type": "application/json"}


def check(response, status=200):
    assert response.status_code == status
    assert "no-store" in response.headers["cache-control"]
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    return response.json()


def test_two_devices_idempotency_conflicts_and_removal(site):
    a, b = TestClient(site), TestClient(site)
    sign_in(b, sign_in(a))
    assert check(b.get(ROOT)) == {"items": []}
    data = json.dumps(archive(), ensure_ascii=False).encode()
    item = check(a.put(BANK, content=data, headers=NEW))
    assert item["revision"] == hashlib.sha256(data).hexdigest()
    assert item["questionCount"] == item["knowledgeCount"] == item["imageCount"] == 1
    assert item["types"] == ["choice"] and item["size"] == len(data)
    assert "questions" not in item and "assets" not in item and "owner" not in item
    assert check(a.put(BANK, content=data, headers=NEW)) == item
    assert check(b.get(ROOT)) == {"items": [item]}
    assert check(b.post("/api/storage/list", json={}))["items"] == []
    reply = b.get(BANK, headers=match(item))
    assert reply.content == data and reply.headers["etag"] == match(item)["If-Match"]
    assert check(reply) == archive()
    new = check(b.put(BANK, json=archive("新版"), headers=match(item)))
    assert new["id"] == item["id"] and new["revision"] != item["revision"]
    assert check(b.put(BANK, json=archive("新版"), headers=match(item))) == new
    check(a.get(BANK, headers=match(item)), 409)
    check(a.put(BANK, json=archive(), headers=NEW), 409)
    check(a.put(BANK, json=archive(), headers=match(item)), 409)
    check(a.delete(BANK, headers=match(item)), 409)
    assert check(a.get(ROOT)) == {"items": [new]}
    assert check(a.delete(BANK, headers=match(new))) == {"removed": True}
    check(b.put(BANK, json=archive("再改"), headers=match(new)), 409)
    check(b.get(BANK, headers=match(new)), 404)
    assert check(b.get(ROOT))["items"] == []


def test_account_and_visitor_isolation(site, monkeypatch, tmp_path):
    a, b = TestClient(site), TestClient(site)
    assert not a.get("/api/health").json()["study_bank_sync"]
    check(a.get(ROOT), 401)
    assert a.post("/api/auth/guest").is_success
    a.headers["X-Study-Scope"] = a.get("/api/health").json()["study_scope"]
    check(a.put(BANK, json=archive(), headers=NEW), 401)
    assert not (tmp_path / "sync").exists()
    sign_in(a)
    item = check(a.put(BANK, json=archive(), headers=NEW))
    sign_in(b, name="同步乙")
    assert check(b.get(ROOT)) == {"items": []}
    check(b.get(BANK, headers=match(item)), 404)
    check(b.delete(BANK, headers=match(item)), 404)
    check(b.put(BANK, json=archive("乙的"), headers=match(item)), 409)
    own = check(b.put(BANK, json=archive("乙的"), headers=NEW))
    assert own["revision"] != item["revision"]
    assert check(a.get(ROOT)) == {"items": [item]}
    b.headers["X-Study-Scope"] = a.headers["X-Study-Scope"]
    assert "ACCOUNT_CHANGED" in check(b.get(ROOT), 409)["detail"]
    check(b.put(BANK, json=archive(), headers=match(own)), 409)
    del b.headers["X-Study-Scope"]
    check(b.get(ROOT), 409)
    assert a.post("/api/auth/logout").is_success
    check(a.get(ROOT), 401)
    monkeypatch.setenv("PUBLIC_DEMO", "off")
    check(a.get(ROOT), 404)
    check(a.put(BANK, json=archive(), headers=NEW), 404)


def test_rejects_incomplete_or_private_data_and_unconditional_writes(site, monkeypatch):
    a = TestClient(site)
    sign_in(a)
    check(a.put(BANK, json=archive()), 428)
    check(a.get(BANK), 428)
    check(a.delete(BANK), 428)
    check(a.get(ROOT + "?owner=other"), 422)
    check(a.put(ROOT + "/invalid", json=archive(), headers=NEW), 422)
    check(a.put(BANK, content=b"{}", headers={"If-None-Match": "*"}), 415)
    for body in (b"{", b"{}", b"null", b"[]"):
        check(a.put(BANK, content=body, headers=NEW), 422)
    for field in ("bankSync", "attempts", "draft", "ocr", "sourceAssetId", "settings", "mistakes"):
        bad = archive()
        bad["studySet"][field] = "private"
        check(a.put(BANK, json=bad, headers=NEW), 422)
    for field in ("noteSource", "sourceVideoId", "userAnswer", "answerWorkspace"):
        bad = archive()
        bad["studySet"]["questions"][0][field] = "private"
        check(a.put(BANK, json=bad, headers=NEW), 422)
    bad = archive()
    bad["assets"] = []
    check(a.put(BANK, json=bad, headers=NEW), 422)
    bad = archive()
    bad["studySet"]["questions"] *= 2
    check(a.put(BANK, json=bad, headers=NEW), 422)
    bad = archive()
    bad["assets"][0]["dataUrl"] = "data:image/png;base64,!broken"
    check(a.put(BANK, json=bad, headers=NEW), 422)
    bad = archive()
    del bad["studySet"]["questions"][0]["figureAssetIds"]
    check(a.put(BANK, json=bad, headers=NEW), 422)
    bad = archive()
    bad["studySet"]["practiceCount"] = 2
    check(a.put(BANK, json=bad, headers=NEW), 422)
    for invalid_version in (0, -1, True, "2"):
        bad = archive()
        bad["studySet"]["bankVersion"] = invalid_version
        check(a.put(BANK, json=bad, headers=NEW), 422)
    monkeypatch.setattr(banks, "_MAX_BANK", 100)
    check(a.put(BANK, json=archive(), headers=NEW), 413)
    assert check(a.get(ROOT))["items"] == []


def test_accepts_valid_bank_version_in_account_bank_upload(site):
    a = TestClient(site)
    sign_in(a)
    payload = archive("版本化题库")
    payload["studySet"]["bankVersion"] = 2
    payload["studySet"]["group"] = "高等数学"
    saved = check(a.put(BANK, json=payload, headers=NEW))
    assert saved["title"] == "版本化题库"
    assert saved["group"] == "高等数学"

    bad_group = archive("分组超长题库")
    bad_group["studySet"]["group"] = "数" * 41
    check(a.put(ROOT + "/set_bad_group", json=bad_group, headers=NEW), 422)


def test_one_concurrent_writer_wins_and_quota_counts_replacements_once(site, monkeypatch, tmp_path):
    a, b = TestClient(site), TestClient(site)
    sign_in(b, sign_in(a))
    monkeypatch.setattr(banks, "MAX_ITEMS", 1)
    item = check(a.put(BANK, json=archive(), headers=NEW))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(client.put, BANK, json=archive(title), headers=match(item))
                   for client, title in ((a, "第一版"), (b, "第二版"))]
    assert sorted(f.result().status_code for f in results) == [200, 409]
    latest, = check(b.get(ROOT))["items"]
    check(a.put(ROOT + "/set_b", json=archive(), headers=NEW), 413)
    monkeypatch.setattr(banks, "MAX_ACCOUNT_BYTES", latest["size"])
    check(a.put(BANK, json=archive("超长" * 50), headers=match(latest)), 413)
    assert check(b.get(ROOT)) == {"items": [latest]}
    with sqlite3.connect(tmp_path / "sync/banks.sqlite3") as db:
        db.execute("UPDATE banks SET data=?", (b"corrupted",))
    check(b.get(BANK, headers=match(latest)), 502)
