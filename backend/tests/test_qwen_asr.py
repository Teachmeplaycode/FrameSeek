import asyncio
import base64
import io
import json
import wave
from types import SimpleNamespace

import httpx
import pytest

from modules.transcript import asr, cloud, qwen_asr, task, timing


def write_wav(path, seconds, *, silent=False):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, qwen_asr.RATE, 0, "NONE", "not compressed"))
        sample = b"\0\0" if silent else b"\x01\0"
        wav.writeframes(sample * (qwen_asr.RATE * seconds))
    return path


def sentence(index, start, end, text, *, finished=True, words=None):
    return {"sentence_id": index, "begin_time": start, "end_time": end, "text": text,
            "sentence_end": finished, "words": words or []}


def output(row, usage=None):
    return {"output": {"sentence": row, "text": row["text"]}, "usage": usage}


def stream(*events):
    return httpx.Response(200, headers={"Content-Type": "text/event-stream; charset=utf-8"},
                          text="".join(f"data:{json.dumps(event)}\n\n" for event in events))


def test_credentials_reuse_only_the_official_paygo_origin(tmp_path):
    base = {"LLM_PROVIDER": "openai", "LLM_PRESET": "custom", "LLM_API_KEY": "chat-fixture"}
    for host in ("https://maas.qianwenaiapi.com", "https://maas.qianwenaiapi.com:443"):
        assert qwen_asr.key({**base, "LLM_BASE_URL": f"{host}/compatible-mode/v1"}) == "chat-fixture"
    for host in (
        "http://maas.qianwenaiapi.com", "https://maas.qianwenaiapi.com:8443",
        "https://token-plan.maas.qianwenaiapi.com", "https://maas.qianwenaiapi.com.example.test",
        "https://maas.qianwenaiapi.com@other.example.test", "https://other.example.test",
    ):
        assert qwen_asr.key({**base, "LLM_BASE_URL": f"{host}/compatible-mode/v1"}) == ""
    assert qwen_asr.key({"DASHSCOPE_API_KEY": "legacy-fixture"}) == ""
    assert qwen_asr.key({"DEEPSEEK_API_KEY": "legacy-fixture", "LLM_BASE_URL": qwen_asr.BASE_URL}) == ""
    assert qwen_asr.key({**base, "QWEN_ASR_API_KEY": " dedicated-fixture "}) == "dedicated-fixture"
    keyfile = tmp_path / "mock-key"
    keyfile.write_text("LLM_API_KEY=from-file-fixture\n")
    assert qwen_asr.key({**base, "LLM_API_KEY": "", "LLM_BASE_URL": qwen_asr.BASE_URL,
                         "LLM_KEY_FILE": str(keyfile)}) == "from-file-fixture"


def test_qwen_can_reuse_a_separate_qwen_vision_key_and_never_a_foreign_key(tmp_path):
    split = {"LLM_PROVIDER": "openai", "LLM_PRESET": "deepseek", "LLM_API_KEY": "deepseek-fixture",
             "VISION_MODE": "separate", "VISION_PRESET": "qwen", "VISION_API_KEY": "vision-fixture"}
    assert qwen_asr.key(split) == "vision-fixture"
    assert qwen_asr.key({**split, "VISION_MODE": "same"}) == ""
    assert qwen_asr.key({**split, "VISION_MODE": "off"}) == ""
    for address in ("http://maas.qianwenaiapi.com", "https://maas.qianwenaiapi.com:8443",
                    "https://maas.qianwenaiapi.com.other.test", "https://api.deepseek.com"):
        assert qwen_asr.key({**split, "VISION_BASE_URL": address}) == ""
    assert qwen_asr.key({**split, "LLM_PRESET": "qwen", "LLM_API_KEY": "same-platform-text"}) == "same-platform-text"
    assert qwen_asr.key({**split, "QWEN_ASR_API_KEY": "dedicated-fixture"}) == "dedicated-fixture"
    keyfile = tmp_path / "mock-vision-key"
    keyfile.write_text("from-vision-file-fixture\n")
    assert qwen_asr.key({**split, "VISION_API_KEY": "", "VISION_KEY_FILE": str(keyfile)}) == "from-vision-file-fixture"


def test_auto_and_cloud_resolution(monkeypatch):
    from modules.transcript import qwen_local

    monkeypatch.setattr(qwen_local, "available", lambda _: False)
    monkeypatch.setattr(asr, "sys", SimpleNamespace(platform="darwin"))
    assert asr.backend_name({"ASR_BACKEND": "auto"}) == asr.backend_name({}) == "mlx"
    monkeypatch.setattr(asr, "sys", SimpleNamespace(platform="linux"))
    assert asr.backend_name({"ASR_BACKEND": "auto"}) == asr.backend_name({}) == "faster-whisper"
    assert asr.backend_name({"LLM_API_KEY": "fixture-qwen-key"}) == "qwen-cloud"
    assert asr.backend_name({"LLM_API_KEY": "fixture-qwen-key", "ASR_BACKEND": "local"}) == "faster-whisper"
    config = {"ASR_BACKEND": "qwen-cloud", "ASR_MODEL": "saved-whisper-size"}
    assert asr.model_name(config) == qwen_asr.DEFAULT_MODEL
    monkeypatch.setattr(asr, "settings", lambda: config)
    assert not asr.available()
    config["QWEN_ASR_API_KEY"] = "local-test-fixture"
    assert asr.available()


def test_large_clip_is_bounded_offset_and_charged_once_per_request(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "long.wav", 361)
    charges = []
    sent = []
    running = peak = 0
    first_batch_ready = asyncio.Event()
    monkeypatch.setattr(qwen_asr.spend, "record", lambda kind, yuan, units: charges.append((kind, yuan, units)))

    async def recognize(request):
        nonlocal running, peak
        assert request.method == "POST"
        assert str(request.url) == qwen_asr.BASE_URL + qwen_asr.ENDPOINT
        assert request.headers["authorization"] == "Bearer fixture-only"
        assert request.headers["X-DashScope-SSE"] == "enable"
        message = json.loads(request.content)
        assert message["model"] == qwen_asr.DEFAULT_MODEL
        assert message["parameters"] == {"format": "wav", "sample_rate": "16000", "language_hints": ["en"]}
        audio = message["input"]["messages"][-1]["content"][0]
        assert audio["type"] == "input_audio"
        mime, encoded = audio["input_audio"]["data"].split(",", 1)
        assert mime == "data:audio/wav;base64"
        with wave.open(io.BytesIO(base64.b64decode(encoded))) as chunk:
            assert chunk.getframerate() == 16000 and chunk.getnchannels() == 1
            seconds = chunk.getnframes() / chunk.getframerate()
        sent.append(seconds)
        running += 1
        peak = max(peak, running)
        if seconds == 180:
            if running == 2:
                first_batch_ready.set()
            await asyncio.wait_for(first_batch_ready.wait(), 5)
        running -= 1
        usage = {"duration": seconds, "input_tokens": 100, "output_tokens": 10}
        first = output(sentence(1, 100, 300, "Hello world."), usage)
        second = output(sentence(2, 500, 800, "Choose the window."), usage)
        return stream(output(sentence(1, 100, None, "Hel", finished=False)), first, second, second)

    segments = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only", "ASR_LANGUAGE": "en"}, transport=httpx.MockTransport(recognize),
    ))
    assert sent == [180.0, 180.0, 1.0]
    assert peak == 2
    assert [s["start"] for s in segments] == pytest.approx([0.1, 0.5, 180.1, 180.5, 360.1, 360.5])
    assert [s["end"] for s in segments] == pytest.approx([0.3, 0.8, 180.3, 180.8, 360.3, 360.8])
    assert [s["text"] for s in segments] == ["Hello world.", "Choose the window."] * 3
    assert [kind for kind, _, _ in charges] == ["asr"] * 3
    assert [units for _, _, units in charges] == sent
    assert [yuan for _, yuan, _ in charges] == pytest.approx([0.000107] * 3)


def test_qwen_30_json_response_and_duration_billing(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "short.wav", 6)
    charges = []
    monkeypatch.setattr(qwen_asr.spend, "record", lambda *args: charges.append(args))

    def reply(request):
        body = json.loads(request.content)
        assert body["model"] == qwen_asr.DURATION_MODEL
        assert "language_hints" not in body["parameters"]
        return httpx.Response(200, json=output(sentence(1, 810, 4800, "保持中文标点。"), {"duration": 5}))

    config = {"QWEN_ASR_API_KEY": "fixture-only", "QWEN_ASR_MODEL": qwen_asr.DURATION_MODEL}
    segments = asyncio.run(qwen_asr.transcribe(wav, config=config, transport=httpx.MockTransport(reply)))
    assert segments == [{"start": 0.81, "end": 4.8, "text": "保持中文标点。"}]
    assert charges == [("asr", 0.0011, 5)]


def test_splitting_uses_word_time_offsets_without_losing_english_spaces():
    words = [
        {"text": "First", "begin_time": 0, "end_time": 4000},
        {"text": "click", "begin_time": 4000, "end_time": 8000, "punctuation": ","},
        {"text": "then", "begin_time": 10000, "end_time": 13500},
        {"text": "continue", "begin_time": 13500, "end_time": 16000, "punctuation": "."},
    ]
    row = sentence(1, 0, 16000, "First click, then continue.", words=words)
    assert qwen_asr._split_sentence(row, 20) == [(0.0, 8.0, "First click,"), (10.0, 16.0, "then continue.")]
    row["text"] = "First click, and then continue."
    assert qwen_asr._split_sentence(row, 20) == [(0.0, 16.0, row["text"])]


def test_invalid_sentence_bounds_recover_from_complete_word_alignment():
    words = [
        {"text": "打开", "begin_time": 240.0, "end_time": 510},
        {"text": "Blender", "begin_time": 530, "end_time": 980, "punctuation": "。"},
    ]
    row = sentence(1, 500, 500, "打开 Blender。", words=words)
    assert qwen_asr._split_sentence(row, 2) == [(0.24, 0.98, "打开 Blender。")]
    row["text"] = "现在打开 Blender。"
    with pytest.raises(qwen_asr.QwenASRError, match="无效的时间戳"):
        qwen_asr._split_sentence(row, 2)


def test_a_bad_timestamp_chunk_keeps_verified_neighbors_and_reports_the_gap(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "long.wav", 3)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    # The fixture answers requests in the order they arrive: one chunk at a time keeps that order fixed.
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    timings = {}
    responses = iter([
        stream(output(sentence(1, 100.0, 600.0, "第一步。"))),
        stream(output(sentence(1, 200, 200, "没有可用时间区间。"))),
        stream(output(sentence(1, 100, 700, "第三步。"))),
    ])
    token = timing.STAGES.set(timings)
    try:
        segments = asyncio.run(qwen_asr.transcribe(
            wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: next(responses)),
        ))
    finally:
        timing.STAGES.reset(token)
    assert segments == [
        {"start": 0.1, "end": 0.6, "text": "第一步。"},
        {"start": 2.1, "end": 2.7, "text": "第三步。"},
    ]
    assert timings["qwen_invalid_rows"] == 1


def test_job_with_no_valid_speech_timestamps_remains_retryable(tmp_path):
    wav = write_wav(tmp_path / "short.wav", 1)
    response = stream(output(sentence(1, 100, 100, "有文字但没有时间区间。")))
    with pytest.raises(qwen_asr.QwenASRError, match="无效的时间戳"):
        asyncio.run(qwen_asr.transcribe(
            wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: response),
        ))


def test_cumulative_final_discards_only_the_already_timed_prefix(tmp_path):
    wav = write_wav(tmp_path / "speech-on-both-sides-of-pause.wav", 30)
    prefix = {"text": "打开", "begin_time": 180, "end_time": 720, "punctuation": "。", "fixed": True}
    tail = {"text": "关闭", "begin_time": 26900, "end_time": 28000, "punctuation": "。", "fixed": True}
    earlier = sentence(1, 180, 720, "打开。", words=[prefix])
    cumulative = sentence(2, 180, 28000, "打开。关闭。", words=[prefix, tail])
    same_response = stream(output(earlier), output(cumulative))
    segments = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: same_response),
    ))
    assert segments == [
        {"start": 0.18, "end": 0.72, "text": "打开。"},
        {"start": 26.9, "end": 28.0, "text": "关闭。"},
    ]

    shifted_prefix = {**prefix, "end_time": 810}
    changed = sentence(2, 180, 28000, "打开。关闭。", words=[shifted_prefix, tail])
    changed_response = stream(output(earlier), output(changed))
    segments = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: changed_response),
    ))
    assert segments == [
        {"start": 0.18, "end": 0.72, "text": "打开。"},
        {"start": 0.18, "end": 0.81, "text": "打开。"},
        {"start": 26.9, "end": 28.0, "text": "关闭。"},
    ]


def test_fixed_cumulative_final_replaces_the_provisional_prefix(tmp_path):
    wav = write_wav(tmp_path / "provisional-then-fixed.wav", 30)
    prefix = {"text": "打开", "begin_time": 180, "end_time": 720, "punctuation": "。", "fixed": False}
    revised = {**prefix, "end_time": 650, "fixed": True}
    tail = {"text": "关闭", "begin_time": 26900, "end_time": 28000, "punctuation": "。", "fixed": True}
    earlier = sentence(1, 180, 720, "打开。", words=[prefix])
    cumulative = sentence(2, 180, 28000, "打开。关闭。", words=[revised, tail])
    response = stream(output(earlier), output(cumulative))
    segments = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: response),
    ))
    assert segments == [
        {"start": 0.18, "end": 0.65, "text": "打开。"},
        {"start": 26.9, "end": 28.0, "text": "关闭。"},
    ]


@pytest.mark.parametrize(("response", "message"), [
    (lambda: httpx.Response(400, json={"code": "CLIENT_ERROR", "message": "do not echo this body"}), "检查模型和语种"),
    (lambda: httpx.Response(401, text="do not echo this body"), "鉴权失败"),
    (lambda: httpx.Response(429, text="do not echo this body"), "请求受限"),
    (lambda: stream(output(sentence(1, 100, None, "unfinished", finished=False))), "结果不完整"),
    (lambda: httpx.Response(200, json={"output": {"text": "no timestamps"}}), "结果不完整"),
])
def test_cloud_errors_are_recoverable_and_sanitized(tmp_path, response, message):
    wav = write_wav(tmp_path / "short.wav", 1)
    with pytest.raises(qwen_asr.QwenASRError, match=message) as exc:
        asyncio.run(qwen_asr.transcribe(
            wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(lambda _: response()),
        ))
    assert "do not echo this body" not in str(exc.value)


def test_explicit_cloud_no_speech_preserves_other_audio_chunks(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "music-then-speech.wav", 2)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    # The fixture answers requests in the order they arrive: one chunk at a time keeps that order fixed.
    monkeypatch.setattr(cloud, "CONCURRENT_CHUNKS", 1)
    error = {"code": "CLIENT_ERROR", "message": "ASR_RESPONSE_HAVE_NO_WORDS"}
    no_speech = httpx.Response(400, headers={"Content-Type": "text/event-stream"},
                               text=f"data:{json.dumps(error)}\n\n")
    speech = stream(output(sentence(1, 100, 600, "打开 Blender。")))
    responses = iter([no_speech, speech])

    segments = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"},
        transport=httpx.MockTransport(lambda _: next(responses)),
    ))

    assert segments == [{"start": 1.1, "end": 1.6, "text": "打开 Blender。"}]


def test_no_speech_is_valid_but_cloud_without_credentials_is_unavailable(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "short.wav", 1)
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"output": {"text": ""}}))
    assert asyncio.run(qwen_asr.transcribe(wav, config={"QWEN_ASR_API_KEY": "fixture-only"},
                                         transport=transport)) == []
    monkeypatch.setattr(asr, "settings", lambda: {"ASR_BACKEND": "qwen-cloud"})
    events = []
    job = SimpleNamespace(video=SimpleNamespace(audio_streams=[]), transcript=task.Transcript(), emit=events.append)
    asyncio.run(task.run_transcript(job))
    assert job.transcript.status == "none"
    job.video.audio_streams = [object()]
    asyncio.run(task.run_transcript(job))
    assert job.transcript.status == "unavailable"
    assert events[-1]["message"] == qwen_asr.MISSING_KEY


def test_exact_silence_is_skipped_without_discarding_the_following_speech(tmp_path, monkeypatch):
    wav = tmp_path / "silent-then-speech.wav"
    with wave.open(str(wav), "wb") as audio:
        audio.setparams((1, 2, qwen_asr.RATE, 0, "NONE", "not compressed"))
        audio.writeframes(b"\0\0" * qwen_asr.RATE + b"\x01\0" * qwen_asr.RATE)
    monkeypatch.setattr(cloud, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(qwen_asr.spend, "record", lambda *_: None)
    sent = []
    stages = {}

    def reply(request):
        audio_data = json.loads(request.content)["input"]["messages"][0]["content"][0]["input_audio"]["data"]
        with wave.open(io.BytesIO(base64.b64decode(audio_data.split(",", 1)[1]))) as chunk:
            silent = not any(chunk.readframes(chunk.getnframes()))
        sent.append(silent)
        if silent:
            return httpx.Response(400, text="a provider rejected this all-zero PCM chunk")
        return stream(output(sentence(1, 180, 750, "打开 Blender。")))

    token = timing.STAGES.set(stages)
    try:
        segments = asyncio.run(qwen_asr.transcribe(
            wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(reply),
        ))
    finally:
        timing.STAGES.reset(token)
    assert sent == [False]
    assert segments == [{"start": 1.18, "end": 1.75, "text": "打开 Blender。"}]
    assert stages["qwen_silent_chunks"] == 1


@pytest.mark.parametrize("failure", [408, 429, 503, "connect"])
def test_transient_provider_failure_retries_the_same_chunk_once(tmp_path, monkeypatch, failure):
    wav = write_wav(tmp_path / "short.wav", 1)
    calls, charges, delays = [], [], []

    async def delay(seconds):
        delays.append(seconds)

    monkeypatch.setattr(qwen_asr.asyncio, "sleep", delay)
    monkeypatch.setattr(qwen_asr.spend, "record", lambda *args: charges.append(args))

    def reply(request):
        calls.append(request.content)
        if len(calls) == 1:
            if failure == "connect":
                raise httpx.ConnectError("connection refused", request=request)
            return httpx.Response(failure, headers={"Retry-After": "2"}, text="do not echo this body")
        return stream(output(sentence(1, 100, 700, "成功。"), {"input_tokens": 100, "output_tokens": 10}))

    result = asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(reply),
    ))
    assert result == [{"start": 0.1, "end": 0.7, "text": "成功。"}]
    assert len(calls) == 2 and calls[0] == calls[1]
    assert len(charges) == len(delays) == 1
    if failure != "connect":
        assert delays == [2]


@pytest.mark.parametrize(("failure", "headers", "calls_expected", "hint"), [
    (400, {}, 1, "检查模型和语种"),
    (401, {}, 1, "鉴权失败"),
    (429, {"Retry-After": "60"}, 1, "请求受限"),
    (503, {}, 2, "HTTP 503"),
])
def test_permanent_rejection_and_retry_budget_keep_the_chunk_failure_actionable(
        tmp_path, monkeypatch, failure, headers, calls_expected, hint):
    wav = write_wav(tmp_path / "short.wav", 1)
    calls, stages = [], {}

    async def no_delay(_seconds):
        pass

    monkeypatch.setattr(qwen_asr.asyncio, "sleep", no_delay)

    def reply(request):
        calls.append(request)
        return httpx.Response(failure, headers=headers, text="private provider payload")

    token = timing.STAGES.set(stages)
    try:
        with pytest.raises(qwen_asr.QwenASRError, match=hint) as exc:
            asyncio.run(qwen_asr.transcribe(
                wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(reply),
            ))
    finally:
        timing.STAGES.reset(token)
    assert "private provider payload" not in str(exc.value)
    assert len(calls) == calls_expected
    assert stages["qwen_http_status"] == failure
    assert stages["qwen_failed_chunk_offset_s"] == 0


def test_silent_pcm_is_not_sent_to_the_provider(tmp_path):
    wav = write_wav(tmp_path / "silent.wav", 1, silent=True)

    def unexpected_upload(_):
        pytest.fail("exact digital silence should not reach the cloud")

    assert asyncio.run(qwen_asr.transcribe(
        wav, config={"QWEN_ASR_API_KEY": "fixture-only"}, transport=httpx.MockTransport(unexpected_upload),
    )) == []


def test_untimed_540_684_and_540_707_overlapping_finals_deduplicate_and_split(tmp_path, monkeypatch):
    wav = write_wav(tmp_path / "tail-overlap-707.wav", 707)
    monkeypatch.setattr(qwen_asr.spend, "record", lambda *_: None)
    prefix_clauses = [
        f"第{i:02d}段讲解烘培法线贴图前的低模包裹笼距离调节，确保边缘没有穿模红斑。"
        for i in range(1, 25)
    ]
    prefix_text = "".join(prefix_clauses)
    tail_text = (
        "最后一步我们点击文件菜单选择导出FBX模型，在右侧导出面板勾选仅选定的物体和应用变换，"
        "再把前进轴设为负Z轴向上设为Y轴完成导出。"
    )

    def reply(request):
        audio_b64 = json.loads(request.content)["input"]["messages"][-1]["content"][0]["input_audio"]["data"]
        with wave.open(io.BytesIO(base64.b64decode(audio_b64.split(",", 1)[1]))) as chunk:
            sec = round(chunk.getnframes() / chunk.getframerate())
        if sec == 180:
            return stream(output(sentence(1, 500, 3500, "前序分段正常语音。")))
        first_final = sentence(1, 0, 144000, prefix_text, words=[])
        second_final = sentence(2, 0, 167000, prefix_text + tail_text, words=[])
        return stream(output(first_final), output(second_final))

    raw_segments = asyncio.run(qwen_asr.transcribe(
        wav,
        config={"QWEN_ASR_API_KEY": "fixture-only"},
        transport=httpx.MockTransport(reply),
    ))
    cleaned = asr.clean(raw_segments)
    tail_segs = [s for s in cleaned if s.start >= 540.0]
    assert tail_segs
    assert all(0 < s.end - s.start <= qwen_asr.paraformer.MAX_SECONDS for s in tail_segs)
    joined_tail_chunk = "".join(s.text for s in tail_segs)
    assert joined_tail_chunk.count("第01段讲解烘培法线贴图") == 1
    assert joined_tail_chunk.count("第15段讲解烘培法线贴图") == 1
    fbx_hits = [s for s in tail_segs if "导出FBX模型" in s.text or "仅选定的物体" in s.text]
    assert fbx_hits
    assert all(684.0 <= s.start and s.end <= 707.0 for s in fbx_hits)


def test_asr_clean_deduplicates_raw_overlapping_same_start_segments():
    prefix = "我们先在修改器面板添加表面细分并把视图层级调到二，接着右键选择平滑着色观察曲面曲率。"
    tail = "确认无误后按快捷键应用修改器，再进入UV编辑工作区展开接缝。"
    cleaned = asr.clean([
        {"start": 540.0, "end": 684.0, "text": prefix},
        {"start": 540.0, "end": 600.0, "text": prefix[:20]},
        {"start": 540.0, "end": 707.0, "text": prefix + tail},
    ])
    assert len(cleaned) == 2
    assert cleaned[0].start == 540.0 and cleaned[0].end == 684.0
    assert cleaned[0].text == prefix
    assert cleaned[1].start == 684.0 and cleaned[1].end == 707.0
    assert cleaned[1].text == tail
