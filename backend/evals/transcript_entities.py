"""Offline candidate and edit accuracy on separately authored, frozen constructed cases (#318)."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

from modules.screentext.merge import Caption
from modules.transcript import Segment
from modules.transcript.entity_review import apply_saved_choices, inspect_entities

DATASET = Path(__file__).parent / "fixtures" / "transcript_entities_holdout.json"
FROZEN = "ad82c6773c67c0ab21dc8f578d53a3d668a23ca3b328f6282e419b62d123b59e"
FIXTURES = {
    "holdout": FROZEN,
    "extra": "0d1616e90445718b9d4366e19f83c2a5af332a99713f7ff077dca6804001d8ae",
    "final": "56a839c94bf3e2075359c6076075ce39dbb5457f483a66cfdd133f556f6ddb14",
}
INDEPENDENT = {
    "independent": "c6ab8be64e68066a83df6f0d45f86354a52a1e0e94344fba0067c7468e0b3602",
    "blind": "968535290c3db3018afed7c2d2a6e8e96a7cd8c62753163a870d4bd0561164a0",
}


def predict(speech, screen, glossary):
    rows = [Segment(i * 10, i * 10 + 4, text) for i, text in enumerate(speech)]
    captions = [Caption(0, 4, text, "bottom") for text in screen]
    items = inspect_entities(rows, captions, glossary)
    apply_saved_choices(rows, {"items": [{**item, "revision": 1} for item in items]})
    return rows[0].text, [item for item in items if item["start"] == 0]


def score(cases):
    results = []
    for case in cases:
        speech = case["speech"] if "speech" in case else [case["raw"], *case["later"]]
        glossary = case["glossary"] if "glossary" in case else case["terms"]
        text, items = predict(speech, case["screen"], glossary)
        # The predictor has no access to the expected labels or the erroneous spelling.
        raw, expected = speech[0], case["expected"]
        if "from" in case:  # First four sets use span labels. The final set supplies complete sentences.
            assert case["from"] in raw and case["from"] != expected
            expected = raw.replace(case["from"], expected, 1) if expected else raw
        results.append({"id": case["id"], "visible": bool(case["screen"]), "positive": expected != raw,
                        "recalled": expected != raw and any(item["preview"] == expected for item in items),
                        "edited": text != raw, "wrong_edit": text != raw and text != expected,
                        "pending": any(item["status"] == "pending" for item in items),
                        "unresolved": text != expected or any(item["status"] == "pending" for item in items)})
    return results


def summarize(rows):
    count = lambda field: sum(row[field] for row in rows)
    return {"cases": len(rows), "positives": count("positive"), "recalled": count("recalled"),
            "automatic_edits": count("edited"), "incorrect_edits": count("wrong_edit"),
            "candidate_recall": count("recalled") / count("positive") if count("positive") else None,
            "incorrect_edit_rate": count("wrong_edit") / len(rows) if rows else None,
            "error_per_automatic_edit": count("wrong_edit") / count("edited") if count("edited") else None,
            "pending": count("pending"), "pending_rate": count("pending") / len(rows) if rows else None,
            "pending_on_negatives": sum(r["pending"] and not r["positive"] for r in rows),
            "unresolved_including_misses": count("unresolved")}


def groups(rows):
    return {"all": summarize(rows), "visible": summarize([r for r in rows if r["visible"]]),
            "no_screen": summarize([r for r in rows if not r["visible"]])}


def _evaluate(fixtures):
    rows, batches = [], {}
    for group, frozen in fixtures.items():
        raw = DATASET.with_name(f"transcript_entities_{group}.json").read_bytes()
        if hashlib.sha256(raw).hexdigest() != frozen:
            raise ValueError(f"The {group} dataset changed")
        scored = score(json.loads(raw))
        batches[group] = groups(scored)
        rows.extend(scored)
    return {"fixture_sha256": fixtures, "source": "regression replay of independently authored synthetic sentences",
            "human_video_labels": 0, **groups(rows), "batches": batches, "rows": rows}


def evaluate():
    return _evaluate(FIXTURES)


def evaluate_independent(group="independent"):
    return _evaluate({group: INDEPENDENT[group]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group()
    for group in INDEPENDENT:
        choice.add_argument(f"--{group}", action="store_const", const=group, dest="group",
                            help=f"Score the 48 {group} sentences separately from the original 96.")
    selected = parser.parse_args().group
    print(json.dumps(evaluate_independent(selected) if selected else evaluate(), ensure_ascii=False, indent=2))
