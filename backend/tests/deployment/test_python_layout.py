"""Keep new backend code inside feature packages and the tooling directory discoverable."""
import base64
import hashlib
import io
import shutil
import subprocess
import tarfile
from pathlib import Path

import httpx
import pytest

from modules import BACKEND_DIR


def test_tracked_python_files_are_grouped():
    """Check tracked files only, so private experiments don't affect a local checkout."""
    if not (BACKEND_DIR.parent / ".git").exists() or not shutil.which("git"):
        pytest.skip("needs a Git checkout")
    output = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "*.py"], cwd=BACKEND_DIR
    ).decode()
    roots = {
        ".": {"app.py", "cloud_app.py"},
        "modules": {"__init__.py"},
        "scripts": {"__main__.py", "_entry.py", "_paths.py"},
        "tests": {"conftest.py"},
    }
    unexpected = []
    for path in map(Path, output.strip("\0").split("\0")):
        allowed = roots.get(path.parent.as_posix())
        if allowed is not None and path.name not in allowed:
            unexpected.append(str(path))
    assert not unexpected, f"Group these files by feature (see backend/README.md): {unexpected}"


def test_moved_modules_keep_backend_paths_and_local_extension_imports(monkeypatch):
    from modules import local_config, recipe, recipe_script, steps, visitors
    from modules.accounts import visitors as account_visitors
    from modules.config import local_config as config
    from modules.blender import recipe as blender_recipe, recipe_script as blender_script
    from modules.runtime import alcedo_installer, environment
    from modules.tutorials import steps as tutorial_steps

    assert BACKEND_DIR == Path(__file__).resolve().parents[2]
    assert environment.BACKEND_DIR == BACKEND_DIR
    monkeypatch.delenv("GONGJING_DATA_DIR", raising=False)
    assert alcedo_installer.tools_dir() == BACKEND_DIR.parent.parent / "tools"
    assert recipe is blender_recipe
    assert recipe_script is blender_script
    assert steps is tutorial_steps
    assert visitors is account_visitors
    assert local_config is config


def test_alcedo_default_version_matches_all_installers():
    from modules.runtime.alcedo_installer import PINNED_VERSION

    assert PINNED_VERSION == "0.5.0"
    defaults = {
        "deploy/linyi/Dockerfile": f"ARG ALCEDO_VERSION={PINNED_VERSION}",
        "desktop/scripts/prepare-alcedo.mjs": f"const VERSION = process.env.ALCEDO_VERSION || '{PINNED_VERSION}'",
        "scripts/install-alcedo.sh": f'VERSION="${{ALCEDO_VERSION:-{PINNED_VERSION}}}"',
    }
    for name, declaration in defaults.items():
        assert declaration in (BACKEND_DIR.parent / name).read_text(encoding="utf-8").splitlines(), name


@pytest.mark.parametrize("mode", ["integrity", "shasum", "corrupted", "missing"])
def test_alcedo_upgrade_checks_archive_before_replacing_binary(monkeypatch, tmp_path, mode):
    from modules.runtime import alcedo_installer as installer

    monkeypatch.setenv("GONGJING_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(installer, "platform_tag", lambda: "linux-x64")
    pkg = "alcedo-cli-linux-x64"
    relative = Path(pkg) / "bin" / installer.binary_name()
    old = installer.tools_dir() / "alcedo-0.2.0" / relative
    new = installer.tools_dir() / f"alcedo-{installer.PINNED_VERSION}" / relative
    old.parent.mkdir(parents=True)
    old.write_bytes(b"old")

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        entry = tarfile.TarInfo(f"package/bin/{installer.binary_name()}")
        entry.size = len(b"new")
        archive.addfile(entry, io.BytesIO(b"new"))
    data = buffer.getvalue()
    dist = {"shasum": hashlib.sha1(data).hexdigest()}
    if mode == "missing":
        dist = {}
    elif mode != "shasum":
        # A matching legacy digest must not mask a failed integrity check.
        digest = hashlib.sha512(b"other" if mode == "corrupted" else data).digest()
        dist["integrity"] = "sha512-" + base64.b64encode(digest).decode("ascii")

    def respond(request):
        if request.url.path == f"/{pkg}/{installer.PINNED_VERSION}":
            return httpx.Response(200, json={"dist": dist})
        assert request.url.path == f"/{pkg}/-/{pkg}-{installer.PINNED_VERSION}.tgz"
        return httpx.Response(200, content=data)

    client = httpx.Client(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(installer.httpx, "Client", lambda **kwargs: client)
    if mode in ("corrupted", "missing"):
        with pytest.raises(RuntimeError, match="校验"):
            installer.install_alcedo()
        assert not new.exists()
    else:
        assert installer.install_alcedo() == new
        assert new.read_bytes() == b"new"
        assert installer.install_alcedo() == new  # Cached, even with the client closed.
    assert old.read_bytes() == b"old"
