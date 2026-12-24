"""Local-only Qwen repair must describe and change the same runtime that does ASR."""
from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from modules.config import local_config
from modules.runtime import environment, optional_python
from modules.transcript import asr, qwen_local


def machine(monkeypatch, *, runtime="auto", system="darwin", arch="arm64",
            missing=(), model=True, aligner=True, config=None):
    config = {"QWEN_LOCAL_RUNTIME": runtime, **(config or {})}
    monkeypatch.setattr(environment, "settings", lambda: config)
    monkeypatch.setattr(sys, "prefix", str(Path(sys.base_prefix) / "test-venv"))
    monkeypatch.setattr(sys, "platform", system)
    monkeypatch.setattr(qwen_local.platform, "machine", lambda: arch)
    monkeypatch.setattr(qwen_local, "find_spec", lambda name: None if name in missing else object())
    monkeypatch.setattr(qwen_local, "_model_path", lambda name:
                        Path("/private/models") if (aligner if "Aligner" in name else model) else None)
    monkeypatch.setattr(environment.shutil, "which", lambda exe: "/bin/uv" if exe == "uv" else None)
    monkeypatch.setattr(environment, "_has_module", lambda name: name in {"mlx_whisper", "faster_whisper"})
    return config


@pytest.mark.parametrize(("model", "aligner", "status"), [
    (True, True, "ready"), (False, True, "model"), (True, False, "aligner"), (False, False, "models"),
])
def test_local_file_status_matches_transcription_and_no_path_is_exposed(monkeypatch, model, aligner, status):
    config = machine(monkeypatch, model=model, aligner=aligner)
    item = environment._qwen_item()
    assert item["status"] == status
    assert item["installed"] == qwen_local.available(config) == (model and aligner)
    assert item["modelReady"] == model and item["alignerReady"] == aligner
    assert "/private" not in json.dumps(item)
    assert not item["installable"]  # missing weights are not repaired by reinstalling Python packages
    assert (qwen_local.MLX_MODEL in item["modelDownloads"]) == (not model)
    assert (qwen_local.MLX_ALIGNER in item["modelDownloads"]) == (not aligner)


def test_cached_weights_but_no_mlx_audio_uses_active_python_and_preserves_other_extras(monkeypatch):
    config = machine(monkeypatch, missing={"mlx_audio"})
    item = environment._qwen_item()
    assert item["status"] == "dependencies" and item["installable"]
    assert item["missingDependencies"] == ["mlx_audio"]
    assert item["modelReady"] and item["alignerReady"]
    assert not qwen_local.available(config) and asr.backend_name(config) == "mlx"
    assert "Whisper" in item["purpose"]
    cmd, _, _ = environment._spec_for_target("qwen_asr")
    assert {"qwen-local-mlx", "--frozen", "--inexact"} <= set(cmd)
    assert cmd[cmd.index("--python") + 1] == sys.executable
    monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", "/other/venv")
    monkeypatch.setenv("VIRTUAL_ENV", "/other/venv")
    env = optional_python.install_env()
    assert env["UV_PROJECT_ENVIRONMENT"] == sys.prefix
    assert "VIRTUAL_ENV" not in env
    for target in ("study", "asr_local"):
        assert "--inexact" in environment._spec_for_target(target)[0]


def test_configured_runtime_wins_over_platform_and_invalid_paths_are_not_reflected(monkeypatch):
    machine(monkeypatch, runtime="torch", missing={"torch", "qwen_asr"}, model=False,
            config={"QWEN_LOCAL_MODEL": "/private/not-a-remote-model"})
    item = environment._qwen_item()
    assert item["runtime"] == "torch" and set(item["missingDependencies"]) == {"qwen_asr", "torch"}
    assert "qwen-local-torch" in environment._spec_for_target("qwen_asr")[0]
    assert "识别模型路径" in item["manualHint"]
    assert item["modelDownloads"] == [] and "/private" not in json.dumps(item)


def test_models_need_current_confirmation_and_download_only_missing_defaults(monkeypatch):
    import huggingface_hub

    machine(monkeypatch, runtime="torch", model=False, aligner=False,
            config={"QWEN_LOCAL_MODEL": "/private/model-directory"})
    calls = []

    def download(**kwargs):
        calls.append(kwargs)
        monkeypatch.setattr(qwen_local, "_model_path", lambda name: Path("/local") if name == qwen_local.TORCH_ALIGNER else None)

    monkeypatch.setattr(huggingface_hub, "snapshot_download", download)
    installer = environment.EnvironmentInstaller()
    state = environment._qwen_item()
    assert state["modelDownloads"] == [qwen_local.TORCH_ALIGNER]
    for stale in (None, [], ["someone/untrusted"], [qwen_local.MLX_ALIGNER], list(qwen_local.MODELS["torch"])):
        with pytest.raises(HTTPException, match="重新检测"):
            installer.start_install("qwen_models", models=stale)
    assert not calls
    installer.start_install("qwen_models", models=state["modelDownloads"])
    for _ in range(100):
        if installer.job_snapshot()["status"] != "running":
            break
        time.sleep(.01)
    assert installer.job_snapshot()["status"] == "complete"
    assert calls == [{"repo_id": qwen_local.TORCH_ALIGNER, "token": False,
                      "allow_patterns": ["*.json", "*.safetensors", "merges.txt"]}]
    assert not environment._qwen_item()["modelDownloads"]
    with pytest.raises(HTTPException, match="重新检测"):
        installer.start_install("qwen_models", models=state["modelDownloads"])


def test_windows_mlx_disabled_torch_supported_and_uv_required(monkeypatch):
    machine(monkeypatch, runtime="mlx", system="win32", arch="AMD64")
    item = environment._qwen_item()
    assert item["status"] == "unsupported" and not item["installable"]
    with pytest.raises(HTTPException, match="不支持"):
        environment._spec_for_target("qwen_asr")
    machine(monkeypatch, system="win32", arch="AMD64", missing={"qwen_asr"})
    item = environment._qwen_item()
    assert item["runtime"] == "torch" and item["installable"]
    monkeypatch.setattr(environment.shutil, "which", lambda name: None)
    item = environment._qwen_item()
    assert not item["installable"] and item["needsUv"] and "uv" in item["manualHint"]
    with pytest.raises(HTTPException, match="uv"):
        environment._spec_for_target("qwen_asr")


def test_local_confirmation_cannot_be_submitted_remotely_or_from_public_demo(monkeypatch):
    app = FastAPI()
    app.include_router(environment.create_router(), dependencies=[Depends(local_config.local_only)])
    local = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 3000))
    remote = TestClient(app, base_url="http://localhost", client=("192.0.2.1", 3000))
    for request in ({"target": "qwen_asr"}, {"target": "qwen_models", "models": [qwen_local.TORCH_ALIGNER]}):
        monkeypatch.delenv("PUBLIC_DEMO", raising=False)
        assert remote.post("/api/environment/install", json=request).status_code == 403
        assert local.post("/api/environment/install", json=request, headers={"origin": "https://example.org"}).status_code == 403
        monkeypatch.setenv("PUBLIC_DEMO", "1")
        assert local.post("/api/environment/install", json=request).status_code == 403


def test_missing_hub_is_not_reported_as_a_model_failure_or_blind_download(monkeypatch):
    machine(monkeypatch, missing={"huggingface_hub", "transformers"}, model=False, aligner=False)
    item = environment._qwen_item()
    assert item["status"] == "dependencies"
    assert "先修复" in item["manualHint"] and not item["modelDownloads"]
    assert item["missingDependencies"] == ["transformers", "huggingface_hub"]


def test_bundled_windows_python_uses_private_packages_not_application_files(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "prefix", sys.base_prefix)
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("FRAMESEEK_DESKTOP", "1")
    monkeypatch.setenv("FRAMESEEK_OPTIONAL_RUNTIME", str(tmp_path / "帧寻 应用"))
    monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", "/unrelated")
    monkeypatch.setattr(sys, "path", list(sys.path))
    destination = Path(optional_python.install_env()["UV_PROJECT_ENVIRONMENT"])
    assert destination.is_relative_to(tmp_path)
    packages = destination / "Lib" / "site-packages"
    packages.mkdir(parents=True)
    optional_python.attach()
    assert str(packages) not in sys.path
    optional_python.attach(installed=True)
    assert sys.path[-1] == str(packages)
    sys.path.pop()
    optional_python.attach()
    assert sys.path[-1] == str(packages)
    optional_python.attach()
    assert sys.path.count(str(packages)) == 1
    monkeypatch.delenv("FRAMESEEK_DESKTOP")
    assert optional_python.environment_dir() is None


def test_repair_rechecks_real_packages_and_can_retry_without_revealing_runner_output(monkeypatch):
    missing = {"mlx_audio"}
    machine(monkeypatch, missing=missing)
    done = threading.Event()

    def runner(cmd, cwd, on_line):
        on_line("private upstream diagnostic")
        done.set()
        return 0

    installer = environment.EnvironmentInstaller(runner=runner)

    def install():
        installer.start_install("qwen_asr")
        assert done.wait(2)
        for _ in range(100):
            job = installer.job_snapshot()
            if job["status"] != "running":
                return job
            time.sleep(.01)
        pytest.fail("repair never finished")

    first = install()
    assert first["status"] == "failed" and "private" not in json.dumps(first)
    assert "mlx_audio" in first["message"]
    missing.clear()
    second = install()
    assert second["status"] == "complete" and second["exitCode"] == 0


def test_explicit_local_only_mode_does_not_use_cloud_or_change_settings(monkeypatch, tmp_path):
    config = machine(monkeypatch, missing={"mlx_audio"},
                     config={"ASR_BACKEND": "local", "QWEN_ASR_API_KEY": "fixture"})
    original = dict(config)
    monkeypatch.setattr(asr, "settings", lambda: config)
    from modules.transcript import qwen_asr, vad

    monkeypatch.setattr(qwen_asr, "transcribe", lambda *args, **kwargs: pytest.fail("unexpected upload"))
    monkeypatch.setattr(vad, "detect_speech", lambda *args, **kwargs: type("NoVAD", (), {"available": False}))
    monkeypatch.setattr(asr, "_run", lambda *args, **kwargs: [asr.Segment(.2, .4, "ok")])
    assert asyncio.run(asr.transcribe(tmp_path / "audio.wav"))[0].text == "ok"
    assert config == original
