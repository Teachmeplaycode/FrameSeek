"""Public learning has its own API. No Recall settings, shared jobs, disk banks or code runtime."""
import asyncio
import hmac
from collections import Counter
from importlib.util import find_spec

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from modules.accounts import visitors
from ..llm import LLMError, Usage, exact
from ..llm.vision import VisionRouter


HEAVY_STUDY_SUFFIXES = ("/ocr/import", "/ai/organize", "/ai/organize-notes", "/ai/organize-document", "/ai/knowledge")


class PublicStudy:
    def __init__(self, members, secret, client, vision):
        self.members = members
        self.secret = secret
        self.client = client
        self.vision = vision
        self.requests = Counter()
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
        if self.active >= 8 or self.requests[owner] >= 2:
            raise HTTPException(429, "处理中的学习请求较多，请稍后重试")
        self.requests[owner] += 1
        if is_heavy:
            self.heavy_requests[owner] += 1
        try:
            limit = (9 if upload else 15) << 20
            if not upload and not request.url.path.endswith((
                "/ask", "/explain-figure", "/language/review", "/organize-notes", "/organize-document", "/workbench",
            )):
                limit = 256 << 10
            body = bytearray()
            async with asyncio.timeout(40):
                async for chunk in request.stream():
                    if len(body) + len(chunk) > limit:
                        raise HTTPException(413, "学习请求过大，请拆分材料或压缩图片")
                    # Preserve a bounded body for the framework's normal validation.
                    body.extend(chunk)

            async def replay():
                return {"type": "http.request", "body": bytes(body), "more_body": False}

            return await handle(Request(request.scope, replay))
        except TimeoutError:
            raise HTTPException(408, "上传超时，请重试") from None
        finally:
            self.requests[owner] -= 1
            if not self.requests[owner]:
                del self.requests[owner]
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
