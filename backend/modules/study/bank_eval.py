"""Compare positional references without returning source names, text or image hashes.

One figures / explanationFigures annotation opts the whole file into visual
checks. Each role is an ordered list of SHA-256 digests of decoded file bytes.
An omitted role then means no images, even on an otherwise text-only question.
"""
import base64
from collections import Counter
import hashlib
import json
from pathlib import Path
import re

from .bank_offline import compile_bank

METRICS = {"tables": "tableFidelity", "blankAnswers": "blankAlignment", "options": "optionCompleteness",
           "formulas": "formulaValidity"}
FIGURES = {"figures": "figureAssetIds", "explanationFigures": "explanationFigureAssetIds"}
IMAGE_COUNTS = ("missingFigures", "unassignedFigures")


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


def evaluate(directory: Path):
    cases = _manifest(directory)
    metrics = {key: {"correct": 0, "total": 0} for key in ["questions", "practiceEligibility", *METRICS.values()]}
    failures = []

    def score(name, ok):
        result = metrics.setdefault(name, {"correct": 0, "total": 0})
        result["total"] += 1
        result["correct"] += int(ok)

    for case_number, case in enumerate(cases, 1):
        _, assets, report, rows = compile_bank(directory / case["file"], repair=True)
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
                for field in ("type", "answer"):
                    if field in ref and ref[field] != q.get(field):
                        bad.append(field)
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
    return {"passed": not failures, "files": len(cases), "metrics": metrics, "failures": failures}
