"""Persistence boundaries between the ASR writer, tutorial spellings and #318."""
from copy import deepcopy
import builtins
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

import pytest

from modules.store import SessionStore
from modules.transcript import Segment, Transcript
from modules.transcript import entity_review
from modules.transcript.diagnostics import Run
from modules.tutorials.context_terms import TermEntry, correct_segments
from tests.recognition.test_entity_review import act, api  # noqa: F401


def second_connection(store):
    return SessionStore(Path(store.db.execute("PRAGMA database_list").fetchone()[2]))


def test_simultaneous_upgrade_preserves_the_old_transcript_and_adds_one_material_revision(tmp_path):
    from tests.recognition.test_entity_review import media

    path = tmp_path / "legacy.sqlite"
    with closing(SessionStore(path)) as store:
        job = media(tmp_path / "terms")
        store.create(job, "fixture")
        store.add_message(job.id, "user", "旧记录")
        with store.db:
            store.db.execute("DROP TABLE overview_versions")
            store.db.execute("ALTER TABLE sessions DROP COLUMN material_revision")
    barrier = Barrier(4, timeout=10)

    def open_legacy(_):
        barrier.wait()
        with closing(SessionStore(path)) as connection:
            restored = connection.restore(job.id, None, job.root)
            assert restored.material_revision == 0
            assert restored.transcript.segments == job.transcript.segments
            assert connection.messages(job.id)[0]["content"] == "旧记录"
            assert not connection.overviews(job.id)
            assert connection.get(job.id).keys().count("material_revision") == 1

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(open_legacy, range(4)))


def test_old_process_cannot_save_over_a_different_asr_run_at_revision_zero(api):
    app, client, job = api
    other = second_connection(app.store)
    try:
        newer = other.restore(job.id, None, job.root)
        newer.transcript = Transcript("done", segments=[Segment(9, 10, "其他批次")], diagnostics=Run(job.id))
        other.save_transcript(newer)
        act(client, 0, terms=["胡服骑射"], expected=409)
        restored = other.restore(job.id, None, job.root)
        assert restored.transcript.diagnostics.run_id == newer.transcript.diagnostics.run_id
        assert restored.transcript.segments[0].text == "其他批次"
        assert not restored.context_terms.entity_terms
    finally:
        other.close()


def test_late_checkpoints_and_glossary_writes_do_not_erase_a_human_decision(api):
    app, client, job = api
    other = second_connection(app.store)
    try:
        stale = other.restore(job.id, None, job.root)
        choice = act(client, 0, terms=["乐毅"])["entity_review"]
        target = next(i for i in choice["items"] if i["to"] == "乐毅")
        accepted = act(client, 1, "accept", target)["entity_review"]
        assert not other.save_transcript(stale)
        assert not other.save_context_terms(stale)
        assert not other.save_screentext(stale)
        fresh = app.store.restore(job.id, None, job.root)
        assert fresh.transcript.entity_review == accepted
        assert fresh.context_terms.entity_terms == ["乐毅"]
        assert "乐毅" in fresh.transcript.segments[1].text
        assert other.save_transcript(fresh)
    finally:
        other.close()


def test_missing_offline_dictionary_does_not_break_playback_or_raw_text(api, monkeypatch):
    app, client, job = api
    original = builtins.__import__
    before = deepcopy(job.transcript.as_dict())

    def missing(name, *args, **kwargs):
        if name.split(".")[0] == "pypinyin":
            raise ModuleNotFoundError("pypinyin", name=name)
        return original(name, *args, **kwargs)

    entity_review._sounds.cache_clear()
    monkeypatch.setattr(builtins, "__import__", missing)
    client.portal.call(app.entity_service.automatic, job)
    assert "pypinyin" in act(client, 0, terms=["乐毅"], expected=503)["detail"]
    assert client.get("/api/link-jobs/terms/transcript").json() == before
    assert not app.busy(job)


def test_english_normalization_after_a_streamed_edit_keeps_undo_at_the_correct_character(api):
    app, client, job = api
    original = "boolean modifier里提到月一"
    job.transcript.segments = [Segment(18, 21, original)]
    job.screentext.segments.clear()
    review = act(client, 0, terms=["乐毅"])["entity_review"]
    item = review["items"][0]
    act(client, 1, "accept", item)
    # Streaming replays the original PCM segment before #168 normalizes English at ASR completion.
    app.entity_service.prepare(job)
    job.transcript.segments = [Segment(18, 21, original)]
    job.apply_transcript_choices(job.transcript.segments)
    job.context_terms.terms = [TermEntry("BooleanModifier", "imported")]
    assert correct_segments(job.transcript.segments, job.context_terms) == 1
    assert job.transcript.segments[0].text == "BooleanModifier里提到乐毅"
    client.portal.call(app.entity_service.automatic, job)
    rebound = job.transcript.entity_review
    assert not rebound["items"][0].get("inactive")
    act(client, rebound["revision"], "undo", item)
    assert job.transcript.segments[0].text == "BooleanModifier里提到月一"
    assert job.transcript.segments[0].original_text == original


@pytest.mark.parametrize("corruption", ["item", "offset", "evidence", "terms"])
def test_damaged_suggestion_does_not_block_reading_or_rebind_to_another_utterance(api, corruption):
    _, client, job = api
    act(client, 0, terms=["乐毅"])
    snapshot = deepcopy(job.transcript.as_dict())
    review = snapshot["entity_review"]
    if corruption == "terms":
        review["terms"] = "乐毅"
    elif corruption == "item":
        review["items"].append(None)
    else:
        review["items"][0][corruption] = -1
    restored = Transcript.from_dict(snapshot, job_id=job.id)
    assert restored.segments[1].text == job.transcript.segments[1].text
    assert not restored.entity_review.get("items")
    assert restored.entity_review["revision"] == review["revision"]  # still safe to compare-and-swap


def test_a_manual_edit_without_separate_raw_text_cannot_be_automatically_replaced(api):
    app, client, job = api
    row = job.transcript.segments[0]
    row.corrections = [{"source": "manual", "from": "旧名", "to": "胡夫奇舍"}]
    job.context_terms.entity_terms = ["胡服骑射"]
    client.portal.call(app.entity_service.automatic, job)
    assert job.transcript.segments[0].text == "赵武灵王推行胡夫奇舍。"
    assert not any(i["start"] == row.start for i in job.transcript.entity_review.get("items", ()))


@pytest.mark.parametrize("record", [
    None, {"source": "entity"}, {"source": "entity", "offset": -1, "from": "月一", "to": "乐毅"},
    {"source": "entity", "offset": "0", "from": "月一", "to": "乐毅"},
    {"source": "entity", "offset": 0, "from": [], "to": "乐毅"},
    {"source": "imported", "from": 1, "to": "示例"},
])
def test_malformed_correction_keeps_the_saved_sentence_and_allows_other_rows(record):
    row = Segment(0, 2, "乐毅", original_text="月一", corrections=[record])
    intact = Segment(5, 8, "将领名叫月一")
    copy = deepcopy(row)
    assert entity_review.apply_saved_choices([row], {}) == []
    found = entity_review.inspect_entities([row, intact], [], ["乐毅"])
    assert [item["start"] for item in found] == [5]
    assert row == copy


def test_scan_limit_is_visible_and_does_not_starve_later_candidates(api):
    app, client, job = api
    n = entity_review.MAX_ITEMS
    job.transcript.segments = [Segment(i * .4, i * .4 + .3, "名叫月一") for i in range(n + 1)]
    job.screentext.segments.clear()
    first = act(client, 0, terms=["乐毅"])["entity_review"]
    assert first["truncated"] and len(first["items"]) == n
    second = act(client, first["revision"], "reject", first["items"][0])["entity_review"]
    assert second["truncated"]
    final = act(client, second["revision"], terms=["乐毅"])["entity_review"]
    assert not final.get("truncated") and len(final["items"]) == n + 1
    assert final["items"][0]["status"] == "rejected" and final["items"][-1]["start"] == n * .4
    assert app.store.restore(job.id, None, job.root).transcript.entity_review == final
