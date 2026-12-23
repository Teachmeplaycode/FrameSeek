"""The isolated Huawei smoke must not use the operator's site or credentials."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

SMOKE = Path(__file__).resolve().parents[3] / "deploy/huawei/smoke.py"


def run_smoke(tmp_path, *args):
    env = {
        "PATH": os.environ["PATH"], "HOME": str(tmp_path), "TMPDIR": str(tmp_path),
        "FRAMESEEK_FRONT_DIST": str(tmp_path / "dist"),
        "GONGJING_DATA_DIR": str(tmp_path / "real-site"), "GONGJING_CONFIG_DIR": str(tmp_path / "real-config"),
        "DEEPSEEK_API_KEY": "parent-must-not-leak", "ASR_BACKEND": "paraformer",
        "HTTPS_PROXY": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1",
    }
    return subprocess.run([sys.executable, "-B", str(SMOKE), *args], env=env, capture_output=True, text=True, timeout=75)


@pytest.mark.parametrize("url", ["https://example.invalid", "http://127.0.0.1:17080"])
def test_public_rejects_explicit_base_before_opening_the_file(tmp_path, url):
    result = run_smoke(tmp_path, "--public", "missing.mp4", "--base", url)
    assert result.returncode == 2 and "--public does not accept --base" in result.stderr


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="needs FFmpeg and FFprobe")
def test_public_smoke_upload_and_isolation(tmp_path):
    pytest.importorskip("pymupdf")
    pytest.importorskip("PIL")
    video = tmp_path / "synthetic.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=320x180:r=30:d=3",
                    "-c:v", "mpeg4", str(video)], check=True)
    for page, root in (("", "root"), ("study", "app")):
        folder = tmp_path / "dist" / page
        (folder / "assets").mkdir(parents=True)
        (folder / "index.html").write_text(
            f'<div id="{root}"></div><script type="module" src="./assets/main.js"></script>')
        (folder / "assets/main.js").write_text("console.log('test')")
    result = run_smoke(tmp_path, "--public", str(video))
    assert result.returncode == 0, result.stdout + result.stderr
    for label in ("JPEG", "SSE", "PDF", "cross-account", "anonymous", "ASR=none", "OCR=disabled"):
        assert label in result.stdout
    for field in ("study_scope", "parent-must-not-leak", "password", "set-cookie"):
        assert field not in (result.stdout + result.stderr).lower()
    assert not (tmp_path / "real-site").exists()
    assert not list(tmp_path.glob("frameseek-public-*"))
    (tmp_path / "dist/study/assets/main.js").unlink()
    failed = run_smoke(tmp_path, "--public", str(video))
    assert failed.returncode != 0 and "study/assets/main.js" in failed.stderr
    assert not list(tmp_path.glob("frameseek-public-*"))
