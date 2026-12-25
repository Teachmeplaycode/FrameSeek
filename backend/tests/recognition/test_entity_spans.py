"""User-selected corrections use character offsets in the unedited tutorial sentence."""
from copy import deepcopy

import pytest

from modules.transcript import Segment, Transcript
from modules.transcript.entity_review import (
    _base, _editable, _hash, _key, apply_saved_choices, rebind_choices, restore_review,
)
from modules.tutorials.context_terms import ContextTerms, TermEntry, correct_segments
from tests.recognition.test_entity_review import act, api  # noqa: F401


def choice(row, source, target, *, status="accepted", last=False):
    text = _base(row)
    offset = text.rindex(source) if last else text.index(source)
    key = _key(row)
    return {"id": _hash(key, offset, source, target), "row": key, "start": row.start, "end": row.end,
            "offset": offset, "from": source, "to": target, "status": status, "revision": 1,
            "preview": text[:offset] + target + text[offset + len(source):], "evidence": [{"source": "glossary"}]}


def review(*items):
    return {"job_id": "terms", "revision": 1, "terms": [item["to"] for item in items], "items": list(items)}


def check_offsets(row):
    for change in row.corrections:
        if change["source"] == "entity":
            assert row.text.startswith(change["to"], change["offset"])


def test_growth_contraction_and_english_can_be_undone_independently_across_restarts(api):
    app, client, job = api
    raw = "🎓张三讲派森，也提到张三丰丰和月一。"
    row = Segment(6, 9, raw)
    edits = [("张三", "张三丰"), ("派森", "Visual Studio Code"), ("张三丰丰", "张三丰"), ("月一", "乐毅")]
    items = [choice(row, source, target, status="pending") for source, target in edits]
    job.transcript.segments = [row]
    job.transcript.entity_review = review(*items)
    assert app.store.save_transcript(job)
    assert not apply_saved_choices([row], job.transcript.entity_review)
    revision = 1
    for action, index, expected in [
        ("accept", 2, "🎓张三讲派森，也提到张三丰和月一。"),
        ("accept", 1, "🎓张三讲Visual Studio Code，也提到张三丰和月一。"),
        ("accept", 0, "🎓张三丰讲Visual Studio Code，也提到张三丰和月一。"),
        ("accept", 3, "🎓张三丰讲Visual Studio Code，也提到张三丰和乐毅。"),
        ("undo", 1, "🎓张三丰讲派森，也提到张三丰和乐毅。"),
        ("undo", 0, "🎓张三讲派森，也提到张三丰和乐毅。"),
        ("undo", 3, "🎓张三讲派森，也提到张三丰和月一。"),
        ("undo", 2, raw),
    ]:
        result = act(client, revision, action, items[index])
        revision += 1
        assert result["entity_review"]["revision"] == revision
        assert result["segments"][0]["text"] == expected
        app.jobs.clear()
        restored = app.store.restore(job.id, None, job.root).transcript
        assert restored.entity_review == result["entity_review"]
        saved = restored.segments[0]
        assert saved.text == expected and saved.original_text == raw and _base(saved) == raw
        check_offsets(saved)
        assert not apply_saved_choices([saved], restored.entity_review)
    assert not saved.corrections


@pytest.mark.parametrize("name", ["AI", "C++", "C#", "Node.js", "GPT-4o", "O'Reilly", "AT&T",
                                  "Visual Studio Code", "AC/DC", "my_project", "A" * 32])
def test_english_names_round_trip_only_after_confirmation(name):
    row = Segment(.5, 1.5, "🐍用派森写代码。")
    item = choice(row, "派森", name)
    saved = review(item)
    assert restore_review(saved, "terms") == saved
    assert apply_saved_choices([row], saved) == [row]
    assert row.text == f"🐍用{name}写代码。" and row.original_text == "🐍用派森写代码。"
    restored = Transcript.from_dict(Transcript("done", segments=[row], entity_review=saved).as_dict(), job_id="terms")
    assert restored.entity_review == saved and restored.segments == [row]
    row = restored.segments[0]
    assert apply_saved_choices([row], review({**item, "status": "undone"}))
    assert row.text == row.original_text == "🐍用派森写代码。" and not row.corrections


@pytest.mark.parametrize("target", ["张三丰", "VS", "C++", "Visual Studio Code"])
@pytest.mark.parametrize("status", ["pending", "rejected", "undone", "auto"])
def test_nonstandard_replacements_can_never_be_automatic(target, status):
    row = Segment(3, 4, "作者名叫张三。")
    proposal = review(choice(row, "张三", target, status=status))
    original = deepcopy(row)
    assert apply_saved_choices([row], proposal) == []
    assert row == original
    restored = restore_review(proposal, "terms")
    if status == "auto":
        assert restored.get("damaged") and not restored["items"]
    else:
        assert restored == proposal


def test_tutorial_spacing_before_and_after_a_confirmed_english_name_keeps_each_occurrence():
    raw = "🎬boolean modifier提到张三，用派森，再看boolean modifier，最后张三。"
    row = Segment(2, 5, raw)
    english = choice(row, "派森", "Boolean Modifier")
    second = choice(row, "张三", "张三丰", last=True)
    context = ContextTerms(terms=[TermEntry("BooleanModifier", "imported")])
    assert apply_saved_choices([row], review(second, english))
    assert correct_segments([row], context) == 1
    assert row.text == "🎬BooleanModifier提到张三，用Boolean Modifier，再看BooleanModifier，最后张三丰。"
    assert row.original_text == raw and _editable(row)
    check_offsets(row)
    assert correct_segments([row], context) == 0
    adjusted = rebind_choices([row], [english, second])
    assert all(not item.get("inactive") for item in adjusted)
    assert adjusted[1]["offset"] == _base(row).rindex("张三")
    # The next PCM patch arrives before tutorial normalization and slightly later.
    retry = Segment(2.03, 5.03, raw)
    rebound = rebind_choices([retry], adjusted)
    assert all(not item.get("inactive") for item in rebound)
    assert apply_saved_choices([retry], review(*rebound))
    assert retry.text == "🎬boolean modifier提到张三，用Boolean Modifier，再看boolean modifier，最后张三丰。"
    assert correct_segments([retry], context) == 1
    assert retry.text == row.text and retry.original_text == raw
    check_offsets(retry)
    undone = [{**item, "status": "undone"} for item in adjusted]
    assert apply_saved_choices([row], review(*undone))
    assert row.text == "🎬BooleanModifier提到张三，用派森，再看BooleanModifier，最后张三。"
    assert row.original_text == raw and [c["source"] for c in row.corrections] == ["imported", "imported"]


def test_rebinding_requires_unique_raw_speech_and_does_not_cross_to_a_similar_row():
    row = Segment(4, 7, "使用派森。")
    accepted = choice(row, "派森", "Python")
    for copies in [[Segment(4, 7, "改用派森。")], [Segment(44, 47, row.text)],
                   [Segment(4.02, 7.02, row.text), Segment(4.03, 7.03, row.text)]]:
        inactive, = rebind_choices(copies, [accepted])
        assert inactive["inactive"]
        assert not apply_saved_choices(copies, review(inactive))


def test_tutorial_replay_skips_the_same_letters_inside_a_longer_identifier():
    raw = "myboolean modifier，用派森，然后boolean modifier"
    row = Segment(1, 2, raw)
    item = choice(row, "派森", "Python")
    assert apply_saved_choices([row], review(item))
    assert correct_segments([row], ContextTerms(terms=[TermEntry("BooleanModifier", "imported")])) == 1
    assert row.text == "myboolean modifier，用Python，然后BooleanModifier"
    assert _editable(row)
    assert apply_saved_choices([row], review({**item, "status": "undone"}))
    assert row.text == "myboolean modifier，用派森，然后BooleanModifier" and row.original_text == raw


def test_two_conflicting_accepted_ranges_cannot_partially_apply():
    row = Segment(2, 6, "张三丰来了。")
    saved = review(choice(row, "张三", "张三丰"), choice(row, "三丰", "三锋"))
    assert not apply_saved_choices([row], saved)
    assert row.text == "张三丰来了。" and row.original_text is None and not row.corrections


def test_dropped_or_stale_decisions_cannot_silently_undo_a_confirmation():
    row = Segment(1, 2, "讲解派森。")
    accepted = {**choice(row, "派森", "Python"), "revision": 2}
    assert apply_saved_choices([row], {**review(accepted), "revision": 2})
    before = deepcopy(row)
    for later in [review(), review({**accepted, "revision": 1, "status": "undone"}),
                  {**review({**accepted, "status": "pending"}), "revision": 3}]:
        assert not apply_saved_choices([row], later)
        assert row == before
    undo = {**accepted, "status": "undone", "revision": 3}
    assert apply_saved_choices([row], {**review(undo), "revision": 3})
    assert row.original_text == row.text == "讲解派森。"


@pytest.mark.parametrize("field,value", [
    ("to", "张"), ("to", "张三丰丰"), ("to", "张" * 13), ("to", "A" * 33), ("to", "AI\n"),
    ("to", " A"), ("to", "C"), ("to", "C<script>"), ("to", "Python中"), ("to", None),
    ("from", "字"), ("from", "Python"), ("offset", True), ("offset", -1), ("preview", "错误位置"),
    ("inactive", []), ("revision", 2), ("evidence", -1), ("start", True), ("id", ""),
])
def test_invalid_span_data_is_never_applied(field, value):
    row = Segment(1, 3, "提到张三。")
    item = choice(row, "张三", "张三丰")
    item[field] = value
    if field == "to" and isinstance(value, str):
        item["preview"] = f"提到{value}。"
    saved = review(item)
    saved["terms"] = []
    assert restore_review(saved, "terms").get("damaged")
    before = deepcopy(row)
    assert not apply_saved_choices([row], saved)
    assert row == before


def test_inconsistent_offsets_and_damaged_metadata_do_not_undo_or_rewrite_other_layers():
    row = Segment(1, 4, "这里使用派森。")
    approved = choice(row, "派森", "Python")
    assert apply_saved_choices([row], review(approved))
    for corruption in [{"status": "auto"}, {"to": "Ruby"}, {"offset": -1}, {"offset": True}]:
        damaged = deepcopy(row)
        damaged.corrections[0].update(corruption)
        before = deepcopy(damaged)
        assert _base(damaged) is None and not _editable(damaged)
        assert not apply_saved_choices([damaged], review({**approved, "status": "undone"}))
        assert damaged == before
    before = deepcopy(row)
    assert not apply_saved_choices([row], {"damaged": True, "items": []})
    assert row == before
