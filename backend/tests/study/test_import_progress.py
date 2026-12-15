import asyncio
import json
import uuid

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from modules.study.recall.ai_import import AiImportService, create_ai_router


def test_import_restart_resume_reuses_only_complete_batches_and_rejects_stale_tasks(tmp_path):
    path = tmp_path / "test.db"
    first, last = "1. 题一" + "内容" * 3400, "2. 题二"
    source = (first + "\n" + last).encode()
    calls = []
    stop = asyncio.Event()

    async def upstream(request):
        system, user = json.loads(request.content)["messages"][:2]
        if system["content"].startswith("你负责在切题之前"):
            result = {"toolCalls": [{"name": "organize_questions"}]}
        else:
            n = 1 if "题一" in user["content"][0]["text"] else 2
            calls.append(n)
            if len(calls) == 2:
                stop.set()
                await asyncio.sleep(20)
            result = {"questions": [{"type": "short", "stem": f"第{n}道题是什么？", "answer": "文本",
                                     "sourceLabel": str(n), "answerSource": "source", "explanation": "依据原文"}],
                      "hasMore": False}
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": json.dumps(result)}}]})

    async def run():
        service = AiImportService(path, transport=httpx.MockTransport(upstream))
        service.store.save({"provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
                            "model": "mock-model", "apiKey": "mock-test"})
        job_id = str(uuid.uuid4())
        job = await service.create_job("bank.txt", source, request_id=job_id)
        await asyncio.wait_for(stop.wait(), 3)
        stale = dict(job)
        assert stale["completedBatches"] == 1
        cancelled = await service.cancel(job_id)
        assert cancelled["canResume"] and cancelled["errorKind"] == "cancelled"
        with pytest.raises(HTTPException) as mismatch:
            await service.create_job("bank.txt", b"different", request_id=job_id)
        assert mismatch.value.status_code == 409
        # Recreate the state left on disk by an abrupt service exit.
        service.put_job(stale)
        resumed = AiImportService(path, transport=httpx.MockTransport(upstream))
        assert resumed.get_job(job_id)["errorKind"] == "interrupted"
        app = FastAPI()
        app.include_router(create_ai_router(resumed))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            route = f"/api/ai/imports/{job_id}/resume"
            bad = await client.post(route, files={"file": ("bank.txt", b"another")})
            assert bad.status_code == 409
            response = await client.post(route, files={"file": ("bank.txt", source)})
            assert response.status_code == 202
            if task := resumed.tasks.get(job_id):
                await task
            service.put_job(stale)
            saved = resumed.get_job(job_id)
            assert saved["status"] == "complete" and not saved["canResume"], saved["error"]
            assert saved["questionCount"] == 2
            assert (await client.post(route, files={"file": ("bank.txt", source)})).json()["attempt"] == 2
            assert calls == [1, 2, 2]
            with resumed.connect() as db:
                assert not db.execute("SELECT * FROM import_batches").fetchall()
            assert "mock-test" not in json.dumps(saved)
    asyncio.run(run())
