"""The backend tool catalogue must not break old CLI paths or the root launcher."""
from importlib import import_module
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from scripts._entry import COMMANDS

BACKEND = Path(__file__).resolve().parents[1]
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
        timeout=30, env={**os.environ, "PYTHONUTF8": "1"},
    )


def test_catalog_matches_implementations_and_legacy_entries():
    flat = {p.stem for p in SCRIPTS.glob("*.py") if not p.name.startswith("_")}
    implementations = {f"{p.parent.name}.{p.stem}" for p in SCRIPTS.glob("*/*.py")
                       if not p.name.startswith("_")}
    assert flat == set(LEGACY)
    assert flat <= COMMANDS.keys()
    assert implementations == {f"{group}.{name}" for name, (group, _) in COMMANDS.items()}
    guide = (SCRIPTS / "README.md").read_text(encoding="utf-8")
    for name, (group, _) in COMMANDS.items():
        assert f"{group}/{name}.py" in guide


@pytest.mark.parametrize("name", LEGACY)
def test_old_import_is_the_same_module(name):
    group, _ = COMMANDS[name]
    legacy = import_module(f"scripts.{name}")
    assert legacy is import_module(f"scripts.{group}.{name}")
    assert Path(legacy.__file__).resolve() == SCRIPTS / group / f"{name}.py"


def test_paths_and_cross_tool_imports():
    from scripts import bench, check_links, eval_recognition, benchmark_recognition
    from scripts import eval as qa, factcheck_draft, eval_study_verification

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


def test_old_and_new_cli_keep_the_same_arguments_and_exit_status(tmp_path):
    # An empty gold file must fail safely, without fetching video or making model calls.
    (tmp_path / "gold.json").write_text(json.dumps({"clips": []}), encoding="utf-8")
    for args, success in [(["--help"], True), (["--gold", "gold.json", "--predictions", ".",
                                               "--out", "report"], False)]:
        old = invoke(str(SCRIPTS / "eval_recognition.py"), *args, cwd=tmp_path)
        new = invoke(str(SCRIPTS), "eval_recognition", *args, cwd=tmp_path)
        assert new.returncode == old.returncode
        assert (new.returncode == 0) is success
        assert old.stdout == new.stdout
        assert old.stderr == new.stderr
        assert "Traceback" not in new.stderr


def test_valid_relative_paths_and_report_bytes(tmp_path):
    segment = {"start": 0, "end": 1, "text": "保存"}
    gold = {"clips": [{"id": "A", "terms": ["保存"], "segments": [segment], "frames": []}]}
    (tmp_path / "gold.json").write_text(json.dumps(gold), encoding="utf-8")
    (tmp_path / "A").mkdir()
    (tmp_path / "A" / "transcript.json").write_text(json.dumps({"segments": [segment]}), encoding="utf-8")
    for folder, entry in [("old", [str(SCRIPTS / "eval_recognition.py")]),
                          ("new", [str(SCRIPTS), "eval_recognition"])]:
        result = invoke("-S", *entry, "--gold", "gold.json", "--predictions", ".", "--out", folder, cwd=tmp_path)
        assert result.returncode == 0, result.stderr
    for report in ("recognition.md", "recognition.json"):
        assert (tmp_path / "old" / report).read_bytes() == (tmp_path / "new" / report).read_bytes()


def test_legacy_module_launch_and_blender_delimiter():
    for args in [("-m", "scripts.benchmark_recognition", "--help"),
                 ("scripts/blender_catalog.py", "--", "--help"),
                 ("-m", "scripts", "eval_study_verification", "--help")]:
        result = invoke(*args)
        assert result.returncode == 0, result.stderr
        assert "usage:" in result.stdout.lower()
