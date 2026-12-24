"""Links through alcedo: its JSON as our ResolvedVideo, its errors as ours, and where it is tried."""
import asyncio
import json
import stat

import httpx
import pytest

from modules.video_source import alcedo, cooldown
from modules.video_source.alcedo import AlcedoResolver, to_video
from modules.video_source.base import ResolveError, ResolvedVideo, Resolver, Stream
from modules.video_source.registry import Registry

YOUTUBE = {
    "source": "youtube", "title": "Rick Astley - Never Gonna Give You Up", "duration": 213.0,
    "page_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "cover_url": "https://i.ytimg.com/x.jpg",
    "author": {"name": "Rick Astley"}, "expires_at": 1792362699,
    "formats": [
        {"label": "2160p AV1", "height": 2160, "codec": "AV1", "video_url": "https://v/2160av1", "audio_url": "https://a/140"},
        {"label": "1080p", "height": 1080, "codec": "", "video_url": "https://v/1080", "audio_url": "https://a/140"},
        {"label": "720p", "height": 720, "codec": "", "video_url": "https://v/720", "audio_url": "https://a/140"},
        {"label": "480p", "height": 480, "codec": "", "video_url": "https://v/480", "audio_url": "https://a/139"},
        {"label": "仅音频", "url": "https://a/251", "ext": "m4a"},  # no height: sound only, never a picture stream
    ],
}
DOUYIN = {"source": "douyin", "title": "跳舞", "duration": 15.0, "page_url": "https://www.douyin.com/video/1",
          "video_url": "https://v/douyin.mp4", "video_headers": {"Referer": "https://www.douyin.com/"},
          "formats": [{"label": "1080p", "height": 1080, "url": "https://v/douyin-1080.mp4", "codec": "H.265"}]}


def test_tracks_become_streams_h264_near_720p_first():
    v = to_video(YOUTUBE, "https://youtu.be/dQw4w9WgXcQ")
    assert v.platform == "youtube" and v.video_id.startswith("youtube-") and v.duration == 213
    assert [s.url for s in v.streams] == ["https://v/720", "https://v/480", "https://v/1080", "https://v/2160av1"]
    assert [s.url for s in v.audio_streams] == ["https://a/140", "https://a/139", "https://a/251"]
    assert v.streams[0].expires_at == 1792362699 and v.author == "Rick Astley" and v.extra["resolver"] == "alcedo"
    assert to_video(YOUTUBE, "x").video_id == v.video_id  # stable: a refresh finds the same video


def test_a_combined_file_carries_its_sound_and_the_headers():
    v = to_video(DOUYIN, "https://v.douyin.com/abc/")
    assert [s.url for s in v.streams] == ["https://v/douyin-1080.mp4"] and v.audio_streams[0].url == "https://v/douyin-1080.mp4"
    assert v.streams[0].headers == {"Referer": "https://www.douyin.com/"}


def test_an_image_post_becomes_a_picture_set():
    v = to_video({"source": "redbook", "title": "早餐", "page_url": "https://www.xiaohongshu.com/explore/1",
                  "video_headers": {"Referer": "https://www.xiaohongshu.com/"},
                  "images": [{"url": "https://i/1.webp"}, {"url": "https://i/2.webp", "live_photo_url": "https://v/2.mp4"}]}, "u")
    assert v.extra["kind"] == "images" and v.streams == [] and v.duration == 2
    headers = {"Referer": "https://www.xiaohongshu.com/"}
    assert v.extra["images"][0] == {"url": "https://i/1.webp", "headers": headers}
    assert v.extra["images"][1] == {"url": "https://i/2.webp", "headers": headers, "live_photo_url": "https://v/2.mp4"}
    assert v.public()["kind"] == "images" and v.public()["image_count"] == 2


def fake_binary(tmp_path, stdout="", stderr="", code=0):
    """A stand-in alcedo: prints what it's told and records its environment."""
    script = tmp_path / "alcedo"
    script.write_text("#!/bin/sh\n"
                      f"env > {tmp_path}/env.txt\n"
                      f"cat <<'EOF_OUT'\n{stdout}\nEOF_OUT\n"
                      f"cat >&2 <<'EOF_ERR'\n{stderr}\nEOF_ERR\n"
                      f"exit {code}\n")
    script.chmod(script.stat().st_mode | stat.S_IEXEC)
    return script


@pytest.fixture(autouse=True)
def reset_cooldown():
    cooldown.reset()
    yield
    cooldown.reset()


@pytest.fixture
def conf(monkeypatch):
    values = {}
    monkeypatch.setattr(alcedo, "settings", lambda: values)
    monkeypatch.setattr(alcedo, "fake_ip_dns", lambda: True)
    return values


def test_the_binary_gets_our_logins_and_the_fake_ip_setting(tmp_path, conf):
    conf.update(ALCEDO_BIN=str(fake_binary(tmp_path, stdout=json.dumps(YOUTUBE))), BILIBILI_COOKIE="SESSDATA=secret")
    v = asyncio.run(AlcedoResolver().resolve("https://www.youtube.com/watch?v=dQw4w9WgXcQ"))
    env = (tmp_path / "env.txt").read_text()
    assert v.title.startswith("Rick") and "ALCEDO_BILI_COOKIE=SESSDATA=secret" in env and "ALCEDO_SSRF_DNS=0" in env


def test_alcedo_failures_become_ours(tmp_path, conf):
    conf.update(ALCEDO_BIN=str(fake_binary(tmp_path, stderr="解析失败 [login] 平台要求登录（需要 cookie https://x）", code=1)))
    with pytest.raises(ResolveError) as e:
        asyncio.run(AlcedoResolver().resolve("https://www.xiaohongshu.com/explore/1"))
    assert e.value.code == "login_required" and e.value.message.startswith("平台要求登录") and "https://" not in e.value.message
    conf.update(ALCEDO_BIN=str(fake_binary(tmp_path, stderr="解析失败 [blocked] 412", code=1)))
    with pytest.raises(ResolveError) as e:
        asyncio.run(AlcedoResolver().resolve("https://www.douyin.com/video/1"))
    assert e.value.code == "rate_limited" and e.value.retryable


def test_without_alcedo_nothing_changes(conf, monkeypatch):
    monkeypatch.setattr(alcedo, "find_binary", lambda: None)
    assert not AlcedoResolver().matches("https://www.douyin.com/video/1")


def test_the_service_is_used_when_configured(conf, monkeypatch):
    conf.update(ALCEDO_URL="http://127.0.0.1:7878/", ALCEDO_SERVE_TOKEN="t")
    seen = {}

    def handler(request):
        seen.update(url=str(request.url), auth=request.headers.get("authorization"))
        if "deleted" in str(request.url):
            return httpx.Response(404, json={"reason": "deleted", "message": "内容没了"})
        return httpx.Response(200, json=DOUYIN)

    real = httpx.AsyncClient
    monkeypatch.setattr(alcedo.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    v = asyncio.run(AlcedoResolver().resolve("https://v.douyin.com/abc/"))
    assert v.platform == "douyin" and seen["url"].startswith("http://127.0.0.1:7878/parse?url=") and seen["auth"] == "Bearer t"
    with pytest.raises(ResolveError) as e:
        asyncio.run(AlcedoResolver().resolve("https://v.douyin.com/deleted/"))
    assert e.value.code == "not_found"


class Flaky(Resolver):
    platform = "bilibili"

    def __init__(self, code):
        self.code = code

    def matches(self, url):
        return "bilibili" in url

    async def resolve(self, url, part=None):
        raise ResolveError(self.code, "B 站风控")


class Backup(Resolver):
    platform = "alcedo"

    def __init__(self, ok=True):
        self.ok = ok

    def matches(self, url):
        return True

    async def resolve(self, url, part=None):
        if not self.ok:
            raise ResolveError("upstream", "alcedo 也失败了")
        return ResolvedVideo("bilibili", "BV1", url, "t", 10, [Stream("https://v", {}, "s")])


def test_a_bilibili_failure_gets_a_second_try_through_alcedo():
    url = "https://www.bilibili.com/video/BV1atp96AE8j/"
    r, v = asyncio.run(Registry([Flaky("risk_control"), Backup()]).resolve(url))
    assert isinstance(r, Backup) and v.title == "t"
    with pytest.raises(ResolveError) as e:  # both fail: the first reason is shown
        asyncio.run(Registry([Flaky("risk_control"), Backup(ok=False)]).resolve(url))
    assert e.value.message == "B 站风控"
    with pytest.raises(ResolveError):  # not a pushback: no second try
        asyncio.run(Registry([Flaky("part_not_found"), Backup()]).resolve(url))


@pytest.mark.parametrize("url,part", [
    ("https://www.bilibili.com/video/BV1GY4y1V7P8/?p=13", None),
    ("https://m.bilibili.com/video/BV1GY4y1V7P8/?%70=13", None),
    ("https://www.bilibili.com/video/BV1GY4y1V7P8/", 13),
    ("https://www.bilibili.com/video/BV1GY4y1V7P8/", 1),
    ("https://b23.tv/example", None),
    ("https://bili2233.cn/example", None),
])
def test_bilibili_fallback_preserves_parts_and_short_links(url, part, monkeypatch, conf):
    class Native(Flaky):
        def matches(self, url):
            return True

    async def parse(self, target):
        assert target == (f"{url}?p={part}" if part else url)
        page = "https://www.bilibili.com/video/BV1GY4y1V7P8/?p=13" if "bilibili.com" not in url else target
        return {"source": "bilibili", "duration": 25, "page_url": page, "video_url": "https://v/part"}

    conf["ALCEDO_URL"] = "http://127.0.0.1:7878"
    monkeypatch.setattr(AlcedoResolver, "_serve", parse)
    r, video = asyncio.run(Registry([Native("risk_control"), AlcedoResolver()]).resolve(url, part))
    assert isinstance(r, AlcedoResolver)
    assert video.part == (part or 13)


def test_bilibili_fallback_accepts_an_explicit_first_p_in_the_url():
    url = "https://www.bilibili.com/video/BV1GY4y1V7P8/?p=1"
    resolver, _ = asyncio.run(Registry([Flaky("risk_control"), Backup()]).resolve(url))
    assert isinstance(resolver, Backup)


def test_saved_sessions_find_their_resolver():
    assert AlcedoResolver().serves("douyin") and AlcedoResolver().serves("youtube")
    assert not AlcedoResolver().serves("bilibili") and not AlcedoResolver().serves("local")


def test_a_missing_duration_is_read_from_the_stream(tmp_path, conf, monkeypatch):
    weibo = {"source": "weibo", "title": "微博视频", "page_url": "https://weibo.com/tv/show/1", "video_url": "https://v/w.mp4"}
    conf.update(ALCEDO_BIN=str(fake_binary(tmp_path, stdout=json.dumps(weibo))))

    async def probe(stream):
        return 61.5 if stream.url == "https://v/w.mp4" else 0.0

    monkeypatch.setattr(alcedo, "probe_duration", probe)
    assert asyncio.run(AlcedoResolver().resolve("https://weibo.com/tv/show/1")).duration == 61.5


def test_ordered_images_keep_notice_headers_and_live_photos():
    data = {"source": "kuaishou", "notice": "仅提供实况照片的封面", "video_headers": {"Referer": "base", "X": "1"},
            "images": [{"url": "a", "live_photo_url": "live"}, {"url": "b", "live_photo_url": ""}],
            "assets": [{"kind": "image", "url": "b", "headers": {"Referer": "custom"}},
                       {"kind": "file", "url": "ignore"}, {"kind": "image", "url": "a"}]}
    v = to_video(data, "https://kuaishou.com/1")
    assert v.extra["kind"] == "images" and v.duration == 2
    assert v.extra["images"] == [
        {"url": "b", "headers": {"Referer": "custom", "X": "1"}},
        {"url": "a", "headers": {"Referer": "base", "X": "1"}, "live_photo_url": "live"},
    ]
    assert v.extra["notice"] == data["notice"] and data["notice"] in v.public()["notes"]


def test_assets_without_legacy_media_preserve_order():
    images = [{"kind": "image", "url": "b"}, {"kind": "image", "url": "a"}]
    v = to_video({"assets": images}, "https://example.org/post")
    assert v.extra["kind"] == "images" and [p["url"] for p in v.extra["images"]] == ["b", "a"]
    v = to_video({"assets": [images[0], {"kind": "video", "url": "v2", "headers": {"X": "2"}}, images[1],
                             {"kind": "video", "url": "v1", "audio_url": "a1", "video_headers": {"X": "1"}}],
                  "video_headers": {"Referer": "base"}, "notice": "部分素材可用"}, "https://example.org/post")
    # Multi-video carousels must keep only the primary video in streams/audio_streams so fallback
    # never mixes frames/audio from a different video asset.
    assert [s.url for s in v.streams] == ["v2"]
    assert [s.url for s in v.audio_streams] == ["v2"]
    assert v.streams[0].headers == {"Referer": "base", "X": "2"}
    assert any("另有 1 个视频" in note for note in v.notes)
    assert v.extra["notice"] in v.notes and v.public()["kind"] == "video"
    assert [a["url"] for a in v.extra["assets"]] == ["b", "v2", "a", "v1"]
    assert "assets" not in v.public()
    assert [p["url"] for p in v.extra["images"]] == ["b", "a"]

    # When formats already supply the primary video, additional video assets stay out of streams.
    v_with_fmt = to_video({
        "video_url": "v1",
        "formats": [{"label": "720p", "height": 720, "url": "v1"}],
        "assets": [{"kind": "video", "url": "v1"}, {"kind": "video", "url": "v2"}],
    }, "https://instagram.com/p/1")
    assert [s.url for s in v_with_fmt.streams] == ["v1"]
    assert [s.url for s in v_with_fmt.audio_streams] == ["v1"]
    assert any("另有 1 个视频" in note for note in v_with_fmt.notes)


def test_failure_strips_non_http_proxy_credentials():
    err = alcedo.failure("network", "代理失败 socks5://user:secret@10.0.0.1:1080/path 连接超时")
    assert "secret" not in err.message and "socks5://" not in err.message and "代理失败" in err.message


@pytest.mark.parametrize("hls", [
    {"url": "https://host/list.M3U8?token=x"}, {"url": "https://host/list", "ext": "m3u8"},
    {"url": "https://host/list", "ext": "hls"}, {"url": "https://host/list", "hls": True},
    {"url": "https://manifest.googlevideo.com/api/manifest/hls_variant/x"},
])
def test_seekable_before_hls_and_hls_still_works_alone(hls):
    direct = {"height": 1080, "codec": "H.265", "url": "https://host/direct.mp4"}
    v = to_video({"formats": [{**hls, "height": 720}, direct]}, "u")
    assert [s.url for s in v.streams] == [direct["url"], hls["url"]]
    v = to_video({"formats": [hls], "video_url": direct["url"]}, "u")
    assert v.streams[0].url == direct["url"]
    v = to_video({"formats": [hls]}, "u")
    assert v.streams[0].url == v.audio_streams[0].url == hls["url"]
    v = to_video({"video_url": hls["url"]}, "u")
    assert v.streams[0].url == hls["url"]


@pytest.mark.parametrize("data,hint", [
    ({"documents": [{"title": "小说", "text": "正文"}]}, "文稿"),
    ({"is_directory": True, "entries": []}, "目录"),
    ({"notice": "仅返回封面"}, "仅返回封面"),
])
def test_non_media_has_specific_guidance(data, hint):
    with pytest.raises(ResolveError, match=hint) as exc:
        to_video(data, "u")
    assert exc.value.code == "no_stream"


def test_installed_versions_sort_numerically(tmp_path, conf, monkeypatch):
    monkeypatch.setattr(alcedo.shutil, "which", lambda _: None)
    monkeypatch.setenv("GONGJING_DATA_DIR", str(tmp_path))
    for version in ("0.5.0", "0.10.0", "0.9.12", "0.10.2", "0.10.11", "unknown"):
        path = tmp_path / "tools" / f"alcedo-{version}" / "alcedo-cli-test" / "bin" / "alcedo"
        path.parent.mkdir(parents=True)
        path.touch()
    assert "alcedo-0.10.11/" in alcedo.find_binary()


@pytest.mark.parametrize("message,expected", [
    ("解析失败", "该视频没有第 13 P"),
    ("", "该视频没有第 13 P"),
    ("该作品已由作者删除", "该作品已由作者删除"),
])
def test_serve_prefers_clear_detail_without_leaking_url(conf, monkeypatch, message, expected):
    conf.update(ALCEDO_URL="http://127.0.0.1:7878")

    def handler(request):
        return httpx.Response(404, json={"reason": "deleted", "message": message,
                                         "detail": "该视频没有第 13 P https://example.org/?sig=private"})

    real = httpx.AsyncClient
    monkeypatch.setattr(alcedo.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    with pytest.raises(ResolveError) as exc:
        asyncio.run(AlcedoResolver().resolve("https://www.bilibili.com/video/BV1GY4y1V7P8", 13))
    assert exc.value.code == "not_found" and exc.value.message == expected


def test_explicit_part_replaces_query_and_refresh_keeps_part(monkeypatch, conf):
    seen = []

    async def parse(self, url):
        seen.append(url)
        return {"source": "bilibili", "duration": 5, "video_url": "https://v/part"}

    monkeypatch.setattr(AlcedoResolver, "_run", parse)
    resolver = AlcedoResolver()
    video = asyncio.run(resolver.resolve("https://www.bilibili.com/video/BV1GY4y1V7P8/?p=2&t=5&%70=7#here", 13))
    assert asyncio.run(resolver.refresh(video)).part == 13
    assert seen == ["https://www.bilibili.com/video/BV1GY4y1V7P8/?t=5&p=13#here"] * 2
    asyncio.run(resolver.resolve("https://youtube.com/watch?v=abc", 7))
    assert seen[-1] == "https://youtube.com/watch?v=abc"


@pytest.mark.parametrize("service", [True, False])
def test_platform_cooldown_stops_before_parse(service, monkeypatch, conf):
    if service:
        conf["ALCEDO_URL"] = "http://127.0.0.1:7878"
    seen = []

    async def blocked(self, url):
        seen.append(url)
        raise alcedo.failure("blocked", "访问受限")

    monkeypatch.setattr(AlcedoResolver, "_serve" if service else "_run", blocked)
    for n in (1, 1, 2, 3):
        with pytest.raises(ResolveError, match="访问受限"):
            asyncio.run(AlcedoResolver().resolve(f"https://douyin.com/video/{n}"))
    with pytest.raises(cooldown.CoolingDown):
        asyncio.run(AlcedoResolver().resolve("https://www.toutiao.com/video/4"))
    assert len(seen) == 4


def test_short_link_explicit_selection_overrides_redirect(monkeypatch, conf):
    async def expand(self, url):
        assert url == "https://b23.tv/example"
        return "https://www.bilibili.com/video/BV1GY4y1V7P8?p=2"

    async def parse(self, url):
        assert url == "https://www.bilibili.com/video/BV1GY4y1V7P8?p=8"
        return {"source": "bilibili", "duration": 15, "video_url": "https://v/part"}

    monkeypatch.setattr(alcedo.BilibiliResolver, "_expand", expand)
    monkeypatch.setattr(AlcedoResolver, "_run", parse)
    v = asyncio.run(AlcedoResolver().resolve("https://b23.tv/example", 8))
    assert v.part == 8


def test_implicit_first_part_refresh_and_mismatching_response(monkeypatch, conf):
    page = "https://www.bilibili.com/video/BV1GY4y1V7P8"

    async def parse(self, url):
        return {"source": "bilibili", "duration": 15, "video_url": "https://v/part",
                "page_url": page if url == page else page + "?p=2"}

    monkeypatch.setattr(AlcedoResolver, "_run", parse)
    resolver = AlcedoResolver()
    v = asyncio.run(resolver.resolve(page))
    assert asyncio.run(resolver.refresh(v)).canonical_url == page
    with pytest.raises(ResolveError) as exc:
        asyncio.run(resolver.resolve(page, 8))
    assert exc.value.code == "identity_mismatch"


def test_assets_also_listed_in_formats_keep_their_headers_without_duplicates():
    v = to_video({"formats": [{"url": "v1", "height": 720}], "video_url": "v1",
                  "assets": [{"kind": "video", "url": "v1", "headers": {"X": "1"}},
                             {"kind": "video", "url": "v2", "headers": {"X": "2"}}]}, "u")
    assert [(s.url, s.headers) for s in v.streams] == [("v1", {"X": "1"})]
    assert [s.url for s in v.audio_streams] == ["v1"]
    assert any("另有 1 个视频" in note for note in v.notes)
