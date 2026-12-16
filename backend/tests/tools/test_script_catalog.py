"""The backend tool catalogue must not break old CLI paths or the root launcher."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from scripts._entry import COMMANDS

BACKEND = Path(__file__).resolve().parents[2]
SCRIPTS = BACKEND / "scripts"
# Only these historical names need a flat wrapper. New tools live in a group.
LEGACY = """
    ablate bench benchmark_recognition blender_catalog calibrate check_links
    context_terms_eval eval eval_recognition eval_study_verification experience
    factcheck_draft factcheck_eval intent_eval log_stats step_eval vg_gui_bench
""".split()


def invoke(*args, cwd=BACKEND):
    return subprocess.run(
        [sys.executable, *args], cwd=cwd, capture_output=True, encoding="utf-8",
        timeout=30, env={**os.environ, "PYTHONUTF8": "1", "PYTHONPATH": str(BACKEND)},
    )


@pytest.fixture
def clean_scripts(tmp_path):
    # A developer may have opted into old entry points in their own checkout.
    def ignore(directory, names):
        if Path(directory) == SCRIPTS:
            return {"__pycache__", *(f"{name}.py" for name in LEGACY)}
        return {"__pycache__"}

    return shutil.copytree(SCRIPTS, tmp_path / "scripts", ignore=ignore)


@pytest.fixture
def legacy_scripts(clean_scripts):
    result = invoke("-S", str(clean_scripts), "--install-legacy", cwd=clean_scripts.parent)
    assert result.returncode == 0, result.stderr
    return clean_scripts


def flat_entries(directory):
    return {p.stem for p in directory.glob("*.py") if not p.name.startswith("_")}


def test_catalog_matches_implementations_and_legacy_entries(legacy_scripts):
    implementations = {f"{p.parent.name}.{p.stem}" for p in SCRIPTS.glob("*/*.py")
                       if not p.name.startswith("_")}
    assert flat_entries(legacy_scripts) == set(LEGACY)
    assert set(LEGACY) <= COMMANDS.keys()
    assert flat_entries(SCRIPTS) <= set(LEGACY)
    for name in flat_entries(SCRIPTS):
        assert (SCRIPTS / f"{name}.py").read_bytes() == (legacy_scripts / f"{name}.py").read_bytes()
    assert implementations == {f"{group}.{name}" for name, (group, _) in COMMANDS.items()}
    guide = (SCRIPTS / "README.md").read_text(encoding="utf-8")
    for name, (group, _) in COMMANDS.items():
        assert f"{group}/{name}.py" in guide


@pytest.mark.parametrize("name", LEGACY)
def test_old_import_is_the_same_module(name, legacy_scripts):
    # Keep the temporary copies out of the test runner's module cache.
    code = """
from importlib import import_module
from pathlib import Path
import sys
name, group = sys.argv[1:]
legacy = import_module(f"scripts.{name}")
assert legacy is import_module(f"scripts.{group}.{name}")
assert Path(legacy.__file__).resolve() == Path.cwd() / "scripts" / group / f"{name}.py"
"""
    result = invoke("-c", code, name, COMMANDS[name][0], cwd=legacy_scripts.parent)
    assert result.returncode == 0, result.stderr


def test_legacy_install_is_explicit_and_repeatable(clean_scripts):
    def launch(*args):
        return invoke("-S", "-m", "scripts", *args, cwd=clean_scripts.parent)

    assert launch("--help").returncode == 0
    assert launch("--install-legacy", "../other").returncode == 2
    assert not flat_entries(clean_scripts)
    assert not (clean_scripts.parent / "other.py").exists()
    assert launch("--install-legacy").returncode == 0
    before = {p: p.stat().st_mtime_ns for p in clean_scripts.glob("*.py")}
    assert flat_entries(clean_scripts) == set(LEGACY)
    assert launch("--install-legacy").returncode == 0
    assert before == {p: p.stat().st_mtime_ns for p in clean_scripts.glob("*.py")}


@pytest.mark.parametrize("kind", ["file", "directory", "link", "broken_link"])
def test_legacy_install_refuses_conflicts_before_writing(clean_scripts, kind):
    conflict = clean_scripts / "log_stats.py"
    user_file = clean_scripts.parent / "personal.py"
    if kind == "file":
        conflict.write_bytes(b"mine")
    elif kind == "directory":
        conflict.mkdir()
    else:
        if kind == "link":
            user_file.write_bytes(b"mine")
        try:
            conflict.symlink_to(user_file)
        except OSError as error:
            pytest.skip(f"Cannot create symlinks here: {error}")
    result = invoke("-S", str(clean_scripts), "--install-legacy", cwd=clean_scripts.parent)
    assert result.returncode == 2
    assert "log_stats.py" in result.stderr and "Traceback" not in result.stderr
    assert flat_entries(clean_scripts) == {"log_stats"}
    if kind == "file":
        assert conflict.read_bytes() == b"mine"
    elif kind == "directory":
        assert conflict.is_dir()
    else:
        assert conflict.is_symlink()
        if kind == "link":
            assert user_file.read_bytes() == b"mine"
        else:
            assert not user_file.exists()


def test_paths_and_cross_tool_imports():
    from scripts.evaluation import benchmark_recognition, eval_recognition, eval_study_verification
    from scripts.evaluation import eval as qa
    from scripts.motionbench import bench
    from scripts.operations import check_links
    from scripts.preparation import factcheck_draft

    assert bench.BENCH == BACKEND / "data" / "bench"
    assert check_links.DATAS == BACKEND.parent / "datas"
    assert eval_study_verification.EVAL_DATASET_PATH.is_file()
    assert bench.Backend is qa.Backend
    assert factcheck_draft.qa is qa
    assert benchmark_recognition.scoring is eval_recognition


def test_help_is_discoverable_without_backend_dependencies():
    for cwd, entry in [(BACKEND.parent, ["backend/scripts"]), (BACKEND, ["-m", "scripts"])]:
        result = invoke("-S", *entry, "--help", cwd=cwd)
        assert result.returncode == 0, result.stderr
        assert all(command in result.stdout for command in COMMANDS)
        bad = invoke("-S", *entry, "missing-tool", cwd=cwd)
        assert bad.returncode == 2
        assert "Traceback" not in bad.stderr


def test_old_and_new_cli_keep_the_same_arguments_and_exit_status(tmp_path, legacy_scripts):
    # An empty gold file must fail safely, without fetching video or making model calls.
    (tmp_path / "gold.json").write_text(json.dumps({"clips": []}), encoding="utf-8")
    for args, success in [(["--help"], True), (["--gold", "gold.json", "--predictions", ".",
                                               "--out", "report"], False)]:
        old = invoke(str(legacy_scripts / "eval_recognition.py"), *args, cwd=tmp_path)
        new = invoke(str(SCRIPTS), "eval_recognition", *args, cwd=tmp_path)
        assert new.returncode == old.returncode
        assert (new.returncode == 0) is success
        assert old.stdout == new.stdout
        assert old.stderr == new.stderr
        assert "Traceback" not in new.stderr


def test_valid_relative_paths_and_report_bytes(tmp_path, legacy_scripts):
    segment = {"start": 0, "end": 1, "text": "保存"}
    gold = {"clips": [{"id": "A", "terms": ["保存"], "segments": [segment], "frames": []}]}
    (tmp_path / "gold.json").write_text(json.dumps(gold), encoding="utf-8")
    (tmp_path / "A").mkdir()
    (tmp_path / "A" / "transcript.json").write_text(json.dumps({"segments": [segment]}), encoding="utf-8")
    for folder, entry in [("old", [str(legacy_scripts / "eval_recognition.py")]),
                          ("new", [str(SCRIPTS), "eval_recognition"])]:
        result = invoke("-S", *entry, "--gold", "gold.json", "--predictions", ".", "--out", folder, cwd=tmp_path)
        assert result.returncode == 0, result.stderr
    for report in ("recognition.md", "recognition.json"):
        assert (tmp_path / "old" / report).read_bytes() == (tmp_path / "new" / report).read_bytes()


def test_legacy_module_launch_and_blender_delimiter(legacy_scripts):
    for args in [("-m", "scripts.benchmark_recognition", "--help"),
                 ("scripts/blender_catalog.py", "--", "--help"),
                 ("-m", "scripts", "eval_study_verification", "--help")]:
        result = invoke(*args, cwd=legacy_scripts.parent)
        assert result.returncode == 0, result.stderr
        assert "usage:" in result.stdout.lower()
