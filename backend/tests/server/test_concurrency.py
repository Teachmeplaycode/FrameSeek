"""Concurrency and multi-tab safety tests for import pipelines, resolvers and SQLite stores."""
from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest

from modules.runtime import concurrency
from modules.frames import FrameJob
from modules.frames.grabber import GrabResult
from modules.accounts.members import Users
from modules.store import SessionStore
from modules.video_source import ResolvedVideo, Resolver, Stream
from modules.video_source.bilibili import BilibiliResolver


class _StubResolver(Resolver):
    platform = "stub"

    def __init__(self) -> None:
        self.refresh_calls = 0

    def matches(self, url: str) -> bool:
        return True

    async def resolve(self, url: str, part: int | None = None) -> ResolvedVideo:
        raise NotImplementedError

    async def refresh(self, video: ResolvedVideo) -> ResolvedVideo:
        self.refresh_calls += 1
        await asyncio.sleep(0.03)
        return ResolvedVideo(
            video.platform,
            video.video_id,
            video.canonical_url,
            video.title,
            video.duration,
            [Stream(f"https://cdn.example/fresh-{self.refresh_calls}.m4s", {}, "fresh")],
            audio_streams=[Stream(f"https://cdn.example/audio-{self.refresh_calls}.m4s", {}, "fresh-audio")],
            extra=dict(video.extra),
        )


def test_account_import_slot_limits_and_announces_queue(monkeypatch):
    monkeypatch.setenv("ACCOUNT_ACTIVE_IMPORTS", "2")
    concurrency.reset()

    class _Job:
        def __init__(self, name: str):
            self.name = name
            self.events: list[dict] = []

        def emit(self, event: dict) -> None:
            self.events.append(event)

    async def scenario():
        active = 0
        peak = 0
        jobs = [_Job(f"j{i}") for i in range(4)]

        async def worker(job: _Job):
            nonlocal active, peak
            async with concurrency.account_import_slot("u42", job):
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.03)
                active -= 1

        await asyncio.gather(*(worker(j) for j in jobs))
        return peak, jobs

    peak, jobs = asyncio.run(scenario())
    concurrency.reset()
    assert peak == 2
    assert any("排队中" in e["message"] for j in jobs for e in j.events)


def test_frame_slot_bounds_cross_job_concurrency(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("FRAME_FFMPEG_SLOTS", "3")
    concurrency.reset()
    active = 0
    peak = 0

    async def fake_grab(stream: Stream, t: float, out: Path) -> GrabResult:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.02)
        out.write_bytes(b"\xff\xd8\xff\xd9")
        active -= 1
        return GrabResult(True)

    resolver = _StubResolver()
    video = ResolvedVideo("stub", "v1", "https://example.com/v1", "demo", 20.0, [Stream("https://cdn.example/a.m4s", {}, "a")])

    async def scenario():
        j1 = FrameJob("j1", video, resolver, tmp_path / "j1", count=6, concurrency=4, grab=fake_grab)
        j2 = FrameJob("j2", video, resolver, tmp_path / "j2", count=6, concurrency=4, grab=fake_grab)
        await asyncio.gather(j1.run(), j2.run())
        return j1.coverage()["ok"], j2.coverage()["ok"]

    ok1, ok2 = asyncio.run(scenario())
    concurrency.reset()
    assert peak <= 3
    assert ok1 == 6 and ok2 == 6


def test_refresh_streams_coalesces_concurrent_pipeline_refreshes(tmp_path: Path):
    resolver = _StubResolver()
    video = ResolvedVideo("stub", "v1", "https://example.com/v1", "demo", 10.0, [Stream("https://cdn.example/old.m4s", {}, "old")])
    job = FrameJob("j1", video, resolver, tmp_path / "j1", count=2)

    async def scenario():
        gen = job._generation
        results = await asyncio.gather(*(job.refresh_streams(gen) for _ in range(4)))
        return results

    results = asyncio.run(scenario())
    assert all(results)
    assert resolver.refresh_calls == 1
    assert job.video.streams[0].url.endswith("fresh-1.m4s")


def test_bilibili_concurrent_risk_control_resets_session_once(monkeypatch):
    spi_calls = 0
    nav_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal spi_calls, nav_calls
        path = request.url.path
        if path.endswith("/finger/spi"):
            spi_calls += 1
            return httpx.Response(200, json={"code": 0, "data": {"b_3": f"b3-{spi_calls}", "b_4": f"b4-{spi_calls}"}})
        if path.endswith("/nav"):
            nav_calls += 1
            return httpx.Response(200, json={"code": -101, "data": {"wbi_img": {
                "img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
                "sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            }}})
        if spi_calls == 1:
            return httpx.Response(200, json={"code": -352, "message": "risk"})
        return httpx.Response(200, json={"code": 0, "data": {"ok": True}})

    async def no_sleep(_: float) -> None:
        return None

    monkeypatch.setattr("modules.video_source.bilibili.asyncio.sleep", no_sleep)

    async def scenario():
        resolver = BilibiliResolver(transport=httpx.MockTransport(handler))
        try:
            return await asyncio.gather(
                resolver._api("/x/web-interface/wbi/view", {"bvid": "BV1xx411c7mD"}),
                resolver._api("/x/web-interface/wbi/view", {"bvid": "BV1yy411c7mD"}),
            )
        finally:
            await resolver.aclose()

    res = asyncio.run(scenario())
    assert all(r["code"] == 0 for r in res)
    assert spi_calls == 2  # initial fetch + one coordinated reset


def test_sqlite_store_and_atomic_quota_under_parallel_threads(tmp_path: Path):
    users = Users(tmp_path / "members.sqlite3")
    uid = users.create("alice", "secret123", plan="free")

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(lambda _: users.try_consume(uid, "imports", 3), range(12)))

    assert sum(outcomes) == 3
    assert users.used(uid, "imports") == 3

    store = SessionStore(tmp_path / "sessions.sqlite3")
    resolver = _StubResolver()
    video = ResolvedVideo("stub", "v1", "https://example.com/v1", "demo", 10.0, [Stream("https://cdn.example/a.m4s", {}, "a")])
    job = FrameJob("sess001", video, resolver, tmp_path / "sess001", count=2)
    store.create(job, "https://example.com/v1", owner=f"u{uid}")

    def write_msg(i: int) -> None:
        store.add_message("sess001", "user", f"q-{i}", data={"idx": i})
        store.save_slots(job)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(write_msg, range(24)))

    assert len(store.messages("sess001")) == 24
    assert store.db.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
    store.close()
