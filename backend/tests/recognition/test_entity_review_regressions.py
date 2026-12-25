"""#318 regressions at the public API, persistence and automatic rescan boundaries."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import pytest

from modules.screentext import Caption
from modules.transcript import Segment, entity_router
from modules.tutorials.context_terms import TermEntry, correct_segments
from tests.recognition.test_entity_review import act, api, media, scan  # noqa: F401


TRANSCRIPT = "/api/link-jobs/terms/transcript"
ORIGINAL = "赵武灵王推行胡夫奇舍。"
CORRECTED = "赵武灵王推行胡服骑射。"


def _during_scan(monkeypatch, intervene):
    """Change an input once the worker has computed its result but before the event loop can save it."""
    scan = entity_router._scan

    def intercepted(*args, **kwargs):
        result = scan(*args, **kwargs)
        intervene()
        return result

    monkeypatch.setattr(entity_router, "_scan", intercepted)


def _review(client, *terms):
    return act(client, 0, terms=list(terms))["entity_review"]


def _rescan(api):
    app, client, job = api
    client.portal.call(app.entity_service.automatic, job)
    return job.transcript.entity_review


def test_read_only_sample_hides_unpublished_terms_and_decisions(api, monkeypatch):
    app, client, job = api
    review = _review(client, "胡服骑射", "未公开术语")
    assert client.get(TRANSCRIPT).json()["entity_review"] == review
    monkeypatch.setattr(app, "mine", lambda _: False)
    response = client.get(TRANSCRIPT)
    result = response.json()
    assert response.status_code == 200 and result["read_only"]
    assert "entity_review" not in result and "未公开术语" not in response.text
    act(client, review["revision"], terms=[], expected=403)
    assert app.store.restore(job.id, None, job.root).transcript.entity_review == review


@pytest.mark.parametrize("when", ["scan", "commit"])
def test_reassignment_prevents_old_owner_from_publishing_or_saving_a_scan(api, monkeypatch, when):
    app, client, job = api
    owner = app.store.owner(job.id)
    monkeypatch.setattr(app, "mine", lambda key: app.store.owner(key) == owner)

    def transfer():
        assert app.store.reassign(owner, "another-fixture") == 1

    if when == "scan":
        _during_scan(monkeypatch, transfer)
    else:
        # The ownership check and update must agree even after the last API-level check.
        save = app.store.save_entity_review

        def transferred(*args, **kwargs):
            transfer()
            return save(*args, **kwargs)

        monkeypatch.setattr(app.store, "save_entity_review", transferred)

    act(client, 0, terms=["胡服骑射"], expected=403 if when == "scan" else 409)
    assert not job.events
    for state in (job, app.store.restore(job.id, None, job.root)):
        assert not state.context_terms.entity_terms and not state.transcript.entity_review
        assert state.transcript.segments[0].text == ORIGINAL


@pytest.mark.parametrize("change", ["caption", "speech", "new-run"])
def test_async_scan_does_not_commit_after_the_evidence_changes(api, monkeypatch, change):
    app, client, job = api

    def supersede():
        if change == "caption":
            job.screentext.segments[0].text = ORIGINAL
        elif change == "speech":
            job.transcript.segments[0].text = "已经人工核实。"
        else:
            job.transcript.segments = [Segment(6, 9, "重新抓取的语音。")]

    _during_scan(monkeypatch, supersede)
    act(client, 0, terms=["胡服骑射"], expected=409)
    expected = {"caption": ORIGINAL, "speech": "已经人工核实。", "new-run": "重新抓取的语音。"}
    assert job.transcript.segments[0].text == expected[change]
    assert not job.transcript.entity_review and not job.context_terms.entity_terms
    assert not app.store.restore(job.id, None, job.root).transcript.entity_review


def test_import_stays_busy_until_both_overlapping_automatic_scans_finish(api, monkeypatch):
    app, client, job = api
    job.screentext.segments.clear()
    job.context_terms.entity_terms = ["胡服骑射"]
    scan = entity_router._scan

    async def scenario():
        loop = asyncio.get_running_loop()
        started = [asyncio.Event(), asyncio.Event()]
        release = [Event(), Event()]

        def paused(*args, **kwargs):
            index = int(started[0].is_set())
            loop.call_soon_threadsafe(started[index].set)
            assert release[index].wait(10)
            return scan(*args, **kwargs)

        monkeypatch.setattr(entity_router, "_scan", paused)
        workers = [asyncio.create_task(app.entity_service.automatic(job))]
        try:
            await asyncio.wait_for(started[0].wait(), 5)
            assert app.busy(job)
            # OCR completes while the scan triggered by ASR is still reading older evidence.
            job.screentext.segments = [Caption(6, 9, CORRECTED, "bottom")]
            workers.append(asyncio.create_task(app.entity_service.automatic(job)))
            release[0].set()
            await asyncio.wait_for(workers[0], 5)
            await asyncio.wait_for(started[1].wait(), 5)
            assert app.busy(job)  # the event stream must still deliver the new revision
        finally:
            for event in release:
                event.set()
            await asyncio.gather(*workers)
        assert not app.busy(job)
        assert job.events[-1]["entity_revision"] == job.transcript.entity_review["revision"]
        assert job.transcript.segments[0].text == CORRECTED

    client.portal.call(scenario)


def test_only_one_concurrent_decision_on_a_revision_can_win(api):
    app, client, job = api
    job.screentext.segments.clear()
    review = _review(client, "胡服骑射")
    gate = Barrier(2)

    def choose(action):
        gate.wait(timeout=5)
        return client.post(TRANSCRIPT + "/entities", json={
            "action": action, "revision": review["revision"], "id": review["items"][0]["id"],
        })

    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(choose, ["accept", "reject"]))
    assert sorted(reply.status_code for reply in replies) == [200, 409]
    winner = next(reply.json()["entity_review"] for reply in replies if reply.status_code == 200)
    saved = app.store.restore(job.id, None, job.root)
    assert winner["revision"] == review["revision"] + 1
    assert winner == job.transcript.entity_review == saved.transcript.entity_review
    expected = CORRECTED if winner["items"][0]["status"] == "accepted" else ORIGINAL
    assert saved.transcript.segments[0].text == job.transcript.segments[0].text == expected


def test_distinct_sentences_with_identical_times_have_independent_choices(api):
    app, client, job = api
    job.screentext.segments.clear()
    first, second = "这位将领就是月一。", "另一位作者叫月一。"
    job.transcript.segments = [Segment(18, 21, first), Segment(18, 21, second)]
    review = _review(client, "乐毅")
    choices = {i["preview"]: i for i in review["items"]}
    name = choices["这位将领就是乐毅。"]
    assert name["id"] != choices["另一位作者叫乐毅。"]["id"]
    accepted = act(client, review["revision"], "accept", name)
    assert [row["text"] for row in accepted["segments"]] == ["这位将领就是乐毅。"]
    assert job.transcript.segments[1].text == second and not job.transcript.segments[1].corrections
    app.jobs.clear()
    act(client, accepted["entity_review"]["revision"], "undo", name)
    assert [row["text"] for row in client.get(TRANSCRIPT).json()["segments"]] == [first, second]


@pytest.mark.parametrize("action,status", [("accept", "accepted"), ("reject", "rejected"), ("undo", "undone")])
def test_retry_keeps_human_choice_after_small_time_shift_even_with_late_captions(api, action, status):
    _, client, job = api
    if action != "undo":
        job.screentext.segments.clear()
    review = _review(client, "胡服骑射")
    item = next(i for i in review["items"] if i["to"] == "胡服骑射")
    act(client, review["revision"], action, item)
    job.transcript.segments = [Segment(6.03, 9.03, ORIGINAL)]
    if action != "accept":
        job.screentext.segments = [Caption(6, 9, CORRECTED, "bottom")]
    result = _rescan(api)
    active = [i for i in result["items"] if not i.get("inactive")]
    assert [(i["status"], i["start"], i["end"]) for i in active] == [(status, 6.03, 9.03)]
    assert job.transcript.segments[0].text == (CORRECTED if action == "accept" else ORIGINAL)


def test_missing_window_does_not_transfer_a_choice_to_new_speech_or_a_distant_repeat(api):
    _, client, job = api
    job.screentext.segments.clear()
    review = _review(client, "胡服骑射")
    choice = review["items"][0]
    act(client, review["revision"], "accept", choice)
    changed = "本次讲解胡夫奇舍。"
    job.transcript.segments = [Segment(6, 9, changed), Segment(100, 103, ORIGINAL)]
    missing = _rescan(api)
    assert [row.text for row in job.transcript.segments] == [changed, ORIGINAL]
    assert next(i for i in missing["items"] if i["id"] == choice["id"])["inactive"]
    act(client, missing["revision"], "undo", choice, expected=409)
    job.transcript.segments = [Segment(6, 9, ORIGINAL), Segment(100, 103, ORIGINAL)]
    _rescan(api)
    assert [row.text for row in job.transcript.segments] == [CORRECTED, ORIGINAL]


def test_ambiguous_retry_cannot_override_a_rejection_with_two_automatic_edits(api):
    _, client, job = api
    job.screentext.segments.clear()
    review = _review(client, "胡服骑射")
    act(client, review["revision"], "reject", review["items"][0])
    job.transcript.segments = [Segment(6.03, 9.03, ORIGINAL), Segment(6.04, 9.04, ORIGINAL)]
    job.screentext.segments = [Caption(6, 9, CORRECTED, "bottom")]
    result = _rescan(api)
    assert all(row.text == ORIGINAL for row in job.transcript.segments)
    assert not any(i["status"] == "auto" for i in result["items"])


def test_manual_edit_with_same_original_text_cannot_be_overwritten_by_a_pending_choice(api):
    _, client, job = api
    job.screentext.segments.clear()
    review = _review(client, "胡服骑射")
    manual = Segment(6, 9, "用户修订了胡夫奇舍。", original_text=ORIGINAL,
                     corrections=[{"source": "manual", "from": "赵武灵王推行", "to": "用户修订了"}])
    job.transcript.segments = [manual]
    act(client, review["revision"], "accept", review["items"][0], expected=409)
    job.screentext.segments = [Caption(6, 9, "用户修订了胡服骑射。", "bottom")]
    _rescan(api)
    assert job.transcript.segments[0].text == "用户修订了胡夫奇舍。"
    assert [c["source"] for c in job.transcript.segments[0].corrections] == ["manual"]


@pytest.mark.parametrize("already_accepted", [True, False])
def test_late_tutorial_normalization_realigns_an_entity_or_requires_a_rescan(api, already_accepted):
    _, client, job = api
    original = "boolean modifier里提到月一"
    job.screentext.segments.clear()
    job.transcript.segments = [Segment(18, 21, original)]
    review = _review(client, "乐毅")
    choice = review["items"][0]
    if already_accepted:
        act(client, review["revision"], "accept", choice)
        job.transcript.segments = [Segment(18, 21, original)]
    job.context_terms.terms = [TermEntry("BooleanModifier", "imported")]
    assert correct_segments(job.transcript.segments, job.context_terms) == 1
    assert job.transcript.segments[0].text == "BooleanModifier里提到月一"
    if already_accepted:
        review = _rescan(api)
    else:
        response = client.post(TRANSCRIPT + "/entities", json={
            "action": "accept", "id": choice["id"], "revision": review["revision"],
        })
        if response.status_code == 409:
            assert job.transcript.entity_review == review
            fresh = act(client, review["revision"])["entity_review"]
            review = act(client, fresh["revision"], "accept", fresh["items"][0])["entity_review"]
        else:
            assert response.status_code == 200
            review = response.json()["entity_review"]
    after = job.transcript.segments[0]
    assert after.text == "BooleanModifier里提到乐毅" and after.original_text == original
    accepted = next(item for item in review["items"] if item["status"] == "accepted")
    assert accepted["offset"] == after.text.index("乐毅")
    act(client, review["revision"], "undo", accepted)
    undone = job.transcript.segments[0]
    assert undone.text == "BooleanModifier里提到月一" and undone.original_text == original
    assert [c["source"] for c in undone.corrections] == ["imported"]


def test_conflicting_bottom_caption_can_veto_even_a_glossary_backed_long_term(tmp_path):
    job = media(tmp_path)
    job.screentext.segments.append(Caption(6, 9, "赵武灵王推行政治革新", "bottom"))
    candidates = [i for i in scan(job, ["胡服骑射"]) if i["to"] == "胡服骑射"]
    assert candidates and all(i["status"] == "pending" and i["conflict"] for i in candidates)
