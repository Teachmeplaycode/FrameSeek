"""Validate the built Huawei public release without using a deployed site or its accounts."""
from pathlib import Path
import re
import secrets
import tempfile
from urllib.parse import urljoin

import httpx
import pymupdf

from notes_smoke import auth, server

STUDY = "/api/study/recall/api"


def check_pages(client):
    for path, element in (("/", "root"), ("/study/", "app")):
        html = client.get(path).raise_for_status().text
        assert f'id="{element}"' in html, f"missing {path} build"
        # Only request the bundled JS under this page, never external URLs in the HTML.
        entry = re.search(r'<script\b[^>]*\bsrc="((?:\./|/|/study/)?assets/[\w.-]+\.js)"', html)
        assert entry, f"missing {path} entry script"
        asset = urljoin(path, entry[1])
        assert asset.startswith(path + "assets/"), f"wrong asset base for {path}"
        response = client.get(asset).raise_for_status()
        assert response.content and "javascript" in response.headers["content-type"], f"missing {asset}"
    assert client.get("/api/unknown-smoke-route").status_code == 404
    assert client.get(STUDY + "/health").raise_for_status().json() == {"ok": True, "public": True}
    print("PASS main and study pages, JS assets and public study API", flush=True)


def check_document(client, other):
    # Text and rendering of a generated PDF. No OCR quality or model claims.
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((72, 120), "FrameSeek PDF test 123")
        files = {"file": ("sample.pdf", doc.tobytes(), "application/pdf")}
    endpoint = STUDY + "/ocr/import"
    wrong_scope = {"X-Study-Scope": other.headers["X-Study-Scope"]}
    assert client.post(endpoint, files=files, headers=wrong_scope).status_code == 409
    result = client.post(endpoint, files=files).raise_for_status().json()
    assert "FrameSeek PDF test 123" in result["text"]
    [page] = result["ocr"]["pages"]
    [asset] = result["ocr"]["assets"]
    assert page["assetId"] == asset["id"] and asset["dataUrl"].startswith("data:image/webp;base64,")
    print("PASS PDF native text, rendered page and study scope isolation", flush=True)


def verify(video, check_video):
    with (tempfile.TemporaryDirectory(prefix="frameseek-public-") as temp,
          server(Path(temp)) as url,
          httpx.Client(base_url=url, trust_env=False, timeout=30) as a,
          httpx.Client(base_url=url, trust_env=False, timeout=30) as b):
        check_pages(a)
        assert a.post("/api/videos", files={"file": ("sample.mp4", b"test")}).status_code == 401
        assert a.post(STUDY + "/ocr/import").status_code == 401
        print("PASS anonymous video and document uploads denied", flush=True)
        for client, name in ((a, "合成甲"), (b, "合成乙")):
            auth(client, "register", {"name": name, "password": secrets.token_urlsafe(16)})
            assert not client.get(STUDY + "/assist/status").raise_for_status().json()["available"]
        check_document(a, b)
        state, frame_path = check_video(a, video)
        assert state["transcript"]["status"] in {"unavailable", "none"}, "unexpected ASR in isolated service"
        job_id = state["job_id"]
        assert a.get(f"/api/sessions/{job_id}").raise_for_status().json()["job_id"] == job_id
        for path in (f"/api/sessions/{job_id}", f"/api/link-jobs/{job_id}", frame_path):
            assert b.get(path).status_code == 404, "cross-account read allowed"
        assert b.get("/api/sessions").raise_for_status().json()["sessions"] == []
        print("PASS cross-account session, job and JPEG access denied", flush=True)
    print("PASS temporary public instance and data removed. No external models tested.")
