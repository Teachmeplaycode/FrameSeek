"""Run local CPU recognizers on pre-cut, licensed WAV/PNG fixtures (#165).

From backend: python -m scripts.benchmark_recognition --help
"""
from __future__ import annotations

import argparse
import hashlib
from importlib import metadata
import json
import math
import os
from pathlib import Path
import platform
import sys
from time import perf_counter
from urllib.parse import urlsplit
import wave

if __name__ == "__main__" and not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import eval_recognition as scoring


def digest(path: Path) -> str:
    if not path.is_file() or not path.stat().st_size:
        raise ValueError(f"缺少本地文件或文件为空：{path.name}（不会自动下载）")
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def audio_duration(wav: Path) -> float:
    try:
        with wave.open(str(wav)) as stream:
            count = stream.getnframes()
            if stream.getparams()[:3] != (1, 2, 16000) or not count:
                raise ValueError("音频需要非空的单声道 16 kHz 16 位 PCM WAV")
            stream.setpos(count - 1)
            if len(stream.readframes(1)) != 2:
                raise ValueError("WAV 音频数据不完整")
            return count / 16000
    except (EOFError, wave.Error) as exc:
        raise ValueError("无法读取 WAV 音频") from exc


def preflight(gold: dict, media: Path) -> list[dict]:
    scoring.validate_gold(gold)
    if not isinstance(gold.get("annotation_version"), str) or not gold["annotation_version"].strip():
        raise ValueError("缺少人工标注版本 annotation_version")
    inputs = []
    for clip in gold["clips"]:
        key, source = clip["id"], clip.get("source")
        if not isinstance(source, dict) or any(
            not isinstance(source.get(k), str) or not source[k].strip() for k in ("url", "license")
        ):
            raise ValueError(f"{key} 缺少来源链接或授权依据 source.url / source.license")
        url = urlsplit(source["url"])
        if url.scheme not in ("http", "https") or not url.hostname:
            raise ValueError(f"{key} 的来源链接无效")
        start, end = source.get("start"), source.get("end")
        if not scoring.time_valid(start) or not scoring.time_valid(end) or end <= start:
            raise ValueError(f"{key} 需要原视频区间 source.start / source.end")
        folder = media / key
        frames = clip["frames"]
        times = [frame["time"] for frame in frames]
        files = ["audio.wav"] + [f"{i:04d}.png" for i in range(len(frames))]
        try:
            hashes = {name: digest(folder / name) for name in files}
            duration = audio_duration(folder / "audio.wav")
        except ValueError as exc:
            raise ValueError(f"{key} {exc}") from exc
        if abs(duration - (end - start)) > 0.05:
            raise ValueError(f"{key} 实际音频时长与来源区间不一致")
        if times != sorted(set(times)) or any(t >= duration for t in times):
            raise ValueError(f"{key} 帧时间须严格递增且小于音频时长")
        if any(s["end"] > duration for s in clip["segments"]):
            raise ValueError(f"{key} 口播标注超出音频时长")
        inputs.append({"id": key, "audio_s": duration, "frames": len(frames), "sha256": hashes})
    return inputs


def peak_rss_mib() -> float | None:
    if sys.platform not in ("darwin", "linux"):
        return None
    import resource

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(rss / (1024 ** 2 if sys.platform == "darwin" else 1024), 3)


def save(folder: Path, name: str, segments: list[dict]) -> None:
    payload = {"status": "done" if segments else "empty", "segments": scoring.check_rows(segments)}
    (folder / name).write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")


def infer(args, gold: dict, inputs: list[dict], predictions: Path) -> dict:
    from modules.transcript import asr

    cfg = {"ASR_BACKEND": "faster-whisper", "ASR_MODEL": str(args.model_dir.resolve()),
           "ASR_CPU_THREADS": str(args.asr_threads), "ASR_BEAM_SIZE": "2", "ASR_LANGUAGE": "zh"}
    packages = ["faster-whisper", "ctranslate2", "av"]
    frames = sum(item["frames"] for item in inputs)
    started = perf_counter()
    # Preload the same cached model used by _run. No cloud routing, settings files or term injection.
    asr._cpu_model(cfg["ASR_MODEL"], args.asr_threads)
    asr_load_s = perf_counter() - started
    ocr_load_s = None
    if frames:
        from modules.cv_compat import imread
        from rapidocr_onnxruntime import RapidOCR

        packages += ["rapidocr-onnxruntime", "onnxruntime", "opencv-python-headless"]
        started = perf_counter()
        reader = RapidOCR(intra_op_num_threads=args.ocr_threads, inter_op_num_threads=1)
        ocr_load_s = perf_counter() - started

    for clip, item in zip(gold["clips"], inputs, strict=True):
        key = item["id"]
        src, dest = args.media / key, predictions / key
        dest.mkdir()
        started = perf_counter()
        segments = asr._run(src / "audio.wav", cfg)
        item["asr_s"] = perf_counter() - started
        save(dest, "transcript.json", [s.as_dict() for s in segments])
        captions = []
        item["ocr_s"] = 0.0
        for i, frame in enumerate(clip["frames"]):
            image = imread(src / f"{i:04d}.png")
            if image is None:
                raise ValueError(f"{key} 无法解码 {i:04d}.png")
            started = perf_counter()
            lines, _ = reader(image)
            item["ocr_s"] += perf_counter() - started
            text = " ".join(line[1] for line in lines or []).strip()
            if text:
                t = frame["time"]
                # One sampled frame, never interpolate OCR across adjacent timestamps.
                captions.append({"start": t, "end": math.nextafter(t, math.inf), "text": text})
        if clip["frames"]:
            save(dest, "screentext.json", captions)

    peak = peak_rss_mib()
    duration = sum(item["audio_s"] for item in inputs)
    versions = {}
    for name in packages:
        try:
            versions[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            versions[name] = None
    return {
        "machine": {"os": platform.system(), "release": platform.release(), "arch": platform.machine(),
                    "cpu": platform.processor(), "logical_cpus": os.cpu_count(), "python": platform.python_version()},
        "packages": versions, "process_peak_rss_mib": peak,
        "code_sha256": {Path(f).name: digest(Path(f)) for f in (__file__, scoring.__file__, asr.__file__)},
        "asr_backend": cfg["ASR_BACKEND"], "asr_threads": args.asr_threads, "asr_load_s": asr_load_s,
        "asr_language": "zh", "beam_size": 2, "compute_type": "cpu-int8", "internal_vad": True,
        "ocr_backend": "rapidocr" if frames else None, "ocr_threads": args.ocr_threads if frames else None,
        "ocr_inter_threads": 1 if frames else None, "ocr_load_s": ocr_load_s, "ocr_mode": "sampled-frame",
        "clips": inputs, "audio_s": duration, "frames": frames,
        "asr_s_per_minute": 60 * sum(item["asr_s"] for item in inputs) / duration,
        "ocr_ms_per_frame": 1000 * sum(item["ocr_s"] for item in inputs) / frames if frames else None,
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gold", type=Path, required=True, help="带来源、授权和标注版本的 JSON 文件")
    parser.add_argument("--media", type=Path, required=True, help="按片段 ID 存放 audio.wav 和 0000.png 等帧的目录")
    parser.add_argument("--model-dir", type=Path, required=True, help="已备齐的本机 CTranslate2 Whisper 模型目录")
    parser.add_argument("--out", type=Path, required=True, help="本轮输出的新目录")
    parser.add_argument("--asr-threads", type=int, default=os.getenv("ASR_CPU_THREADS", "4"))
    parser.add_argument("--ocr-threads", type=int, default=os.getenv("OCR_THREADS", "3"))
    args = parser.parse_args(argv)
    asr = os.getenv("ASR_BACKEND", "faster-whisper")
    ocr = os.getenv("OCR_BACKEND", "rapidocr")
    if (asr, ocr) != ("faster-whisper", "rapidocr"):
        parser.error("仅接受本机 ASR_BACKEND=faster-whisper 和 OCR_BACKEND=rapidocr，不会回退或上传")
    if min(args.asr_threads, args.ocr_threads) < 1:
        parser.error("识别线程数必须为正整数")
    try:
        if args.out.exists():
            raise ValueError("请为每轮指定不存在的 --out 目录，避免混用旧结果")
        if not args.gold.is_file():
            raise ValueError("未找到 --gold 人工标注文件，请先准备带来源和授权的识别标注")
        raw = args.gold.read_bytes()
        gold = json.loads(raw)
        inputs = preflight(gold, args.media)
        if not args.model_dir.is_dir():
            raise ValueError("缺少 --model-dir 本机 Whisper 模型目录，不会自动下载")
        # A complete local export includes tokenizer.json, otherwise Whisper may fetch a tokenizer.
        files = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
        if (args.model_dir / "preprocessor_config.json").exists():
            files.append("preprocessor_config.json")
        model_hashes = {name: digest(args.model_dir / name) for name in files}
        predictions = args.out / "predictions"
        args.out.mkdir(parents=True)
        predictions.mkdir()
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    try:
        bench = infer(args, gold, inputs, predictions)
        bench.update(model_sha256=model_hashes, annotation_version=gold["annotation_version"])
        report = scoring.evaluate(gold, predictions)
        report.update(gold_sha256=hashlib.sha256(raw).hexdigest(), benchmark=bench)
        scoring.write_report(report, args.out)
    except Exception as exc:
        print(f"本机识别评测失败（{type(exc).__name__}）：{exc}", file=sys.stderr)
        return 1
    return int(report["summary"]["incomplete"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
