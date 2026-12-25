"""Chapter projections of #318 edits must be reversible independently of the ASR layer."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from modules.chapters import Chapter, load, save, semantic
from modules.chapters.task import write_record
from tests.recognition.test_entity_review import act, api  # noqa: F401


def cached(app, job, title, summary):
    app.store.save_screentext(job)
    record = save(job.root, "done", [Chapter(0, 30, title, summary), Chapter(30, 125, "其他", "十月一日")])
    record = semantic.attach(record, job.transcript.segments, job.screentext.segments)
    record["_inputs"] = app.chapter_service.inputs(job)["signature"]
    return write_record(job.root, record)


def candidates(client):
    review = act(client, 0, terms=["乐毅", "胡服骑射"])["entity_review"]
    return {i["to"]: i for i in review["items"]}


@pytest.mark.parametrize("title,summary,expected", [
    ("乐毅", "乐毅是战国将领", ("乐毅", "乐毅是战国将领")),
    ("十月一日的讲座", "十月一日的讲座介绍了月一", ("十月一日的讲座", "十月一日的讲座介绍了乐毅")),
    ("将领月一", "月一也曾被写成乐毅", ("将领乐毅", "乐毅也曾被写成乐毅")),
])
def test_edit_only_matching_terms_and_undo_only_its_own_changes(api, monkeypatch, title, summary, expected):
    app, client, job = api
    job.screentext.segments.clear()
    before = cached(app, job, title, summary)
    name = candidates(client)["乐毅"]
    emitted = []
    monkeypatch.setattr(job, "on_material_change",
                        lambda j: emitted.append(load(j.root)["chapters"][0]["index_version"]), raising=False)
    monkeypatch.setattr(app.chapter_service, "start", lambda _: pytest.fail("unnecessary full rebuild"))
    select = semantic.select_quote

    def affected_only(title, rows, *args, **kwargs):
        assert title != "其他"
        assert all(row.start < 30 for row in rows)
        return select(title, rows, *args, **kwargs)

    monkeypatch.setattr(semantic, "select_quote", affected_only)
    act(client, 1, "accept", name)
    record = load(job.root)
    first, other = record["chapters"]
    assert (first["title"], first["summary"]) == expected
    assert first["index_version"] != before["chapters"][0]["index_version"]
    assert other == before["chapters"][1]
    response = client.get("/api/link-jobs/terms/chapters").json()
    assert not response["updating"] and "_entity_fields" not in response
    assert response["chapters"] == record["chapters"]
    app.jobs.clear()  # A restart cannot turn undo into a global reverse substitution.
    act(client, 2, "undo", name)
    assert load(job.root)["chapters"] == before["chapters"]
    assert emitted == [before["chapters"][0]["index_version"], first["index_version"]]


def test_out_of_order_undo_and_later_manual_edits(api):
    app, client, job = api
    job.screentext.segments.clear()
    cached(app, job, "月一与胡夫奇舍", "月一推广胡夫奇舍")
    items = candidates(client)
    act(client, 1, "accept", items["乐毅"])
    act(client, 2, "accept", items["胡服骑射"])
    assert load(job.root)["chapters"][0]["title"] == "乐毅与胡服骑射"
    act(client, 3, "undo", items["乐毅"])
    record = load(job.root)
    assert record["chapters"][0]["title"] == "月一与胡服骑射"
    record["chapters"][0]["title"] = "手动核实了胡服骑射"
    write_record(job.root, record)
    act(client, 4, "undo", items["胡服骑射"])
    first = load(job.root)["chapters"][0]
    assert first["title"] == "手动核实了胡服骑射"
    assert first["summary"] == "月一推广胡夫奇舍"


def test_concurrent_poll_must_not_schedule_a_model_or_overwrite_a_local_correction(api, monkeypatch):
    app, client, job = api
    job.screentext.segments.clear()
    cached(app, job, "月一", "月一是战国将领")
    name = candidates(client)["乐毅"]
    service = app.chapter_service
    starts = []
    monkeypatch.setattr(service, "start", lambda _: starts.append(True))
    attach = semantic.attach
    entered, proceed = Event(), Event()

    def blocked(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert proceed.wait(5)
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", blocked)
    with ThreadPoolExecutor(1) as pool:
        result = pool.submit(act, client, 1, "accept", name)
        try:
            assert entered.wait(5)
            response = client.get("/api/link-jobs/terms/chapters").json()
            assert response["updating"] and not starts
        finally:
            proceed.set()
        assert not result.result().get("index_pending")
    assert load(job.root)["chapters"][0]["title"] == "乐毅"
    assert not client.get("/api/link-jobs/terms/chapters").json()["updating"] and not starts


@pytest.mark.parametrize("intervention", ["delete", "replace", "manual"])
def test_slow_edit_does_not_overwrite_a_newer_record(api, monkeypatch, intervention):
    app, client, job = api
    job.screentext.segments.clear()
    cached(app, job, "月一", "将领")
    name = candidates(client)["乐毅"]
    attach = semantic.attach

    def superseded(*args, **kwargs):
        if intervention == "delete":
            app.chapter_service.remove(job.id)
            (job.root / "chapters.json").unlink()
        else:
            if intervention == "replace":
                app.chapter_service.builds[job.id] = 1
            save(job.root, "done", [Chapter(0, 125, "新标题", "用户修订")])
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", superseded)
    response = act(client, 1, "accept", name)
    if intervention == "delete":
        assert load(job.root) is None
    else:
        assert load(job.root)["chapters"][0]["title"] == "新标题"
        if intervention == "manual":
            assert response.get("index_pending")


def test_same_spelling_for_different_people_cannot_authorize_a_chapter_wide_edit(api):
    from modules.transcript import Segment

    app, client, job = api
    job.screentext.segments.clear()
    job.transcript.segments.insert(2, Segment(24, 27, "另一位讲者名叫月一。"))
    cached(app, job, "月一", "介绍月一")
    review = act(client, 0, terms=["乐毅", "岳义"])["entity_review"]
    items = {(i["start"], i["to"]): i for i in review["items"]}
    act(client, 1, "accept", items[18, "乐毅"])
    assert load(job.root)["chapters"][0]["title"] == "月一"
    act(client, 2, "accept", items[24, "岳义"])
    assert "乐毅" in job.transcript.segments[1].text and "岳义" in job.transcript.segments[2].text
    assert load(job.root)["chapters"][0]["title"] == "月一"


def test_poll_started_before_an_edit_never_restores_a_stale_index(api, monkeypatch):
    app, client, job = api
    job.screentext.segments.clear()
    cached(app, job, "月一", "将领")
    name = candidates(client)["乐毅"]
    attach = semantic.attach
    entered, proceed = Event(), Event()

    def blocked(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            assert proceed.wait(5)
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", blocked)
    with ThreadPoolExecutor(1) as pool:
        poll = pool.submit(client.get, "/api/link-jobs/terms/chapters")
        try:
            assert entered.wait(5)
            assert not act(client, 1, "accept", name).get("index_pending")
        finally:
            proceed.set()
        response = poll.result().json()
    assert response["chapters"][0]["title"] == "乐毅"
    assert load(job.root)["chapters"] == response["chapters"]


def test_filtered_quotations_are_not_marked_indexed_if_local_reindexing_fails(api, monkeypatch):
    app, client, job = api
    job.screentext.segments.clear()
    before = cached(app, job, "月一", "将领")
    name = candidates(client)["乐毅"]

    def unavailable(*args, **kwargs):
        raise RuntimeError("synthetic index failure")

    monkeypatch.setattr(semantic, "index_chapters", unavailable)
    response = act(client, 1, "accept", name)
    assert response.get("index_pending")
    assert job.transcript.segments[1].text == "这位将领就是乐毅。"
    assert load(job.root)["chapters"] == before["chapters"]


def test_slow_poll_reindex_does_not_overwrite_a_newer_manual_edit(api, monkeypatch):
    app, client, job = api
    job.screentext.segments.clear()
    cached(app, job, "月一", "将领")
    name = candidates(client)["乐毅"]
    act(client, 1, "accept", name)
    record = load(job.root)
    record.pop("_index")
    write_record(job.root, record)
    attach = semantic.attach

    def overwrite(*args, **kwargs):
        newer = load(job.root)
        newer["chapters"][0]["title"] = "手动改过的新标题"
        write_record(job.root, newer)
        return attach(*args, **kwargs)

    monkeypatch.setattr(semantic, "attach", overwrite)
    response = client.get("/api/link-jobs/terms/chapters").json()
    assert load(job.root)["chapters"][0]["title"] == "手动改过的新标题"
    assert response["chapters"] == load(job.root)["chapters"]


def test_uppercase_numerals_protect_dates_without_suppressing_a_same_chapter_name(api):
    from modules.transcript import Segment

    app, client, job = api
    job.screentext.segments.clear()
    before = cached(app, job, "拾月一开课", "拾月一的讲座介绍了月一")
    name = candidates(client)["乐毅"]
    act(client, 1, "accept", name)
    first = load(job.root)["chapters"][0]
    assert (first["title"], first["summary"]) == ("拾月一开课", "拾月一的讲座介绍了乐毅")
    act(client, 2, "undo", name)
    assert load(job.root)["chapters"] == before["chapters"]
    # A date in the raw speech cannot count as an unresolved occurrence of the name.
    job.transcript.segments.insert(2, Segment(25, 27, "拾月一开课"))
    act(client, 3, "accept", name)
    assert load(job.root)["chapters"][0]["summary"] == "拾月一的讲座介绍了乐毅"


@pytest.mark.parametrize("invalid", [None, {"source": "entity"}, {"source": "entity", "from": [], "to": "乐毅"}])
def test_malformed_neighbor_cannot_block_the_index_or_authorize_its_own_edit(api, invalid):
    app, client, job = api
    job.screentext.segments.clear()
    job.transcript.segments[0].corrections = [invalid]
    before = cached(app, job, "月一", "将领月一")
    name = candidates(client)["乐毅"]
    result = act(client, 1, "accept", name)
    assert not result.get("index_pending")
    assert load(job.root)["chapters"][0]["title"] == "乐毅"
    assert job.transcript.segments[0].corrections == [invalid]
    act(client, 2, "undo", name)
    assert load(job.root)["chapters"] == before["chapters"]


def test_boundary_edit_and_undo_use_the_semantic_index_precision_across_restart(api):
    from modules.transcript import Segment

    app, client, job = api
    job.screentext.segments.clear()
    app.store.save_screentext(job)
    job.transcript.segments[1] = Segment(29.999, 31, "将领月一")
    record = save(job.root, "done", [Chapter(0, 30, "月一", ""), Chapter(30, 125, "将领月一", "介绍月一")])
    before = write_record(job.root, semantic.attach(record, job.transcript.segments))
    name = candidates(client)["乐毅"]
    act(client, 1, "accept", name)
    first, second = load(job.root)["chapters"]
    assert first == before["chapters"][0]
    assert second["title"] == "将领乐毅" and second["summary"] == "介绍乐毅"
    assert job.transcript.segments[1].start == 29.999
    app.jobs.clear()
    act(client, 2, "undo", name)
    assert load(job.root)["chapters"] == before["chapters"]
