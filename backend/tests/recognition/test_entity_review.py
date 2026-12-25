"""Development cases for #318. Independent fixtures are scored only by the separate evaluator."""
import asyncio

from fastapi.testclient import TestClient
import pytest

from modules.chapters import Chapter, load, save, semantic
from modules.chapters.task import write_record
from modules.frames import FrameJob
from modules.screentext import ScreenText
from modules.screentext.merge import Caption
from modules.transcript import Segment, Transcript
from modules.tutorials.context_terms import TermEntry, correct_segments
from modules.video_source import ResolvedVideo


def media(root):
    job = FrameJob("terms", ResolvedVideo("local", "fixture", "local://fixture", "讲解", 125, []),
                   None, root, count=5)
    job.transcript = Transcript("done", segments=[
        Segment(6, 9, "赵武灵王推行胡夫奇舍。"), Segment(18, 21, "这位将领就是月一。"),
        Segment(36, 40, "约在十月一日见面。"), Segment(99, 101, "下一章介绍基础操作。")])
    job.screentext = ScreenText("done", segments=[
        Caption(6, 9, "赵武灵王推行胡服骑射", "bottom"), Caption(18, 21, "这位将领就是乐毅", "bottom")])
    return job


def scan(job, words=()):
    from modules.transcript.entity_review import inspect_entities
    return inspect_entities(job.transcript.segments, job.screentext.segments, list(words))


def test_candidates_need_evidence_and_dates_are_protected(tmp_path):
    job = media(tmp_path)
    bare = scan(job)
    assert any("胡服骑射" in item["preview"] for item in bare)
    assert any("乐毅" in item["preview"] for item in bare)
    assert not any(item["start"] == 36 for item in scan(job, ["乐毅"]))
    job.screentext.segments.clear()
    assert not scan(job)
    suggestions = scan(job, ["胡服骑射", "乐毅"])
    assert {s["to"] for s in suggestions} == {"胡服骑射", "乐毅"}
    assert all(s["status"] == "pending" for s in suggestions)
    assert not any(s.original_text for s in job.transcript.segments)


def test_conflicting_same_time_sources_and_homophones_do_not_auto_replace(tmp_path):
    job = media(tmp_path)
    job.screentext.segments.append(Caption(18, 20, "这位将领就是岳义", "bottom"))
    names = [item for item in scan(job, ["乐毅"]) if item["start"] == 18]
    assert {item["to"] for item in names} >= {"乐毅", "岳义"}
    assert all(item["status"] == "pending" and item["conflict"] for item in names)
    job.screentext.segments = [Caption(18, 20, "这位将领就是月一", "bottom")]
    assert all(item["status"] == "pending" for item in scan(job, ["乐毅"]))
    job.screentext.segments = [Caption(70, 72, "这位将领就是乐毅", "bottom")]
    assert not any(item["start"] == 18 for item in scan(job))


def test_distinct_occurrences_and_asr_not_duplicate_votes(tmp_path):
    job = media(tmp_path)
    job.screentext.segments.clear()
    job.transcript.segments += [Segment(45, 46, "乐毅在此出现"), Segment(86, 88, "后来乐毅离开")]
    items = scan(job)
    candidate = next(item for item in items if item["start"] == 18 and item["to"] == "乐毅")
    assert candidate["status"] == "pending"
    assert [p["start"] for p in candidate["evidence"] if p["source"] == "repeat"] == [45, 86]
    job.transcript.segments[-1].start = 45
    assert not [i for i in scan(job) if i["start"] == 18]
    job.transcript.segments[-1] = Segment(86, 88, "后来乐毅离开", original_text="后来月一离开")
    assert not [i for i in scan(job) if i["start"] == 18]


@pytest.fixture
def api(isolated_app, monkeypatch):
    app = isolated_app
    with TestClient(app.app) as client:
        job = media(app.DATA_DIR / "terms")
        app.jobs[job.id] = job
        app.store.create(job, "fixture")
        monkeypatch.setattr(app, "get_task_llm", lambda *a: pytest.fail("entity review used a model"))
        yield app, client, job


def act(client, revision, action="scan", item=None, terms=None, expected=200):
    data = {"revision": revision, "action": action}
    if item:
        data["id"] = item["id"]
    if terms is not None:
        data["terms"] = terms
    response = client.post("/api/link-jobs/terms/transcript/entities", json=data)
    assert response.status_code == expected, response.text
    return response.json()


def test_confirm_reject_undo_survive_late_ocr_and_retry_without_changing_original_or_other_chapters(api):
    app, client, job = api
    rec = save(job.root, "done", [Chapter(0, 60, "胡夫奇舍", ""), Chapter(60, 125, "基础操作", "")])
    rec = semantic.attach(rec, [(s.start, s.end, s.text) for s in job.transcript.segments])
    write_record(job.root, rec)
    original = [s.text for s in job.transcript.segments]
    data = act(client, 0, terms=["胡服骑射", "乐毅"])
    review = data["entity_review"]
    automatic = next(item for item in review["items"] if item["to"] == "胡服骑射")
    assert automatic["status"] == "auto" and automatic["revision"] == review["revision"]
    assert {e["source"] for e in automatic["evidence"]} >= {"glossary", "screen"}
    assert job.transcript.segments[0].text == "赵武灵王推行胡服骑射。"
    assert job.transcript.segments[0].original_text == original[0]
    assert [(s["start"], s["end"]) for s in data["segments"]] == [(6, 9)]
    assert job.transcript.segments[1].text == original[1]  # two-character names require user review
    chapters = load(job.root)["chapters"]
    assert chapters[0]["index_version"] != rec["chapters"][0]["index_version"]
    assert chapters[1] == rec["chapters"][1]
    assert chapters[0]["title"] == "胡服骑射"
    name = next(item for item in review["items"] if item["to"] == "乐毅")
    assert name["status"] == "pending"
    act(client, 0, "accept", name, expected=409)
    data = act(client, review["revision"], "accept", name)
    assert data["segments"][0]["text"] == "这位将领就是乐毅。"
    assert data["segments"][0]["original_text"] == original[1]
    review = act(client, data["entity_review"]["revision"], "undo", automatic)["entity_review"]
    assert job.transcript.segments[0].text == original[0] and load(job.root)["chapters"][0]["title"] == "胡夫奇舍"
    job.screentext.segments.append(Caption(18, 21, "这位将领就是岳义", "bottom"))
    review = act(client, review["revision"])["entity_review"]
    assert job.transcript.segments[1].text == "这位将领就是乐毅。"
    assert job.transcript.segments[0].text == original[0]
    assert {item["status"] for item in review["items"]} >= {"accepted", "undone"}
    app.jobs.clear()
    restored = client.get("/api/link-jobs/terms/transcript").json()
    assert restored["segments"][0]["text"] == original[0]
    assert restored["segments"][1]["text"] == "这位将领就是乐毅。"
    assert restored["entity_review"]["revision"] == review["revision"]
    from modules.transcript.entity_review import apply_saved_choices
    new_rows = [Segment(18, 21, original[1]), Segment(88, 89, original[1])]
    apply_saved_choices(new_rows, restored["entity_review"])
    assert new_rows[0].text == "这位将领就是乐毅。" and new_rows[1].text == original[1]


def test_reject_protects_original_and_glossary_is_job_scoped(api):
    app, client, job = api
    job.screentext.segments.clear()
    review = act(client, 0, terms=["胡服骑射"])["entity_review"]
    review = act(client, review["revision"], "reject", review["items"][0])["entity_review"]
    job.screentext.segments.append(Caption(6, 9, "赵武灵王推行胡服骑射", "bottom"))
    review = act(client, review["revision"])["entity_review"]
    assert review["items"][0]["status"] == "rejected"
    assert "胡夫奇舍" in job.transcript.segments[0].text
    assert app.store.restore(job.id, None, job.root).context_terms.entity_terms == ["胡服骑射"]
    act(client, review["revision"], "accept", {"id": "missing"}, expected=404)
    act(client, review["revision"], terms=["<script>"], expected=422)
    job.transcript.status = "running"
    act(client, review["revision"], expected=409)


def test_non_owner_cannot_alter_sample(api, monkeypatch):
    app, client, job = api
    monkeypatch.setattr(app, "mine", lambda _: False)
    act(client, 0, terms=["乐毅"], expected=403)
    assert job.transcript.segments[1].text == "这位将领就是月一。"


def test_english_tutorial_corrections_survive_entity_undo(api):
    app, client, job = api
    row = job.transcript.segments[1]
    row.text = "premiere pro里提到月一"
    job.context_terms.terms = [TermEntry("Premiere Pro", "imported")]
    correct_segments([row], job.context_terms)
    data = act(client, 0, terms=["乐毅"])["entity_review"]
    name = next(i for i in data["items"] if i["to"] == "乐毅")
    accepted = act(client, data["revision"], "accept", name)["entity_review"]
    act(client, accepted["revision"], "undo", name)
    row = job.transcript.segments[1]
    assert row.text == "Premiere Pro里提到月一"
    assert row.original_text == "premiere pro里提到月一"
    assert len(row.corrections) == 1 and row.corrections[0]["source"] == "imported"


def test_search_uses_revision_but_verbatim_overview_quotes_the_unedited_speech(api):
    from modules.agent.long_overview import _timed_rows
    from modules.agent.tools import AgentTools
    app, client, job = api
    job.screentext.segments.clear()
    review = act(client, 0, terms=["胡服骑射"])["entity_review"]
    choice = review["items"][0]
    act(client, review["revision"], "accept", choice)
    tools = AgentTools(job)
    hit = asyncio.run(tools.search_transcript("胡服骑射"))
    assert hit.data["hits"][0]["t"] == 6 and "胡服骑射" in hit.data["hits"][0]["text"]
    assert "胡夫奇舍" in hit.data["hits"][0]["original_text"]
    read = asyncio.run(tools.read_transcript(0, 10))
    assert "修订转写" in read.text and "识别原文" in read.text
    assert "胡夫奇舍" in _timed_rows(job, 125)[0].text


def test_late_screen_and_repeated_scan_are_idempotent(api):
    app, client, job = api
    job.screentext.status = "running"
    job.context_terms.entity_terms = ["胡服骑射"]
    client.portal.call(app.entity_service.automatic, job)
    assert not job.transcript.entity_review
    job.screentext.status = "done"
    client.portal.call(app.entity_service.automatic, job)
    first = job.transcript.entity_review
    assert first["revision"] == 1
    assert "胡服骑射" in job.transcript.segments[0].text
    client.portal.call(app.entity_service.automatic, job)
    assert job.transcript.entity_review == first
    assert len(job.transcript.segments[0].corrections) == 1
