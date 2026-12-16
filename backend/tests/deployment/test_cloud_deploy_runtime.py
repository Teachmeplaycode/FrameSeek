"""Exercise the actual bundle and ASR download scripts without external downloads."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile

import pytest

ROOT = Path(__file__).resolve().parents[3]


def test_actual_bundle_includes_loadable_runtime_rules_but_no_private_files(tmp_path):
    output = tmp_path / "new-parent" / "source.tar.gz"
    subprocess.run([sys.executable, str(ROOT / "deploy/huawei/bundle.py"), "--output", str(output)], check=True)
    with tarfile.open(output) as archive:
        names = archive.getnames()
        assert "gongjing/backend/modules/antifraud/rules.json" in names
        # the runtime files the old allowlist of file types missed (2026-11-30): the build failed without the first
        for need in ("deploy/huawei/notes_smoke.py", "backend/modules/library/storage.py",
                     "front/src/library/editor/NoteEditor.jsx", "front/scripts/prepare-ocr-assets.mjs", "backend/modules/math_render/vendor/katex.min.js",
                     "backend/modules/math_render/vendor/fonts/KaTeX_Main-Regular.woff2",
                     "backend/modules/knowledge/blender_nodes.json", "front/public/brand/guide/idle.webp",
                     "front/public/ocr/LICENSE-PaddleOCR.txt"):
            assert f"gongjing/{need}" in names, need
        assert not any("/backend/data/" in n or "/node_modules/" in n or "/.git/" in n or "/.venv/" in n
                       or (Path(n).name.startswith(".env") and Path(n).name != ".env.example")
                       or Path(n).name == "wechat.txt" for n in names)
        assert not any(n.startswith(("gongjing/backend/tests/", "gongjing/front/e2e/")) for n in names)
        raw = archive.extractfile("gongjing/backend/modules/antifraud/rules.json").read()
    rules = tmp_path / "rules.json"
    rules.write_bytes(raw)
    from modules.antifraud.rules import RuleLibrary
    assert RuleLibrary.load(rules).rules


def test_every_tracked_runtime_file_goes_in(tmp_path):
    """New runtime files get in by themselves: the bundle is what git tracks, less tests and private files."""
    sys.path.insert(0, str(ROOT / "deploy/huawei"))
    import bundle

    output = tmp_path / "b.tar.gz"
    bundle.build_bundle(ROOT, output)
    with tarfile.open(output) as archive:
        names = {n.removeprefix("gongjing/") for n in archive.getnames()}
        for member in archive.getmembers():
            assert member.uid == member.gid == 0
            assert not member.uname and not member.gname
            source = ROOT / member.name.removeprefix("gongjing/")
            assert member.mode == stat.S_IMODE(source.stat().st_mode)
    # This checkout ships the public template only. Private environment overrides stay local.
    tracked = {p for p in bundle.tracked(ROOT) if not p.startswith(bundle.SKIP_DIRS)}
    assert "backend/.env.example" in tracked
    assert names == tracked
    assert {p for p in names if Path(p).name.startswith(".env")} == {"backend/.env.example"}
    assert not any(bundle.wanted("backend/" + name) for name in (".env", ".env.accounts", ".env.production"))
    assert not bundle.wanted("backend/.env.local") and not bundle.wanted("backend/data/x.sqlite3")
    assert not bundle.wanted("front/node_modules/a.js") and bundle.wanted("front/scripts/prepare-ocr-assets.mjs")


def test_bundle_default_respects_system_temp_directory(tmp_path):
    env = {"PATH": os.defpath, "TMPDIR": str(tmp_path)}
    subprocess.run([sys.executable, str(ROOT / "deploy/huawei/bundle.py")], env=env, check=True)
    assert (tmp_path / "gongjing-cloud-source.tar.gz").is_file()


@pytest.mark.parametrize(("failure", "returncode"), [(None, 0), ("download", 7), ("checksum", 1)])
def test_download_script_pins_files_and_installs_only_after_verification(tmp_path, failure, returncode):
    deploy = tmp_path / "deploy"
    deploy.mkdir()
    script = deploy / "download-asr.sh"
    shutil.copyfile(ROOT / "deploy/huawei/download-asr.sh", script)
    names = [line.split()[1] for line in (ROOT / "deploy/huawei/asr-model.sha256").read_text().splitlines()]
    assert names == ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
    contents = {name: f"fixture for {name}\n" for name in names}
    (deploy / "asr-model.sha256").write_text("".join(
        f"{hashlib.sha256(content.encode()).hexdigest()}  {name}\n" for name, content in contents.items()
    ))
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for tool in ("dirname", "mkdir", "mktemp", "mv", "rm", "sha256sum"):
        source = shutil.which(tool)
        if not source:
            pytest.skip(f"needs {tool}")
        (bin_dir / tool).symlink_to(source)
    log, dest = tmp_path / "download-urls.txt", tmp_path / "models" / "small"
    dest.mkdir(parents=True)
    (dest / "model.bin").write_text("existing weights\n")
    fake = f"""#!{sys.executable}
import sys
from pathlib import Path
target = Path(sys.argv[sys.argv.index('--output') + 1])
with open({str(log)!r}, 'a') as calls:
    calls.write(sys.argv[-1] + '\\n')
failure = {failure!r}
if target.name == 'tokenizer.json' and failure == 'download':
    raise SystemExit(7)
content = {contents!r}[target.name]
if target.name == 'tokenizer.json' and failure == 'checksum':
    content = 'corrupt response'
target.write_text(content)
"""
    (bin_dir / "curl").write_text(fake)
    (bin_dir / "curl").chmod(0o755)
    command = ["/bin/bash", str(script), str(dest)]
    env = {"PATH": str(bin_dir)}
    done = subprocess.run(command, env=env, capture_output=True, text=True)
    assert done.returncode == returncode, done.stdout + done.stderr
    endpoint = "https://modelscope.cn/api/v1/models/pengzhendong/faster-whisper-small/repo"
    revision = "64d190b68b8763d051c645fb876ee6d41e73637b"
    expected = [f"{endpoint}?Revision={revision}&FilePath={name}" for name in names]
    if failure == "download":
        expected = expected[:3]
    assert log.read_text().splitlines() == expected
    if failure:
        assert list(dest.iterdir()) == [dest / "model.bin"]
        assert (dest / "model.bin").read_text() == "existing weights\n"
    else:
        assert {path.name: path.read_text() for path in dest.iterdir()} == contents
        subprocess.run(command, env=env, check=True, capture_output=True, text=True)
        assert log.read_text().splitlines() == expected  # Verified cache requires no further downloads.


@pytest.mark.parametrize("downloaded, explicit", [(True, None), (True, "custom-model"), (False, None), (False, "custom-model")])
def test_normal_start_prefers_downloaded_model_and_preserves_override(tmp_path, downloaded, explicit):
    root = tmp_path / "project"
    script = root / "deploy/huawei/start.sh"
    script.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / "deploy/huawei/start.sh", script)
    local = tmp_path / "downloaded-model"
    if downloaded:
        local.mkdir()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "dirname").symlink_to(shutil.which("dirname"))
    executable = root / "backend/.venv/bin/uvicorn"
    executable.parent.mkdir(parents=True)
    executable.write_text("#!" + sys.executable + "\nimport json,os\nwith open(os.environ['CALL_LOG'],'w') as f: json.dump({'ASR_MODEL':os.environ['ASR_MODEL']},f)\n")
    executable.chmod(0o755)
    log = tmp_path / "started.json"
    env = {"PATH": str(bin_dir), "CALL_LOG": str(log), "ASR_LOCAL_MODEL_DIR": str(local)}
    if explicit is not None:
        env["ASR_MODEL"] = explicit
    subprocess.run(["/bin/bash", str(script)], env=env, check=True)
    assert json.loads(log.read_text())["ASR_MODEL"] == (explicit or (str(local) if downloaded else "small"))
