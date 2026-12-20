"""Regression checks for GitHub Actions workflows and CI configuration."""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS_DIR = ROOT / ".github" / "workflows"


def _workflow_texts() -> dict[str, str]:
    files = sorted(WORKFLOWS_DIR.glob("*.yml"))
    assert files, "expected at least one workflow file"
    return {path.name: path.read_text(encoding="utf-8") for path in files}


def _job_blocks(workflow_text: str) -> dict[str, str]:
    match = re.search(r"^jobs:\s*\n", workflow_text, flags=re.M)
    assert match, "workflow must define a top-level jobs section"
    body = workflow_text[match.end():]
    headers = list(re.finditer(r"^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$", body, flags=re.M))
    assert headers, "workflow must define at least one job"
    jobs: dict[str, str] = {}
    for index, header in enumerate(headers):
        start = header.end()
        end = headers[index + 1].start() if index + 1 < len(headers) else len(body)
        jobs[header.group(1)] = body[start:end]
    return jobs


def test_all_workflow_actions_are_pinned_to_commit_shas():
    sha_ref = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$")
    for name, text in _workflow_texts().items():
        uses_refs = re.findall(r"^\s*(?:-\s+)?uses:\s*([^\s#]+)", text, flags=re.M)
        assert uses_refs, f"{name} must declare action uses"
        for ref in uses_refs:
            assert sha_ref.match(ref), f"{name}: action must be pinned to 40-char commit SHA, got {ref!r}"


def test_every_job_declares_timeout_minutes():
    for name, text in _workflow_texts().items():
        for job_name, block in _job_blocks(text).items():
            assert re.search(r"^\s{4}timeout-minutes:\s*\d+", block, flags=re.M), (
                f"{name}: job {job_name!r} must declare timeout-minutes"
            )


def test_ci_workflow_gates_and_test_coverage():
    ci = (WORKFLOWS_DIR / "ci.yml").read_text(encoding="utf-8")
    jobs = _job_blocks(ci)

    assert "changes" in jobs
    assert "scripts/" in jobs["changes"].split("check backend ", 1)[1].splitlines()[0]
    assert "--extra cloud --extra study" in jobs["backend"]
    assert "pytest -q -ra" in jobs["backend"]

    assert "npm run test:unit" in jobs["frontend"]
    assert "npm run test:study" in jobs["frontend"]
    assert "npm --prefix ../desktop test" in jobs["frontend"]
    assert "prepare-study.mjs --install-only" in jobs["frontend"]
    assert "--shard=${{ matrix.shard }}/4" in jobs["frontend-e2e"]
    assert "frontend-e2e" in jobs["deploy"]

    assert "version: '0.12.9'" in jobs["windows-local"]
    assert "npm --prefix desktop test" in jobs["windows-local"]
    assert "pytest -q -ra" in jobs["windows-local"]

    assert "if: steps.send.outputs.deployed == 'true'" in jobs["deploy"]


def test_desktop_release_workflow_permissions_and_tag_guards():
    desktop = (WORKFLOWS_DIR / "desktop-build.yml").read_text(encoding="utf-8")
    jobs = _job_blocks(desktop)

    top_level = desktop.split("\njobs:", 1)[0]
    assert re.search(r"^permissions:\s*\n\s+contents:\s*read\b", top_level, flags=re.M)
    assert "publish-release" in jobs
    assert re.search(r"^\s{4}permissions:\s*\n\s+contents:\s*write\b", jobs["publish-release"], flags=re.M)
    assert "|| true" not in jobs["publish-release"]
    assert "GH_REPO: ${{ github.repository }}" in jobs["publish-release"]
    assert "gh release upload" in jobs["publish-release"]
    assert "desktop/package.json" in jobs["build-desktop"]
    assert "prepare-study.mjs --install-only" in jobs["build-desktop"]


def test_qwen_asr_workflow_prepares_study_and_caches_models():
    qwen = (WORKFLOWS_DIR / "qwen-asr-validation.yml").read_text(encoding="utf-8")
    assert "npm --prefix front run prepare:study" in qwen
    assert "steps.asr-cache.outputs.cache-hit != 'true'" in qwen


def test_playwright_config_enables_forbid_only():
    config = (ROOT / "front" / "playwright.config.js").read_text(encoding="utf-8")
    assert "forbidOnly:" in config
