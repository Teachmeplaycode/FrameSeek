"""The VG-GUI-Bench subset run (scripts/evaluation/vg_gui_bench.py): parsing, scoring as upstream, the report."""
import json

import httpx
import pytest

from scripts.evaluation import vg_gui_bench as vg

CLICK = {"action_type_id": 4, "action_type_text": "click", "touch": [0.137, 0.893], "lift": [0.137, 0.893],
         "annot_position": [0.862, 0.079, 0.062, 0.116], "type_text": ""}  # a real one: box is [y, x, h, w]


@pytest.mark.parametrize("reply, want", [
    ("CLICK(0.5, 0.81)", ("CLICK", {"point": [0.5, 0.81]})),
    ("I would tap it: `click( 0.2 ,0.3 )`", ("CLICK", {"point": [0.2, 0.3]})),
    ("SCROLL(0.5, 0.8, 0.5, 0.2)", ("SCROLL", {"start": [0.5, 0.8], "end": [0.5, 0.2]})),
    ('TYPE("hello world")', ("TYPE", {"text": "hello world"})),
    ("PRESS('back')", ("PRESS", {"key": "BACK"})),
    ("ZOOM()", ("ZOOM", {})), ("FINISH()", ("FINISH", {})), ("", ("NULL", {})), ("no idea", ("UNKNOWN", {})),
])
def test_actions_are_read_as_upstream_reads_them(reply, want):
    assert vg.parse_action(reply) == want


def test_a_click_scores_inside_the_box_or_near_the_point():
    assert vg.score("CLICK(0.12, 0.88)", [CLICK])["score"] == pytest.approx(1.0)  # inside the box
    assert vg.score("CLICK(0.20, 0.80)", [CLICK])["score"] == pytest.approx(1.0)  # outside, but within 0.14
    wrong = vg.score("CLICK(0.9, 0.1)", [CLICK])
    assert wrong["score"] == pytest.approx(0.3) and wrong["type_ok"]  # right type, wrong place
    assert vg.score('TYPE("x")', [CLICK]) == {"score": 0.0, "type_ok": False, "pred": "TYPE", "gold": "CLICK"}


def test_scroll_type_and_press_follow_upstream_rules():
    scroll = {"action_type_id": 4, "action_type_text": "scroll up", "touch": [0.5, 0.2], "lift": [0.5, 0.8]}
    assert vg.score("SCROLL(0.5, 0.2, 0.5, 0.8)", [scroll])["score"] == pytest.approx(1.0)
    assert vg.score("SCROLL(0.1, 0.0, 0.1, 0.5)", [scroll])["score"] == pytest.approx(0.3 + 0.5 * 0.7)  # direction only
    typed = {"action_type_id": 3, "type_text": "settings"}
    assert vg.score('TYPE("Settings")', [typed])["score"] == pytest.approx(1.0)
    assert vg.score('TYPE("weather")', [typed])["score"] == pytest.approx(0.3)
    assert vg.score('PRESS("HOME")', [{"action_type_id": 6}])["score"] == pytest.approx(1.0)
    # several accepted actions: the best match counts
    assert vg.score('PRESS("BACK")', [{"action_type_id": 6}, {"action_type_id": 5}])["score"] == pytest.approx(1.0)


def test_history_is_teacher_forced_numbered_from_zero(tmp_path):
    episode = [{"ep_id": "e1", "goal": "g", "img_filename": f"e1/frame_{i:04d}", "action_list": a}
               for i, a in enumerate([[CLICK], [{"action_type_id": 14}], [{"action_type_id": 3, "type_text": "hi"}]])]
    for i in (0, 2):  # frame 1 is missing: left out, still in the history
        (tmp_path / "images" / "origin" / "e1").mkdir(parents=True, exist_ok=True)
        (tmp_path / "images" / "origin" / "e1" / f"frame_{i:04d}.png").write_bytes(b"png")
    steps = vg.steps_of([episode], tmp_path)
    assert [s["i"] for s in steps] == [0, 2]
    assert steps[1]["history"] == ["CLICK(0.137, 0.893)", "Wait()"]
    text = vg.user_prompt("g", steps[1]["history"], video=False)
    assert "Step 0: CLICK(0.137, 0.893)\nStep 1: Wait()" in text


def test_pick_takes_whole_episodes_with_a_fixed_seed_and_skips_upstreams_list():
    eps = [[{"ep_id": f"e{i}"}] * 3 for i in range(10)] + [[{"ep_id": "-rU3IvxM60o"}] * 3]
    picked = vg.pick(eps, limit=7, seed=0)
    assert sum(map(len, picked)) == 9 and picked == vg.pick(eps, limit=7, seed=0)
    assert all(e[0]["ep_id"] != "-rU3IvxM60o" for e in vg.pick(eps, limit=100, seed=0))


def hub():
    data = {"ours": [[{"ep_id": "ep1", "goal": "Turn on Wi-Fi", "img_filename": f"ep1/frame_{i:04d}", "action_list": [CLICK]}
                      for i in range(3)]]}
    asked = []

    def handle(request):
        path = request.url.path
        asked.append(path)
        if path.endswith("/resolve/main/ours_data.json"):
            return httpx.Response(200, json=data)
        if "/api/datasets/Aoraku/VG-GUI-Bench/tree/main/images/uniform_10/ep1" in path:
            return httpx.Response(200, json=[{"type": "file", "path": f"images/uniform_10/ep1/frame_uniform_{i:04d}.png"} for i in range(10)])
        if path.endswith("frame_0002.png") and "/origin/" in path:
            return httpx.Response(404)
        if path.endswith(".png"):
            return httpx.Response(200, content=b"\x89PNG")
        return httpx.Response(404)

    return httpx.MockTransport(handle), asked


def test_a_dry_run_downloads_only_what_it_needs_and_reports_both_conditions(tmp_path):
    transport, asked = hub()
    out = tmp_path / "out"
    report = vg.main(["--limit", "3", "--data-dir", str(tmp_path / "data"), "--out", str(out), "--dry-run"], transport=transport)
    modes = report["modes"]
    assert set(modes) == {"none", "uniform10"} and modes["none"]["steps"] == 2  # frame 2's screen is missing
    assert modes["none"]["images_per_step"] == 1 and modes["uniform10"]["images_per_step"] == 11
    assert modes["none"]["accuracy"] == pytest.approx(0.3)  # CLICK(0.5, 0.5) is a click, in the wrong place
    rows = [json.loads(x) for x in (out / "steps.jsonl").read_text().splitlines()]
    assert len(rows) == 4 and rows[0]["reply"] == "CLICK(0.5, 0.5)"
    assert json.loads((out / "summary.json").read_text())["episodes"] == ["ep1"]
    vg.main(["--limit", "3", "--data-dir", str(tmp_path / "data"), "--out", str(out), "--dry-run"], transport=transport)
    assert sum(p.endswith("frame_0000.png") and "/origin/" in p for p in asked) == 1  # cached the second time


def test_pir_is_what_the_video_adds(tmp_path):
    transport, _ = hub()
    seen = []

    async def model(msgs):
        images = sum(part.get("type") == "image_url" for part in msgs[1]["content"])
        seen.append((msgs[0]["content"][:40], images))
        return "CLICK(0.12, 0.88)" if images > 1 else "CLICK(0.9, 0.1)"  # right only with the video

    report = vg.main(["--limit", "3", "--data-dir", str(tmp_path / "data"), "--out", str(tmp_path / "out")],
                     transport=transport, complete=model)
    assert report["modes"]["none"]["accuracy"] == pytest.approx(0.3)
    assert report["modes"]["uniform10"]["accuracy"] == pytest.approx(1.0)
    assert report["modes"]["uniform10"]["pir"] == pytest.approx((1.0 - 0.3) / 0.3, abs=1e-3)
    assert any("Reference Frames" in vg.SYSTEM_VIDEO for _ in seen) and {n for _, n in seen} == {1, 11}


def test_a_failed_call_is_tried_again_and_only_then_counted(tmp_path, monkeypatch):
    monkeypatch.setattr(vg, "BACKOFF", 0)
    transport, _ = hub()
    calls = {"n": 0}

    async def flaky(msgs):
        calls["n"] += 1
        if calls["n"] % 2:
            raise ConnectionError("无法连接模型服务")
        return "CLICK(0.12, 0.88)"

    report = vg.main(["--refs", "none", "--limit", "3", "--data-dir", str(tmp_path / "data"), "--out", str(tmp_path / "out")],
                     transport=transport, complete=flaky)
    assert report["modes"]["none"]["errors"] == 0 and report["modes"]["none"]["accuracy"] == pytest.approx(1.0)

    async def down(msgs):
        raise ConnectionError("无法连接模型服务")

    report = vg.main(["--refs", "none", "--limit", "3", "--data-dir", str(tmp_path / "data"), "--out", str(tmp_path / "out2")],
                     transport=transport, complete=down)
    assert report["modes"]["none"]["errors"] == 2 and report["modes"]["none"]["accuracy"] == 0
