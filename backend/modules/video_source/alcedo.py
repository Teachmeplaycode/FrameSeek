"""Links our own resolvers don't know, through alcedo (github.com/hiyufan/alcedo, MIT).

alcedo is a Rust video-link parser for 59 platforms: 抖音, 快手, 小红书, YouTube, TikTok, 微博,
西瓜 … It returns the same things our resolvers do: title, author, duration, and per quality a
combined address or separate video/audio tracks, with the request headers the CDN checks. Bilibili
and WeChat Channels keep their own resolvers (comments, danmaku, the Yuanbao login); alcedo is tried
after them, for any other link, and once more when the Bilibili resolver fails.

Two ways to reach it, from settings:
  ALCEDO_URL   a running `alcedo serve` (e.g. http://127.0.0.1:7878): pooled connections, guest
               identities and a result cache kept between imports
  ALCEDO_BIN   the binary, run once per link (`alcedo --json`); found on PATH or in
               ../tools/alcedo-*/ when not set (scripts/install-alcedo.sh puts it there)
Neither available: this resolver matches nothing and the app behaves as before.

CN_PROXY (e.g. http://<a server in mainland China>:43128) becomes alcedo's ALCEDO_PROXY_CN: its
requests to mainland platforms that turn away overseas addresses (小红书, 快手 …) go out through it.

Logins the app already holds are passed on (BILIBILI_COOKIE → ALCEDO_BILI_COOKIE, and DOUYIN_COOKIE,
XHS_COOKIE, YOUTUBE_COOKIE when set). ALCEDO_SSRF_DNS (alcedo's private-address check on DNS answers)
is turned off automatically when the machine resolves public hosts into 198.18.0.0/15 — the fake-IP
range of proxy tools, which alcedo would otherwise refuse as private.
"""
from __future__ import annotations

import asyncio
import functools
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
from pathlib import Path
from urllib.parse import parse_qs, parse_qsl, urlencode, urlsplit

import httpx

from modules.runtime import concurrency
from modules.config.settings import settings
from . import cooldown, post_text, xhs_comments
from .base import CommentPage, ResolveError, ResolvedVideo, Resolver, Stream
from .bilibili import BilibiliResolver, SHORT_HOSTS, parse_target

PLATFORM = "alcedo"
TIMEOUT = 60.0  # seconds for one parse (alcedo's own total timeout is 45 s)
TOOLS = Path(__file__).resolve().parents[4] / "tools"  # next to the repository
MAX_STREAMS = 4
XHS_SOURCES = ("redbook", "xiaohongshu")
COOKIES = {"BILIBILI_COOKIE": "ALCEDO_BILI_COOKIE", "DOUYIN_COOKIE": "ALCEDO_DOUYIN_COOKIE",
           "XHS_COOKIE": "ALCEDO_XHS_COOKIE", "YOUTUBE_COOKIE": "ALCEDO_YOUTUBE_COOKIE"}
# alcedo's reasons → our codes; the message shown is ours plus alcedo's own explanation.
REASONS = {
    "login": ("login_required", "这个平台要求登录才能读取"),
    "rate_limited": ("rate_limited", "平台暂时限制了访问，过几分钟再试"),
    "blocked": ("rate_limited", "平台暂时限制了访问，过几分钟再试"),
    "restricted": ("restricted", "平台限制访问这条内容（账号、地区或权限）"),
    "deleted": ("not_found", "内容已删除、设为私密，或链接已过期"),
    "unsupported": ("unsupported_platform", "暂不支持这个链接"),
    "network": ("network", "连不上对方平台，稍后再试"),
    "timeout": ("timeout", "解析超时，稍后再试"),
    "empty": ("no_stream", "没有取到可播放的视频"),
    "parse": ("upstream", "平台返回的数据和预期不一致，可能改版了"),
}
RETRYABLE = {"rate_limited", "network", "timeout"}
CODEC_RANK = {"": 0, "h264": 0, "avc": 0, "h265": 1, "hevc": 1, "vp9": 2, "av1": 3}  # cheapest to decode first


def _binary_version(path: Path) -> tuple:
    match = re.fullmatch(r"alcedo-(\d+)\.(\d+)\.(\d+)", path.parents[2].name)
    return tuple(map(int, match.groups())) if match else ()


def find_binary() -> str | None:
    configured = settings().get("ALCEDO_BIN", "").strip()
    if configured:
        return configured if Path(configured).is_file() else None
    on_path = shutil.which("alcedo")
    if on_path:
        return on_path
    roots: list[Path] = []
    if data_dir := os.environ.get("GONGJING_DATA_DIR", "").strip():
        roots.append(Path(data_dir).expanduser() / "tools")
    roots.append(TOOLS)
    for root in roots:
        for pattern in ("alcedo-*/alcedo-cli-*/bin/alcedo", "alcedo-*/alcedo-cli-*/bin/alcedo.exe"):
            found = [p for p in root.glob(pattern) if p.is_file()]
            if found:
                return str(max(found, key=_binary_version))
    return None


@functools.lru_cache(maxsize=1)
def fake_ip_dns() -> bool:
    """True when public names resolve into the proxy fake-IP range (alcedo's DNS check would refuse)."""
    fake = ipaddress.ip_network("198.18.0.0/15")
    try:
        return ipaddress.ip_address(socket.gethostbyname("www.bilibili.com")) in fake
    except (OSError, ValueError):
        return False


def child_env() -> dict[str, str]:
    conf = settings()
    env = {k: v for k, v in os.environ.items() if not k.startswith("ALCEDO_")}
    env.update({k: v for k, v in conf.items() if k.startswith("ALCEDO_") and k not in ("ALCEDO_BIN", "ALCEDO_URL")})
    for ours, theirs in COOKIES.items():
        if conf.get(ours, "").strip() and theirs not in env:
            env[theirs] = conf[ours].strip()
    if "ALCEDO_SSRF_DNS" not in env and fake_ip_dns():
        env["ALCEDO_SSRF_DNS"] = "0"
    if (proxy := conf.get("CN_PROXY", "").strip()) and "ALCEDO_PROXY_CN" not in env:
        env["ALCEDO_PROXY_CN"] = proxy  # alcedo sends only the mainland platforms through it
    return env


def failure(reason: str, detail: str) -> ResolveError:
    code, text = REASONS.get(reason, ("upstream", "解析失败"))
    detail = re.sub(r"[a-z][a-z0-9+.-]*://\S+", "", detail or "", flags=re.I).strip()[:160]
    # alcedo's own explanation is already user-facing Chinese ("这条内容已经被删除…"): show it as is.
    return ResolveError(code, detail or text, retryable=code in RETRYABLE)


def _is_hls(f: dict) -> bool:
    path = urlsplit(f.get("video_url") or f.get("url") or "").path.lower()
    return (path.endswith(".m3u8") or "/manifest/hls" in path
            or (f.get("ext") or "").lower() in ("m3u8", "hls") or bool(f.get("hls")))


def _audio_only(f: dict) -> bool:
    return (not f.get("video_url") and not f.get("height") and not _is_hls(f)
            and (f.get("ext") or "").lower() not in ("mp4", "mov")
            and not urlsplit(f.get("url") or "").path.lower().endswith((".mp4", ".mov")))


def _rank(f: dict) -> tuple:
    codec = (f.get("codec") or "").lower().replace("h.", "h")
    return (_is_hls(f), CODEC_RANK.get(codec, 4), abs((f.get("height") or 720) - 720))


def _headers(defaults: dict, *items: dict) -> dict[str, str]:
    headers = defaults.copy()
    for item in items:
        headers.update(item.get("video_headers") or {})
        headers.update(item.get("headers") or {})
    return {k: str(v) for k, v in headers.items()}


def _pictures(data: dict, assets: list[dict], headers: dict) -> list[dict]:
    images = {i["url"]: i for i in data.get("images") or [] if i.get("url")}
    ordered = [a for a in assets if a.get("kind") == "image"] or (data.get("images") or [])
    pictures = []
    for item in ordered:
        if not (url := item.get("url")):
            continue
        # The images list can supply Live Photo metadata for an ordered asset.
        image = images.get(url, {})
        picture = {"url": url, "headers": _headers(headers, image, item)}
        if live := (item.get("live_photo_url") or image.get("live_photo_url") or "").strip():
            picture["live_photo_url"] = live
        pictures.append(picture)
        if len(pictures) == 60:
            break
    return pictures


def to_video(data: dict, url: str) -> ResolvedVideo:
    """Prefer directly seekable streams, then H.264 and resolutions near 720p."""
    headers = _headers({}, data)
    expires = data.get("expires_at")
    assets = [a for a in data.get("assets") or [] if a.get("url")]
    videos = [a for a in assets if a.get("kind") == "video"]
    pictures = _pictures(data, assets, headers)
    formats = [f for f in data.get("formats") or [] if f.get("url") or f.get("video_url")]
    default = data.get("video_url")

    def stream(address: str, item: dict, *, audio: bool = False) -> Stream:
        label = f"alcedo {item.get('label', '')}".strip()
        return Stream(address, _headers(headers, item), label + (" audio" if audio else ""),
                      0 if audio else item.get("height") or 0, float(expires) if expires else None)

    streams, audio, seen = [], [], set()
    sound_only = []
    video_assets = {a["url"]: a for a in videos}
    for f in sorted(formats, key=_rank):
        address = f.get("video_url") or f["url"]
        if address in seen:
            continue
        seen.add(address)
        if _audio_only(f) and address not in video_assets:
            sound_only.append(stream(address, f, audio=True))
            continue
        item = {**video_assets.get(address, {}), **f}
        streams.append(stream(address, item))
        sound = f.get("audio_url") or (address if not f.get("video_url") else None)
        if sound and sound not in {a.url for a in audio}:
            audio.append(stream(sound, item, audio=True))

    # Assets are independent files in post order, not quality variants of one video.
    # Never append other videos from a multi-video post into streams/audio_streams, or
    # frame sampling / OCR / transcript fallback would mix frames from different videos.
    if not streams and videos:
        primary = video_assets.get(default) if default in video_assets else videos[0]
        seen.add(primary["url"])
        streams.append(stream(primary["url"], primary))
        audio.append(stream(primary.get("audio_url") or primary["url"], primary, audio=True))
    extra_video_count = sum(1 for item in videos if item["url"] not in seen)
    if default and not streams:
        streams.append(stream(default, data))
        audio.append(stream(default, data, audio=True))
    elif default and default not in seen and not videos and not _is_hls(data):
        # A default MP4 can sit outside formats even when the other qualities are HLS.
        if all(_is_hls(f) or _audio_only(f) for f in formats):
            streams.insert(0, stream(default, data))
            audio.insert(0, stream(default, data, audio=True))
    audio += [a for a in sound_only if a.url not in {x.url for x in audio}]
    if not streams and not pictures:
        if data.get("is_directory"):
            raise ResolveError("no_stream", "这是作品目录，请打开其中一条视频或图集后再导入")
        if data.get("documents"):
            raise ResolveError("no_stream", "这条作品只有文稿，没有可导入的视频或图片")
        if not sound_only:
            raise ResolveError("no_stream", data.get("notice") or "没有取到可播放的视频")
        streams = sound_only

    page = data.get("page_url") or url
    source = data.get("source") or "web"
    notes = [f"经 alcedo 解析（{source}）"]
    if extra_video_count:
        notes.append(f"帖子里另有 {extra_video_count} 个视频，仅导入主视频")
    extra = {"resolver": PLATFORM}
    duration = float(data.get("duration") or 0)
    if assets:
        extra["assets"] = assets  # Preserve interleaving across media types for private consumers.
    if pictures:
        extra["images"] = pictures
        if not streams:
            extra["kind"] = "images"
            notes[0] += f"，图集 {len(pictures)} 张"
            duration = float(len(pictures))
    if notice := data.get("notice"):
        notes.append(notice)
        extra["notice"] = notice
    return ResolvedVideo(
        platform=source,
        video_id=f"{source}-{hashlib.sha1(page.encode()).hexdigest()[:12]}",
        canonical_url=page,
        title=(data.get("title") or "").strip() or page,
        duration=duration,
        streams=streams[:MAX_STREAMS],
        cover=data.get("cover_url") or "",
        author=(data.get("author") or {}).get("name") or "",
        audio_streams=audio[:MAX_STREAMS],
        notes=notes,
        extra=extra,
    )


async def probe_duration(stream: Stream) -> float:
    """The duration ffprobe reads from the stream's header (0 if it can't)."""
    args = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1"]
    if stream.headers:
        args += ["-headers", "".join(f"{k}: {v}\r\n" for k, v in stream.headers.items())]
    from modules.runtime.subproc import no_window_kwargs

    try:
        proc = await asyncio.create_subprocess_exec(*args, stream.url, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL, **no_window_kwargs())
        out, _ = await asyncio.wait_for(proc.communicate(), 30)
        return round(float(out.decode().strip() or 0), 3)
    except (OSError, ValueError, asyncio.TimeoutError):
        return 0.0


async def add_post_text(video: ResolvedVideo) -> None:
    """The body, topics and counts alcedo doesn't return (小红书 notes), when the page has them."""
    note = await post_text.fetch(video.canonical_url)
    if not note:
        return
    if note["desc"]:
        video.description = note["desc"]
    if note["tags"]:
        video.extra["tags"] = note["tags"]
    if note["stats"]:
        video.extra["stats"] = note["stats"]
    if note["ip"]:
        video.extra["ip"] = note["ip"]


async def _bilibili_target(url: str, part: int | None) -> str:
    # A short-link redirect can discard an explicit P. Apply it to the destination
    # in that case. With no explicit selection Alcedo follows the redirect itself.
    if urlsplit(url).hostname in SHORT_HOSTS:
        part = part if part is not None else _page_number(url)
        if part is None:
            return url
        native = BilibiliResolver()
        try:
            url = await native._expand(url)
        finally:
            await native.aclose()
    try:
        kind, work, _ = parse_target(url)
    except ResolveError:
        return url  # e.g. a Bilibili image post
    cooldown.identify(work if kind == "bvid" else f"av{work}")
    if part is None:
        return url
    parsed = urlsplit(url)
    query = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True) if k != "p"]
    query.append(("p", str(part)))
    return parsed._replace(query=urlencode(query)).geturl()


def _page_number(url: str) -> int | None:
    try:
        return max(1, int(parse_qs(urlsplit(url).query).get("p", [""])[0]))
    except ValueError:
        return None


class AlcedoResolver(Resolver):
    platform = PLATFORM

    def available(self) -> bool:
        return bool(settings().get("ALCEDO_URL", "").strip() or find_binary())

    def matches(self, url: str) -> bool:
        return urlsplit(url).scheme in ("http", "https") and self.available()

    def serves(self, platform: str) -> bool:
        """Sessions it resolved carry the source platform (douyin, youtube …) as their platform."""
        return platform not in ("bilibili", "wechat_channels", "local", "tieba", "jimeng", "doubao", "xiaoheihe")

    def audience_for(self, video) -> tuple[str, ...]:
        """小红书 comments are read with the user's login (xhs_comments); other sources have none here."""
        return ("comments",) if video is not None and video.platform in XHS_SOURCES else ()

    async def comments(self, video: ResolvedVideo, sort: str = "hot", cursor: str | None = None) -> CommentPage:
        if video.platform not in XHS_SOURCES:
            raise ResolveError("unsupported", "这个平台读不到评论")
        return await xhs_comments.comments(video.canonical_url, cursor)  # one order only: 小红书's own

    async def resolve(self, url: str, part: int | None = None) -> ResolvedVideo:
        source = cooldown.detect_source(url)
        with cooldown.guard(source, url):
            if source == "bilibili":
                url = await _bilibili_target(url, part)
            parse = self._serve if settings().get("ALCEDO_URL", "").strip() else self._run
            data = await parse(url)
            video = to_video(data, url)
            if source == "bilibili":
                # The redirect of a short link may be the only place that names the part.
                requested = _page_number(url)
                resolved = _page_number(video.canonical_url)
                if requested and resolved and requested != resolved:
                    raise ResolveError("identity_mismatch", "解析返回的分 P 与所选分 P 不一致")
                video.part = resolved or requested or 1
            video.description = (data.get("desc") or data.get("description") or "").strip()
            await add_post_text(video)
            if not video.duration and video.streams:
                video.duration = await probe_duration(video.streams[0])
                if not video.duration:
                    raise ResolveError("no_stream", "读不到这个视频的时长，无法抽帧")
            return video

    async def refresh(self, video: ResolvedVideo) -> ResolvedVideo:
        # The canonical page already encodes the P. Adding ?p=1 to an implicit
        # first part would change its URL-derived identity on refresh.
        fresh = await self.resolve(video.canonical_url, video.part if video.part > 1 else None)
        if fresh.video_id != video.video_id or fresh.part != video.part:
            raise ResolveError("identity_mismatch", "重新获取到的视频与原目标不一致")
        return fresh

    async def _run(self, url: str) -> dict:
        binary = find_binary()
        if not binary:
            raise ResolveError("unsupported_platform", "暂不支持这个链接（没有安装 alcedo）")
        from modules.runtime.subproc import no_window_kwargs

        async with concurrency.alcedo_slot():
            proc = await asyncio.create_subprocess_exec(binary, "--json", url, env=child_env(),
                                                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                                                        **no_window_kwargs())
            try:
                out, err = await asyncio.wait_for(proc.communicate(), TIMEOUT)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                raise ResolveError("timeout", "解析超时，稍后再试", retryable=True) from None
        if proc.returncode == 0:
            try:
                return json.loads(out)
            except ValueError:
                raise ResolveError("upstream", "解析结果无法读取") from None
        text = (err or out).decode(errors="replace")
        m = re.search(r"\[(\w+)\]\s*(.*)", text, re.S)
        raise failure(m.group(1), m.group(2).strip()) if m else ResolveError("upstream", "解析失败")

    async def _serve(self, url: str) -> dict:
        base = settings()["ALCEDO_URL"].strip().rstrip("/")
        token = settings().get("ALCEDO_SERVE_TOKEN", "").strip()
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT) as client:
                r = await client.get(f"{base}/parse", params={"url": url},
                                     headers={"Authorization": f"Bearer {token}"} if token else {})
        except httpx.HTTPError:
            raise ResolveError("network", "连不上解析服务（ALCEDO_URL），请确认 alcedo serve 在运行", retryable=True) from None
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        if r.status_code == 200:
            return body
        reason = body.get("reason", "")
        message = body["message"].strip() if isinstance(body.get("message"), str) else ""
        detail = body["detail"].strip() if isinstance(body.get("detail"), str) else ""
        # serve often pairs a generic reason with a precise explanation (e.g. a missing P).
        generic = (not re.search(r"[\u4e00-\u9fff]", message) or message.startswith((
            "解析失败", "请求失败", "平台页面结构变了", "平台暂时限制", "这条内容已经被删除",
            "还不支持这个链接", "这个平台现在要求登录", "平台没有对外提供", "解析成功但没有拿到",
            "连不上对方平台", "对方平台响应太慢",
        )))
        if detail and (not message or (generic and re.search(r"[\u4e00-\u9fff]", detail))):
            message = detail
        raise failure(reason, message or f"HTTP {r.status_code}")
