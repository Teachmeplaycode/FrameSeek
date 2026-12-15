import asyncio
import json
import math
import sys
import wave
from threading import Event
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest

from modules.transcript import qwen_local


def write_pcm(path, samples):
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, qwen_local.RATE, 0, "NONE", "not compressed"))
        out.writeframes(np.asarray(samples, dtype="<i2").tobytes())


def unit(text, start, end):
    return SimpleNamespace(text=text, start_time=start, end_time=end)


def test_availability_checks_cached_weights_without_loading_engine(tmp_path, monkeypatch):
    import huggingface_hub
    from huggingface_hub import constants

    model = tmp_path / "模型 directory"
    model.mkdir()
    cache = tmp_path / "hub"
    repo = cache / "models--Qwen--Qwen3-ForcedAligner-0.6B"
    revision = "f" * 40
    aligner = repo / "snapshots" / revision
    aligner.mkdir(parents=True)
    ref = repo / "refs" / "main"
    ref.parent.mkdir()
    ref.write_text(revision)
    for folder in (model, aligner):
        for name in ("config.json", "preprocessor_config.json", "tokenizer_config.json",
                     "tokenizer.json", "model.safetensors"):
            (folder / name).touch()

    monkeypatch.setattr(qwen_local, "find_spec", lambda name: object())
    monkeypatch.setattr(constants, "HF_HUB_CACHE", cache)
    monkeypatch.setattr(huggingface_hub, "snapshot_download", lambda *a, **kw: pytest.fail("snapshot download"))
    config = {"QWEN_LOCAL_RUNTIME": "torch", "QWEN_LOCAL_MODEL": str(model)}
    assert qwen_local.available(config)
    assert qwen_local.model_name(config) == str(model)
    (aligner / "preprocessor_config.json").unlink()
    assert not qwen_local.available(config)
    (aligner / "preprocessor_config.json").touch()

    (aligner / "model.safetensors").unlink()
    first, second = "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"
    index = aligner / "model.safetensors.index.json"
    index.write_text(json.dumps({"weight_map": {"layer.1": first, "layer.2": second}}))
    (aligner / first).touch()
    assert not qwen_local.available(config)
    (aligner / second).touch()
    assert qwen_local.available(config)
    ref.write_text("0" * 40)
    assert not qwen_local.available(config)


def test_unavailable_runtime_does_not_resolve_or_download_models(monkeypatch):
    monkeypatch.setattr(qwen_local, "find_spec", lambda name: None)
    monkeypatch.setattr(qwen_local, "_model_path", lambda name: pytest.fail("runtime unavailable"))
    assert not qwen_local.available({"QWEN_LOCAL_RUNTIME": "torch"})
    assert not qwen_local.available({"QWEN_LOCAL_RUNTIME": "other"})


def test_torch_pipeline_passes_real_local_paths_and_requests_alignment(tmp_path, monkeypatch):
    model, aligner = tmp_path / "model", tmp_path / "aligner"
    torch = ModuleType("torch")
    torch.float32 = object()
    calls = []
    torch.set_num_threads = lambda count: calls.append(count)
    qwen = ModuleType("qwen_asr")
    spans = [unit("好", 0.15, 0.4)]

    def recognize(**kwargs):
        calls.append(kwargs)
        return [SimpleNamespace(text="好。", time_stamps=spans)]

    def load(path, **kwargs):
        calls.append((path, kwargs))
        return SimpleNamespace(transcribe=recognize)

    qwen.Qwen3ASRModel = SimpleNamespace(from_pretrained=load)
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "qwen_asr", qwen)
    samples = np.ones(8000, dtype=np.float32)
    qwen_local._recognizer.cache_clear()
    try:
        read = qwen_local._recognizer("torch", model, aligner, 3)
        assert read(samples, "Chinese", "术语") == ("好。", spans)
    finally:
        qwen_local._recognizer.cache_clear()
    assert calls[0] == 3 and calls[1][0] == str(model)
    kwargs = calls[1][1]
    assert kwargs["local_files_only"] and kwargs["forced_aligner_kwargs"]["local_files_only"]
    assert kwargs["forced_aligner"] == str(aligner)
    assert kwargs["device_map"] == "cpu" and kwargs["max_inference_batch_size"] == 1
    assert calls[2] == {"audio": (samples, qwen_local.RATE), "language": "Chinese",
                        "context": "术语", "return_time_stamps": True}


def test_mlx_uses_detected_language_and_ignores_coarse_asr_spans(tmp_path, monkeypatch):
    stt = ModuleType("mlx_audio.stt")
    model, aligner = tmp_path / "model", tmp_path / "aligner"
    samples = np.ones(8000, dtype=np.float32)
    spans = [unit("Test", 0.1, 0.5)]
    calls = []

    def generate(**kwargs):
        calls.append(kwargs)
        return spans

    speech = SimpleNamespace(generate=lambda audio, **kwargs: SimpleNamespace(
        text="Test.", language=[None, "English"], segments=[{"start": 0, "end": 90}]))
    alignment = SimpleNamespace(generate=generate)
    stt.load = lambda path, *, strict: {model: speech, aligner: alignment}[path]
    monkeypatch.setitem(sys.modules, "mlx_audio.stt", stt)
    qwen_local._recognizer.cache_clear()
    try:
        read = qwen_local._recognizer("mlx", model, aligner, 3)
        assert read(samples, None, "") == ("Test.", spans)
        assert calls == [{"audio": samples, "text": "Test.", "language": "English"}]
    finally:
        qwen_local._recognizer.cache_clear()


def test_aligner_output_keeps_text_spacing_and_punctuation_without_fabricating_times():
    rows = qwen_local._segments("你好！Open Blender。", [
        unit("你", 0, 0.2), unit("好", 0.2, 0.4), unit("Open", 0.6, 0.9),
        unit("Blender", 1.0, 1.4), unit("invalid", math.nan, 1.5), unit("late", 1.5, 90),
    ], offset=10, duration=2)
    assert rows == [{"start": 10, "end": 10.4, "text": "你好！"},
                    {"start": 10.6, "end": 11.4, "text": "Open Blender。"}]
    with pytest.raises(qwen_local.LocalASRError, match="对齐时间戳"):
        qwen_local._segments("Test", [unit("Test", 0.6, 0.5)], 0, 4)


def test_alignment_splits_sentences_on_pauses_and_duration():
    rows = qwen_local._segments("甲乙丙丁", [
        unit("甲", 0, 1), unit("乙", 1.1, 11), unit("丙", 11, 12.5), unit("丁", 13.5, 14),
    ], 0, 15)
    assert [(row["start"], row["end"], row["text"]) for row in rows] == [
        (0, 11, "甲乙"), (11, 12.5, "丙"), (13.5, 14, "丁"),
    ]


def test_alignment_allows_one_quantization_tick_at_real_audio_boundary():
    assert qwen_local._segments("末尾", [
        unit("末尾", 1.7, 2.04), unit("额外", 2.01, 2.06),
    ], 0, 2) == [{"start": 1.7, "end": 2, "text": "末尾"}]


def test_bounded_pcm_cuts_at_quiet_interval_with_no_lost_samples(tmp_path, monkeypatch):
    path = tmp_path / "audio.wav"
    rate = qwen_local.RATE
    waveform = np.full(rate * 4 + 10, 2000, dtype=np.int16)
    waveform[int(rate * 1.6):int(rate * 1.8)] = 0
    write_pcm(path, waveform)
    monkeypatch.setattr(qwen_local, "CHUNK_SECONDS", 2)
    blocks = list(qwen_local._blocks(path))
    assert 1.6 < blocks[1][0] < 1.8
    assert all(len(block) <= 2 * rate for _, block in blocks)
    assert np.array_equal(np.concatenate([block for _, block in blocks]), waveform / 32768)


def test_local_transcription_offsets_chunks_and_does_not_load_for_digital_silence(tmp_path, monkeypatch):
    path = tmp_path / "audio.wav"
    rate = qwen_local.RATE
    write_pcm(path, np.full(3 * rate, 1000))
    monkeypatch.setattr(qwen_local, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(qwen_local, "_configuration", lambda config: ("torch", path, path))
    calls = []

    def recognize(samples, language, context):
        calls.append((len(samples), language, context))
        return "测试。", [unit("测试", 0.2, 0.8)]

    monkeypatch.setattr(qwen_local, "_recognizer", lambda *args: recognize)
    rows = asyncio.run(qwen_local.transcribe(path, config={"ASR_LANGUAGE": "zh", "QWEN_LOCAL_CONTEXT": "测试提示"}))
    assert calls == [(rate, "Chinese", "测试提示")] * 3
    assert rows == [{"start": i + 0.2, "end": i + 0.8, "text": "测试。"} for i in range(3)]

    write_pcm(path, np.zeros(rate, dtype=np.int16))
    monkeypatch.setattr(qwen_local, "_recognizer", lambda *args: pytest.fail("silent PCM loads no model"))
    assert asyncio.run(qwen_local.transcribe(path, config={"ASR_LANGUAGE": "auto"})) == []


def test_cancelling_local_transcription_finishes_current_native_chunk_only(tmp_path, monkeypatch):
    path = tmp_path / "audio.wav"
    write_pcm(path, np.full(3 * qwen_local.RATE, 1000))
    monkeypatch.setattr(qwen_local, "CHUNK_SECONDS", 1)
    monkeypatch.setattr(qwen_local, "_configuration", lambda config: ("torch", path, path))
    entered, release = Event(), Event()
    calls = []

    def recognize(*args):
        calls.append(1)
        entered.set()
        assert release.wait(timeout=2)
        return "测试", [unit("测试", 0.2, 0.8)]

    monkeypatch.setattr(qwen_local, "_recognizer", lambda *args: recognize)

    async def cancel():
        task = asyncio.create_task(qwen_local.transcribe(path, config={}))
        try:
            assert await asyncio.to_thread(entered.wait, 2)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel())
    assert len(calls) == 1
