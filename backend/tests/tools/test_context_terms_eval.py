"""The tutorial-glossary batch run (scripts/evaluation/context_terms_eval.py) against a fake backend (#168)."""
import csv
from hashlib import sha256
import json

import httpx
import pytest

from scripts.evaluation import context_terms_eval, eval_recognition

TRANSCRIPT = {
    "segments": [
        {"start": 0, "end": 3, "text": "先添加一个 BooleanModifier",
         "original_text": "先添加一个 boolean modifier",
         "corrections": [{"from": "boolean modifier", "to": "BooleanModifier", "source": "screentext"}]},
        {"start": 3, "end": 5, "text": "再执行 Extrude"},
        {"start": 5, "end": 7, "text": "把网格倒角", "corrections": [{"from": "倒角", "to": "Bevel", "source": "steps"}]},
    ],
}


def backend():
    def handle(request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        if path == "/api/link-jobs" and method == "POST":
            return httpx.Response(200, json={"job_id": "j1", "video": {"title": "Blender 教程", "duration": 60.0}})
        if path == "/api/link-jobs/j1":
            return httpx.Response(200, json={"running": False, "transcript": {"status": "done"}})
        if path == "/api/link-jobs/j1/transcript":
            return httpx.Response(200, json=TRANSCRIPT)
        return httpx.Response(404)
    return httpx.MockTransport(handle)


def test_corrected_lines_and_terms_skip_unchanged_segments():
    lines = context_terms_eval.corrected_lines(TRANSCRIPT)
    assert [line["text"] for line in lines] == ["先添加一个 BooleanModifier", "把网格倒角"]
    assert lines[0]["original"] == "先添加一个 boolean modifier"
    assert context_terms_eval.predicted_terms(TRANSCRIPT) == ["Bevel", "BooleanModifier"]
    assert context_terms_eval.corrected_lines(None) == []
    assert context_terms_eval.predicted_terms({}) == []


def test_term_stats_recall_precision_and_missing_annotation():
    stats = context_terms_eval.term_stats(["BooleanModifier", "Extrude"], ["BooleanModifier", "Bevel"])
    assert stats["recall"] == 0.5
    assert stats["precision"] == 0.5
    assert stats["matched"] == 1
    assert stats["missed"] == ["Bevel"]
    assert stats["extra"] == ["Extrude"]
    none = context_terms_eval.term_stats(["A"], None)
    assert none["recall"] is None and none["precision"] is None and none["extra"] == ["A"]


def test_load_golden_accepts_both_shapes(tmp_path):
    path = tmp_path / "golden.json"
    path.write_text(json.dumps({"V1": ["A", "B"], "V2": {"terms": ["C"]}}), encoding="utf-8")
    assert context_terms_eval.load_golden(path) == {"V1": ["A", "B"], "V2": ["C"]}
    assert context_terms_eval.load_golden(None) == {}


def test_run_one_writes_files_and_scores_the_glossary(tmp_path):
    with httpx.Client(base_url="http://x", transport=backend()) as client:
        row = context_terms_eval.run_one(client, "V1", "https://example.com/BV1", tmp_path,
                                         golden=["BooleanModifier", "Bevel", "Extrude"])
    assert row["segments"] == 3 and row["corrected"] == 2 and row["corrections"] == 2
    assert row["terms"] == "Bevel|BooleanModifier"
    assert row["recall"] == round(2 / 3, 3)
    assert row["precision"] == 1.0
    assert (tmp_path / "V1" / "transcript.json").is_file()
    assert not (tmp_path / "V1" / "screentext.json").exists()
    assert "error" not in row
    context = json.loads((tmp_path / "V1" / "context.json").read_text(encoding="utf-8"))
    assert context["terms"] == ["Bevel", "BooleanModifier"]

    summary = context_terms_eval.write_summary([row], tmp_path)
    with summary.open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    assert rows[0]["id"] == "V1" and rows[0]["corrected"] == "2"


def test_capture_and_score_same_job_before_and_after_corrections(tmp_path, monkeypatch):
    requests = []
    transcript = {"status": "done", "segments": [
        {"start": 0, "end": 1, "text": "保留", "original_text": "无校正不应替换"},
        {"start": 1, "end": 2, "text": "保存", "original_text": "保村",
         "corrections": [{"from": "保村", "to": "保存"}]},
    ]}
    screen = {"status": "done", "segments": [{"start": 1, "end": 2, "text": "保存"}]}
    raw = {f"{name}.json": json.dumps(data, indent=4, ensure_ascii=False).encode() + b"\r\n"
           for name, data in (("transcript", transcript), ("screentext", screen))}

    def handle(request):
        path = request.url.path
        requests.append((request.method, path))
        if path == "/api/link-jobs":
            return httpx.Response(200, json={"job_id": "j1"})
        if path == "/api/link-jobs/j1":
            return httpx.Response(200, json={"running": False})
        return httpx.Response(200, content=raw[path.rsplit("/", 1)[-1] + ".json"])

    urls = tmp_path / "urls.txt"
    urls.write_text("https://example.com/demo #V1", encoding="utf-8")
    gold = tmp_path / "gold.json"
    gold.write_bytes(json.dumps({"clips": [{"id": "V1", "segments": transcript["segments"], "terms": ["保存"],
                                            "frames": [{"time": 1, "text": "保存"}]}]}).encode() + b"\r\n")
    client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(handle), **kw))
    assert context_terms_eval.main(["--urls", str(urls), "--out", str(tmp_path), "--save-screentext"]) == 0
    for mode, cer, recall in [("final", 0, 1), ("original", 0.25, 0)]:
        out = tmp_path / mode
        args = ["--gold", str(gold), "--predictions", str(tmp_path), "--out", str(out)]
        if mode == "original":
            args += ["--asr-text", mode]
        assert eval_recognition.main(args) == 0
        report = json.loads((out / "recognition.json").read_bytes())
        assert report["gold_sha256"] == sha256(gold.read_bytes()).hexdigest()
        assert report["clips"][0]["sha256"] == {k: sha256(v).hexdigest() for k, v in raw.items()}
        assert report["scoring"]["asr_text"] == mode
        s = report["summary"]
        assert (s["cer"], s["term_recall"], s["ocr_accuracy"]) == (cer, recall, 1)
    assert requests == [("POST", "/api/link-jobs"), ("GET", "/api/link-jobs/j1"),
                        ("GET", "/api/link-jobs/j1/transcript"), ("GET", "/api/link-jobs/j1/screentext")]


@pytest.mark.parametrize("endpoint", ["j1", "j1/transcript", "j1/screentext"])
def test_http_failure_is_not_saved_as_valid_recognition(tmp_path, endpoint):
    def handle(request):
        if request.method == "POST":
            return httpx.Response(200, json={"job_id": "j1"})
        status = 503 if request.url.path == f"/api/link-jobs/{endpoint}" else 200
        return httpx.Response(status, json={"status": "done", "segments": []})

    with httpx.Client(base_url="http://x", transport=httpx.MockTransport(handle)) as client:
        row = context_terms_eval.run_one(client, "V1", "https://example.com", tmp_path, save_screentext=True)
    assert "503" in row["error"]
    assert not (tmp_path / "V1" / "screentext.json").exists()
    if endpoint != "j1/screentext":
        assert not (tmp_path / "V1" / "transcript.json").exists()
