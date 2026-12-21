"""Compare positional references without returning source names, text or image hashes,
and produce structured regression benchmark reports (S2-3 / A2-3).

One figures / explanationFigures annotation opts the whole file into visual
checks. Each role is an ordered list of SHA-256 digests of decoded file bytes.
An omitted role then means no images, even on an otherwise text-only question.
"""
from __future__ import annotations

import argparse
import base64
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import re
import time
from typing import Any

from .bank_offline import compile_bank

METRICS = {"tables": "tableFidelity", "blankAnswers": "blankAlignment", "options": "optionCompleteness",
           "formulas": "formulaValidity"}
FIGURES = {"figures": "figureAssetIds", "explanationFigures": "explanationFigureAssetIds"}
IMAGE_COUNTS = ("missingFigures", "unassignedFigures")
VALID_ORIGIN_KINDS = frozenset({"authoritative", "source_variant", "ai_generated", "user_original"})


def _manifest(directory):
    path = directory / "manifest.json"
    invalid = ValueError("请提供有效的 manifest.json，每个文件需有非空逐题标注")
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 4_000_000:
        raise invalid
    try:
        cases = json.loads(path.read_text("utf-8-sig"))
    except (ValueError, RecursionError):
        raise invalid from None
    if not isinstance(cases, list) or not cases:
        raise invalid
    seen = set()
    for case in cases:
        if not isinstance(case, dict):
            raise invalid
        name = case.get("file")
        if (not isinstance(name, str) or not name or name.startswith(".") or name in seen
                or any(c in name for c in "/\\:\0") or Path(name).name != name or (directory / name).is_symlink()):
            raise invalid
        seen.add(name)
        if any(type(case[key]) is not int or case[key] < 0 for key in IMAGE_COUNTS if key in case):
            raise invalid
        expected = case.get("questions")
        if not isinstance(expected, list) or not expected:
            raise invalid
        for q in expected:
            if (not isinstance(q, dict) or not isinstance(q.get("type"), str) or not q["type"]
                    or not isinstance(q.get("review"), bool)
                    or q.keys() - {"type", "review", "answer", "stemIncludes", *METRICS, *FIGURES}
                    or any(not isinstance(q[key], str) for key in ("answer", "stemIncludes") if key in q)
                    or any(not isinstance(q[key], list) or not q[key] for key in METRICS if key in q)):
                raise invalid
            for role in FIGURES:
                hashes = q.get(role, [])
                if not isinstance(hashes, list) or any(
                    not isinstance(h, str) or not re.fullmatch("[a-f0-9]{64}", h) for h in hashes
                ):
                    raise invalid
    return cases


def _asset_hashes(assets):
    """Opaque IDs change across imports. An ambiguous or broken asset cannot match."""
    hashes = {}
    for asset in assets:
        asset_id = asset["id"]
        header, _, payload = asset.get("dataUrl", "").partition(",")
        digest = None
        if asset_id not in hashes and header.startswith("data:image/") and header.endswith(";base64") and payload:
            try:
                digest = hashlib.sha256(base64.b64decode(payload, validate=True)).hexdigest()
            except ValueError:
                pass
        hashes[asset_id] = digest
    return hashes


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 3)


def summarize_latency_ms(samples: list[float]) -> dict[str, Any]:
    cleaned = [round(float(v), 3) for v in samples if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0]
    if not cleaned:
        return {"samples": 0, "min": None, "p50": None, "p95": None, "max": None, "mean": None}
    return {
        "samples": len(cleaned),
        "min": round(min(cleaned), 3),
        "p50": _percentile(cleaned, 50),
        "p95": _percentile(cleaned, 95),
        "max": round(max(cleaned), 3),
        "mean": round(sum(cleaned) / len(cleaned), 3),
    }


def _evaluate_manifest(directory: Path) -> tuple[dict[str, Any], list[float]]:
    cases = _manifest(directory)
    metrics = {
        key: {"correct": 0, "total": 0}
        for key in ["questions", "practiceEligibility", "typeAccuracy", "answerAccuracy", *METRICS.values()]
    }
    failures = []
    latencies_ms: list[float] = []

    def score(name, ok):
        result = metrics.setdefault(name, {"correct": 0, "total": 0})
        result["total"] += 1
        result["correct"] += int(ok)

    for case_number, case in enumerate(cases, 1):
        started = time.perf_counter()
        _, assets, report, rows = compile_bank(directory / case["file"], repair=True)
        latencies_ms.append((time.perf_counter() - started) * 1000.0)
        expected = case["questions"]
        annotated = any(role in ref for ref in expected for role in FIGURES)
        hashes = _asset_hashes(assets) if annotated else {}
        expected_images, actual_images = Counter(), Counter()
        for offset in range(max(len(rows), len(expected))):
            bad = []
            row = rows[offset] if offset < len(rows) else {}
            q = row.get("question", {})
            ref = expected[offset] if offset < len(expected) else {}
            eligible = bool(q.get("enabled") and not q.get("ignored") and not q.get("answerNeedsReview")
                            and not q.get("optionNeedsReview"))
            matched = bool(row and ref)
            eligibility_ok = matched and eligible == (not ref["review"])
            score("practiceEligibility", eligibility_ok)
            if annotated:
                correct = True
                for key, field in FIGURES.items():
                    wanted = ref.get(key, [])
                    found = [hashes.get(asset_id) for asset_id in q.get(field, [])]
                    expected_images.update(wanted)
                    actual_images.update(found)
                    if found != wanted:
                        bad.append(key)
                        correct = False
                score("figureAttribution", matched and correct)
            if offset >= len(expected):
                bad.append("extra")
            else:
                if not row:
                    bad.append("missing")
                elif not eligibility_ok:
                    bad.append("practiceEligibility")
                if "type" in ref:
                    type_ok = bool(row) and ref["type"] == q.get("type")
                    score("typeAccuracy", type_ok)
                    if not type_ok and row:
                        bad.append("type")
                if "answer" in ref:
                    ans_ok = bool(row) and ref["answer"] == q.get("answer")
                    score("answerAccuracy", ans_ok)
                    if not ans_ok and row:
                        bad.append("answer")
                if ref["review"] != bool(q.get("answerNeedsReview")):
                    bad.append("review")
                if ref.get("stemIncludes", "") not in q.get("stem", ""):
                    bad.append("stemIncludes")
                actual = {"options": [[o["label"], o["text"]] for o in q.get("options", [])],
                          "blankAnswers": q.get("blankAnswers"), "tables": row.get("tables"),
                          "formulas": row.get("formulas")}
                for key, metric in METRICS.items():
                    if key in ref:
                        ok = ref[key] == actual[key] and not (key == "formulas" and row.get("invalid"))
                        score(metric, ok)
                        if not ok:
                            bad.append(key)
            score("questions", not bad)
            if bad:
                failures.append({"case": case_number, "index": offset + 1, "fields": bad})
        if annotated or any(key in case for key in IMAGE_COUNTS):
            bad = [key for key in IMAGE_COUNTS if case.get(key, 0) != report[key]]
            if actual_images != expected_images:
                bad.append("figureCompleteness")
            score("figureCompleteness", not bad)
            if bad:
                failures.append({"case": case_number, "index": 0, "fields": bad})
    for result in metrics.values():
        result["rate"] = result["correct"] / result["total"] if result["total"] else None
    return {"passed": not failures, "files": len(cases), "metrics": metrics, "failures": failures}, latencies_ms


def evaluate(directory: Path) -> dict[str, Any]:
    """Deterministic manifest evaluation (no wall-clock timestamps in return payload)."""
    result, _ = _evaluate_manifest(directory)
    return result


def _has_complete_lineage(question: dict[str, Any]) -> bool:
    origin = question.get("originKind")
    if origin not in VALID_ORIGIN_KINDS:
        return False
    if not str(question.get("sourceTag") or "").strip():
        return False
    if origin == "authoritative":
        return bool(str(question.get("sourceLicense") or "").strip() and str(question.get("sourceQuestionId") or "").strip())
    if origin == "source_variant":
        return bool(str(question.get("sourceLicense") or "").strip() and str(question.get("derivedFrom") or "").strip())
    return True


def _has_evidence_grounding(question: dict[str, Any]) -> bool:
    if question.get("originKind") == "authoritative":
        return bool(str(question.get("sourceLicense") or "").strip())
    return bool(
        str(question.get("evidenceId") or "").strip()
        or str(question.get("sourceLabel") or "").strip()
        or question.get("sourceAnchor")
        or str(question.get("derivedFrom") or "").strip()
    )


def evaluate_generation_runs(
    runs: list[dict[str, Any]],
    *,
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Aggregate quality, lineage, evidence coverage, latency P95, and per-question cost across runs."""
    metrics = {
        "practiceEligibility": {"correct": 0, "total": 0},
        "typeAccuracy": {"correct": 0, "total": 0},
        "answerAccuracy": {"correct": 0, "total": 0},
        "evidenceCoverage": {"correct": 0, "total": 0},
        "lineageCompleteness": {"correct": 0, "total": 0},
    }
    latencies_ms: list[float] = []
    total_questions = 0
    index_only_leaks = 0
    unverified_answers = 0
    total_llm_calls = 0
    total_tokens = 0
    total_usd = 0.0

    def bump(key: str, ok: bool) -> None:
        metrics[key]["total"] += 1
        metrics[key]["correct"] += int(bool(ok))

    for run in runs:
        if not isinstance(run, dict):
            continue
        if isinstance(run.get("latencyMs"), (int, float)) and not isinstance(run.get("latencyMs"), bool):
            latencies_ms.append(float(run["latencyMs"]))
        if isinstance(run.get("llmCalls"), int) and not isinstance(run.get("llmCalls"), bool) and run["llmCalls"] >= 0:
            total_llm_calls += run["llmCalls"]
        if isinstance(run.get("tokens"), int) and not isinstance(run.get("tokens"), bool) and run["tokens"] >= 0:
            total_tokens += run["tokens"]
        if isinstance(run.get("estimatedUsd"), (int, float)) and not isinstance(run.get("estimatedUsd"), bool) and run["estimatedUsd"] >= 0:
            total_usd += float(run["estimatedUsd"])

        expected_types = run.get("expectedTypes")
        allowed_set = set(expected_types) if isinstance(expected_types, list) and expected_types else None
        for q in run.get("questions") or []:
            if not isinstance(q, dict):
                continue
            total_questions += 1
            if q.get("indexOnly") or q.get("index_only"):
                index_only_leaks += 1
            eligible = bool(
                q.get("enabled", True)
                and not q.get("ignored")
                and not q.get("answerNeedsReview")
                and not q.get("optionNeedsReview")
                and not (q.get("indexOnly") or q.get("index_only"))
            )
            bump("practiceEligibility", eligible)
            if allowed_set is not None:
                bump("typeAccuracy", q.get("type") in allowed_set)
            elif q.get("expectedType") is not None:
                bump("typeAccuracy", q.get("type") == q.get("expectedType"))

            if "answerOk" in q:
                bump("answerAccuracy", bool(q["answerOk"]))
            elif "expectedAnswer" in q:
                bump("answerAccuracy", str(q.get("answer") or "").strip() == str(q.get("expectedAnswer") or "").strip())
            else:
                ver = q.get("verification") if isinstance(q.get("verification"), dict) else {}
                ver_status = ver.get("status")
                if ver_status in ("verified", "auto_fixed"):
                    bump("answerAccuracy", True)
                elif ver_status == "needs_review":
                    bump("answerAccuracy", False)
                else:
                    # basic_checked or missing verification does not verify answer correctness;
                    # track as unverified rather than counting non-empty answers as correct.
                    unverified_answers += 1

            bump("evidenceCoverage", _has_evidence_grounding(q))
            bump("lineageCompleteness", _has_complete_lineage(q))

    for entry in metrics.values():
        entry["rate"] = round(entry["correct"] / entry["total"], 4) if entry["total"] else None

    latency_summary = summarize_latency_ms(latencies_ms)
    cost_summary = {
        "totalLlmCalls": total_llm_calls,
        "callsPerQuestion": round(total_llm_calls / total_questions, 4) if total_questions else None,
        "totalTokens": total_tokens,
        "tokensPerQuestion": round(total_tokens / total_questions, 2) if total_questions else None,
        "estimatedUsd": round(total_usd, 6),
        "usdPerQuestion": round(total_usd / total_questions, 6) if total_questions else None,
    }

    threshold_failures: list[dict[str, Any]] = []
    if total_questions == 0:
        threshold_failures.append({"metric": "questionCount", "expected": 1, "actual": 0})
    if index_only_leaks > 0:
        threshold_failures.append({"metric": "indexOnlyLeaks", "expected": 0, "actual": index_only_leaks})
    for metric_name, min_val in (thresholds or {}).items():
        if metric_name == "maxP95LatencyMs":
            p95 = latency_summary["p95"]
            if p95 is not None and p95 > min_val:
                threshold_failures.append({"metric": metric_name, "expected": min_val, "actual": p95})
        elif metric_name == "maxCallsPerQuestion":
            cpq = cost_summary["callsPerQuestion"]
            if cpq is not None and cpq > min_val:
                threshold_failures.append({"metric": metric_name, "expected": min_val, "actual": cpq})
        elif metric_name in metrics:
            rate = metrics[metric_name]["rate"]
            if rate is None or rate < min_val:
                threshold_failures.append({"metric": metric_name, "expected": min_val, "actual": rate})

    return {
        "schemaVersion": 2,
        "passed": not threshold_failures,
        "runs": len(runs),
        "questionCount": total_questions,
        "indexOnlyLeaks": index_only_leaks,
        "unverifiedAnswers": unverified_answers,
        "metrics": metrics,
        "latencyMs": latency_summary,
        "cost": cost_summary,
        "thresholdFailures": threshold_failures,
    }


def benchmark_report(
    directory: Path | None = None,
    *,
    generation_runs: list[dict[str, Any]] | None = None,
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Unified CI/export regression report combining offline manifest eval and generation/lineage metrics."""
    report: dict[str, Any] = {"schemaVersion": 2, "passed": True}
    if directory is not None:
        manifest_result, latencies = _evaluate_manifest(directory)
        report["manifest"] = {**manifest_result, "latencyMs": summarize_latency_ms(latencies)}
        if not manifest_result["passed"]:
            report["passed"] = False
    if generation_runs is not None:
        gen_result = evaluate_generation_runs(generation_runs, thresholds=thresholds)
        report["generation"] = gen_result
        if not gen_result["passed"]:
            report["passed"] = False
    return report


def run_builtin_self_check() -> dict[str, Any]:
    """Offline deterministic regression self-check verifying lineage, grounding, and budget gates."""
    synthetic_runs = [
        {
            "expectedTypes": ["choice", "calculation"],
            "latencyMs": 420.0,
            "llmCalls": 2,
            "tokens": 1800,
            "estimatedUsd": 0.0012,
            "questions": [
                {
                    "type": "choice",
                    "answer": "A",
                    "enabled": True,
                    "originKind": "authoritative",
                    "sourceTag": "真题 · 基线样例",
                    "sourceLicense": "Personal / User Uploaded",
                    "sourceQuestionId": "src_0000000000000001",
                    "verification": {"status": "verified"},
                },
                {
                    "type": "calculation",
                    "answer": "$2x$",
                    "enabled": True,
                    "originKind": "source_variant",
                    "sourceTag": "真题变式 · 基线样例",
                    "sourceLicense": "Personal / User Uploaded",
                    "derivedFrom": "src_0000000000000001",
                    "evidenceId": "E1",
                    "verification": {"status": "verified"},
                },
            ],
        },
        {
            "expectedTypes": ["short"],
            "latencyMs": 580.0,
            "llmCalls": 1,
            "tokens": 1200,
            "estimatedUsd": 0.0008,
            "questions": [
                {
                    "type": "short",
                    "answer": "核心定义",
                    "enabled": True,
                    "originKind": "ai_generated",
                    "sourceTag": "AI 生成",
                    "evidenceId": "E2",
                    "verification": {"status": "verified"},
                },
            ],
        },
    ]
    return benchmark_report(
        generation_runs=synthetic_runs,
        thresholds={
            "practiceEligibility": 1.0,
            "typeAccuracy": 1.0,
            "answerAccuracy": 1.0,
            "evidenceCoverage": 1.0,
            "lineageCompleteness": 1.0,
            "maxP95LatencyMs": 5000.0,
            "maxCallsPerQuestion": 2.0,
        },
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FrameSeek study bank regression evaluation runner")
    parser.add_argument("--dir", type=Path, help="Manifest directory containing manifest.json and fixtures")
    parser.add_argument("--runs", type=Path, help="JSON file containing generation run records")
    parser.add_argument("--self-check", action="store_true", help="Run built-in offline regression baseline")
    parser.add_argument("--output", type=Path, help="Optional path to write structured JSON report")
    args = parser.parse_args(argv)

    if not args.self_check and args.dir is None and args.runs is None:
        parser.error("请至少指定 --self-check、--dir 或 --runs 之一")
    if args.self_check:
        report = run_builtin_self_check()
    else:
        runs_data = json.loads(args.runs.read_text("utf-8")) if args.runs else None
        report = benchmark_report(directory=args.dir, generation_runs=runs_data)

    encoded = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(encoded + "\n", encoding="utf-8")
    else:
        print(encoded)
    return 0 if report.get("passed") else 1


if __name__ == "__main__":
    raise SystemExit(main())
