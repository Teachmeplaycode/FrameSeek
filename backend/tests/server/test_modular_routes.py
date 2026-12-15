"""Modular router registration and compatibility export tests for split backend/app.py routers."""
from fastapi.testclient import TestClient

import app


def test_split_router_paths_registered():
    paths = set(app.app.openapi()["paths"].keys())
    for expected in (
        "/api/settings",
        "/api/settings/llm/models",
        "/api/settings/llm/test",
        "/api/accounts",
        "/api/accounts/{platform}",
        "/api/accounts/{platform}/login",
        "/api/accounts/login/{login_id}",
        "/api/link-jobs",
        "/api/link-jobs/{job_id}/retry",
        "/api/videos",
        "/api/images",
    ):
        assert expected in paths, f"missing route {expected}"


def test_app_compatibility_reexports_present():
    for name in (
        "ATTACH_ID",
        "ATTACH_MAX",
        "LinkRequest",
        "CookieBody",
        "retry_missing",
        "upload_video",
        "process_images",
        "_retry_media",
        "model_settings_access",
        "local_only",
        "platform_or_404",
        "login_owner",
    ):
        assert hasattr(app, name), f"app missing compatibility export {name}"


def test_late_bound_app_guards_apply_to_extracted_routers(monkeypatch):
    client = TestClient(app.app, base_url="http://127.0.0.1", client=("127.0.0.1", 45123))

    cross_site = client.get("/api/accounts", headers={"Origin": "https://evil.example"})
    assert cross_site.status_code == 403

    async def fake_all_status():
        return [{"platform": "stub", "logged_in": True}]

    monkeypatch.setattr(app.accounts, "all_status", fake_all_status)
    resp = client.get("/api/accounts", headers={"Origin": "http://localhost:5173"})
    assert resp.status_code == 200
    assert resp.json() == {"accounts": [{"platform": "stub", "logged_in": True}]}
