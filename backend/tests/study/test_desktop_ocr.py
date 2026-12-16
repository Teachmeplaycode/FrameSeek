"""Isolated desktop startup, Windows storage policy and real text-layer PDF imports."""
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
from unittest.mock import Mock, patch

import pytest


def test_windows_ocr_checks_the_resolved_desktop_temp_tree_on_every_drive(monkeypatch):
    from modules.study.recall import ocr_core

    def check(path):
        # Only replace the OS resolution step on non-Windows hosts.
        return ocr_core.ensure_not_c_drive(Mock(resolve=Mock(return_value=path)))

    c = PureWindowsPath("C:/Users/Example/AppData/Roaming/帧寻 FrameSeek/data")
    d = PureWindowsPath("D:/custom/复习")
    for root in (c, d):
        temp = root / "recall/.runtime/ocr-tmp"
        monkeypatch.setattr(ocr_core, "DESKTOP_DATA_ROOT", root)
        assert check(temp) == temp
        assert check(temp / "abc") == temp / "abc"
        for outside in (root, temp.parent, temp.with_name("ocr-tmp-other"), root / "other/ocr-tmp",
                        PureWindowsPath("C:/Windows/Temp"), PureWindowsPath("D:/Temp")):
            with pytest.raises(RuntimeError):
                check(outside)

    monkeypatch.setattr(ocr_core, "DESKTOP_DATA_ROOT", None)
    with pytest.raises(RuntimeError):
        check(c / "recall/.runtime/ocr-tmp")
    assert check(d / "custom-temp") == d / "custom-temp"


def test_no_desktop_writes_through_redirected_runtime(tmp_path, monkeypatch):
    from modules.study.recall import ocr_core

    data = tmp_path.resolve() / "data"
    data.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    monkeypatch.setattr(ocr_core, "DESKTOP_DATA_ROOT", data)
    link = data / "recall"
    if os.name == "nt":
        # Junctions work without developer mode or symlink privileges.
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(link), str(outside)], check=True)
    else:
        link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(RuntimeError):
        ocr_core.ensure_not_c_drive(data / "recall/.runtime/ocr-tmp/job")
    with pytest.raises(RuntimeError):
        ocr_core.validate_desktop_storage(data)
    assert not list(outside.iterdir())


def test_desktop_pdf_in_fresh_app_process(tmp_path):
    pytest.importorskip("fitz")
    pytest.importorskip("PIL")
    # Use a new interpreter because app imports Recall types before mounting its ASGI service.
    backend = Path(__file__).resolve().parents[2]
    child = subprocess.run(
        [sys.executable, str(Path(__file__).resolve())], cwd=backend,
        env=dict(os.environ, PYTHONPATH=str(backend), PYTHONUTF8="1", PUBLIC_DEMO="0", FRAMESEEK_DESKTOP="1",
                 GONGJING_CONFIG_DIR=str(tmp_path / "config"), GONGJING_DATA_DIR=str(tmp_path / "帧寻 Data"),
                 REVIEW_RUNTIME_ROOT=str(tmp_path / "other"), PADDLE_HOME=str(tmp_path / "other/models")),
        capture_output=True, text=True, encoding="utf-8", timeout=45,
    )
    assert child.returncode == 0, child.stderr
    assert "PDF OK" in child.stdout
    assert not (tmp_path / "other").exists()


def _import_pdf():
    import fitz
    import sqlite3
    from fastapi.testclient import TestClient
    import app

    root = Path(os.environ["GONGJING_DATA_DIR"]).resolve() / "recall"
    temp = root / ".runtime/ocr-tmp"
    marker = temp / "another-job/keep.txt"
    marker.parent.mkdir(parents=True)
    marker.write_text("preserve", encoding="utf-8")
    database = root / ".runtime/ai.sqlite"
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE existing_record (value TEXT)")
        db.execute("INSERT INTO existing_record VALUES ('preserve')")
    base = "/api/study/recall/api"
    client = TestClient(app.app, base_url="http://127.0.0.1", client=("127.0.0.1", 3020))
    health = client.get(base + "/health")
    assert health.status_code == 200 and health.json()["ok"]
    assert Path(health.json()["runtimeRoot"]) == temp
    assert Path(os.environ["PADDLE_HOME"]) == root / ".models/paddleocr"
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT value FROM existing_record").fetchone() == ("preserve",)
        assert db.execute("SELECT COUNT(*) FROM ai_imports").fetchone() == (0,)

    with fitz.open() as pdf:
        for index in range(2):
            page = pdf.new_page(width=360, height=180)
            page.insert_textbox((12, 12, 340, 165), f"Section {index}. " + "Synthetic PDF text layer. " * 5)
        contents = pdf.tobytes()

    from modules.study.recall import jobs
    from modules.study.recall.main import ocr_jobs

    def upload(content):
        return client.post(base + "/ocr/import", files={"file": ("临时 试卷.pdf", content, "application/pdf")})

    cleanup = jobs._cleanup
    before_cleanup = []

    def observe_cleanup(directory):
        before_cleanup.append([item["status"] for item in ocr_jobs.jobs.values()])
        cleanup(directory)

    with patch.object(jobs, "_cleanup", observe_cleanup):
        response = upload(contents)
        assert response.status_code == 200
        job = response.json()["ocr"]["jobId"]
        ocr_jobs.executor.shutdown(wait=True)
    assert before_cleanup == [["processing"]]
    assert Path(ocr_jobs.jobs[job]["sourcePath"]).parent.parent == temp
    result = client.get(base + "/ocr/jobs/" + job).json()
    assert result["ocr"]["status"] == "complete" and result["ocr"]["processedPages"] == 2
    assert all(page["engine"] == "pdf_text" for page in result["ocr"]["pages"])
    assert "Section 0" in result["text"] and "Section 1" in result["text"]
    assert list(temp.iterdir()) == [marker.parent], "completed PDF left temporary files"
    assert upload(b"broken").status_code == 422
    assert list(temp.iterdir()) == [marker.parent], "malformed PDF left temporary files"
    assert upload(b"").status_code == 422
    assert list(temp.iterdir()) == [marker.parent], "empty PDF left temporary files"
    # A closed executor refuses the hand-off. The caller must clean that request, too.
    with pytest.raises(RuntimeError, match="shutdown"):
        upload(contents)
    assert list(ocr_jobs.jobs) == [job]
    assert list(temp.iterdir()) == [marker.parent]
    assert marker.read_text(encoding="utf-8") == "preserve"
    print("PDF OK")


if __name__ == "__main__":
    _import_pdf()
