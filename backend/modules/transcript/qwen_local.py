"""Offline Qwen3-ASR and forced alignment for the application's PCM audio track."""
from __future__ import annotations

import asyncio
import atexit
import json
import math
import platform
import re
import shutil
import sys
import tempfile
import wave
from dataclasses import dataclass
from functools import lru_cache
from importlib import import_module
from importlib.util import find_spec
from pathlib import Path
from threading import Event

from modules.config.settings import settings, settings_int
from modules.runtime import optional_python
from . import timing
from .audio import RATE

TORCH_MODEL = "Qwen/Qwen3-ASR-0.6B"
TORCH_ALIGNER = "Qwen/Qwen3-ForcedAligner-0.6B"
MLX_MODEL = "mlx-community/Qwen3-ASR-0.6B-8bit"
MLX_ALIGNER = "mlx-community/Qwen3-ForcedAligner-0.6B-8bit"
MODELS = {"torch": (TORCH_MODEL, TORCH_ALIGNER), "mlx": (MLX_MODEL, MLX_ALIGNER)}
CHUNK_SECONDS = 90
QUIET_WINDOW = 4
QUIET_STEP = 0.2
SENTENCE_SECONDS = 12
PAUSE_SECONDS = 0.7
TIMESTAMP_TOLERANCE = 0.08  # One timestamp tick in the published ForcedAligner models.
PUNCTUATION = re.compile(r"""[。！？!?；;.]\s*["'”’」』）)]*\s*$""")
SPACED_WORDS = re.compile(r"[\w]$", re.ASCII)
LANGUAGE_CODES = {
    "zh": "Chinese", "yue": "Cantonese", "en": "English", "ja": "Japanese",
    "ko": "Korean", "de": "German", "fr": "French", "es": "Spanish", "ru": "Russian",
    "pt": "Portuguese", "it": "Italian", "ar": "Arabic", "id": "Indonesian", "th": "Thai",
    "tr": "Turkish", "hi": "Hindi", "ms": "Malay", "nl": "Dutch", "sv": "Swedish",
    "da": "Danish", "fi": "Finnish", "pl": "Polish", "cs": "Czech", "tl": "Filipino",
    "fa": "Persian", "el": "Greek", "ro": "Romanian", "hu": "Hungarian", "mk": "Macedonian",
}
_lock = asyncio.Lock()

# For a bundled Python launched with -I, normal user site packages stay disabled.
optional_python.attach()


class LocalASRError(RuntimeError):
    """A local ASR error safe to show without engine internals or model paths."""


def runtime_name(config: dict[str, str]) -> str:
    runtime = config.get("QWEN_LOCAL_RUNTIME", "").strip().lower()
    if runtime and runtime != "auto":
        return runtime
    return "mlx" if sys.platform == "darwin" and platform.machine() == "arm64" else "torch"


def model_name(config: dict[str, str] | None = None) -> str:
    config = settings() if config is None else config
    runtime = runtime_name(config)
    default, _ = MODELS.get(runtime, MODELS["torch"])
    return config.get("QWEN_LOCAL_MODEL", "").strip() or default


def _model_path(spec: str) -> Path | None:
    try:
        path = Path(spec).expanduser()
        if not path.is_dir():
            from huggingface_hub import try_to_load_from_cache

            # Resolve the default revision by its config. The Hub snapshot metadata can also
            # list unused files such as the model card, which offline inference does not need.
            cached_config = try_to_load_from_cache(spec, "config.json")
            if not isinstance(cached_config, str):
                return None
            path = Path(cached_config).parent
        required = ("config.json", "preprocessor_config.json", "tokenizer_config.json")
        tokenizer = ((path / "tokenizer.json").is_file()
                     or all((path / name).is_file() for name in ("vocab.json", "merges.txt")))
        if all((path / name).is_file() for name in required) and tokenizer and _weights_present(path):
            return path.resolve()
    except (ImportError, OSError, ValueError, RuntimeError):
        return None
    return None


def _weights_present(path: Path) -> bool:
    index = path / "model.safetensors.index.json"
    if not index.is_file():
        return any(weight.is_file() for weight in path.glob("*.safetensors"))
    metadata = json.loads(index.read_text(encoding="utf-8"))
    weights = metadata.get("weight_map") if isinstance(metadata, dict) else None
    if not isinstance(weights, dict) or not weights:
        return False
    names = {weight.name for weight in path.glob("*.safetensors") if weight.is_file()}
    return all(isinstance(filename, str) and filename in names for filename in weights.values())


@dataclass(frozen=True)
class Readiness:
    runtime: str
    supported: bool
    missing: tuple[str, ...] = ()
    model: Path | None = None
    aligner: Path | None = None

    @property
    def ready(self) -> bool:
        return self.supported and not self.missing and bool(self.model and self.aligner)


def readiness(config: dict[str, str], *, inspect_files: bool = True) -> Readiness:
    """Probe the saved runtime without network access or loading either inference engine."""
    runtime = runtime_name(config)
    arch = platform.machine().lower()
    supported = (
        (sys.platform == "darwin" and arch == "arm64" and runtime in MODELS)
        or (runtime == "torch" and sys.platform == "win32" and arch in {"amd64", "x86_64"})
        or (runtime == "torch" and sys.platform == "linux" and arch in {"amd64", "x86_64", "aarch64", "arm64"})
    )
    if not supported:
        return Readiness(runtime, False)
    packages = ("mlx_audio", "mlx") if runtime == "mlx" else ("qwen_asr", "torch", "nagisa")
    missing = []
    for name in (*packages, "transformers", "huggingface_hub"):
        try:
            if find_spec(name):
                continue
        except (ImportError, ValueError):
            pass
        missing.append(name)
    if missing and not inspect_files:
        return Readiness(runtime, True, tuple(missing))
    default_aligner = MODELS[runtime][1]
    model = _model_path(model_name(config))
    aligner = _model_path(config.get("QWEN_LOCAL_ALIGNER", "").strip() or default_aligner)
    return Readiness(runtime, True, tuple(missing), model, aligner)


def _configuration(config: dict[str, str]) -> tuple[str, Path, Path] | None:
    state = readiness(config, inspect_files=False)
    if state.ready and state.model and state.aligner:
        return state.runtime, state.model, state.aligner
    return None


def available(config: dict[str, str] | None = None) -> bool:
    """Check dependencies and existing files without loading models or accessing the network."""
    return _configuration(settings() if config is None else config) is not None


def _ascii_windows_path(path: Path) -> Path | None:
    if str(path).isascii():
        return path
    import ctypes
    from ctypes import wintypes

    short_name = ctypes.WinDLL("kernel32").GetShortPathNameW
    short_name.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
    short_name.restype = wintypes.DWORD
    size = short_name(str(path), None, 0)
    if not size:
        return None
    buffer = ctypes.create_unicode_buffer(size)
    if 0 < short_name(str(path), buffer, size) < size and buffer.value.isascii():
        return Path(buffer.value)
    return None


def _prepare_windows_nagisa() -> None:
    # Qwen's aligner eagerly imports nagisa. DyNet opens its Japanese model with a narrow path.
    if sys.platform != "win32" or "nagisa" in sys.modules:
        return
    installed = find_spec("nagisa")
    if installed is None or installed.origin is None or installed.origin.isascii():
        return
    package = Path(installed.origin).parent
    compatible = _ascii_windows_path(package)
    temporary = None
    try:
        if compatible is None:
            # 8.3 names may be disabled on the installation volume.
            temporary = tempfile.TemporaryDirectory(prefix="frameseek-nagisa-")
            directory = _ascii_windows_path(Path(temporary.name))
            if directory is None:
                raise LocalASRError("Windows 本机千问需要英文临时目录，请将 TEMP 指向英文路径后重启")
            compatible = directory / "nagisa"
            shutil.copytree(package, compatible)
        search_path = str(compatible.parent)
        sys.path.insert(0, search_path)
        try:
            import_module("nagisa")
        finally:
            sys.path.remove(search_path)
    except BaseException:
        if temporary is not None:
            temporary.cleanup()
        raise
    if temporary is not None:
        atexit.register(temporary.cleanup)


@lru_cache(maxsize=1)
def _recognizer(runtime: str, model: Path, aligner: Path, threads: int):
    if runtime == "mlx":
        from mlx_audio.stt import load

        speech, alignment = load(model, strict=True), load(aligner, strict=True)

        def recognize(samples, language, context):
            result = speech.generate(samples, language=language, max_tokens=1024, system_prompt=context)
            text = result.text.strip()
            if not text:
                return "", ()
            raw_language = result.language
            if isinstance(raw_language, list):
                raw_language = next((item for item in raw_language if isinstance(item, str) and item), None)
            language = language or raw_language
            if not language:
                raise LocalASRError("本地千问无法确认对齐语言，请指定 ASR_LANGUAGE 后重试")
            return text, alignment.generate(audio=samples, text=text, language=language)

        return recognize

    import torch

    _prepare_windows_nagisa()
    from qwen_asr import Qwen3ASRModel

    torch.set_num_threads(threads)
    cpu = {"device_map": "cpu", "dtype": torch.float32, "local_files_only": True}
    speech = Qwen3ASRModel.from_pretrained(str(model), forced_aligner=str(aligner),
                                          forced_aligner_kwargs=cpu, max_inference_batch_size=1,
                                          max_new_tokens=1024, **cpu)

    def recognize(samples, language, context):
        result, = speech.transcribe(audio=(samples, RATE), language=language, context=context,
                                   return_time_stamps=True)
        return result.text.strip(), result.time_stamps

    return recognize


def _blocks(path: Path):
    """Yield one bounded block at a time, cutting near a quiet point when there is one."""
    import numpy as np

    try:
        with wave.open(str(path)) as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, RATE):
                raise LocalASRError("本地千问需要 16 kHz 单声道 PCM WAV")
            total = audio.getnframes()
            while audio.tell() < total:
                first = audio.tell()
                count = min(CHUNK_SECONDS * RATE, total - first)
                raw = audio.readframes(count)
                if len(raw) != 2 * count:
                    raise LocalASRError("音轨数据不完整，请重新读取音轨")
                samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                if audio.tell() < total:
                    width = max(1, int(QUIET_STEP * RATE))
                    n = min(int(QUIET_WINDOW * RATE), count // 2) // width
                    if n:
                        tail = samples[-n * width:].reshape(n, width)
                        energy = (tail * tail).mean(axis=1)
                        quiet = np.flatnonzero(energy < 0.01 ** 2)
                        if len(quiet):
                            # Prefer the last quiet interval so adjacent calls still cover all samples.
                            cut = count - (n - int(quiet[-1])) * width + width // 2
                            samples = samples[:cut]
                            audio.setpos(first + cut)
                yield first / RATE, samples
    except (OSError, wave.Error, EOFError) as exc:
        raise LocalASRError("无法读取本地千问的 PCM 音轨") from exc


def _surface(words: list[str], text: str) -> list[str]:
    """Recover punctuation and spacing from the recognized text without adding unaligned words."""
    pos = 0
    parts: list[str] = []
    for word in words:
        match = re.search(re.escape(word), text[pos:], re.IGNORECASE)
        if match is None:
            gap = " " if parts and SPACED_WORDS.search(parts[-1]) and re.match(r"\w", word, re.ASCII) else ""
            parts.append(gap + word)
            continue
        gap = text[pos:pos + match.start()]
        if gap and all(not c.isalnum() for c in gap):
            suffix = gap.rstrip()
            if parts and suffix and not suffix.isspace():
                parts[-1] += suffix
                gap = gap[len(suffix):]
        else:
            gap = " " if parts and SPACED_WORDS.search(parts[-1]) and re.match(r"\w", word, re.ASCII) else ""
        parts.append(gap + text[pos + match.start():pos + match.end()])
        pos += match.end()
    tail = text[pos:].strip()
    if parts and tail and all(not c.isalnum() for c in tail):
        parts[-1] += tail
    return parts


def _segments(text: str, aligned, offset: float, duration: float) -> list[dict]:
    words: list[tuple[float, float, str]] = []
    for item in aligned or ():
        word = item.text.strip() if isinstance(item.text, str) else ""
        start, end = item.start_time, item.end_time
        if not word or not all(isinstance(v, (int, float)) and not isinstance(v, bool)
                               and math.isfinite(v) for v in (start, end)):
            continue
        if not (0 <= start <= end <= duration + TIMESTAMP_TOLERANCE and start < duration):
            continue
        if words and words[-1][0] > start:
            continue
        words.append((min(start, duration), min(end, duration), word))
    out: list[dict] = []
    group: list[str] = []
    begin = stop = 0.0
    for (start, end, _), piece in zip(words, _surface([word for _, _, word in words], text)):
        if group and stop > begin and (start - stop >= PAUSE_SECONDS or end - begin > SENTENCE_SECONDS):
            out.append({"start": offset + begin, "end": offset + stop, "text": "".join(group).strip()})
            group = []
        if not group:
            begin, stop = start, end
        group.append(piece)
        stop = max(stop, end)
        if stop > begin and PUNCTUATION.search(piece):
            out.append({"start": offset + begin, "end": offset + stop, "text": "".join(group).strip()})
            group = []
    if group and stop > begin:
        out.append({"start": offset + begin, "end": offset + stop, "text": "".join(group).strip()})
    if not out:
        raise LocalASRError("本地千问识别到文字，但未生成可用的对齐时间戳")
    return out


def _run(path: Path, config: dict[str, str], stopped: Event, *, context_terms: list[str] | None = None) -> list[dict]:
    found = _configuration(config)
    if not found:
        raise LocalASRError("本地千问需要已安装的识别引擎及 ASR、ForcedAligner 两份本地模型")
    raw_language = config.get("ASR_LANGUAGE", "zh").strip()
    language = None if raw_language.lower() in ("", "auto") else LANGUAGE_CODES.get(raw_language.lower(), raw_language)
    base_context = config.get("QWEN_LOCAL_CONTEXT", "").strip()
    terms_text = "、".join(t for t in (context_terms or []) if t)
    context = " ".join(part for part in (base_context, terms_text) if part)
    threads = settings_int("ASR_CPU_THREADS", 4, minimum=1, config=config)
    recognize = None
    rows, parts = [], 0
    try:
        with timing.stage("recognize"):
            for offset, samples in _blocks(path):
                if stopped.is_set():
                    break
                if not samples.any():  # digital silence has nothing to align
                    continue
                if recognize is None:
                    recognize = _recognizer(*found, threads)
                    if stopped.is_set():
                        break
                parts += 1
                text, aligned = recognize(samples, language, context)
                if text:
                    rows.extend(_segments(text, aligned, offset, len(samples) / RATE))
    finally:
        timing.note(parts=parts, local_runtime=found[0])
    return rows


async def transcribe(
    path: Path,
    *,
    config: dict[str, str] | None = None,
    segments: list[tuple[float, float]] | None = None,
    context_terms: list[str] | None = None,
) -> list[dict]:
    config = settings() if config is None else config
    async with _lock:
        stopped = Event()
        worker = asyncio.create_task(asyncio.to_thread(_run, path, config, stopped, context_terms=context_terms))
        try:
            return await asyncio.shield(worker)
        except asyncio.CancelledError:
            # A native call cannot be interrupted safely. Finish just that block before releasing the
            # shared model and audio so the caller can remove the PCM file on Windows as well.
            stopped.set()
            await asyncio.gather(worker, return_exceptions=True)
            raise
