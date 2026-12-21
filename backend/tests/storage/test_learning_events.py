"""Tests for S2-1 per-owner idempotent learning event sync endpoints."""
from __future__ import annotations

import secrets
import time

from fastapi.testclient import TestClient
import pytest

from modules.accounts import spend, visitors

ENDPOINT = "/api/study/learning-events"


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


def sign_in(client: TestClient, credentials=None, name="学习同步甲"):
    action = "login" if credentials else "register"
    credentials = credentials or {"name": name, "password": secrets.token_urlsafe(16)}
    assert client.post(f"/api/auth/{action}", json=credentials).status_code == 200
    health = client.get("/api/health").json()
    client.headers["X-Study-Scope"] = health["study_scope"]
    return credentials


def test_learning_events_idempotent_two_device_sync_and_owner_isolation(site):
    dev_a, dev_b, other_user = TestClient(site), TestClient(site), TestClient(site)
    creds = sign_in(dev_a, name="账号一")
    sign_in(dev_b, credentials=creds)
    sign_in(other_user, name="账号二")

    now_ms = int(time.time() * 1000)
    ev1 = {
        "eventId": "ev_device_a_001",
        "studySetId": "set_math_1",
        "questionId": "q_1",
        "contentVersion": 1,
        "kind": "attempt",
        "at": now_ms - 5000,
        "payload": {"status": "wrong", "score": 0},
    }
    ev2 = {
        "eventId": "ev_device_a_002",
        "studySetId": "set_math_1",
        "questionId": "q_1",
        "contentVersion": 1,
        "kind": "mistake_meta",
        "at": now_ms - 4000,
        "payload": {"note": "把条件看反了", "reason": "reading"},
    }
    ev3 = {
        "eventId": "ev_device_b_001",
        "studySetId": "set_math_1",
        "questionId": "q_1",
        "contentVersion": 1,
        "kind": "attempt",
        "at": now_ms - 3000,
        "payload": {"status": "correct", "score": 1},
    }

    # Device A pushes two events; pushing again is completely idempotent
    res1 = dev_a.post(ENDPOINT, json={"events": [ev1, ev2]})
    assert res1.status_code == 200
    assert "no-store" in res1.headers["cache-control"]
    assert res1.json()["accepted"] == 2
    assert res1.json()["duplicates"] == 0

    res_dup = dev_a.post(ENDPOINT, json={"events": [ev1, ev2]})
    assert res_dup.status_code == 200
    assert res_dup.json()["accepted"] == 0
    assert res_dup.json()["duplicates"] == 2

    # Device B pulls incremental cursor page by page
    page1 = dev_b.get(f"{ENDPOINT}?since=0&limit=1")
    assert page1.status_code == 200
    body1 = page1.json()
    assert len(body1["items"]) == 1
    assert body1["items"][0]["eventId"] == "ev_device_a_001"
    assert body1["hasMore"] is True

    page2 = dev_b.get(f"{ENDPOINT}?since={body1['nextCursor']}&limit=10")
    assert page2.status_code == 200
    body2 = page2.json()
    assert [row["eventId"] for row in body2["items"]] == ["ev_device_a_002"]
    assert body2["hasMore"] is False

    # Device B pushes its own offline event; Device A receives only the delta
    res_b = dev_b.post(ENDPOINT, json={"events": [ev3]})
    assert res_b.status_code == 200
    assert res_b.json()["accepted"] == 1

    delta_a = dev_a.get(f"{ENDPOINT}?since={body2['nextCursor']}&study_set_id=set_math_1").json()
    assert [row["eventId"] for row in delta_a["items"]] == ["ev_device_b_001"]

    # Another user cannot see any of account 1's events
    other_list = other_user.get(f"{ENDPOINT}?since=0").json()
    assert other_list["items"] == []


def test_learning_events_rejects_anonymous_and_invalid_payloads(site):
    anon = TestClient(site)
    assert anon.get(ENDPOINT).status_code == 401
    assert anon.post(ENDPOINT, json={"events": []}).status_code == 401

    user = TestClient(site)
    sign_in(user, name="校验用户")
    now_ms = int(time.time() * 1000)

    # Reject unknown event kind
    bad_kind = user.post(ENDPOINT, json={"events": [{
        "eventId": "ev_bad_kind_1", "studySetId": "set_1", "questionId": "q_1",
        "contentVersion": 1, "kind": "unknown_kind", "at": now_ms, "payload": {},
    }]})
    assert bad_kind.status_code == 422

    # Reject invalid score or extra secret-like field
    bad_payload = user.post(ENDPOINT, json={"events": [{
        "eventId": "ev_bad_payload_1", "studySetId": "set_1", "questionId": "q_1",
        "contentVersion": 1, "kind": "attempt", "at": now_ms,
        "payload": {"status": "correct", "score": 1, "cookie": "secret"},
    }]})
    assert bad_payload.status_code == 422

    # Reject invalid bank id
    bad_bank = user.post(ENDPOINT, json={"events": [{
        "eventId": "ev_bad_bank_1", "studySetId": "../etc/passwd", "questionId": "q_1",
        "contentVersion": 1, "kind": "attempt", "at": now_ms,
        "payload": {"status": "correct", "score": 1},
    }]})
    assert bad_bank.status_code == 422


def test_learning_events_extended_payloads_attempt_id_user_answer_regrades_and_removal(site):
    user = TestClient(site)
    sign_in(user, name="扩展载荷用户")
    now_ms = int(time.time() * 1000)

    events = [
        {
            "eventId": "ev_ext_attempt_1",
            "studySetId": "set_ext_1",
            "questionId": "q_1",
            "contentVersion": 1,
            "kind": "attempt",
            "at": now_ms - 3000,
            "payload": {"attemptId": "att_1", "status": "wrong", "score": 0, "userAnswer": ["x=1", "y=2"]},
        },
        {
            "eventId": "ev_ext_self_1",
            "studySetId": "set_ext_1",
            "questionId": "q_1",
            "contentVersion": 1,
            "kind": "self_assess",
            "at": now_ms - 2000,
            "payload": {"attemptId": "att_1", "status": "partial", "score": 0.5},
        },
        {
            "eventId": "ev_ext_corr_1",
            "studySetId": "set_ext_1",
            "questionId": "q_1",
            "contentVersion": 2,
            "kind": "correction",
            "at": now_ms - 1000,
            "payload": {
                "answer": "x=1; y=2",
                "explanation": "已核对",
                "answerCorrected": True,
                "regradedAttempts": [
                    {"attemptId": "att_1", "status": "correct", "score": 1.0, "scoreProtected": True},
                ],
            },
        },
        {
            "eventId": "ev_ext_rm_1",
            "studySetId": "set_ext_1",
            "questionId": "q_1",
            "contentVersion": 2,
            "kind": "mistake_meta",
            "at": now_ms - 500,
            "payload": {"removed": True},
        },
    ]
    res = user.post(ENDPOINT, json={"events": events})
    assert res.status_code == 200
    assert res.json()["accepted"] == 4

    pulled = user.get(f"{ENDPOINT}?since=0&study_set_id=set_ext_1").json()["items"]
    assert [row["eventId"] for row in pulled] == [e["eventId"] for e in events]
    assert pulled[0]["payload"]["userAnswer"] == ["x=1", "y=2"]
    assert pulled[1]["payload"]["attemptId"] == "att_1"
    assert pulled[2]["payload"]["regradedAttempts"][0]["scoreProtected"] is True
    assert pulled[3]["payload"]["removed"] is True
