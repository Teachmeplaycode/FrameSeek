"""The step-card batch run (scripts/evaluation/step_eval.py) against a fake backend."""
import csv
import json

import httpx

from scripts.evaluation import step_eval

CARDS = [
    {"n": 1, "time": 12.0, "action": "点「数据」选项卡里的「数据验证」", "detail": "", "frame": 0, "shot": True,
     "mark": {"label": "数据验证", "on": "frame", "x": 0.5, "y": 0.1, "w": 0.2, "h": 0.05}},
    {"n": 2, "time": 40.5, "action": "把允许改成序列", "detail": "来源选 A1:D1", "frame": 3, "shot": True},
]


def backend(review: bool = True):
    seen = {"polls": 0, "asked": []}

    def handle(request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        seen["asked"].append(f"{method} {path}")
        if path == "/api/link-jobs" and method == "POST":
            url = json.loads(request.content)["url"]
            if "bad" in url:
                return httpx.Response(400, json={"detail": "不支持的链接"})
            return httpx.Response(200, json={"job_id": "job1", "video": {"title": "数据验证教程", "duration": 60}})
        if path == "/api/link-jobs/job1" and method == "GET":
            seen["polls"] += 1
            running = seen["polls"] < 2
            return httpx.Response(200, json={"running": running, "transcript": {"status": "done"},
                                             "screentext": {"status": "running" if running else "done"}})
        if path == "/api/link-jobs/job1/steps" and method == "POST":
            return httpx.Response(200, json={"status": "done", "kind": "operation", "steps": CARDS, "message": "2 步"})
        if path == "/api/link-jobs/job1/steps/review" and method == "POST":
            if not review:
                return httpx.Response(404, json={"detail": "Not Found"})
            return httpx.Response(200, json={"status": "done", "message": "可能漏了 1 步", "issues": [
                {"kind": "missing", "time": 20, "step": 1, "note": "勾选「忽略空值」"}]})
        if path.endswith(".jpg"):
            return httpx.Response(200, content=b"jpg:" + path.encode())
        return httpx.Response(404)

    return httpx.MockTransport(handle), seen


def test_urls_take_an_optional_id_and_skip_comments(tmp_path):
    urls = tmp_path / "urls.txt"
    urls.write_text("# 首轮\nhttps://www.bilibili.com/video/BV1/ #EX01   # 数据透视表 100 s\n\nhttps://www.bilibili.com/video/BV2/\n", encoding="utf-8")
    assert step_eval.read_urls(urls) == [("EX01", "https://www.bilibili.com/video/BV1/"), ("V02", "https://www.bilibili.com/video/BV2/")]


def test_a_batch_writes_cards_pictures_summary_and_page_and_a_failure_does_not_stop_it(tmp_path):
    urls = tmp_path / "urls.txt"
    urls.write_text("https://bad.example/x #BAD\nhttps://www.bilibili.com/video/BV1/ #EX01\n", encoding="utf-8")
    transport, seen = backend()
    code = step_eval.main(["--urls", str(urls), "--out", str(tmp_path / "out"), "--poll", "0"], transport=transport)
    assert code == 1  # one video failed
    out = tmp_path / "out"
    assert json.loads((out / "EX01" / "steps.json").read_text())["steps"][0]["mark"]["label"] == "数据验证"
    assert json.loads((out / "EX01" / "review.json").read_text())["issues"][0]["kind"] == "missing"
    # the marked card's picture is its keyframe (the mark is normalized to it); the other's is its own shot
    assert (out / "EX01" / "pictures" / "01.jpg").read_bytes() == b"jpg:/api/link-jobs/job1/frames/0.jpg"
    assert (out / "EX01" / "pictures" / "02.jpg").read_bytes() == b"jpg:/api/link-jobs/job1/steps/2.jpg"
    assert seen["polls"] == 2  # waited out the screen text
    with (out / "summary.csv").open(encoding="utf-8-sig") as f:
        rows = {r["id"]: r for r in csv.DictReader(f)}
    assert "400" in rows["BAD"]["error"]
    assert {k: rows["EX01"][k] for k in ("steps", "quoted", "marked", "missing", "reach", "in_order", "review")} == {
        "steps": "2", "quoted": "1", "marked": "1", "missing": "1", "reach": "0.68", "in_order": "1", "review": "done"}
    page = (out / "review.html").read_text(encoding="utf-8")
    assert page.count('class="card"') == 2 and page.count('class="box"') == 1
    assert 'style="left:50.00%;top:10.00%;width:20.00%;height:5.00%"' in page
    assert "没有跑完" in page and "可能漏了 1 步" in page


def test_a_backend_without_the_self_check_is_still_run(tmp_path):
    urls = tmp_path / "urls.txt"
    urls.write_text("https://www.bilibili.com/video/BV1/ #EX01\n", encoding="utf-8")
    transport, _ = backend(review=False)
    assert step_eval.main(["--urls", str(urls), "--out", str(tmp_path / "out"), "--poll", "0"], transport=transport) == 0
    assert not (tmp_path / "out" / "EX01" / "review.json").exists()
    with (tmp_path / "out" / "summary.csv").open(encoding="utf-8-sig") as f:
        assert next(csv.DictReader(f))["review"] == "absent"
