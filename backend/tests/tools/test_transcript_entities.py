"""The #318 replay has labels only on the scoring side and keeps all negative cases."""
import json

import pytest

from evals import transcript_entities as suite


def test_frozen_cases_keep_denominators_and_never_score_empty_subgroups_as_perfect():
    result = suite.evaluate()
    assert not result["human_video_labels"] and set(result["batches"]) == {"extra", "holdout", "final"}
    assert len(result["rows"]) == result["all"]["cases"] == 96
    assert result["all"]["positives"] == 48
    assert result["visible"]["cases"] + result["no_screen"]["cases"] == 96
    assert result["all"]["incorrect_edits"] == 0 and result["all"]["recalled"] == 48
    assert 0 < result["all"]["automatic_edits"] < result["all"]["positives"]
    assert result["no_screen"]["automatic_edits"] == 0
    assert result["no_screen"]["error_per_automatic_edit"] is None
    assert result["all"]["pending"] == sum(row["pending"] for row in result["rows"])
    assert suite.summarize([])["candidate_recall"] is None


def test_modified_input_fixture_is_rejected_before_scoring(tmp_path, monkeypatch):
    changed = tmp_path / suite.DATASET.name
    changed.write_text("[]")
    monkeypatch.setattr(suite, "DATASET", changed)
    with pytest.raises(ValueError, match="holdout"):
        suite.evaluate()


def test_predictor_only_sees_speech_screen_and_glossary(monkeypatch):
    received = []

    def predict(*inputs):
        received.append(inputs)
        return inputs[0][0], []

    monkeypatch.setattr(suite, "predict", predict)
    cases = json.loads(suite.DATASET.read_bytes())
    scored = suite.score(cases)
    assert len(scored) == 32 and not any(r["edited"] for r in scored)
    assert received == [(c["speech"], c["screen"], c["glossary"]) for c in cases]
    assert suite.summarize(scored)["unresolved_including_misses"] == 16


@pytest.mark.parametrize("group", ["independent", "blind"])
def test_each_new_set_is_scored_separately_and_only_sources_are_given_to_the_model(group, monkeypatch):
    received = []

    def predict(speech, screen, terms):
        received.append((speech, screen, terms))
        return speech[0], []

    monkeypatch.setattr(suite, "predict", predict)
    outcome = suite.evaluate_independent(group)
    assert outcome["human_video_labels"] == 0 and list(outcome["fixture_sha256"]) == [group]
    assert outcome["all"]["cases"] == 48 and outcome["all"]["positives"] == 24
    assert outcome["all"]["unresolved_including_misses"] == 24
    assert outcome["all"]["candidate_recall"] == 0
    assert outcome["all"]["error_per_automatic_edit"] is None
    for part in ("visible", "no_screen"):
        assert outcome[part]["cases"] == 24 and outcome[part]["positives"] == 12
    cases = json.loads(suite.DATASET.with_name(f"transcript_entities_{group}.json").read_bytes())
    if group == "blind":
        assert received == [([r["raw"], *r["later"]], r["screen"], r["terms"]) for r in cases]
    else:
        assert received == [(r["speech"], r["screen"], r["glossary"]) for r in cases]


def test_reject_modified_blind_fixture(tmp_path, monkeypatch):
    (tmp_path / "transcript_entities_blind.json").write_text("[]")
    monkeypatch.setattr(suite, "DATASET", tmp_path / suite.DATASET.name)
    with pytest.raises(ValueError, match="blind"):
        suite.evaluate_independent("blind")
