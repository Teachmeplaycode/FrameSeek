"""Generated silence/black frames and stub recognizers. No real accuracy or performance measurements."""
from itertools import count
import json
import sys
from types import SimpleNamespace
import wave

import pytest

from scripts.evaluation import benchmark_recognition as bench


@pytest.fixture
def batch(tmp_path, monkeypatch):
    import cv2
    import numpy as np

    for key in ("ASR_BACKEND", "OCR_BACKEND", "ASR_CPU_THREADS", "OCR_THREADS"):
        monkeypatch.delenv(key, raising=False)
    for key, duration in (("speech", 1), ("silent", 3)):
        folder = tmp_path / key
        folder.mkdir()
        with wave.open(str(folder / "audio.wav"), "wb") as stream:
            stream.setparams((1, 2, 16000, 0, "NONE", ""))
            stream.writeframes(bytes(32000 * duration))
    for i in range(2):
        image = np.zeros((8, 8, 3), dtype=np.uint8)
        (tmp_path / "speech" / f"{i:04d}.png").write_bytes(cv2.imencode(".png", image)[1].tobytes())
    model = tmp_path / "model"
    model.mkdir()
    for name in ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt"):
        (model / name).write_bytes(b"test only")
    source = {"url": "https://example.invalid/", "start": 5, "end": 6, "license": "synthetic test"}
    gold = {"annotation_version": "test", "clips": [
        {"id": "speech", "source": source, "terms": ["保存"],
         "segments": [{"start": 0, "end": 1, "text": "保存"}],
         "frames": [{"time": 0, "text": "按钮"}, {"time": 0.0001, "text": "菜单"}]},
        {"id": "silent", "source": {**source, "end": 8}, "segments": [], "terms": [], "frames": []},
    ]}
    args = ["--gold", str(tmp_path / "gold.json"), "--media", str(tmp_path), "--model-dir", str(model),
            "--out", str(tmp_path / "run")]
    return gold, args


@pytest.fixture
def models(monkeypatch):
    from modules.transcript import asr

    class Whisper:
        def __init__(self, name, **kwargs):
            assert name.endswith("model")
            assert kwargs == {"cpu_threads": 4, "device": "cpu", "compute_type": "int8", "num_workers": 1}

        def transcribe(self, path, **kwargs):
            assert kwargs["language"] == "zh" and kwargs["beam_size"] == 2 and kwargs["vad_filter"]
            segment = SimpleNamespace(start=0, end=1, text="保存", no_speech_prob=0, avg_logprob=0, compression_ratio=1)
            return iter([segment] if "speech/audio.wav" in path.replace("\\", "/") else []), None

    class OCR:
        def __init__(self, **kwargs):
            assert kwargs == {"intra_op_num_threads": 2, "inter_op_num_threads": 1}
            self.lines = iter(["按钮", "菜单"])

        def __call__(self, image):
            assert image.shape == (8, 8, 3)
            return [[None, next(self.lines), 1]], None

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=Whisper))
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", SimpleNamespace(RapidOCR=OCR))
    monkeypatch.setattr(asr, "settings", lambda: pytest.fail("must not load runtime settings"))
    monkeypatch.setattr(bench, "perf_counter", count().__next__)
    monkeypatch.setattr(bench, "peak_rss_mib", lambda: 42)
    monkeypatch.setenv("OCR_THREADS", "2")
    asr._cpu_model.cache_clear()
    yield
    asr._cpu_model.cache_clear()


def run(tmp_path, batch):
    gold, args = batch
    (tmp_path / "gold.json").write_text(json.dumps(gold), encoding="utf-8")
    return bench.main(args)


def test_local_models_call_production_asr_and_score_with_aggregate_timing(tmp_path, batch, models, monkeypatch):
    monkeypatch.setenv("DASHSCOPE_API_KEY", "SYNTHETIC_DO_NOT_EXPORT")
    assert run(tmp_path, batch) == 0
    out = tmp_path / "run"
    raw = (out / "recognition.json").read_text(encoding="utf-8")
    assert "SYNTHETIC_DO_NOT_EXPORT" not in raw and str(tmp_path) not in raw
    report = json.loads(raw)
    summary, timing = report["summary"], report["benchmark"]
    assert (summary["cer"], summary["term_recall"], summary["ocr_accuracy"]) == (0, 1, 1)
    assert summary["hallucinated_chars"] == 0
    assert timing["asr_s_per_minute"] == 30 and timing["audio_s"] == 4
    assert timing["ocr_ms_per_frame"] == 1000 and timing["frames"] == 2
    assert timing["asr_load_s"] == timing["ocr_load_s"] == 1
    assert timing["process_peak_rss_mib"] == 42 and timing["annotation_version"] == "test"
    assert timing["model_sha256"]["model.bin"] == bench.digest(tmp_path / "model/model.bin")
    assert timing["clips"][0]["sha256"]["0000.png"] == bench.digest(tmp_path / "speech/0000.png")
    assert report["gold_sha256"] == bench.digest(tmp_path / "gold.json")
    assert bench.scoring.evaluate(batch[0], out / "predictions")["summary"] == summary
    assert "每分钟耗时 30.000" in (out / "recognition.md").read_text(encoding="utf-8")


def test_no_frames_skips_ocr_and_reports_null(tmp_path, batch, models, monkeypatch):
    batch[0]["clips"][0]["frames"] = []
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", None)
    assert run(tmp_path, batch) == 0
    timing = json.loads((tmp_path / "run/recognition.json").read_text(encoding="utf-8"))["benchmark"]
    assert timing["ocr_ms_per_frame"] is timing["ocr_backend"] is timing["ocr_load_s"] is None


@pytest.mark.parametrize("case,message", [
    ("annotation", "annotation_version"), ("license", "授权"), ("interval", "时长"), ("time", "帧时间"),
    ("speech/audio.wav", "audio.wav"), ("speech/0001.png", "0001.png"), ("model/tokenizer.json", "tokenizer"),
    ("backend", "不会回退"), ("threads", "正整数"), ("existing", "避免混用"),
])
def test_invalid_inputs_rejected_before_loading_models(tmp_path, batch, monkeypatch, capsys, case, message):
    monkeypatch.setattr(bench, "infer", lambda *a: pytest.fail("no inference on invalid input"))
    gold, args = batch
    clip = gold["clips"][0]
    if case == "annotation":
        del gold["annotation_version"]
    elif case == "license":
        del clip["source"]["license"]
    elif case == "interval":
        clip["source"]["end"] += 1
    elif case == "time":
        clip["frames"][1]["time"] = 0
    elif case == "backend":
        monkeypatch.setenv("ASR_BACKEND", "paraformer")
    elif case == "threads":
        args.extend(["--asr-threads", "0"])
    elif case == "existing":
        (tmp_path / "run").mkdir()
    else:
        (tmp_path / case).unlink()
    with pytest.raises(SystemExit) as exit_info:
        run(tmp_path, batch)
    assert exit_info.value.code == 2 and message in capsys.readouterr().err
    assert not (tmp_path / "run/predictions").exists()


def test_unreadable_image_fails_instead_of_silent_miss(tmp_path, batch, models, capsys):
    (tmp_path / "speech/0000.png").write_bytes(b"not png")
    assert run(tmp_path, batch) == 1
    assert "无法解码" in capsys.readouterr().err
    assert not (tmp_path / "run/recognition.json").exists()


@pytest.mark.parametrize("system,rss", [("darwin", 4 * 1024 ** 2), ("linux", 4 * 1024)])
def test_peak_rss_platform_units(monkeypatch, system, rss):
    resource = SimpleNamespace(RUSAGE_SELF=0, getrusage=lambda _: SimpleNamespace(ru_maxrss=rss))
    monkeypatch.setitem(sys.modules, "resource", resource)
    monkeypatch.setattr(bench.sys, "platform", system)
    assert bench.peak_rss_mib() == 4


def test_asr_failure_is_not_reported_as_silence(tmp_path, batch, models, monkeypatch, capsys):
    from modules.transcript import asr

    def fail(*args):
        raise RuntimeError("inference failed")

    monkeypatch.setattr(asr, "_run", fail)
    assert run(tmp_path, batch) == 1
    assert "inference failed" in capsys.readouterr().err
    assert not (tmp_path / "run/predictions/speech/transcript.json").exists()
    assert not (tmp_path / "run/recognition.json").exists()
