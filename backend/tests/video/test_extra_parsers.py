"""贴吧、即梦、豆包 and 小黑盒 read directly: their answers as our ResolvedVideo, their refusals as ours. No network."""
import asyncio
import json
from email.parser import BytesParser

import httpx
import pytest

from modules.frames import images
from modules.video_source import extra_parsers as extra
from modules.video_source.base import ResolveError
from modules.video_source.extra_parsers import ExtraSitesResolver, read_message, write_message
from modules.video_source.registry import Registry

THREAD = "9691419037"
TIEBA = f"https://tieba.baidu.com/p/{THREAD}"
PIC = "https://tiebapic.baidu.com/forum/{0}/{1}.jpg?tbpicau=2027-01-04-05_{0}"
POST = "596c71f845b6"
XHH = f"https://www.xiaoheihe.cn/app/bbs/link/{POST}"
CDN = "https://imgheybox1.max-c.com/bbs/2026/06/02"
RESIZE = "?imageMogr2/auto-orient/ignore-error/1/format/jpg/thumbnail/850x1450%3E"
VID = "a" * 32
JIMENG = "https://jimeng.jianying.com/activities/reflux/mproject?id=123&share_token=test"
DOUBAO = f"https://www.doubao.com/video-sharing?share_id=123&video_id={VID}&creation_id=456"


def resolve(handler, url, part=None, probed=12.5):
    """(the video, the requests made, the addresses probed for a duration)"""
    calls, probes = [], []

    def handle(request):
        calls.append(request)
        return handler(request)

    async def probe(address, headers):
        probes.append((address, headers))
        return probed

    r = ExtraSitesResolver(transport=httpx.MockTransport(handle), probe=probe)
    return asyncio.run(r.resolve(url, part)), calls, probes


def refused(handler, url, part=None, **kwargs) -> ResolveError:
    with pytest.raises(ResolveError) as e:
        resolve(handler, url, part, **kwargs)
    return e.value


def no_request(request):
    raise AssertionError(f"unexpected request: {request.url}")


def answers(status=200, **kwargs):
    return lambda request: httpx.Response(status, **kwargs)


# --- which links -----------------------------------------------------------------------------

@pytest.mark.parametrize(("url", "site"), [
    (TIEBA, "tieba"), ("http://c.tieba.baidu.com/p/1", "tieba"), (JIMENG, "jimeng"), (DOUBAO, "doubao"), (XHH, "xiaoheihe"),
    (f"https://api.xiaoheihe.cn/v3/bbs/app/api/web/share?link_id={POST}", "xiaoheihe"),
    ("https://www.baidu.com/p/1", None), ("https://nottieba.baidu.com.evil.example/p/1", None), ("https://evildoubao.com/video-sharing", None),
    ("https://tieba.baidu.com@evil.example/p/1", None), ("ftp://tieba.baidu.com/p/1", None), ("file:///p/1", None),
    ("javascript:alert(1)//tieba.baidu.com", None), ("https://[tieba.baidu.com/p/1", None),
])
def test_only_web_links_of_these_sites_match(url, site):
    assert extra.site_of(url) == site
    assert ExtraSitesResolver().matches(url) is (site is not None)


def test_other_links_are_refused_without_a_request():
    assert refused(no_request, "file:///etc/passwd").code == "unsupported_platform"


def test_saved_sessions_of_these_sites_are_served():
    r = ExtraSitesResolver()
    assert all(r.serves(p) for p in ("tieba", "jimeng", "doubao", "xiaoheihe"))
    assert not any(r.serves(p) for p in ("bilibili", "douyin", "local", "extra_sites"))


@pytest.mark.parametrize(("url", "domains", "expected"), [
    ("http://a.doubao.com/x.mp4?s=1", ("doubao.com",), "https://a.doubao.com/x.mp4?s=1"),
    ("https://doubao.com.evil.example/x.mp4", ("doubao.com",), ""), ("https://u:p@a.doubao.com/x", ("doubao.com",), ""),
    ("file:///etc/passwd", (), ""), ("ftp://a.example/x", (), ""), ("//a.example/x", (), ""), ("https:///x", (), ""),
    ("https://[bad", (), ""), ("", (), ""), (None, (), ""), ({"url": 1}, (), ""),
])
def test_returned_addresses_must_be_web_addresses(url, domains, expected):
    assert extra.media_url(url, *domains) == expected


def test_requests_go_through_the_mainland_proxy_with_a_time_limit(monkeypatch):
    seen = []
    client = httpx.AsyncClient

    def create(**kwargs):
        seen.append(kwargs)
        return client(transport=httpx.MockTransport(answers(500)), timeout=kwargs["timeout"])

    monkeypatch.setenv("CN_PROXY", "http://10.0.0.1:43128")
    monkeypatch.setattr(extra.httpx, "AsyncClient", create)
    with pytest.raises(ResolveError):
        asyncio.run(ExtraSitesResolver().resolve(XHH))
    assert seen[0]["proxy"] == "http://10.0.0.1:43128" and seen[0]["timeout"] == extra.TIMEOUT
    assert seen[0]["follow_redirects"] is False


@pytest.mark.parametrize("url", [TIEBA, JIMENG, DOUBAO, XHH])
@pytest.mark.parametrize(("status", "code", "retryable"), [(403, "rate_limited", True), (429, "rate_limited", True),
                                                          (404, "not_found", False), (502, "upstream", False)])
def test_http_refusals_are_explained(url, status, code, retryable):
    error = refused(answers(status), url)
    assert (error.code, error.retryable) == (code, retryable)


@pytest.mark.parametrize("url", [TIEBA, JIMENG, DOUBAO, XHH])
@pytest.mark.parametrize(("failure", "code"), [(httpx.ReadTimeout, "timeout"), (httpx.ConnectError, "network")])
def test_a_site_out_of_reach_can_be_tried_again(url, failure, code):
    def handler(request):
        raise failure("secret https://signed.example/?token=1", request=request)

    error = refused(handler, url)
    assert error.code == code and error.retryable and "token" not in error.message


# --- 百度贴吧 -----------------------------------------------------------------------------------

def test_messages_survive_a_round_trip_and_bad_ones_are_refused():
    raw = write_message([(4, int(THREAD)), (5, 0), (5, 300), (18, "页"), (25, write_message([(1, 2)]))])
    assert read_message(raw) == {4: [int(THREAD)], 5: [0, 300], 18: ["页".encode()], 25: [b"\x08\x02"]}
    assert read_message(b"\x0d1234\x111234567\x38") == {1: [b"1234"], 2: [b"1234567\x38"]}  # fixed 32 and 64 bits
    for bad in (b"\x0a\x05ab", b"\x08", b"\x08" + b"\xff" * 11, b"\x00\x01", b"\x0b", b"\x0d12"):
        with pytest.raises(ValueError):
            read_message(bad)


def words(value):
    return write_message([(2, value)])  # a type of 0 is not sent


def image(name, kind=3, sizes=("w720", "w1920", "item")):
    numbers = {"w720": 8, "w1920": 9, "item": 25}
    return write_message([(1, kind), *((numbers[s], PIC.format(s, name)) for s in sizes)])


def clip(name, seconds=170):
    return write_message([(1, 5), (3, f"http://tb-video.bdstatic.com/{name}.mp4?tbau=1"), (4, PIC.format("cover", name)), (13, seconds)])


def thread(*floors, pages=1, title="壁纸分享"):
    author = write_message([(2, 42), (3, "login_name"), (4, "楼主昵称")])
    posts = [(6, write_message([(3, n), *((5, c) for c in floor)])) for n, floor in enumerate(floors, 1)]
    data = write_message([(3, write_message([(5, pages)])), *posts, (8, write_message([(3, title), (18, author)]))])
    return write_message([(1, write_message([(1, 0)])), (2, data)])


def sent(request) -> dict:
    """The fields of a thread request."""
    form = BytesParser().parsebytes(b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n" + request.content)
    return read_message(read_message(form.get_payload()[0].get_payload(decode=True))[1][0])


def tieba(pages: dict | bytes):
    return lambda request: httpx.Response(200, content=pages if isinstance(pages, bytes) else pages[sent(request)[18][0]])


@pytest.mark.parametrize(("url", "ident"), [
    (TIEBA, THREAD), (f"{TIEBA}?share=9105&fr=share&pid=1", THREAD), (f"http://c.tieba.baidu.com/p/{THREAD}/", THREAD),
    (f"https://tieba.baidu.com/f?kz={THREAD}", THREAD), (f"https://tieba.baidu.com/mo/q/m?tid={THREAD}", THREAD),
    ("https://tieba.baidu.com/f?kw=steam", ""), ("https://tieba.baidu.com/home/main?un=x", ""),
    ("https://tieba.baidu.com/p/12a", ""), ("https://tieba.baidu.com/", ""),
])
def test_thread_links(url, ident):
    assert extra.tieba_id(url) == ident
    if not ident:
        error = refused(no_request, url)
        assert error.code == "unsupported_platform" and "单个帖子" in error.message


def test_a_threads_pictures_in_floor_order_as_originals():
    body = thread([words("说明"), image("a"), write_message([(1, 2), (2, "表情")])], [image("b", kind=20), image("a")])
    v, calls, probes = resolve(tieba(body), f"{TIEBA}?fr=share")
    assert images.is_images(v) and v.streams == [] and v.audio_streams == [] and v.duration == 2 and not probes
    assert [i["url"] for i in v.extra["images"]] == [PIC.format("item", "a"), PIC.format("item", "b")]
    assert v.extra["images"][0]["headers"]["User-Agent"] and v.extra["resolver"] == "extra_sites"
    assert (v.platform, v.video_id, v.canonical_url, v.title, v.author) == ("tieba", THREAD, TIEBA, "壁纸分享", "楼主昵称")
    assert v.cover == PIC.format("item", "a") and v.public()["kind"] == "images" and v.public()["image_count"] == 2
    # The opening poster's floors, first page, and nothing about an account.
    request = calls[0]
    fields = sent(request)
    assert str(request.url) == extra.TIEBA_API and request.headers["x_bd_data_type"] == "protobuf"
    assert {n: fields[n] for n in (4, 5, 18)} == {4: [int(THREAD)], 5: [1], 18: [1]} and set(fields) == {4, 5, 13, 18, 25}
    assert "cookie" not in request.headers and "authorization" not in request.headers


def test_a_picture_without_an_original_falls_back_to_the_largest_preview():
    v, *_ = resolve(tieba(thread([image("a", sizes=("w720", "w1920")), image("b", sizes=("w720",))])), TIEBA)
    assert [i["url"] for i in v.extra["images"]] == [PIC.format("w1920", "a"), PIC.format("w720", "b")]


def test_an_address_that_is_not_the_webs_is_left_out():
    local = write_message([(1, 3), (9, PIC.format("w1920", "a")), (25, "file:///etc/passwd")])
    v, *_ = resolve(tieba(thread([local])), TIEBA)
    assert [i["url"] for i in v.extra["images"]] == [PIC.format("w1920", "a")]


def test_a_threads_video_carries_its_sound():
    v, _, probes = resolve(tieba(thread([clip("v1"), image("a")])), TIEBA)
    assert v.platform == "tieba" and v.public()["kind"] == "video" and v.duration == 170 and not probes
    assert v.streams[0].url == v.audio_streams[0].url == "https://tb-video.bdstatic.com/v1.mp4?tbau=1"
    assert v.cover == PIC.format("cover", "v1") and any("1 张图片" in n for n in v.notes)


def test_a_video_without_a_duration_is_probed_or_refused():
    body = tieba(thread([clip("v1", seconds=0)]))
    v, _, probes = resolve(body, TIEBA)
    assert v.duration == 12.5 and probes == [(v.streams[0].url, v.streams[0].headers)]
    assert refused(body, TIEBA, probed=0.0).code == "no_stream"


def test_several_videos_are_parts():
    body = tieba(thread([clip("v1")], [clip("v2", 30), clip("v1")]))
    v, *_ = resolve(body, TIEBA)
    assert [(p.index, p.duration) for p in v.parts] == [(1, 170), (2, 30)] and v.part == 1 and "v1.mp4" in v.streams[0].url
    second, *_ = resolve(body, TIEBA, part=2)
    assert second.part == 2 and "v2.mp4" in second.streams[0].url and second.duration == 30
    assert refused(body, TIEBA, part=3).code == "part_not_found"


def test_a_refresh_finds_the_same_part():
    body = tieba(thread([clip("v1")], [clip("v2")]))

    async def run():
        r = ExtraSitesResolver(transport=httpx.MockTransport(body))
        return await r.refresh(await r.resolve(TIEBA, 2))

    v = asyncio.run(run())
    assert v.part == 2 and "v2.mp4" in v.streams[0].url


@pytest.mark.parametrize(("pages", "requested", "limited"), [(1, [1], False), (2, [1, 2], False), (9, [1, 2, 3], True)])
def test_long_threads_are_read_up_to_a_limit(pages, requested, limited):
    v, calls, _ = resolve(tieba({n: thread([image(f"p{n}")], pages=pages) for n in range(1, 10)}), TIEBA)
    assert sorted(sent(c)[18][0] for c in calls) == requested
    assert [i["url"] for i in v.extra["images"]] == [PIC.format("item", f"p{n}") for n in requested]
    assert any("前 90 楼" in n for n in v.notes) is limited


def test_more_pictures_than_an_import_takes_are_cut_and_said_so():
    v, *_ = resolve(tieba(thread([image(f"i{n}") for n in range(70)])), TIEBA)
    assert len(v.extra["images"]) == images.MAX_IMAGES == v.duration and any("70" in n for n in v.notes)


@pytest.mark.parametrize(("body", "code", "text"), [
    (write_message([(1, write_message([(1, 4), (2, "贴子可能已被删除")]))]), "not_found", "已被删除"),
    (write_message([(1, write_message([(1, 110), (2, "未知")]))]), "upstream", "110 未知"),
    (thread([words("纯文字")]), "no_stream", "没有在这个帖子里发图片"),
    (b"<html>", "upstream", "不一致"),
    (write_message([(2, write_message([(6, 7)]))]), "upstream", "不一致"),  # a number where a floor should be
])
def test_threads_that_cannot_be_read_say_why(body, code, text):
    error = refused(tieba(body), TIEBA)
    assert error.code == code and text in error.message


# --- 即梦 --------------------------------------------------------------------------------------

def jimeng(**changes):
    meta = {"video_id": "123", "download_info": {"url": "https://v.jimeng.com/download.mp4"},
            "video_url": "https://v.jimeng.com/preview.mp4", "cover_url": "https://p.byteimg.com/cover.jpg", **changes}
    page = {"creation": {"metadata": meta, "creator_info": {"creator": {"user_name": "作者"}}},
            "recommend_list": [{"metadata": {"video_id": "123", "video_url": "https://v.jimeng.com/other.mp4"}}]}
    return answers(json={"err_no": 0, "data": {"page_info": page}})


def test_a_jimeng_share_gives_the_download_file():
    v, calls, probes = resolve(jimeng(), JIMENG)
    assert (v.platform, v.video_id, v.title, v.author, v.duration) == ("jimeng", "123", "即梦视频 123", "作者", 12.5)
    assert v.streams[0].url == v.audio_streams[0].url == "https://v.jimeng.com/download.mp4"
    assert v.streams[0].headers["Referer"] == "https://jimeng.jianying.com/" and v.cover == "https://p.byteimg.com/cover.jpg"
    assert json.loads(calls[0].content) == {"item_id": "123", "query_params": {"id": "123", "share_token": "test"}}
    assert v.canonical_url == JIMENG and probes[0][0] == v.streams[0].url  # the address a refresh starts from


def test_a_jimeng_short_link_is_followed_one_step():
    def handler(request):
        if request.url.path == "/s/abc":
            return httpx.Response(302, headers={"location": "/activities/reflux/mproject?id=123&share_token=test"})
        return jimeng()(request)

    v, calls, _ = resolve(handler, "http://jimeng.jianying.com/s/abc?utm=1")
    assert v.canonical_url == JIMENG and [str(c.url) for c in calls][0] == "https://jimeng.jianying.com/s/abc"


@pytest.mark.parametrize("location", ["https://evil.example/activities/reflux/mproject?id=123", "/ai-tool/home", ""])
def test_a_jimeng_short_link_to_elsewhere_is_not_followed(location):
    def handler(request):
        assert request.url.path == "/s/abc"
        return httpx.Response(302, headers={"location": location})

    assert refused(handler, "https://jimeng.jianying.com/s/abc").code == "unsupported_platform"


def test_jimeng_falls_back_to_the_preview_and_does_without_a_cover():
    v, *_ = resolve(jimeng(download_info=None, cover_url=None), JIMENG)
    assert v.streams[0].url == "https://v.jimeng.com/preview.mp4" and v.cover == ""


@pytest.mark.parametrize(("handler", "code"), [
    (jimeng(video_id="456"), "restricted"),  # another video than the one shared
    (jimeng(download_info={}, video_url=""), "no_stream"),
    (jimeng(download_info={"url": "https://jimeng.com.evil.example/v.mp4"}), "upstream"),
    (answers(json={"err_no": 7, "data": None}), "restricted"),
    (answers(json={"err_no": 0, "data": "x"}), "restricted"), (answers(json=[1]), "restricted"), (answers(text="<html>"), "upstream"),
])
def test_jimeng_shares_that_cannot_be_read(handler, code):
    assert refused(handler, JIMENG).code == code


@pytest.mark.parametrize("url", ["https://jimeng.jianying.com/ai-tool/home", "https://jimeng.jianying.com/activities/reflux/mproject?id=1x"])
def test_other_jimeng_pages_are_refused_without_a_request(url):
    assert refused(no_request, url).code == "unsupported_platform"


# --- 豆包 --------------------------------------------------------------------------------------

def doubao(main="https://v9-videoweb.doubao.com/movie.mp4", code=0, **play):
    return answers(json={"code": code, "data": {"user_info": {"nickname": "作者"}, "play_info": {
        "main": main, "width": 720, "height": 1280, "poster_url": "https://p.douyinpic.com/c.jpg", **play}}})


def test_a_doubao_share_gives_its_video():
    v, calls, _ = resolve(doubao(), DOUBAO + "&extra=1")
    assert (v.platform, v.video_id, v.title, v.author, v.duration) == ("doubao", "123", "豆包视频 123", "作者", 12.5)
    assert v.streams[0].url == v.audio_streams[0].url == "https://v9-videoweb.doubao.com/movie.mp4" and v.streams[0].height == 1280
    assert v.streams[0].headers["Referer"] == "https://www.doubao.com/" and v.cover == "https://p.douyinpic.com/c.jpg"
    assert v.canonical_url == DOUBAO and calls[0].url.params["device_platform"] == "web"
    assert json.loads(calls[0].content) == {"share_id": "123", "vid": VID, "creation_id": "456"}


@pytest.mark.parametrize("height", [None, "x", -1, "inf"])
def test_a_doubao_height_that_makes_no_sense_is_unknown(height):
    assert resolve(doubao(height=height), DOUBAO)[0].streams[0].height == 0


@pytest.mark.parametrize(("handler", "code"), [
    (doubao(code=1), "restricted"), (doubao(main=""), "restricted"), (doubao(main="https://doubao.com.invalid/v.mp4"), "upstream"),
    (doubao(main="file:///etc/passwd"), "upstream"), (answers(text="<html>"), "upstream"),
])
def test_doubao_shares_that_cannot_be_read(handler, code):
    assert refused(handler, DOUBAO).code == code


@pytest.mark.parametrize(("url", "text"), [
    ("https://www.doubao.com/chat/123", "聊天链接"), ("https://www.doubao.com/thread/abc", "聊天链接"),
    ("https://www.doubao.com/video-sharing?share_id=123", "不完整"), (f"https://www.doubao.com/video-sharing?share_id=x&video_id={VID}", "不完整"),
])
def test_doubao_chats_and_cut_off_links_are_refused_without_a_request(url, text):
    error = refused(no_request, url)
    assert error.code == "unsupported_platform" and text in error.message


# --- 小黑盒 ------------------------------------------------------------------------------------

def article(body, title="<h1>好帅的画面 &amp; 截图</h1>"):
    return ('<html><img src="https://imgheybox1.max-c.com/logo.png"><article id="post-static" data-post-id="1">'
            f'{title}<p>某&amp;作者</p><time datetime="2026-06-02T15:43:44Z">2026-06-02</time>{body}</article><div id="app"></div></html>')


def img(src):
    return f'<p>说明</p><img src="{src}" alt="a.png" loading="lazy">'


@pytest.mark.parametrize(("url", "ident"), [
    (XHH, POST), (XHH + "/?h_src=secret", POST), ("https://www.xiaoheihe.cn/app/bbs/link/182620889", "182620889"),
    (f"https://api.xiaoheihe.cn/v3/bbs/app/api/web/share?h_camp=link&link_id={POST}", POST),
    (f"https://www.xiaoheihe.cn/bbs/post_share?link_id={POST}", POST),
    ("https://www.xiaoheihe.cn/bbs/post_share?link_id=../x", ""), ("https://www.xiaoheihe.cn/app/bbs/home", ""),
    ("https://www.xiaoheihe.cn/app/topic/game/pc/730", ""),
])
def test_post_links(url, ident):
    assert extra.xiaoheihe_id(url) == ident
    if not ident:
        assert refused(no_request, url).code == "unsupported_platform"


def test_a_posts_thumbnails_become_originals_in_order():
    body = article(img(f"{CDN}/aa/thumb.png{RESIZE}") + img(f"{CDN}/bb.gif?imageMogr2/thumbnail/850x1450%3E")
                   + img(f"{CDN}/aa/thumb.png{RESIZE}") + img("https://other.example/x.png") + img("file:///etc/passwd"))
    v, calls, _ = resolve(answers(text=body), f"https://api.xiaoheihe.cn/v3/bbs/app/api/web/share?link_id={POST}&h_src=secret")
    assert images.is_images(v) and [i["url"] for i in v.extra["images"]] == [f"{CDN}/aa.png", f"{CDN}/bb.gif"]
    assert (v.platform, v.video_id, v.canonical_url, v.title, v.author, v.duration) == ("xiaoheihe", POST, XHH, "好帅的画面 & 截图", "某&作者", 2)
    # The desktop page itself, without what came with the share.
    assert len(calls) == 1 and str(calls[0].url) == XHH and "Windows" in calls[0].headers["user-agent"] and "cookie" not in calls[0].headers


def test_a_post_without_a_title_still_has_one():
    assert resolve(answers(text=article(img(f"{CDN}/a.png"), title="")), XHH)[0].title == f"小黑盒帖子 {POST}"


@pytest.mark.parametrize(("text", "code", "words"), [
    ('<html><title>小黑盒</title><div id="app"></div></html>', "restricted", "没有公开这个帖子"),
    (article("<p>纯文字</p>"), "no_stream", "没有图片"),
])
def test_posts_that_cannot_be_read_say_why(text, code, words):
    error = refused(answers(text=text), XHH)
    assert error.code == code and words in error.message


def test_redirects_stay_on_the_site():
    def moved(request):
        if request.url.host == "www.xiaoheihe.cn":
            return httpx.Response(301, headers={"location": f"https://web.xiaoheihe.cn/app/bbs/link/{POST}"})
        assert request.url.host == "web.xiaoheihe.cn"
        return httpx.Response(200, text=article(img(f"{CDN}/a.png")))

    assert resolve(moved, XHH)[0].extra["images"][0]["url"] == f"{CDN}/a.png"

    def login(request):
        assert request.url.host == "www.xiaoheihe.cn"
        return httpx.Response(302, headers={"location": "https://captcha.example/verify"})

    assert refused(login, XHH).code == "restricted"
    assert refused(answers(302, headers={"location": XHH}), XHH).code == "restricted"  # a loop ends


# --- in the registry -----------------------------------------------------------------------------

def test_registered_before_a_catch_all_it_answers_for_its_sites():
    class CatchAll(ExtraSitesResolver):
        platform = "alcedo"

        def matches(self, url):
            return True

    ours, rest = ExtraSitesResolver(transport=httpx.MockTransport(answers(text=article(img(f"{CDN}/a.png"))))), CatchAll()
    registry = Registry([ours, rest])
    resolver, v = asyncio.run(registry.resolve(f"【帖子】{XHH} 复制打开"))
    assert resolver is ours and v.platform == "xiaoheihe"
    assert registry.find("https://v.douyin.com/abc/") is rest


def test_the_pictures_are_ones_the_importer_reads(tmp_path):
    """An image post goes through frames/images.py as it is."""
    v, *_ = resolve(answers(text=article(img(f"{CDN}/a/thumb.png{RESIZE}"))), XHH)
    seen = []

    async def run():
        def cdn(request):
            seen.append(request)
            return httpx.Response(200, content=b"picture")
        async with httpx.AsyncClient(transport=httpx.MockTransport(cdn)) as client:
            return await images._download(client, v.extra["images"][0])

    assert asyncio.run(run()) == b"picture" and str(seen[0].url) == f"{CDN}/a.png" and "Windows" in seen[0].headers["user-agent"]


def test_default_registry_routes_extra_sites_before_alcedo_and_preserves_session_ownership():
    from modules.video_source.alcedo import AlcedoResolver
    from modules.video_source.registry import default_registry, fallback_preserves_target

    reg = default_registry()
    platforms = [r.platform for r in reg.resolvers]
    assert platforms.index("extra_sites") < platforms.index("alcedo")
    assert reg.find("https://tieba.baidu.com/p/123456").platform == "extra_sites"
    assert reg.find("https://www.xiaoheihe.cn/app/bbs/link/182620889").platform == "extra_sites"
    assert not fallback_preserves_target(ExtraSitesResolver(), "https://tieba.baidu.com/p/123456", None)
    for site in ("tieba", "jimeng", "doubao", "xiaoheihe"):
        assert ExtraSitesResolver().serves(site)
        assert not AlcedoResolver().serves(site)


def test_tieba_rejects_non_baidu_media_hosts_and_custom_ports():
    assert extra.media_url("https://169.254.169.254/latest/meta-data", *extra.TIEBA_MEDIA_DOMAINS) == ""
    assert extra.media_url("https://tiebapic.baidu.com:8443/a.jpg", *extra.TIEBA_MEDIA_DOMAINS) == ""
    assert extra.media_url("http://tiebapic.baidu.com/a.jpg", *extra.TIEBA_MEDIA_DOMAINS) == "https://tiebapic.baidu.com/a.jpg"
