"""The step cards' self-check: missing steps, order and missing values, from one model call."""
import asyncio

from fastapi.testclient import TestClient

from modules.tutorials import steps, steps_review
from modules.store.sessions import SessionStore
from tests.tutorials.test_steps import ANSWER, tutorial

CARDS = [{"n": 1, "time": 12.0, "action": "点「数据」选项卡里的「数据验证」", "detail": ""},
         {"n": 2, "time": 40.5, "action": "把「允许」改成「序列」", "detail": "来源选 A1:D1"}]


def test_parse_keeps_issues_in_the_video_on_steps_that_exist():
    out = "\n".join([
        "漏步|00:20|1|勾选「忽略空值」",
        "**缺参数**｜[00:41]｜第2步｜来源要写 =$A$1:$D$1",
        "- 顺序|00:30|2|先选序列再填来源",
        "漏步|00:05|0|先选中 B2:B20 单元格",
        "漏步|09:59|1|视频外的时间",           # past the end
        "缺参数|00:41|3|没有第 3 步",            # no such step
        "顺序|00:30|0|顺序写到第 0 步",          # only 漏步 may sit before the first step
        "漏步|00:20|1|勾选「忽略空值」",          # the same one twice
        "这行不是问题",
        "建议|00:10|1|不认识的类型",
    ])
    got = steps_review.parse(out, cards=2, duration=60)
    assert [(x["kind"], x["time"], x["step"]) for x in got] == [
        ("missing", 5.0, 0), ("missing", 20.0, 1), ("order", 30.0, 2), ("param", 41.0, 2)]
    assert got[-1]["note"] == "来源要写 =$A$1:$D$1"


def test_parse_caps_the_list_and_reads_none_as_no_issues():
    many = "\n".join(f"漏步|00:{i:02d}|1|第 {i} 处" for i in range(20))
    assert len(steps_review.parse(many, cards=2, duration=60)) == steps_review.MAX_ISSUES
    assert steps_review.parse("无", cards=2, duration=60) == []


def test_summary_counts_each_kind():
    issues = [{"kind": "missing"}, {"kind": "missing"}, {"kind": "order"}]
    assert steps_review.summary(issues) == "可能漏了 2 步 · 1 处顺序存疑"
    assert steps_review.summary([]) == "没发现漏步、顺序或缺参数的问题"


def test_build_sends_cards_and_material_and_goes_stale_when_cards_change(tmp_path):
    job = tutorial(tmp_path)
    seen = []

    async def complete(messages):
        seen.append(messages)
        return "缺参数|00:40|2|来源要写 A1:D1"

    record = asyncio.run(steps_review.build(job, CARDS, complete))
    assert record["status"] == "done" and record["message"] == "1 处缺参数"
    user = seen[0][1]["content"]
    assert "2. [00:40] 把「允许」改成「序列」（来源选 A1:D1）" in user and "[00:12 · 12s] 屏：数据验证" in user
    assert steps_review.current(job.root, CARDS)["status"] == "done"
    remade = [dict(CARDS[0]), {**CARDS[1], "action": "把「允许」改成「列表」"}]
    stale = steps_review.current(job.root, remade)
    assert stale["status"] == "stale" and stale["issues"] == record["issues"]
    # a picture or a mark changing doesn't make it stale
    assert steps_review.current(job.root, [{**CARDS[0], "mark": {"label": "数据验证"}}, CARDS[1]])["status"] == "done"


def test_endpoints_need_cards_then_review_and_serve_the_cache(tmp_path, monkeypatch):
    import app

    job = tutorial(tmp_path)
    monkeypatch.setitem(app.jobs, "job1", job)
    monkeypatch.setattr(app, "store", SessionStore(tmp_path / "db.sqlite3"))
    answers = iter([ANSWER, "漏步|00:20|1|勾选「忽略空值」\n顺序|00:30|2|先选序列再填来源"])

    class Model:
        async def stream(self, messages, usage, **kwargs):
            yield next(answers)

    monkeypatch.setattr(app, "get_llm", lambda: Model())
    client = TestClient(app.app)
    assert client.get("/api/link-jobs/job1/steps/review").json()["status"] == "none"
    assert client.post("/api/link-jobs/job1/steps/review").status_code == 409  # no cards yet
    client.post("/api/link-jobs/job1/steps")
    review = client.post("/api/link-jobs/job1/steps/review").json()
    assert review["status"] == "done" and review["message"] == "可能漏了 1 步 · 1 处顺序存疑"
    assert client.get("/api/link-jobs/job1/steps/review").json() == review
    record = steps.load(job.root)
    steps.save(job.root, {**record, "steps": record["steps"][:1]})  # the cards made again, differently
    assert client.get("/api/link-jobs/job1/steps/review").json()["status"] == "stale"


def test_content_videos_are_not_reviewed(tmp_path, monkeypatch):
    import app

    job = tutorial(tmp_path)
    monkeypatch.setitem(app.jobs, "job1", job)
    steps.save(job.root, {"status": "done", "kind": "content", "steps": CARDS, "message": "2 步"})
    response = TestClient(app.app).post("/api/link-jobs/job1/steps/review")
    assert response.status_code == 409 and "不是操作教程" in response.json()["detail"]
