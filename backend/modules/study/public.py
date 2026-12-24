"""Public learning has its own API. No Recall settings, shared jobs, disk banks or code runtime."""
import asyncio
import hmac
from collections import Counter
from importlib.util import find_spec

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from modules.accounts import visitors
from .recall.import_queue import concurrency
from ..llm import LLMError, Usage, exact
from ..llm.vision import VisionRouter


UPLOAD_IDLE_SECONDS = 30
UPLOAD_SECONDS = 600
MAX_UPLOAD_BODY = 21 << 20  # 20 MiB file plus multipart headers
HEAVY_STUDY_SUFFIXES = ("/ai/organize", "/ai/organize-notes", "/ai/organize-document", "/ai/knowledge")


class PublicStudy:
    def __init__(self, members, secret, client, vision):
        self.members = members
        self.secret = secret
        self.client = client
        self.vision = vision
        self.requests = Counter()
        self.receiving = Counter()
        self.max_active = concurrency("STUDY_MAX_ACTIVE", 48)
        self.max_receiving = concurrency("STUDY_UPLOAD_CONCURRENCY", 24)
        self.heavy_requests = Counter()
        self.app = self.documents = None

    @property
    def active(self):
        return self.requests.total()

    def scope(self):
        return hmac.digest(self.secret(), f"study:{visitors.owner()}".encode(), "sha256").hex()[:32]

    async def shutdown(self):
        if self.documents is not None:
            await self.documents.shutdown()
            self.app = self.documents = None

    async def __call__(self, scope, receive, send):
        if self.app is None:
            if find_spec("PIL") is None:
                return await JSONResponse({"detail": "学习服务暂不可用"}, 503)(scope, receive, send)
            from .recall.public_documents import PublicDocumentService
            from .public_routes import create_app
            self.documents = PublicDocumentService()
            self.app = create_app(self)
        await self.app(scope, receive, send)

    async def admit(self, request: Request, handle):
        """Runs only for registered POST routes, before multipart or JSON decoding."""
        upload = request.url.path.endswith("/ocr/import")
        self.members.require("uploads" if upload else "questions")
        if not hmac.compare_digest(request.headers.get("X-Study-Scope", "").encode(), self.scope().encode()):
            raise HTTPException(409, "学习账号已切换，请刷新页面后重试")
        owner = visitors.owner()
        is_heavy = request.url.path.endswith(HEAVY_STUDY_SUFFIXES)
        if is_heavy and self.heavy_requests[owner] >= 1:
            raise HTTPException(429, "已有出题或导入任务正在处理，请稍候；当前仍可继续作答和判题")
        slots = self.receiving if upload else self.requests
        maximum = self.max_receiving if upload else self.max_active
        if slots.total() >= maximum or slots[owner] >= 2:
            raise HTTPException(429, "处理中的学习请求较多，请稍后重试")
        slots[owner] += 1
        if is_heavy:
            self.heavy_requests[owner] += 1
        try:
            limit = MAX_UPLOAD_BODY if upload else 15 << 20
            if not upload and not request.url.path.endswith((
                "/ask", "/explain-figure", "/language/review", "/organize-notes", "/organize-document", "/workbench",
            )):
                limit = 256 << 10
            body = bytearray()
            try:
                async with asyncio.timeout(UPLOAD_SECONDS), asyncio.timeout(UPLOAD_IDLE_SECONDS) as idle:
                    async for chunk in request.stream():
                        if len(body) + len(chunk) > limit:
                            raise HTTPException(413, "学习请求过大，请拆分材料或压缩图片")
                        if chunk:
                            body.extend(chunk)
                            idle.reschedule(asyncio.get_running_loop().time() + UPLOAD_IDLE_SECONDS)
            except TimeoutError:
                raise HTTPException(408, "上传超时，请重试") from None

            async def replay():
                nonlocal body
                if body is None:
                    return await request.receive()
                data, body = bytes(body), None
                return {"type": "http.request", "body": data, "more_body": False}

            return await handle(Request(request.scope, replay))
        finally:
            slots[owner] -= 1
            if not slots[owner]:
                del slots[owner]
            if is_heavy:
                self.heavy_requests[owner] -= 1
                if not self.heavy_requests[owner]:
                    del self.heavy_requests[owner]

    def model(self):
        try:
            return self.client()
        except (LLMError, ValueError):
            raise HTTPException(503, "站点 AI 尚未就绪，请稍后重试") from None

    async def complete(self, messages, limit, parse=str.strip):
        size = 0
        visual = False
        for message in messages:
            content = message["content"]
            if isinstance(content, str):
                size += len(content)
            else:
                size += sum(len(part.get("text", "")) for part in content)
                visual |= any(p["type"] == "image_url" for p in content)
        if size > 48_000:
            raise HTTPException(413, "题目与上下文过长，请缩短内容后重试")
        client = self.model()
        # Homework must reach the vision model directly, without video-frame descriptions or caching.
        if visual:
            if isinstance(client, VisionRouter):
                client = client.vision
            if client is None or not self.vision():
                raise HTTPException(422, "站点暂不支持图片判读，请改用文字或自评")
        self.members.charge("questions")
        try:
            async with asyncio.timeout(100):
                with exact():
                    raw = "".join([part async for part in client.stream(messages, Usage(), max_tokens=limit)])
            if not raw.strip():
                raise ValueError
            return parse(raw)
        except TimeoutError:
            raise HTTPException(504, "AI 响应超时，请稍后重试") from None
        except LLMError:
            raise HTTPException(503, "站点 AI 暂不可用，请稍后重试") from None
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
            raise HTTPException(502, "AI 返回内容不完整，请重试或手动核对") from None
