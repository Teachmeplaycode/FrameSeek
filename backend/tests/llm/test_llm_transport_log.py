"""A model stream cut mid-answer: the user sees the network error, the log keeps which failure and where."""
import asyncio

import httpx
import pytest

from modules.llm import client as llm_client
from modules.llm.client import ChatClient, LLMConfig, LLMError, Usage


class CutStream(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield b'data: {"choices": [{"delta": {"content": "first words"}}]}\n\n'
        raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")


def test_a_stream_cut_mid_answer_is_logged_with_its_host_and_type(monkeypatch):
    events = []
    monkeypatch.setattr(llm_client.log, "event", lambda kind, **fields: events.append((kind, fields)))

    def handler(request):
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=CutStream())

    client = ChatClient(LLMConfig("https://vision.example.com/v1", "vision-model", "sk-test"), transport=httpx.MockTransport(handler))

    async def run():
        async for _ in client.stream([{"role": "user", "content": "hi"}], Usage()):
            pass

    with pytest.raises(LLMError) as err:
        asyncio.run(run())
    assert err.value.code == "network"
    assert err.value.message == "无法连接模型服务，请检查网络"
    assert events == [("llm.transport", {
        "host": "vision.example.com", "model": "vision-model", "type": "RemoteProtocolError",
        "message": "peer closed connection without sending complete message body",
    })]
