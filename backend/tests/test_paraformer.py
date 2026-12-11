"""Paraformer results become transcript segments; a failed call falls back to the local model."""
import asyncio

import httpx

from modules.transcript import asr, paraformer


def word(text, begin, end, punctuation=""):
    return {"text": text, "begin_time": begin, "end_time": end, "punctuation": punctuation}


def test_short_sentences_stay_whole_and_long_ones_are_cut_at_punctuation():
    result = {"transcripts": [{"sentences": [
        {"begin_time": 1000, "end_time": 3000, "text": "先点右键。", "words": [word("先点右键", 1000, 3000, "。")]},
        {"begin_time": 4000, "end_time": 30000, "text": "…", "words": [
            word("选中音频", 4000, 8000, "，"), word("点识别字幕", 8000, 12000, "，"),
            word("等它识别完", 12000, 20000, "。"), word("再改错别字", 20000, 30000, "。")]},
    ]}]}
    got = paraformer.segments(result)
    assert got[0] == {"start": 1.0, "end": 3.0, "text": "先点右键。"}
    assert [(s["start"], s["end"]) for s in got[1:]] == [(4.0, 12.0), (12.0, 20.0), (20.0, 30.0)]
    assert got[1]["text"] == "选中音频，点识别字幕，"
    assert all(s["end"] - s["start"] <= paraformer.MAX_SECONDS for s in got)


def test_a_failed_cloud_call_falls_back_to_the_local_model(tmp_path, monkeypatch):
    monkeypatch.setenv("ASR_BACKEND", "paraformer")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "k")

    async def boom(path, *, config):
        raise paraformer.ParaformerError("识别失败")

    monkeypatch.setattr(paraformer, "transcribe", boom)
    from modules.transcript import qwen_local

    monkeypatch.setattr(qwen_local, "available", lambda config: False)
    monkeypatch.setattr(asr, "_whisper_available", lambda backend: backend == "faster-whisper")
    monkeypatch.setattr(asr, "_run", lambda path, config: [asr.Segment(0, 1, "本地")])
    assert asyncio.run(asr.transcribe(tmp_path / "a.wav"))[0].text == "本地"
    assert asr.available()


def test_the_cloud_result_is_cleaned_like_the_local_one(tmp_path, monkeypatch):
    monkeypatch.setenv("ASR_BACKEND", "paraformer")

    async def fine(path, *, config):
        return [{"start": 0, "end": 1, "text": " 你好 "}, {"start": 1, "end": 2, "text": ""}]

    monkeypatch.setattr(paraformer, "transcribe", fine)
    got = asyncio.run(asr.transcribe(tmp_path / "a.wav"))
    assert [s.text for s in got] == ["你好"]


def test_paraformer_reuses_plain_pool_with_the_result_timeout(monkeypatch):
    monkeypatch.setattr(paraformer, "POLL_INITIAL", 0)
    requests = []

    def respond(request):
        requests.append(request)
        if request.url.path == "/api/v1/services/audio/asr/transcription":
            return httpx.Response(200, json={"output": {"task_id": "task"}})
        if request.url.path == "/api/v1/tasks/task":
            return httpx.Response(200, json={"output": {"task_status": "SUCCEEDED", "results": [
                {"subtask_status": "SUCCEEDED", "transcription_url": "https://result.example/result.json"},
            ]}})
        return httpx.Response(200, json={"transcripts": []})

    async def run():
        transport = httpx.MockTransport(respond)
        async with httpx.AsyncClient(transport=transport, base_url="https://asr.example",
                                     headers={"Authorization": "Bearer test"}, timeout=60) as service:
            async with httpx.AsyncClient(transport=transport, timeout=300) as plain:
                token = paraformer._PLAIN_HTTP.set(plain)
                try:
                    assert await paraformer._transcribe(service, "oss://audio.opus", "paraformer-v2") == {"transcripts": []}
                finally:
                    paraformer._PLAIN_HTTP.reset(token)

    asyncio.run(run())
    assert len(requests) == 3 and requests[-1].url.host == "result.example"
    assert requests[-1].extensions["timeout"]["read"] == 60
    assert "Authorization" not in requests[-1].headers


def test_untimed_180s_monster_paragraph_splits_proportionally_under_12s():
    clauses = [
        f"第{i:02d}步我们先在左侧大纲视图检查网格命名与层级结构，确认父子级缩放都已经归零对齐。"
        for i in range(1, 31)
    ]
    clauses.extend([
        "接下来进入核心操作，选中底座模型再添加布尔差集修改器，吸取切割柱体把定位凹槽挖出来。",
        *(
            f"随后在第{i:02d}小节继续调整倒角段数与法线平滑角度，观察高光过渡是否干净自然没有黑面。"
            for i in range(32, 61)
        ),
    ])
    full_text = "".join(clauses)
    assert len(full_text) >= 2000
    result = {"transcripts": [{"sentences": [
        {"begin_time": 0, "end_time": 180000, "text": full_text, "words": []},
    ]}]}
    got = paraformer.segments(result)
    assert len(got) >= 16
    assert got[0]["start"] == 0.0 and got[-1]["end"] == 180.0
    for prev, cur in zip(got, got[1:]):
        assert prev["start"] < prev["end"] <= cur["start"] < cur["end"]
    assert all(0 < s["end"] - s["start"] <= paraformer.MAX_SECONDS for s in got)
    target = next(s for s in got if "布尔差集修改器" in s["text"])
    mid = (target["start"] + target["end"]) / 2.0
    assert abs(mid - 91.5) <= 6.0


def test_untimed_180s_unpunctuated_and_slow_speech_still_bounded_by_max_seconds():
    unpunctuated = "这里我们一直在连续讲解材质节点连接方式以及粗糙度贴图色彩空间改成非彩色模式的细节" * 40
    slow_unpunctuated = "慢慢拖动时间轴观察关键帧曲线切线斜率变化" * 7
    for txt in (unpunctuated, slow_unpunctuated):
        pieces = paraformer.split({"begin_time": 0, "end_time": 180000, "text": txt, "words": []})
        assert len(pieces) >= 15
        assert pieces[0][0] == 0.0 and pieces[-1][1] == 180.0
        assert all(0 < end - start <= paraformer.MAX_SECONDS for start, end, _ in pieces)
