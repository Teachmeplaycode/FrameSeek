"""The cloud install must never pull the libGL opencv: declaration-level guarantees.

rapidocr-onnxruntime declares `opencv-python` (needs libGL on headless Linux, and collides with
the project's opencv-python-headless — both ship cv2). The fix is declarative: the uv exclusion in
pyproject.toml keeps it out of the resolution, and both install paths of deploy/huawei/prepare.sh take
what backend/uv.lock pins: `uv sync --frozen`, or without uv the lock exported to
deploy/huawei/requirements-cloud.txt installed with --no-deps. These tests pin all of that.
"""
import os
import shutil
import subprocess
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PYPROJECT = tomllib.loads((ROOT / "pyproject.toml").read_text())
PREPARE = (ROOT.parent / "deploy" / "huawei" / "prepare.sh").read_text()
REQUIREMENTS = ROOT.parent / "deploy" / "huawei" / "requirements-cloud.txt"
EXPORT = ["uv", "export", "--frozen", "--extra", "cloud", "--extra", "study",
          "--no-dev", "--no-hashes", "--no-emit-project"]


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
    assert {"opencv-python-headless", "rapidocr-onnxruntime", "faster-whisper", "onnxruntime",
            "fastapi", "uvicorn", "pymupdf", "pillow"} <= names
    assert "opencv-python" not in names


@pytest.mark.skipif(shutil.which("uv") is None, reason="needs uv to export the lock")
def test_the_exported_requirements_match_the_lock():
    """uv.lock changed but requirements-cloud.txt wasn't exported again: the cloud would install old versions."""
    out = subprocess.run(EXPORT, cwd=ROOT, check=True, capture_output=True, text=True).stdout
    body = lambda text: [ln for ln in text.splitlines() if not ln.startswith("#")]  # noqa: E731 — the header names the output path
    assert body(out) == body(REQUIREMENTS.read_text()), \
        "run: cd backend && " + " ".join(EXPORT) + " -o ../deploy/huawei/requirements-cloud.txt"


@pytest.mark.skipif(os.name != "posix" or not shutil.which("bash"), reason="requires POSIX shell tools")
@pytest.mark.parametrize("use_uv", [True, False])
def test_prepare_checks_media_and_study_in_both_installers(tmp_path, use_uv):
    """Run the actual script with a closed PATH. Never install packages or touch a real environment."""
    script = tmp_path / "deploy/huawei/prepare.sh"
    script.parent.mkdir(parents=True)
    script.write_text(PREPARE)
    tools = tmp_path / "bin"
    tools.mkdir()
    dist = tmp_path / "front/dist"
    (dist / "study").mkdir(parents=True)
    venv = tmp_path / "backend/.venv/bin"
    venv.mkdir(parents=True)
    (tools / "dirname").symlink_to(shutil.which("dirname"))
    trace = tmp_path / "trace"

    def fake(path, check=""):
        path.write_text('#!/bin/sh\necho "${0##*/} $*" >> "$TRACE"\n' + check)
        path.chmod(0o755)

    for name in ("ffmpeg", "python3", "node"):
        fake(tools / name)
    fake(tools / "npm", '[ "$npm_config_include" = dev ]\n')
    if use_uv:
        fake(tools / "uv", 'echo "uv-project $UV_PROJECT_ENVIRONMENT" >> "$TRACE"\n')
    fake(venv / "pip")
    fake(venv / "python")

    def run():
        env = {"PATH": str(tools), "TRACE": str(trace), "UV_PROJECT_ENVIRONMENT": str(tmp_path / "platform-env")}
        return subprocess.run([shutil.which("bash"), str(script)], cwd=tmp_path, capture_output=True,
                              text=True, env=env)

    missing = run()
    assert missing.returncode and "ffprobe" in missing.stderr and not trace.exists()
    fake(tools / "ffprobe")
    (dist / "index.html").write_text("main")
    incomplete = run()
    assert incomplete.returncode and "dist/study/index.html" in incomplete.stderr
    trace.unlink()
    (dist / "study/index.html").write_text("study")
    result = run()
    assert result.returncode == 0, result.stderr
    commands = trace.read_text().splitlines()
    if use_uv:
        assert any(cmd.startswith("uv sync --frozen ") and "--extra cloud --extra study" in cmd for cmd in commands)
        assert f"uv-project {venv.parent}" in commands
        assert not any(cmd.startswith("pip ") for cmd in commands)
    else:
        assert any("--no-deps -r " in cmd and cmd.endswith("requirements-cloud.txt") for cmd in commands)
    check = next(cmd for cmd in commands if cmd.startswith("python -c "))
    assert all(lib in check for lib in ("uvicorn", "cv2", "rapidocr_onnxruntime", "faster_whisper",
                                        "fitz", "pymupdf", "PIL"))
    assert commands.index(check) < commands.index("npm ci --no-audit --no-fund") < commands.index("npm run build")
