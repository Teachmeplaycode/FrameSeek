"""Exercise the actual export router against a temporary persistent session."""
import importlib
import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from modules.frames import FrameJob
from modules.video_source import ResolvedVideo


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("GONGJING_DATA_DIR", str(tmp_path))
    import app
    module = importlib.reload(app)
    job = FrameJob("export-job", ResolvedVideo("bilibili", "BV1", "https://www.bilibili.com/video/BV1", "导出测试", 60, []), None, tmp_path / "jobs" / "export-job")
    module.jobs[job.id] = job
    module.store.create(job, "任务")
    module.store.add_message(job.id, "user", "需要导出的问题")
    module.store.add_message(job.id, "assistant", "需要导出的回答 [00:30]")
    module.store.add_message(job.id, "user", "不选的问题")
    with TestClient(module.app) as client:
        yield client, job, module.store.messages(job.id)


def test_export_router_download_contains_exact_selected_rows(api):
    client, job, messages = api
    ids = ",".join(str(m["id"]) for m in messages[:2])
    response = client.get(f"/api/sessions/{job.id}/export", params={"ids": ids})
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert "filename*=UTF-8''" in response.headers["content-disposition"]
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        note = archive.read("笔记.md").decode()
    assert note.count("需要导出的问题") == note.count("需要导出的回答") == 1
    assert "不选的问题" not in note


@pytest.mark.parametrize("ids", ["", ",", "oops", "1,bad", "-1", "0", "999999"])
def test_explicit_empty_invalid_or_foreign_selection_cannot_export_all(api, ids):
    client, job, _ = api
    assert client.get(f"/api/sessions/{job.id}/export", params={"ids": ids}).status_code == 400


def test_omitted_selection_exports_all_and_pdf_is_explicitly_print_html(api):
    client, job, _ = api
    response = client.get(f"/api/sessions/{job.id}/export", params={"format": "pdf"})
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.text.startswith("<!DOCTYPE html>")
    assert "不选的问题" in response.text
    assert 'href="https://www.bilibili.com/video/BV1?t=30"' in response.text
    assert client.get(f"/api/sessions/{job.id}/export", params={"format": "doc"}).status_code == 422
    assert client.get("/api/sessions/missing/export").status_code == 404


@pytest.mark.parametrize('restored', [False, True])
def test_print_export_uses_current_slot_and_disk_availability(api, restored):
    client, job, _ = api
    import app
    for i, status in enumerate(('ok', 'missing', 'ok', 'ok')):
        job.slots[i].status = status
        if i != 2:
            job.frame_path(i).write_bytes(b'present')
    app.store.add_message(job.id, 'user', '检查图片', data={'frames': [0, 1, 2, 3]})
    app.store.save_slots(job)
    if restored:
        del app.jobs[job.id]
    else:
        job.slots[3].status = 'pending'  # persisted status is stale; route uses live job
    response = client.get(f'/api/sessions/{job.id}/export', params={'format': 'pdf'})
    assert response.status_code == 200
    assert f'/api/link-jobs/{job.id}/frames/0.jpg' in response.text
    assert f'/api/link-jobs/{job.id}/frames/1.jpg' not in response.text
    assert f'/api/link-jobs/{job.id}/frames/2.jpg' not in response.text
    assert (f'/api/link-jobs/{job.id}/frames/3.jpg' in response.text) is restored


def test_explicitly_shared_child_keeps_root_and_saved_transcript_private(api, monkeypatch):
    import app

    client, root, _ = api
    child = FrameJob("sample-child", ResolvedVideo("bilibili", "BV2", "https://www.bilibili.com/video/BV2", "演示来源", 60, []),
                     None, app.DATA_DIR / "sample-child")
    child.transcript, child.screentext = app.Transcript(), app.ScreenText()
    app.store.create(child, "演示链接", "所有者的任务", parent_id=root.id)
    app.jobs[child.id] = child
    app.store.add_turn_message(root.id, "user", "所有者的问题", data={"turn_id": "private", "video_id": child.id})
    app.store.add_turn_message(root.id, "assistant", "所有者的视频回答", data={"turn_id": "private", "source": {"id": child.id}})
    monkeypatch.setenv("PUBLIC_DEMO", "1")
    monkeypatch.setenv("SAMPLE_SESSIONS", child.id)

    assert [item["id"] for item in client.get("/api/samples").json()["samples"]] == [child.id]
    assert client.get(f"/api/sessions/{root.id}").status_code == 404
    opened = client.get(f"/api/sessions/{child.id}").json()
    assert opened["session_id"] == child.id and opened["sample"] is True
    assert opened["sources"] == [] and opened["messages"] == []
    page = client.get(f"/api/sessions/{child.id}/export", params={"format": "pdf"})
    assert page.status_code == 200 and "演示来源" in page.text
    assert "所有者的" not in page.text
