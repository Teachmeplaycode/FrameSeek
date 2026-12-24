"""Sites read directly, without alcedo or a login: 百度贴吧, 即梦, 豆包 videos and 小黑盒.

  tieba      a thread: the opening poster's pictures (originals) or video, through the app's own
             read-thread interface (the web page answers servers with a captcha)
  jimeng     a shared AI video, through the share page's interface
  doubao     the same for 豆包 (video shares only, not chats)
  xiaoheihe  a post's pictures, from the static text the page carries for search engines

Only what the site shows anyone is read; a post that needs a login or a captcha is reported as such.
The addresses requested are always built here from an id in the link, never the pasted link itself.

Ported from github.com/hiyufan/shizhen, src/qiuyuantu: parser/tieba.py, parser/ai_video.py,
parser/xiaoheihe.py and protobuf.py. MIT, Copyright (c) 2026 hiyufan (shizhen),
Copyright (c) 2024 wujunwei928 (parse-video-py).
"""
from __future__ import annotations

import asyncio
import html
import re
from collections.abc import Awaitable, Callable
from urllib.parse import parse_qs, parse_qsl, urlencode, urljoin, urlsplit

import httpx

from modules.config.settings import cn_proxy
from .base import Part, ResolveError, ResolvedVideo, Resolver, Stream
from .wechat import probe_duration

PLATFORM = "extra_sites"
TIMEOUT = 15.0
MAX_IMAGES = 60  # as many as an image post may bring in (frames/images.py)
DESKTOP_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36")
MOBILE_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 "
             "(KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1")
# Hosts answered for. A page on them that isn't a post is refused here with a reason of its own.
DOMAINS = {"tieba": ("tieba.baidu.com",), "jimeng": ("jimeng.jianying.com",), "doubao": ("doubao.com",),
           "xiaoheihe": ("xiaoheihe.cn",)}


def _within(host: str | None, *domains: str) -> bool:
    host = (host or "").lower()
    return any(host == d or host.endswith("." + d) for d in domains)


def site_of(url: str) -> str | None:
    """Which of the sites a link belongs to; None for the rest and for anything but http(s)."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https"):
        return None
    return next((site for site, domains in DOMAINS.items() if _within(host, *domains)), None)


def media_url(url: object, *domains: str) -> str:
    """An address a site returned, as https; "" unless it is a web address (on `domains`, when given)."""
    if not isinstance(url, str):
        return ""
    try:
        parts = urlsplit(url.strip())
        host = parts.hostname
    except ValueError:
        return ""
    if parts.scheme.lower() not in ("http", "https") or not host or parts.username is not None:
        return ""
    if domains and (not _within(host, *domains) or parts.port not in (None, 80, 443)):
        return ""
    return parts._replace(scheme="https").geturl()


def _changed(site: str) -> ResolveError:
    return ResolveError("upstream", f"{site}返回的数据和预期不一致，可能改版了")


def _dict(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _size(value: object) -> int:
    try:
        return max(0, int(float(value)))  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        return 0


async def _request(client: httpx.AsyncClient, site: str, method: str, url: str, **kwargs) -> httpx.Response:
    """One request; a refusal or a failed connection becomes a ResolveError. Redirects are returned as they are."""
    try:
        response = await client.request(method, url, **kwargs)
    except httpx.TimeoutException:
        raise ResolveError("timeout", f"{site}响应超时，稍后再试", retryable=True) from None
    except httpx.HTTPError:
        raise ResolveError("network", f"连不上{site}，稍后再试", retryable=True) from None
    if response.status_code in (403, 429):
        raise ResolveError("rate_limited", f"{site}暂时限制了访问，过几分钟再试", retryable=True)
    if response.status_code in (404, 410):
        raise ResolveError("not_found", f"{site}上的这条内容已删除，或链接已失效")
    if response.status_code >= 400:
        raise ResolveError("upstream", f"{site}返回了 HTTP {response.status_code}")
    return response


async def _json(client: httpx.AsyncClient, site: str, url: str, **kwargs) -> dict:
    response = await _request(client, site, "POST", url, **kwargs)
    try:
        return _dict(response.json())
    except ValueError:
        raise _changed(site) from None


def _pictures(platform: str, ident: str, page: str, title: str, author: str, urls: list[str],
              headers: dict[str, str], notes: list[str]) -> ResolvedVideo:
    """An image post in the shape frames/images.py imports."""
    kept = urls[:MAX_IMAGES]
    notes = [f"图集 {len(kept)} 张", *notes]
    if len(urls) > len(kept):
        notes.append(f"原帖有 {len(urls)} 张图片，只取了前 {len(kept)} 张")
    return ResolvedVideo(platform=platform, video_id=ident, canonical_url=page, title=title, duration=float(len(kept)),
                         streams=[], cover=kept[0], author=author, notes=notes,
                         extra={"resolver": PLATFORM, "kind": "images", "images": [{"url": u, "headers": headers} for u in kept]})


# --- protobuf, just enough for one request and its answer -------------------------------------

def _varint(data: bytes, at: int) -> tuple[int, int]:
    value = 0
    for shift in range(0, 70, 7):
        if at >= len(data):
            raise ValueError("truncated")
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, at
    raise ValueError("integer too long")


def read_message(data: bytes) -> dict[int, list]:
    """Field number → its values, in order (ints for varints, bytes for the rest)."""
    fields: dict[int, list] = {}
    at = 0
    while at < len(data):
        tag, at = _varint(data, at)
        number, wire = tag >> 3, tag & 7
        if not number:
            raise ValueError("field 0")
        if wire == 0:
            value, at = _varint(data, at)
        else:
            if wire == 2:
                size, at = _varint(data, at)
            elif wire in (1, 5):
                size = 8 if wire == 1 else 4
            else:
                raise ValueError("unknown wire type")
            if at + size > len(data):
                raise ValueError("truncated")
            value, at = data[at:at + size], at + size
        fields.setdefault(number, []).append(value)
    return fields


def write_message(items: list[tuple[int, int | str | bytes]]) -> bytes:
    """(field number, value) pairs as a message: non-negative ints, text and nested messages."""
    def varint(value: int) -> bytes:
        out = bytearray()
        while value > 127:
            out.append(value & 127 | 128)
            value >>= 7
        return bytes([*out, value])

    out = b""
    for number, value in items:
        if isinstance(value, int):
            out += varint(number << 3) + varint(value)
        else:
            raw = value.encode() if isinstance(value, str) else value
            out += varint(number << 3 | 2) + varint(len(raw)) + raw
    return out


def _child(message: dict[int, list], number: int) -> dict[int, list]:
    value = message.get(number, [b""])[0]
    return read_message(value) if isinstance(value, bytes) else {}


def _text(message: dict[int, list], number: int) -> str:
    value = message.get(number, [b""])[0]
    return value.decode("utf-8", "replace").strip() if isinstance(value, bytes) else ""


def _number(message: dict[int, list], number: int) -> int:
    value = message.get(number, [0])[0]
    return value if isinstance(value, int) else 0


# --- 百度贴吧 ----------------------------------------------------------------------------------

TIEBA_API = "https://tiebac.baidu.com/c/f/pb/page?cmd=302001"
# The answer's layout depends on the client version sent: check the field numbers below before raising it.
TIEBA_CLIENT = "12.64.1.1"
TIEBA_PAGE_SIZE = 30
TIEBA_PAGES = 3
TIEBA_DELETED = 4
TIEBA_IMAGES, TIEBA_VIDEO = (3, 20), 5  # content types


def tieba_id(url: str) -> str:
    parts = urlsplit(url)
    if m := re.search(r"/p/([0-9]{1,19})(?:/|$)", parts.path):
        return m.group(1)
    query = parse_qs(parts.query)
    ident = (query.get("kz") or query.get("tid") or [""])[0]
    return ident if re.fullmatch(r"[0-9]{1,19}", ident) else ""


def _tieba_request(ident: str, page: int) -> bytes:
    client = write_message([(1, 2), (2, TIEBA_CLIENT)])  # 2: Android
    # 4 thread, 5 the opening poster only, 13 floors a page, 18 page, 25 client
    data = write_message([(4, int(ident)), (5, 1), (13, TIEBA_PAGE_SIZE), (18, page), (25, client)])
    return write_message([(1, data)])


def _tieba_page(body: bytes) -> dict:
    """{title, author, pages, contents} of one page of a thread."""
    try:
        root = read_message(body)
        error = _child(root, 1)
        code, reason = _number(error, 1), _text(error, 2)
        data = _child(root, 2)
        thread = _child(data, 8)
        user = _child(thread, 18)
        contents = [read_message(raw) for post in data.get(6, []) for raw in read_message(post).get(5, [])]
        page = {"title": _text(thread, 3), "author": _text(user, 4) or _text(user, 3),
                "pages": max(1, _number(_child(data, 3), 5)), "contents": contents}
    except (ValueError, TypeError):  # TypeError: a number where a message should be
        raise _changed("贴吧") from None
    if code == TIEBA_DELETED:
        raise ResolveError("not_found", "贴吧提示帖子可能已被删除")
    if code:
        raise ResolveError("upstream", f"贴吧没有返回这个帖子（{code} {reason[:80]}）".replace(" ）", "）"))
    return page


TIEBA_MEDIA_DOMAINS = ("baidu.com", "bdstatic.com", "bdimg.com", "bcebos.com")


def _tieba_images(contents: list[dict]) -> list[str]:
    """The pictures in floor order, each once: the original, else the larger preview, else the small one."""
    found: dict[str, str] = {}
    for item in contents:
        if _number(item, 1) in TIEBA_IMAGES:
            url = next((u for n in (25, 9, 8) if (u := media_url(_text(item, n), *TIEBA_MEDIA_DOMAINS))), "")
            if url:
                found.setdefault(url.split("?", 1)[0], url)
    return list(found.values())


def _tieba_videos(contents: list[dict]) -> list[dict]:
    found: dict[str, dict] = {}
    for item in contents:
        if _number(item, 1) == TIEBA_VIDEO and (url := media_url(_text(item, 3), *TIEBA_MEDIA_DOMAINS)):
            found.setdefault(url.split("?", 1)[0],
                             {"url": url, "cover": media_url(_text(item, 4), *TIEBA_MEDIA_DOMAINS), "duration": float(_number(item, 13))})
    return list(found.values())


async def resolve_tieba(client: httpx.AsyncClient, url: str, part: int | None) -> ResolvedVideo:
    ident = tieba_id(url)
    if not ident:
        raise ResolveError("unsupported_platform", "请使用贴吧单个帖子的链接，不支持吧主页和个人主页")

    async def read(page: int) -> dict:
        response = await _request(client, "贴吧", "POST", TIEBA_API, headers={"User-Agent": MOBILE_UA, "x_bd_data_type": "protobuf"},
                                  files={"data": ("file", _tieba_request(ident, page))})
        return _tieba_page(response.content)

    first = await read(1)
    rest = await asyncio.gather(*(read(n) for n in range(2, min(first["pages"], TIEBA_PAGES) + 1)))
    contents = [item for page in (first, *rest) for item in page["contents"]]
    images, videos = _tieba_images(contents), _tieba_videos(contents)
    title = first["title"][:120] or f"贴吧帖子 {ident}"
    page_url, headers = f"https://tieba.baidu.com/p/{ident}", {"User-Agent": MOBILE_UA}
    notes = []
    if first["pages"] > TIEBA_PAGES:
        notes.append(f"帖子较长，只取了楼主前 {TIEBA_PAGE_SIZE * TIEBA_PAGES} 楼里的图片和视频")
    if not videos:
        if not images:
            raise ResolveError("no_stream", "楼主没有在这个帖子里发图片或视频")
        return _pictures("tieba", ident, page_url, title, first["author"], images, headers, notes)
    # Several videos in a thread are separate ones, not qualities of one: they are its parts.
    number = part or 1
    if not 1 <= number <= len(videos):
        raise ResolveError("part_not_found", f"这个帖子只有 {len(videos)} 个视频，没有第 {number} 个")
    video = videos[number - 1]
    if len(videos) > 1:
        notes.append(f"帖子里有 {len(videos)} 个视频，这是第 {number} 个")
    if images:
        notes.append(f"帖子里另有 {len(images)} 张图片，没有导入")
    stream = Stream(video["url"], headers, "tieba")  # the size it states is the upload's, not this file's
    return ResolvedVideo(
        platform="tieba", video_id=ident, canonical_url=page_url, title=title, duration=video["duration"],
        streams=[stream], audio_streams=[stream], part=number,
        parts=[Part(i, f"视频 {i}", v["duration"]) for i, v in enumerate(videos, 1)],
        cover=video["cover"] or (images[0] if images else ""), author=first["author"], notes=notes, extra={"resolver": PLATFORM})


# --- 即梦 --------------------------------------------------------------------------------------

JIMENG = "https://jimeng.jianying.com"
JIMENG_PAGE = "/activities/reflux/mproject"


async def resolve_jimeng(client: httpx.AsyncClient, url: str, part: int | None) -> ResolvedVideo:
    headers = {"User-Agent": MOBILE_UA, "Referer": JIMENG + "/"}
    parts = urlsplit(url)
    if re.fullmatch(r"/s/[A-Za-z0-9_-]+/?", parts.path):
        short = JIMENG + parts.path
        reply = await _request(client, "即梦", "GET", short, headers=headers)
        parts = urlsplit(urljoin(short, reply.headers.get("location", "")))
    params = dict(parse_qsl(parts.query))
    ident = params.get("id", "")
    if parts.hostname != "jimeng.jianying.com" or parts.path.rstrip("/") != JIMENG_PAGE or not re.fullmatch(r"[0-9]{1,20}", ident):
        raise ResolveError("unsupported_platform", "请复制即梦单条视频的分享链接")
    data = await _json(client, "即梦", JIMENG + "/luckycat/cn/jianying/campaign/v1/dreamina/share/landing_page", headers=headers,
                       params={"aid": "581595", "app_name": "dreamina", "duanwai_huiliu_page": "1"},
                       json={"item_id": ident, "query_params": params})
    # The page's recommendations have the same layout: the shared video is only in `creation`.
    creation = _dict(_dict(_dict(data.get("data")).get("page_info")).get("creation"))
    meta = _dict(creation.get("metadata"))
    if data.get("err_no") != 0 or str(meta.get("video_id")) != ident:
        raise ResolveError("restricted", "即梦未公开这条视频，或分享已失效")
    found = _dict(meta.get("download_info")).get("url") or meta.get("video_url")
    if not found:
        raise ResolveError("no_stream", "即梦没有提供视频文件")
    address = media_url(found, "jimeng.com", "jianying.com")
    if not address:
        raise _changed("即梦")
    stream = Stream(address, headers, "jimeng")
    author = _dict(_dict(creation.get("creator_info")).get("creator")).get("user_name")
    return ResolvedVideo(
        platform="jimeng", video_id=ident, canonical_url=f"{JIMENG}{JIMENG_PAGE}?{urlencode(params)}", title=f"即梦视频 {ident}",
        duration=0, streams=[stream], audio_streams=[stream], cover=media_url(meta.get("cover_url")),
        author=author if isinstance(author, str) else "", extra={"resolver": PLATFORM})


# --- 豆包 --------------------------------------------------------------------------------------

DOUBAO = "https://www.doubao.com"


async def resolve_doubao(client: httpx.AsyncClient, url: str, part: int | None) -> ResolvedVideo:
    parts = urlsplit(url)
    if parts.path.rstrip("/") != "/video-sharing":
        raise ResolveError("unsupported_platform", "请在豆包视频上选择分享，不支持聊天链接")
    query = dict(parse_qsl(parts.query))
    share, vid = query.get("share_id", ""), query.get("video_id", "")
    if not re.fullmatch(r"[0-9]{1,20}", share) or not re.fullmatch(r"[A-Za-z0-9]{32}", vid):
        raise ResolveError("unsupported_platform", "豆包视频分享链接不完整，请重新复制")
    creation = query.get("creation_id", "")
    headers = {"User-Agent": MOBILE_UA, "Referer": DOUBAO + "/"}
    data = await _json(client, "豆包", DOUBAO + "/creativity/share/get_video_share_info", headers=headers,
                       params={"aid": "497858", "device_platform": "web"},
                       json={"share_id": share, "vid": vid, "creation_id": creation})
    info = _dict(data.get("data"))
    play = _dict(info.get("play_info"))
    if data.get("code") != 0 or not play.get("main"):
        raise ResolveError("restricted", "豆包未公开这条视频，或分享已失效")
    address = media_url(play["main"], "doubao.com")
    if not address:
        raise _changed("豆包")
    stream = Stream(address, headers, "doubao", _size(play.get("height")))
    author = _dict(info.get("user_info")).get("nickname")
    page = {"share_id": share, "video_id": vid, **({"creation_id": creation} if creation else {})}
    return ResolvedVideo(
        platform="doubao", video_id=share, canonical_url=f"{DOUBAO}/video-sharing?{urlencode(page)}", title=f"豆包视频 {share}",
        duration=0, streams=[stream], audio_streams=[stream], cover=media_url(play.get("poster_url")),
        author=author if isinstance(author, str) else "", extra={"resolver": PLATFORM})


# --- 小黑盒 ------------------------------------------------------------------------------------

XHH_ID = r"[0-9a-z]{4,32}"
XHH_ARTICLE = re.compile(r'<article id="post-static"[^>]*>(.*?)</article>', re.S)
XHH_TITLE = re.compile(r"<h1[^>]*>(.*?)</h1>", re.S)
XHH_AUTHOR = re.compile(r"<p>([^<]*)</p>\s*<time\b")
XHH_IMAGE = re.compile(r'<img\b[^>]*?\bsrc="([^"]+)"')


def xiaoheihe_id(url: str) -> str:
    parts = urlsplit(url)
    if m := re.fullmatch(rf"/app/bbs/link/({XHH_ID})/?", parts.path):
        return m.group(1)
    if parts.path.rstrip("/") in ("/v3/bbs/app/api/web/share", "/bbs/post_share"):
        ident = parse_qs(parts.query).get("link_id", [""])[0]
        return ident if re.fullmatch(XHH_ID, ident) else ""
    return ""


def _xiaoheihe_images(article: str) -> list[str]:
    """The originals behind the page's thumbnails: <picture>/thumb.png?imageMogr2/… → <picture>.png"""
    found: dict[str, None] = {}
    for src in XHH_IMAGE.findall(article):
        if url := media_url(html.unescape(src), "max-c.com"):
            parts = urlsplit(url)
            found[parts._replace(path=re.sub(r"/thumb(\.\w+)$", r"\1", parts.path), query="", fragment="").geturl()] = None
    return list(found)


def _first(pattern: re.Pattern[str], text: str) -> str:
    m = pattern.search(text)
    return html.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip() if m else ""


async def resolve_xiaoheihe(client: httpx.AsyncClient, url: str, part: int | None) -> ResolvedVideo:
    ident = xiaoheihe_id(url)
    if not ident:
        raise ResolveError("unsupported_platform", "请使用小黑盒单个帖子的分享链接")
    # A phone's User-Agent is sent on to a page without the text.
    page, headers = f"https://www.xiaoheihe.cn/app/bbs/link/{ident}", {"User-Agent": DESKTOP_UA}
    address = page
    for _ in range(4):
        response = await _request(client, "小黑盒", "GET", address, headers=headers)
        if not response.is_redirect:
            break
        address = urljoin(address, response.headers.get("location", ""))
        if site_of(address) != "xiaoheihe":  # a login or captcha page elsewhere is not followed
            break
    article = XHH_ARTICLE.search(response.text)
    if not article:
        raise ResolveError("restricted", "小黑盒网页没有公开这个帖子的内容，可能已删除，或需要登录、只能在 App 里看")
    images = _xiaoheihe_images(article.group(1))
    if not images:
        raise ResolveError("no_stream", "这个小黑盒帖子里没有图片，视频暂不支持")
    return _pictures("xiaoheihe", ident, page, _first(XHH_TITLE, article.group(1))[:120] or f"小黑盒帖子 {ident}",
                     _first(XHH_AUTHOR, article.group(1)), images, headers, [])


SITES: dict[str, Callable[[httpx.AsyncClient, str, int | None], Awaitable[ResolvedVideo]]] = {
    "tieba": resolve_tieba, "jimeng": resolve_jimeng, "doubao": resolve_doubao, "xiaoheihe": resolve_xiaoheihe}


class ExtraSitesResolver(Resolver):
    """Register it before AlcedoResolver, which matches every link and serves every saved session."""

    platform = PLATFORM

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None, timeout: float = TIMEOUT, probe=probe_duration) -> None:
        self.transport, self.timeout, self.probe = transport, timeout, probe

    def matches(self, url: str) -> bool:
        return site_of(url) is not None

    def serves(self, platform: str) -> bool:
        """Sessions carry the site they came from as their platform."""
        return platform in SITES

    async def resolve(self, url: str, part: int | None = None) -> ResolvedVideo:
        site = site_of(url)
        if site is None:
            raise ResolveError("unsupported_platform", "暂不支持这个链接")
        async with httpx.AsyncClient(transport=self.transport, timeout=self.timeout, follow_redirects=False,
                                     proxy=None if self.transport else cn_proxy()) as client:
            video = await SITES[site](client, url, part)
        if video.streams and not video.duration:  # 即梦 and 豆包 don't state it
            video.duration = await self.probe(video.streams[0].url, video.streams[0].headers)
            if not video.duration:
                raise ResolveError("no_stream", "读不到这个视频的时长，无法抽帧")
        return video
