"""Offline candidate and edit accuracy on separately authored, frozen constructed cases (#318)."""
from __future__ import annotations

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


def predict(speech, screen, glossary):
    rows = [Segment(i * 10, i * 10 + 4, text) for i, text in enumerate(speech)]
    captions = [Caption(0, 4, text, "bottom") for text in screen]
    items = inspect_entities(rows, captions, glossary)
    apply_saved_choices(rows, {"items": [{**item, "revision": 1} for item in items]})
    return rows[0].text, [item for item in items if item["start"] == 0]


def score(cases):
    results = []
    for case in cases:
        text, items = predict(case["speech"], case["screen"], case["glossary"])
        # The predictor has no access to the expected labels or the erroneous spelling.
        raw, target = case["speech"][0], case["expected"]
        expected = raw.replace(case["from"], target, 1) if target else raw
        assert case["from"] in raw and (not target or expected != raw)
        results.append({"id": case["id"], "visible": bool(case["screen"]), "positive": bool(target),
                        "recalled": bool(target and any(item["preview"] == expected for item in items)),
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
            "unresolved_including_misses": count("unresolved")}


def groups(rows):
    return {"all": summarize(rows), "visible": summarize([r for r in rows if r["visible"]]),
            "no_screen": summarize([r for r in rows if not r["visible"]])}


def evaluate():
    rows, batches = [], {}
    for group, frozen in FIXTURES.items():
        raw = DATASET.with_name(f"transcript_entities_{group}.json").read_bytes()
        if hashlib.sha256(raw).hexdigest() != frozen:
            raise ValueError(f"The {group} dataset changed")
        scored = score(json.loads(raw))
        batches[group] = groups(scored)
        rows.extend(scored)
    return {"fixture_sha256": FIXTURES, "source": "regression replay of independently authored synthetic sentences",
            "human_video_labels": 0, **groups(rows), "batches": batches, "rows": rows}


if __name__ == "__main__":
    print(json.dumps(evaluate(), ensure_ascii=False, indent=2))
