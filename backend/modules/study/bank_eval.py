"""Compare offline imports to small, explicit, positional references, without printing the text."""
import json
from pathlib import Path

from .bank_offline import compile_bank

METRICS = {"tables": "tableFidelity", "blankAnswers": "blankAlignment", "options": "optionCompleteness",
           "formulas": "formulaValidity"}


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
        expected = case.get("questions")
        if not isinstance(expected, list) or not expected:
            raise invalid
        for q in expected:
            if (not isinstance(q, dict) or not isinstance(q.get("type"), str) or not q["type"]
                    or not isinstance(q.get("review"), bool)
                    or q.keys() - {"type", "review", "answer", "stemIncludes", *METRICS}
                    or any(not isinstance(q[key], str) for key in ("answer", "stemIncludes") if key in q)
                    or any(not isinstance(q[key], list) or not q[key] for key in METRICS if key in q)):
                raise invalid
    return cases


def evaluate(directory: Path):
    cases = _manifest(directory)
    metrics = {key: {"correct": 0, "total": 0} for key in ["questions", *METRICS.values()]}
    failures = []

    def score(name, ok):
        metrics[name]["total"] += 1
        metrics[name]["correct"] += int(ok)

    for case_number, case in enumerate(cases, 1):
        _, _, _, rows = compile_bank(directory / case["file"], repair=True)
        expected = case["questions"]
        for offset in range(max(len(rows), len(expected))):
            bad = []
            if offset >= len(expected):
                bad.append("extra")
            else:
                ref = expected[offset]
                row = rows[offset] if offset < len(rows) else {}
                q = row.get("question", {})
                if not row:
                    bad.append("missing")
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
    for result in metrics.values():
        result["rate"] = result["correct"] / result["total"] if result["total"] else None
    return {"passed": not failures, "files": len(cases), "metrics": metrics, "failures": failures}
