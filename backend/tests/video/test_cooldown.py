"""A blocked work counts once. Only a conclusive trial can reopen the platform."""
import asyncio
from types import SimpleNamespace

import pytest

from modules.video_source import cooldown
from modules.video_source.base import ResolveError
from modules.video_source.cooldown import CoolingDown, detect_source, guard, identify


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    now = SimpleNamespace(seconds=0)
    monkeypatch.setattr(cooldown, "time", SimpleNamespace(monotonic=lambda: now.seconds))
    cooldown.reset()
    yield now
    cooldown.reset()


@pytest.mark.parametrize("host,source", [
    ("www.rednote.com", "redbook"), ("xhslink.cn", "redbook"), ("xiaohongshu.com", "redbook"),
    ("b23.tv", "bilibili"), ("m.bilibili.com", "bilibili"), ("bili2233.cn", "bilibili"),
    ("v.douyin.com", "douyin"), ("www.iesdouyin.com", "douyin"), ("www.ixigua.com", "xigua"),
    ("m.toutiao.com", "toutiao"), ("v.kuaishou.com", "kuaishou"), ("m.gifshow.com", "kuaishou"),
    ("notdouyin.com", None), ("xiaohongshu.com.example.org", None), ("youtube.com", None),
])
def test_detect_source(host, source):
    assert detect_source(f"https://{host}/?url=https://v.douyin.com/") == source


def fail(url, source="douyin", code="rate_limited", work=None):
    error = ResolveError(code, "平台返回错误")
    with pytest.raises(ResolveError) as exc:
        with guard(source, url):
            if work:
                identify(work)
            raise error
    assert exc.value is error


def stopped(source="douyin"):
    with pytest.raises(CoolingDown) as exc:
        with guard(source, "https://example.org/next"):
            pytest.fail("request reached upstream during cooldown")
    assert exc.value.code == "rate_limited" and exc.value.retryable
    return exc.value.retry_after


def trip():
    for n in range(3):
        fail(f"https://douyin.com/video/{n}")


def test_share_parameters_aliases_and_recognized_short_links_count_once():
    fail("https://douyin.com/video/111?share=1")
    fail("https://www.douyin.com/video/111/?share=2")
    fail("https://v.douyin.com/short", work="111")
    fail("https://douyin.com/search?q=abc&modal_id=111")
    fail("https://so.douyin.com/video/detail?aweme_id=222")
    fail("https://douyin.com/search?q=abc&modal_id=333", code="blocked")
    assert stopped() == 300


def test_shared_platforms_and_unmanaged_sources():
    fail("https://douyin.com/video/1")
    fail("https://ixigua.com/2", "xigua")
    fail("https://toutiao.com/video/3", "toutiao")
    for source in ("douyin", "toutiao", "xigua"):
        assert stopped(source) == 300
    for source in ("redbook", "bilibili", "kuaishou", "youtube", None):
        with guard(source, "https://example.org"):
            pass
    for n in range(5):
        fail(f"https://youtu.be/{n}", "youtube")


def test_window_and_intervening_success(clock):
    fail("https://douyin.com/video/old")
    clock.seconds += 600
    fail("https://douyin.com/video/a")
    fail("https://douyin.com/video/b")
    with guard("douyin", "https://douyin.com/video/c"):
        pass
    trip()
    assert stopped() == 300


def test_trial_is_exclusive_and_restores_normal_duration(clock):
    trip()
    clock.seconds += 300
    fail("https://douyin.com/video/4")
    assert stopped() == 450
    clock.seconds += 450
    with guard("douyin", "https://douyin.com/video/5"):
        assert stopped("xigua") == 15
    trip()
    assert stopped() == 300


def test_backoff_stops_at_thirty_minutes(clock):
    trip()
    for delay in (300, 450, 675, 1013, 1519, 1800, 1800):
        assert stopped() == delay
        clock.seconds += delay
        fail("https://douyin.com/video/trial")


@pytest.mark.parametrize("code", ["not_found", "unsupported", "timeout", "network", "login_required", "restricted"])
def test_inconclusive_failures_neither_trip_nor_reset_the_gate(clock, code):
    for n in range(4):
        fail(f"https://douyin.com/video/{n}", code=code)
    trip()
    clock.seconds += 300
    fail("https://douyin.com/video/trial", code=code)
    with pytest.raises(asyncio.CancelledError):
        with guard("douyin", "https://douyin.com/video/trial"):
            raise asyncio.CancelledError
    fail("https://douyin.com/video/again")
    assert stopped() == 450


def test_stale_success_cannot_reopen_a_closed_gate():
    with guard("douyin", "https://douyin.com/video/slow"):
        trip()
    assert stopped() == 300
    cooldown.reset()
    with guard("douyin", "https://douyin.com/video/ok"):
        pass


def test_concurrent_trial_and_cancellation(clock):
    trip()
    clock.seconds += 300

    async def run():
        entered = asyncio.Event()

        async def probe():
            with guard("xigua", "https://ixigua.com/1"):
                entered.set()
                await asyncio.Event().wait()

        task = asyncio.create_task(probe())
        await entered.wait()
        assert stopped("toutiao") == 15
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        with guard("douyin", "https://douyin.com/video/2"):
            pass

    asyncio.run(run())
    trip()
    assert stopped() == 300
