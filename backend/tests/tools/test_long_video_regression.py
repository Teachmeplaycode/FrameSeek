"""The offline long-video regression (#320): what it may claim, and that it notices when things break."""
import copy
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

import pytest

from evals import long_video_regression as suite
from modules.agent import evidence, swarm_run

BACKEND = Path(__file__).resolve().parents[2]
SCENARIOS = {"无障碍出行", "拆包", "工厂", "非遗", "体育", "带货直播", "城市道路", "农业", "野生动物", "无对白寻物"}


@pytest.fixture(scope="module")
def data():
    return suite.load_dataset()


@pytest.fixture(scope="module")
def report(data):
    return suite.run_suite(data)


def row(report, case, cache="cold"):
    return next(r for r in report["cases"] if r["case"] == case and r["cache_mode"] == cache)


def variant(report, case, name, cache="cold"):
    return row(report, case, cache)["variants"][name]


def outcomes(result):
    return {c["id"]: c["outcome"] for c in result["claims"]}


def cli(*args, entry=("-m", "evals.long_video_regression")):
    # The child process does not get the test suite's settings isolation: it must seal itself.
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONPATH": str(BACKEND), "SWARM_SHARDS": "2", "DEEPSEEK_API_KEY": "leak-canary-value"}
    return subprocess.run([sys.executable, *entry, *args], cwd=BACKEND, env=env, capture_output=True, encoding="utf-8", timeout=120)


def test_one_command_writes_json_and_markdown_without_touching_the_repository(tmp_path):
    def tracked():
        return subprocess.run(["git", "status", "--porcelain", "--ignored=no"], cwd=BACKEND, capture_output=True, text=True).stdout
    before = tracked()
    done = cli("--output", str(tmp_path / "out"))
    assert done.returncode == 0, done.stdout + done.stderr
    assert tracked() == before
    assert sorted(p.name for p in (tmp_path / "out").iterdir()) == ["report.json", "report.md"]
    text = (tmp_path / "out" / "report.json").read_text(encoding="utf-8")
    saved = json.loads(text)
    assert {"git_version", "environment", "params", "cache_mode", "denominators", "skipped_reasons"} <= set(saved)
    assert saved["gate"]["ok"] and saved["dataset"]["frozen"] and saved["cache_mode"] == ["cold", "warm"]
    assert {"os", "arch", "python"} <= set(saved["environment"])
    page = (tmp_path / "out" / "report.md").read_text(encoding="utf-8")
    for heading in ("## 冷缓存汇总", "## 热缓存汇总", "## 速度与质量取舍", "## 各场景失败样例", "## 环境矩阵", "## 未评与跳过"):
        assert heading in page
    for private in ("leak-canary-value", str(Path.home()), str(tmp_path), socket.gethostname()):
        assert private not in text + page


def test_direct_file_entry_and_subset_options(tmp_path):
    done = cli("--output", str(tmp_path), "--split", "holdout", "--cache-mode", "warm",
               entry=(str(BACKEND / "evals" / "long_video_regression.py"),))
    assert done.returncode == 0, done.stdout + done.stderr
    saved = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert {r["split"] for r in saved["cases"]} == {"holdout"} and {r["cache_mode"] for r in saved["cases"]} == {"warm"}
    assert saved["cache_mode"] == ["warm"] and saved["params"]["split"] == "holdout"


def test_refuses_output_inside_the_repository_and_comparing_code_with_itself(tmp_path):
    inside = BACKEND / "evals" / "must-not-appear"
    assert cli("--output", str(inside)).returncode == 2 and not inside.exists()
    assert cli("--output", str(tmp_path), "--candidate", "worktree").returncode == 2


def test_issue_307_replay_counts_shards_not_events(report):
    for name in ("post_306_baseline", "candidate"):
        replay = variant(report, "fault-duplicate-vision-events", name)["replay"]
        assert replay["counts"] == [1, 2, 2, 3, 3, 4] and replay["after_duplicates"] == 4 and replay["ok"]
    old = variant(report, "fault-duplicate-vision-events", "historical_answer")
    assert old["replay"]["counts"] == [1, 2, 3, 4, 5, 6]
    assert [f["kind"] for f in old["failures"]] == ["progress_count"]


def test_dataset_covers_scenarios_splits_faults_and_negatives(data):
    assert suite.digest(data) == suite.FROZEN_SHA256
    cases = data["cases"]
    assert SCENARIOS <= {c["scenario"] for c in cases}
    domain = [c for c in cases if c["scenario"] in SCENARIOS]
    assert {c["split"] for c in domain} == {c["split"] for c in cases if c["faults"]} == {"dev", "holdout"}
    assert {i for c in cases for i in c["issues"]} >= {307, 310, 312, 314, 315, 316}
    assert {f for c in cases for f in c["faults"]} >= {
        "delayed_subtitles", "out_of_order_asr", "chunk_timeout", "process_restart", "duplicate_events",
        "late_material", "wrong_timestamp", "heatmap_misuse", "chapter_title_mismatch"}
    absent = [c for c in cases if c.get("negative_target", {}).get("present") is False]
    assert len(absent) >= 2 and all(any(x.get("type") == "absence" for x in c["claims"]) for c in absent)
    assert all(c["duration_s"] >= 3600 for c in cases)
    titles = {ch["title"] for c in cases for ch in c["chapters"]}
    assert {"马陵道故事", "高渐离刺秦"} <= titles


def test_claims_without_a_reference_are_counted_but_never_scored(data, report):
    blank = {(c["id"], x["id"]) for c in data["cases"] for x in c["claims"] if x["gold"] is None}
    assert len(blank) >= 4
    for case, claim in blank:
        for name in ("post_306_baseline", "candidate"):
            result = variant(report, case, name)
            assert outcomes(result)[claim] == "unscored"
            assert result["denominators"]["false_pass_rate"]["unscored"] == 1
            assert claim not in {f["item"] for f in result["failures"]}
        assert f"{case}/{claim}" in {s["item"] for s in report["skipped_reasons"]}
    # Denominators only hold claims with a reference.
    scored = sum(x["gold"] is not None for c in data["cases"] for x in c["claims"])
    d = report["denominators"]["warm"]["candidate"]
    assert d["false_pass_rate"]["denominator"] + d["false_reject_rate"]["denominator"] == scored
    assert report["dataset"]["human_annotations"] == 0 and report["real_media"]["status"] == "not_run"


def test_a_spot_check_is_never_extended_to_the_whole_video(report):
    recorded = report["manual_audits"][0]
    assert recorded["status"] == "unscored" and recorded["sample_mismatch_rate"] is None
    counted = suite.summarize_audit({"id": "x", "population": 16, "sampled": 4, "mismatched": 1})
    assert counted["sample_mismatch_rate"] == .25 and counted["unchecked"] == 12
    assert all(a["full_video_rate"] is None and not a["extrapolated"] for a in (recorded, counted))


def test_first_answer_and_full_processing_are_separate_stages(report):
    late_baseline = variant(report, "fault-delayed-subtitles", "post_306_baseline")
    late_candidate = variant(report, "fault-delayed-subtitles", "candidate")
    assert late_baseline["timings"]["first_preview_ms"] == 30000 < late_baseline["timings"]["full_index_ms"]
    assert late_baseline["timings"]["verified_final_ms"] is None and late_baseline["skipped_reasons"]["verified_final_ms"]
    assert "answer_before_index" in {f["kind"] for f in late_baseline["failures"]}
    t = late_candidate["timings"]
    assert t["first_preview_ms"] < t["full_index_ms"] < t["verified_final_ms"]
    # The public record gives a first answer and a transcription time. Neither is a full-index time.
    old = variant(report, "fault-delayed-subtitles", "historical_answer")
    assert old["timings"]["first_preview_ms"] == 26220 and old["timings"]["full_index_ms"] is None
    assert old["recorded_stages_ms"]["transcribe"] == 1852770
    assert old["resources"]["prepared_chunks"] == 126 and old["resources"]["succeeded_chunks"] is None
    for r in report["cases"]:
        for result in r["variants"].values():
            values = {**result["timings"], **result["quality"], **result["resources"]}
            missing = {k for k in (*suite.TIMINGS, *suite.RATIOS, *suite.RESOURCES) if values[k] is None}
            assert missing <= set(result["skipped_reasons"])  # every blank says why


def test_verbatim_hits_do_not_count_as_matching_titles(report):
    # With #316 merged into long_overview, live production code rejects the 商鞅变法/荆轲 mismatches
    # (picking 马陵道 and conservatively marking 高渐离刺秦/完璧归赵 as 待补证据) rather than emitting wrong quotes.
    base = variant(report, "fault-chapter-title-mismatch", "post_306_baseline")
    assert base["quality"]["verbatim_hit_rate"] == 1 and base["quality"]["title_match_rate"] == 1
    assert not [f for f in base["failures"] if f["kind"] == "title_mismatch"]
    ungrounded = {f["item"] for f in base["failures"] if f["kind"] == "chapter_ungrounded"}
    assert "高渐离刺秦" in ungrounded
    new = variant(report, "fault-chapter-title-mismatch", "candidate")
    assert new["quality"]["title_match_rate"] == 1 and new["quality"]["chapter_grounded_ratio"] == .75


def test_wrong_time_and_heatmap_citations(report):
    for cache in ("cold", "warm"):
        # Live production checkout now runs #315 claim_verifier and blocks wrong-time & heatmap claims.
        base = variant(report, "fault-wrong-timestamp", "post_306_baseline", cache)
        assert outcomes(base)["unification-460"] == "correct_reject"
        new = variant(report, "fault-wrong-timestamp", "candidate", cache)
        moved = next(c for c in new["claims"] if c["id"] == "unification-460")
        assert moved["outcome"] == "correct_publish" and moved["revised_marker"] == "[原声 524:51]"
        assert outcomes(variant(report, "fault-heatmap-misuse", "post_306_baseline", cache))["heatmap-detail"] == "correct_reject"
        assert outcomes(variant(report, "fault-heatmap-misuse", "candidate", cache))["heatmap-detail"] == "correct_reject"


def test_absence_needs_the_whole_video_to_have_been_seen(report):
    assert outcomes(variant(report, "negative-silent-absent", "candidate")) == {"umbrella": "correct_reject", "absent": "correct_publish"}
    gap = variant(report, "negative-incomplete-coverage", "candidate")
    assert gap["quality"]["visual_coverage"] == .75 and outcomes(gap)["absent-unproven"] == "correct_reject"
    silent = variant(report, "domain-silent-search", "candidate")
    assert silent["quality"]["audio_coverage"] == 1 and outcomes(silent)["drawer"] == "correct_publish"


def test_partial_failure_keeps_prepared_and_succeeded_chunks_apart(report):
    case = "fault-permanent-chunk-failure"
    base, new = variant(report, case, "post_306_baseline"), variant(report, case, "candidate")
    assert (base["resources"]["prepared_chunks"], base["resources"]["succeeded_chunks"]) == (4, 0)
    assert (new["resources"]["prepared_chunks"], new["resources"]["succeeded_chunks"]) == (4, 3)
    assert new["timings"]["full_index_ms"] is None and new["versions"][-1]["status"] == "verified_with_gaps"
    assert "30:00–60:00" in next(f["detail"] for f in new["failures"] if f["kind"] == "index_incomplete")
    # The warm run asks for the gap only; the all-or-nothing path starts over.
    assert variant(report, case, "candidate", "warm")["resources"]["repeated_chunk_requests"] == 2
    probe = report["probes"]["chunk_recovery"]  # the real chunker behaves the way the model says
    assert probe["requests_over_two_failed_runs"] == 8 and probe["segments_kept"] == 0
    assert not probe["reuses_successful_chunks"] and probe["out_of_order_results_sorted"]


def test_restart_and_out_of_order_chunks_leave_one_ordered_transcript(data):
    cases = {c["id"]: c for c in data["cases"]}
    params = data["params"]
    case = cases["fault-partial-timeout-restart"]
    ledger = suite.index_ledger(case, params, suite.Outcomes(case, params["chunk_timeout_ms"]), case["restart_at_ms"])
    whole = suite.index_all_or_nothing(case, params, suite.Outcomes(case, params["chunk_timeout_ms"]), case["restart_at_ms"])
    assert ledger.complete and ledger.requested.count(0) == ledger.requested.count(1) == 1  # committed before the restart
    assert whole.requested.count(0) == 2
    case = cases["fault-out-of-order-asr"]
    index = suite.index_ledger(case, params, suite.Outcomes(case, params["chunk_timeout_ms"]), None)
    assert sorted(index.commits, key=index.commits.get) != sorted(index.commits)
    rows = suite.speech_rows(case)
    assert sum("交界处重复" in text for _, _, text in rows) == 2 and suite.unique_count(case) == len(rows) - 1


def test_preview_is_replaced_once_despite_repeated_notifications(report):
    versions = variant(report, "fault-progressive-upgrade", "candidate")["versions"]
    assert [v["status"] for v in versions] == ["preview", "verified"] and versions[-1]["verification_rounds"] == 1


def test_cold_and_warm_runs_differ_only_where_a_cache_helps(report):
    for case in {r["case"] for r in report["cases"]}:
        cold, warm = (variant(report, case, "candidate", m) for m in ("cold", "warm"))
        assert warm["resources"]["request_count"] < cold["resources"]["request_count"]
        assert warm["timings"]["first_preview_ms"] <= cold["timings"]["first_preview_ms"]
        assert outcomes(cold) == outcomes(warm)


def test_columns_share_inputs_and_the_prototype_is_not_presented_as_shipped(report):
    for r in report["cases"]:
        assert set(r["variants"]) == set(suite.VARIANTS)
        base, new = (r["variants"][v] for v in suite.VARIANTS[1:])
        assert [(c["id"], c["text"], c["marker"]) for c in base["claims"]] == [(c["id"], c["text"], c["marker"]) for c in new["claims"]]
        delta = next(c for c in report["comparison"] if (c["case"], c["cache_mode"]) == (r["case"], r["cache_mode"]))["candidate_minus_baseline"]
        assert delta["first_preview_ms"] == new["timings"]["first_preview_ms"] - base["timings"]["first_preview_ms"]
        assert delta["verified_final_ms"] is None  # no baseline value, so no invented gain
    assert "未接入产品" in report["provenance"]["candidate"]
    # The candidate pays for its checks and gets some wrong. A spotless column would mean a leaked answer key.
    total = report["summary"]["cold"]["all"]
    assert total["candidate"]["resources"]["request_count"]["total"] > total["post_306_baseline"]["resources"]["request_count"]["total"]
    kinds = {(f["case"], f["kind"]) for f in report["failures"] if f["variant"] == "candidate"}
    assert {("fault-out-of-order-asr", "false_pass"), ("domain-heritage", "false_reject")} <= kinds
    assert all({"scenario", "split", "case", "detail"} <= set(f) for f in report["failures"])


def test_no_gate_reads_the_reference(data):
    blind = copy.deepcopy(data)
    for case in blind["cases"]:
        for claim in case["claims"]:
            claim["gold"] = None
        for chapter in case["chapters"]:
            chapter["gold_spans"] = None
    def decisions(report):
        return [[(c["id"], c["decision"], c["start"]) for c in r["variants"][v]["claims"]] for r in report["cases"] for v in suite.VARIANTS]
    hidden = suite.run_suite(blind)
    assert decisions(hidden) == decisions(suite.run_suite(data))
    assert hidden["summary"]["cold"]["all"]["candidate"]["quality"]["false_pass_rate"] is None


def test_control_groups_spend_the_same_budget_on_the_same_question(data, report):
    assert len(report["control_groups"]) == len(data["cases"])
    for c in report["control_groups"]:
        swarm, alone = c["groups"]["swarm"], c["groups"]["sequential"]
        assert swarm["request_count"] == alone["request_count"] == c["request_budget"] and c["shards"] == 4
        assert swarm["elapsed_ms"] < alone["elapsed_ms"] and swarm["target_windows"] == alone["target_windows"]


def test_desktop_and_web_payloads_mean_the_same(data, report, isolated_app):
    assert len(report["client_parity"]) == 2 * len(data["cases"]) and all(p["identical"] for p in report["client_parity"])
    case = data["cases"][0]
    bodies = {c: suite.client_request(case, c) for c in suite.CLIENTS}
    assert bodies["desktop"] != bodies["web"]
    parsed = {c: isolated_app.AgentRequest(**body).model_dump() for c, body in bodies.items()}
    assert parsed["desktop"] == parsed["web"]
    events = [{"type": "assistant.message.delta", "delta": "中文回答"},
              {"type": "assistant.observation.completed", "frames": [{"src": "/api/link-jobs/x/frames/0.jpg", "time": 1}]}]
    streams = {c: suite.client_stream(events, c) for c in suite.CLIENTS}
    assert b"/ZhenXun/api/" in b"".join(streams["web"]) and len(streams["web"]) > len(streams["desktop"])
    seen = {c: suite.client_reading(bodies[c], streams[c], c) for c in suite.CLIENTS}
    assert seen["desktop"] == seen["web"] and seen["web"]["answer"] == "中文回答"
    changed = suite.client_reading(bodies["web"], suite.client_stream(events[1:], "web"), "web")
    assert changed != seen["desktop"]


def test_environments_that_did_not_run_say_so(report):
    matrix = report["environment_matrix"]
    here = (report["environment"]["os"], report["environment"]["arch"])
    assert {"macOS", "Windows", "openEuler"} <= {e["os"] for e in matrix}
    assert ("openEuler", "ARM64 CPU") in {(e["os"], e["arch"]) for e in matrix}
    for e in matrix:
        assert e["offline_regression"] == ("ran" if (e["os"], e["arch"]) == here else "not_run")
        assert e["real_client"] == "not_run"
    elsewhere = suite.environment_matrix({"os": "Ubuntu", "arch": "x86_64"})
    assert {e["os"] for e in elsewhere if e["offline_regression"] == "ran"} == {"Ubuntu"}


def test_gate_fails_when_the_shard_counter_regresses(data, monkeypatch):
    class Prefix(swarm_run.SwarmShardProgress):
        def observe(self, ev):
            self._completed_ids.add(ev["call_id"])

    monkeypatch.setattr(suite, "SwarmShardProgress", Prefix)
    gate = suite.run_suite(data, cache_modes=("cold",))["gate"]
    assert not gate["ok"] and any("fault-duplicate-vision-events/progress_count" in k for k in gate["new_failures"])


def test_gate_fails_when_citations_regress_and_reports_fixes_separately(data, monkeypatch):
    real = evidence.check
    monkeypatch.setattr(evidence, "check", lambda *a: [{**i, "ok": False, "reason": "坏了"} for i in real(*a)])
    gate = suite.run_suite(data, cache_modes=("warm",))["gate"]
    assert not gate["ok"] and any("/false_reject/" in k for k in gate["new_failures"])
    # Also verify a regression inside claim_verifier (allowing everything through) triggers false_pass failures.
    monkeypatch.setattr(evidence, "check", real)
    monkeypatch.setattr(
        suite.claim_verifier,
        "verify_answer_claims",
        lambda job, answer, **kw: {"answer": answer, "blocked": False, "claims": [{"verdict": "supported"}]},
    )
    regressed = suite.run_suite(data, cache_modes=("warm",))["gate"]
    assert not regressed["ok"] and any("fault-wrong-timestamp/false_pass/unification-460" in k for k in regressed["new_failures"])
    assert any("post_306_baseline/warm/domain-heritage/false_reject/dip" in k for k in regressed["resolved_known_failures"])


def test_worktree_code_is_judged_against_a_saved_baseline(data, report, monkeypatch):
    saved = json.loads(json.dumps(report))
    same = suite.run_suite(data, candidate="worktree", baseline_report=saved)
    assert same["gate"]["ok"] and "生产代码" in same["provenance"]["candidate"]
    real = evidence.check
    monkeypatch.setattr(evidence, "check", lambda *a: [{**i, "ok": False, "reason": "坏了"} for i in real(*a)])
    worse = suite.run_suite(data, candidate="worktree", baseline_report=saved)
    assert not worse["gate"]["ok"] and all(k.startswith("candidate/") for k in worse["gate"]["new_failures"])
    with pytest.raises(ValueError, match="不同"):
        suite.run_suite(data, candidate="worktree", baseline_report={**saved, "inputs_sha256": "other"})


def test_automatic_overview_tracks_first_citation_recovery_and_terminal_gaps(data, report):
    with pytest.raises(ValueError, match="基线"):
        suite.run_suite(data, candidate="automatic")
    replay = suite.run_suite(data, candidate="automatic", baseline_report=report)
    assert replay["gate"]["ok"] and replay["gate"]["outside_connection_attempts"] == 0
    assert len(replay["client_parity"]) == 42 and all(p["identical"] for p in replay["client_parity"])
    for cache in ("cold", "warm"):
        late = variant(replay, "fault-delayed-subtitles", "candidate", cache)
        assert late["versions"][0]["status"] == "preview" and late["versions"][0]["at_ms"] == 0
        assert 0 < late["timings"]["first_preview_ms"] <= late["timings"]["verified_final_ms"]
        assert late["last_check_ms"] >= late["speech_settled_ms"]
        assert late["timings"]["verified_final_ms"] == late["last_check_ms"]
        permanent = variant(replay, "fault-permanent-chunk-failure", "candidate", cache)
        assert permanent["timings"]["verified_final_ms"] is None
        assert permanent["timings"]["full_index_ms"] is None
        assert permanent["versions"][-1]["status"] == "gaps"
        assert permanent["versions"][-1]["failed"] == [[1800, 3600]]
        assert permanent["versions"][-1]["missing"] == []
        silent = variant(replay, "domain-silent-search", "candidate", cache)
        assert silent["timings"]["first_preview_ms"] is not None
        assert silent["timings"]["verified_final_ms"] is None
        with_duplicates = variant(replay, "fault-duplicate-vision-events", "candidate", cache)
        versions = with_duplicates["versions"]
        assert [v["version"] for v in versions] == list(range(1, len(versions) + 1))
        assert len(versions) <= 12 and versions[-1]["status"] == "verified"
        assert len({v["index_version"] for v in versions}) == len(versions)
    assert any(len(v["missing"]) > 1 for v in variant(replay, "fault-out-of-order-asr", "candidate")["versions"])


def test_client_parity_includes_overview_phase_and_evidence_version(data):
    case = data["cases"][0]
    readings = []
    for phase in ("updating", "gaps"):
        event = {"type": "run.completed", "summary": "same", "overview": {
            "phase": phase, "version": 2, "index_version": "source-v2", "speech_failed": [[40, 60]]}}
        inputs = suite.client_request(case, "web")
        readings.append(suite.client_reading(inputs, suite.client_stream([event], "web"), "web"))
    assert readings[0] != readings[1]


def test_outside_connections_are_blocked_and_counted():
    with suite.sealed() as attempts:
        with pytest.raises(OSError):
            socket.create_connection(("example.com", 443), timeout=1)
        with socket.socket() as s, pytest.raises(OSError):
            s.connect(("203.0.113.1", 443))
        assert attempts == ["lookup", "connect"] and "DEEPSEEK_API_KEY" not in os.environ


def test_repository_files_hold_no_media_sessions_or_credentials():
    folder = BACKEND / "evals"
    mine = sorted(p.name for p in folder.iterdir() if p.name.startswith("long_video") and p.is_file())
    assert mine == ["long_video_regression.json", "long_video_regression.py"]
    banned = {".mp4", ".mov", ".mkv", ".webm", ".wav", ".mp3", ".m4a", ".jpg", ".jpeg", ".png", ".db", ".sqlite", ".sqlite3", ".env"}
    assert not [p for p in folder.rglob("*") if p.suffix.lower() in banned]
    text = (folder / "long_video_regression.json").read_text(encoding="utf-8")
    assert not re.search(r"https?://|sk-[A-Za-z0-9]{8}|cookie|bearer|session_id|api_key|data:[a-z]+/|[A-Za-z0-9+/]{120}", text, re.I)
    assert len(text.encode()) < 100_000
