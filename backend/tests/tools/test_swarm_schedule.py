"""The scheduler benchmark must measure actual events, never score against its own answers."""
from copy import deepcopy
import json

from evals import long_video_regression as frozen


def test_comparison_separates_coverage_first_answer_and_verified_claims(tmp_path):
    from evals.swarm_schedule import replay_fixture

    case = deepcopy(frozen.load_dataset()["cases"][0])
    case.pop("claims")  # Never give the benchmark access to label-bearing rows.
    with frozen.sealed() as attempts:
        result = replay_fixture(case, tmp_path, 1)
    assert not attempts
    assert result["fixed"]["tasks"] == 4 < result["dynamic"]["tasks"] == 15
    for name in ("fixed", "dynamic"):
        stats = result[name]
        assert 0 < stats["first_receipt_ms"] <= stats["first_answer_ms"] <= stats["final_ms"]
        assert 0 < stats["covered_s"] < case["duration_s"]
        assert 0 < stats["verification_passed"] <= stats["claims"]
        assert stats["model_requests"] > stats["succeeded"]
        assert stats["human_accuracy"] is None
        assert stats["repeated_tool_calls"] == 0
    assert case["material"]["speech"][0][2] not in json.dumps(result, ensure_ascii=False)


def test_absence_of_raw_pixels_does_not_turn_a_synthetic_description_into_evidence(tmp_path):
    from evals.swarm_schedule import replay_fixture

    case = next(x for x in frozen.load_dataset()["cases"] if x["id"] == "domain-silent-search")
    with frozen.sealed():
        result = replay_fixture(case, tmp_path, 1)
    for name in ("fixed", "dynamic"):
        row = result[name]
        assert row["model_requests"] == row["claims"] == row["points"] == row["succeeded"] == 0
        assert row["first_answer_ms"] is None and row["first_receipt_ms"] is None and row["final_ms"] >= 0
        assert row["pending"] == row["tasks"]
