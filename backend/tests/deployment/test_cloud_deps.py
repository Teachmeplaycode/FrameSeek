"""The cloud install must never pull the libGL opencv: declaration-level guarantees.

rapidocr-onnxruntime declares `opencv-python` (needs libGL on headless Linux, and collides with
the project's opencv-python-headless — both ship cv2). The fix is declarative: the uv exclusion in
pyproject.toml keeps it out of the resolution, and both install paths of deploy/huawei/prepare.sh take
what backend/uv.lock pins: `uv sync --frozen`, or without uv the lock exported to
deploy/huawei/requirements-cloud.txt installed with --no-deps. These tests pin all of that.
"""
import shutil
import subprocess
from pathlib import Path

import pytest

import tomllib

ROOT = Path(__file__).resolve().parents[2]
PYPROJECT = tomllib.loads((ROOT / "pyproject.toml").read_text())
PREPARE = (ROOT.parent / "deploy" / "huawei" / "prepare.sh").read_text()
REQUIREMENTS = ROOT.parent / "deploy" / "huawei" / "requirements-cloud.txt"
EXPORT = ["uv", "export", "--frozen", "--extra", "cloud", "--no-dev", "--no-hashes", "--no-emit-project"]


def test_the_only_cv2_is_the_headless_build():
    deps = PYPROJECT["project"]["dependencies"]
    names = {d.split(";")[0].strip().split("[")[0].split(">")[0].split("<")[0].split("=")[0].split("!")[0].strip().lower() for d in deps}
    assert "opencv-python-headless" in names, "the project must keep depending on the headless cv2"
    assert "opencv-python" not in names, "the libGL opencv must never be a direct dependency"


def test_the_cloud_extra_does_not_directly_ask_for_opencv_python():
    cloud = PYPROJECT["project"]["optional-dependencies"]["cloud"]
    names = {c.split(";")[0].strip().split("[")[0].split(">")[0].split("<")[0].split("=")[0].strip().lower() for c in cloud}
    assert "opencv-python" not in names
    assert any("rapidocr" in n for n in names), "the cloud extra should still bring rapidocr"


def test_the_uv_exclusion_keeps_rapidocrs_opencv_out_of_the_resolution():
    assert "opencv-python" in PYPROJECT["tool"]["uv"]["exclude-dependencies"]



def test_prepare_sh_installs_only_what_the_lock_pins():
    assert "uv sync --frozen" in PREPARE, "the uv path must not re-resolve or rewrite uv.lock"
    assert "--no-deps -r \"$PROJECT_ROOT/deploy/huawei/requirements-cloud.txt\"" in PREPARE, \
        "without uv, the exported lock goes in as it is: --no-deps, so rapidocr can't pull the libGL opencv-python"


def test_the_exported_requirements_pin_every_package_and_keep_the_headless_cv2_only():
    lines = [ln.split(";")[0].strip() for ln in REQUIREMENTS.read_text().splitlines() if ln and not ln.lstrip().startswith(("#", "-"))]
    assert lines and all("==" in ln for ln in lines), "every package pinned to the lock's version"
    names = {ln.split("==")[0].lower() for ln in lines}
    assert {"opencv-python-headless", "rapidocr-onnxruntime", "faster-whisper", "onnxruntime", "fastapi"} <= names
    assert "opencv-python" not in names


@pytest.mark.skipif(shutil.which("uv") is None, reason="needs uv to export the lock")
def test_the_exported_requirements_match_the_lock():
    """uv.lock changed but requirements-cloud.txt wasn't exported again: the cloud would install old versions."""
    out = subprocess.run(EXPORT, cwd=ROOT, check=True, capture_output=True, text=True).stdout
    body = lambda text: [ln for ln in text.splitlines() if not ln.startswith("#")]  # noqa: E731 — the header names the output path
    assert body(out) == body(REQUIREMENTS.read_text()), \
        "run: cd backend && uv export --frozen --extra cloud --no-dev --no-hashes --no-emit-project -o ../deploy/huawei/requirements-cloud.txt"
