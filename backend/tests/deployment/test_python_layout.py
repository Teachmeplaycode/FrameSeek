"""Keep new backend code inside feature packages and the tooling directory discoverable."""
from pathlib import Path
import shutil
import subprocess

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
