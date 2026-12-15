"""Offline evaluation runner for the 60-question cross-disciplinary verification benchmark (Issue #198).

Evaluates deterministic verification layers (heuristics + SymPy + code execution check) against
the curated 60-item benchmark covering Calculus/Higher Math, Programming, Software Operations,
and Concept Understanding.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import subprocess
import sys
import time
from pathlib import Path

from .._paths import ROOT as BACKEND_ROOT

from modules.study import question_verifier as qv

EVAL_DATASET_PATH = BACKEND_ROOT / "evals" / "study_question_verification_eval.json"


def _eval_python_runner(language: str, source: str, stdin: str) -> dict:
    """Isolated subprocess runner for benchmark-only Python code questions."""
    if language != "python":
        return {"verdict": "runtime_error", "output": "", "stderr": "unsupported in offline eval", "durationMs": 0}
    start = time.perf_counter()
    try:
        proc = subprocess.run(
            [sys.executable, "-I", "-c", source],
            input=stdin,
            capture_output=True,
            text=True,
            timeout=3,
        )
    except subprocess.TimeoutExpired:
        return {"verdict": "time_limit", "output": "", "stderr": "timeout", "durationMs": 3000}
    elapsed_ms = int((time.perf_counter() - start) * 1000)
    if proc.returncode != 0:
        return {"verdict": "runtime_error", "output": proc.stdout, "stderr": proc.stderr, "durationMs": elapsed_ms}
    return {"verdict": "executed", "output": proc.stdout, "stderr": proc.stderr, "durationMs": elapsed_ms}


async def run_eval(dataset_path: Path = EVAL_DATASET_PATH) -> dict:
    items = json.loads(dataset_path.read_text(encoding="utf-8"))
    tp = fp = tn = fn = 0
    by_domain: dict[str, dict[str, int]] = {}
    failures: list[dict] = []

    t0 = time.perf_counter()
    for item in items:
        domain = item["domain"]
        bucket = by_domain.setdefault(domain, {"total": 0, "tp": 0, "fp": 0, "tn": 0, "fn": 0})
        bucket["total"] += 1

        record = await qv.verify_single_question(
            None,
            item["question"],
            enable_llm=False,
            enable_grounding=False,
            code_runner=_eval_python_runner,
        )
        flagged = bool(record.hard_issues)
        expected = bool(item["expected_defect"])

        if expected and flagged:
            tp += 1
            bucket["tp"] += 1
        elif expected and not flagged:
            fn += 1
            bucket["fn"] += 1
            failures.append({"id": item["id"], "kind": "FN", "defect": item.get("defect_type")})
        elif not expected and flagged:
            fp += 1
            bucket["fp"] += 1
            failures.append({"id": item["id"], "kind": "FP", "issues": record.hard_issues})
        else:
            tn += 1
            bucket["tn"] += 1

    total_ms = (time.perf_counter() - t0) * 1000
    total = len(items)
    precision = tp / (tp + fp) if (tp + fp) else 1.0
    recall = tp / (tp + fn) if (tp + fn) else 1.0
    specificity = tn / (tn + fp) if (tn + fp) else 1.0
    f1 = 2 * precision * recall / (precision + recall) if (precision + recall) else 0.0
    accepted = tn + fn
    baseline_accuracy = (tn + fp) / total if total else 0.0
    post_filter_accuracy = tn / accepted if accepted else 1.0

    return {
        "total": total,
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "specificity": round(specificity, 4),
        "f1": round(f1, 4),
        "baseline_valid_rate": round(baseline_accuracy, 4),
        "post_filter_valid_rate": round(post_filter_accuracy, 4),
        "avg_deterministic_ms": round(total_ms / max(1, total), 2),
        "by_domain": by_domain,
        "failures": failures,
    }


def main() -> int:
    argparse.ArgumentParser(description=__doc__).parse_args()
    report = asyncio.run(run_eval())
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["recall"] >= 0.9 and report["specificity"] >= 0.95 else 1


if __name__ == "__main__":
    raise SystemExit(main())
