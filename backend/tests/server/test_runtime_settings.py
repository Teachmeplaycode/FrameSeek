"""Runtime consumers use the same layered settings as the rest of the backend."""
import ast
import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import blender
from modules.config import settings
from modules.accounts import spend
from modules.blender import recipe_revise
from modules.agent import run
from modules.factcheck import extract
from modules.transcript import asr, paraformer


@pytest.fixture
def layers(tmp_path, monkeypatch):
    files = tuple(tmp_path / name for name in (".env", ".env.accounts", ".env.local"))
    for name, path in zip(("ENV_FILE", "ACCOUNTS_FILE", "LOCAL_FILE"), files):
        monkeypatch.setattr(settings, name, path)
    for name in ("DASHSCOPE_API_KEY", "Paraformer", "PARAFORMER_API_KEY", "LLM_TOOLS"):
        monkeypatch.delenv(name, raising=False)
    return files[0], files[2]


@pytest.mark.parametrize(("name", "read", "values", "expected"), [
    ("BLENDER_BRIDGE_PORT", blender.port, ("9878", "9879", "9880"), (9878, 9879, 9880)),
    ("LLM_MAX_IMAGES", run.max_images, ("4", "8", "12"), (4, 8, 12)),
    ("LLM_MAX_OUTPUT", run.max_output, ("2048", "4096", "6144"), (2048, 4096, 6144)),
    ("LLM_MAX_OUTPUT", extract.output_limit, ("2048", "4096", "6144"), (2048, 4096, 6144)),
    ("LLM_TOOLS", run.tool_rounds, ("off", "on", "off"), (0, 4, 0)),
    ("LLM_MAX_TOOL_ROUNDS", run.tool_rounds, ("1", "2", "3"), (1, 2, 3)),
    ("LLM_MAX_TRANSCRIPT_CHARS", run.max_transcript_chars, ("2000", "3000", "4000"), (2000, 3000, 4000)),
    ("LLM_MAX_SCREEN_CHARS", run.max_screen_chars, ("2000", "3000", "4000"), (2000, 3000, 4000)),
    ("DAILY_BUDGET_YUAN", spend.budget, ("1.1", "2.2", "3.3"), (1.1, 2.2, 3.3)),
    ("ASR_BACKEND", asr.backend_name, ("mlx", "faster-whisper", "paraformer"), ("mlx", "faster-whisper", "paraformer")),
    ("ASR_MODEL", asr.model_name, ("small", "medium", "large"), ("small", "medium", "large")),
    ("DASHSCOPE_API_KEY", paraformer.key, ("fake-a", "fake-b", "fake-c"), ("fake-a", "fake-b", "fake-c")),
    ("Paraformer", paraformer.key, ("fake-a", "fake-b", "fake-c"), ("fake-a", "fake-b", "fake-c")),
    ("PARAFORMER_API_KEY", paraformer.key, ("fake-a", "fake-b", "fake-c"), ("fake-a", "fake-b", "fake-c")),
])
def test_runtime_precedence(layers, monkeypatch, name, read, values, expected):
    env, local = layers
    monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("LLM_MAX_TOOL_ROUNDS", raising=False)
    env.write_text(f"{name}={values[0]}\n")
    assert read() == expected[0]
    local.write_text(f"{name}={values[1]}\n")
    assert read() == expected[1]
    monkeypatch.setenv(name, values[2])
    assert read() == expected[2]


def test_blender_port_defaults_match_the_addon(layers, monkeypatch):
    monkeypatch.delenv("BLENDER_BRIDGE_PORT", raising=False)
    assert settings.SETTINGS_FIELDS["BLENDER_BRIDGE_PORT"]["default"] == "9877"
    assert blender.port() == 9877
    for value in ("", "invalid", "-1", "65536"):
        settings.write_local({"BLENDER_BRIDGE_PORT": value})
        assert blender.port() == 9877


@pytest.mark.parametrize(("recipe_mode", "main_mode", "expected"), [
    ("auto", "auto", "disabled"),
    ("on", "auto", "enabled"),
    ("1", "auto", "enabled"),
    ("off", "auto", "disabled"),
    ("off", "on", "disabled"),
    ("on", "off", "enabled"),
    ("auto", "on", "enabled"),
    ("on", "unsupported", None),
])
def test_recipe_thinking_applies_to_the_revision_request(layers, monkeypatch, recipe_mode, main_mode, expected):
    for key in ("RECIPE_THINKING", "RECIPE_MODEL", "LLM_THINKING"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("LLM_PRESET", "deepseek")
    monkeypatch.setenv("LLM_API_KEY", "fixture")
    settings.write_local({"RECIPE_THINKING": recipe_mode, "LLM_THINKING": main_mode, "RECIPE_MODEL": "revision"})
    client = recipe_revise.model_client()
    try:
        body = client.body([], max_tokens=64)
        assert body["model"] == "revision"
        assert body.get("thinking") == ({"type": expected} if expected else None)
    finally:
        asyncio.run(client.aclose())


@pytest.mark.parametrize(("name", "read", "default", "minimum"), [
    ("LLM_MAX_IMAGES", run.max_images, 64, 1),
    ("LLM_MAX_OUTPUT", run.max_output, 8192, 512),
    ("LLM_MAX_OUTPUT", extract.output_limit, 8192, 1024),
    ("LLM_MAX_TOOL_ROUNDS", run.tool_rounds, 4, 0),
    ("LLM_MAX_TRANSCRIPT_CHARS", run.max_transcript_chars, 60000, 1000),
    ("LLM_MAX_SCREEN_CHARS", run.max_screen_chars, 20000, 1000),
])
def test_integer_runtime_values_fall_back_or_clamp(layers, monkeypatch, name, read, default, minimum):
    monkeypatch.setenv(name, "invalid")
    assert read() == default
    monkeypatch.setenv(name, "-1")
    assert read() == minimum


def test_extraction_uses_the_layered_window_limits(layers, monkeypatch):
    env, local = layers
    for name in ("LLM_MAX_TRANSCRIPT_CHARS", "LLM_MAX_SCREEN_CHARS"):
        monkeypatch.delenv(name, raising=False)
    limits = []

    def windows(segments, budget):
        limits.append(budget)
        return iter(())

    async def ask(messages, max_tokens):
        pytest.fail("empty input should not call a model")

    monkeypatch.setattr(extract, "_windows", windows)
    env.write_text("LLM_MAX_TRANSCRIPT_CHARS=2000\nLLM_MAX_SCREEN_CHARS=3000\n")
    asyncio.run(extract.extract_claims(ask, [], []))
    local.write_text("LLM_MAX_TRANSCRIPT_CHARS=4000\nLLM_MAX_SCREEN_CHARS=5000\n")
    asyncio.run(extract.extract_claims(ask, [], []))
    monkeypatch.setenv("LLM_MAX_TRANSCRIPT_CHARS", "6000")
    monkeypatch.setenv("LLM_MAX_SCREEN_CHARS", "7000")
    asyncio.run(extract.extract_claims(ask, [], []))
    assert limits == [2000, 3000, 4000, 5000, 6000, 7000]


def test_costs_use_layered_prices_and_reject_nonfinite_values(layers, monkeypatch):
    env, local = layers
    for name in ("LLM_PRICE", "ASR_PRICE_PER_HOUR"):
        monkeypatch.delenv(name, raising=False)
    recorded = []
    monkeypatch.setattr(spend, "record", lambda kind, yuan, units: recorded.append(yuan))

    def cost():
        spend.llm(1_000_000, 0, 1_000_000)
        spend.asr(3600)
        return recorded[-2:]

    env.write_text("LLM_PRICE=1,0,2\nASR_PRICE_PER_HOUR=0.1\n")
    assert cost() == [3, 0.1]
    local.write_text("LLM_PRICE=2,0,4\nASR_PRICE_PER_HOUR=0.2\n")
    assert cost() == [6, 0.2]
    monkeypatch.setenv("LLM_PRICE", "3,0,6")
    monkeypatch.setenv("ASR_PRICE_PER_HOUR", "0.3")
    assert cost() == [9, 0.3]
    monkeypatch.setenv("LLM_PRICE", "nan,0,inf")
    monkeypatch.setenv("ASR_PRICE_PER_HOUR", "-1")
    monkeypatch.setenv("DAILY_BUDGET_YUAN", "inf")
    assert cost() == [10, 0.288]
    assert spend.budget() == 10


def test_whisper_reloads_language_and_thread_budget(layers, tmp_path, monkeypatch):
    env, local = layers
    monkeypatch.setenv("ASR_BACKEND", "faster-whisper")
    for name in ("ASR_LANGUAGE", "ASR_CPU_THREADS"):
        monkeypatch.delenv(name, raising=False)
    languages, created = [], []

    def transcribe(path, *, language, **options):
        languages.append(language)
        return [], None

    def model(name, *, cpu_threads, **options):
        created.append(cpu_threads)
        return SimpleNamespace(transcribe=transcribe)

    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=model))
    asr._cpu_model.cache_clear()
    try:
        env.write_text("ASR_LANGUAGE=auto\nASR_CPU_THREADS=2\n")
        asr._run(tmp_path / "audio.wav")
        local.write_text("ASR_LANGUAGE=en\nASR_CPU_THREADS=3\n")
        asr._run(tmp_path / "audio.wav")
        asr._run(tmp_path / "audio.wav")
        monkeypatch.setenv("ASR_LANGUAGE", "zh")
        monkeypatch.setenv("ASR_CPU_THREADS", "invalid")
        asr._run(tmp_path / "audio.wav")
    finally:
        asr._cpu_model.cache_clear()
    assert languages == [None, "en", "en", "zh"]
    assert created == [2, 3, 4]


def test_paraformer_keeps_service_settings_together_for_each_job(layers, tmp_path, monkeypatch):
    env, local = layers
    for name in ("DASHSCOPE_BASE", "PARAFORMER_MODEL"):
        monkeypatch.delenv(name, raising=False)
    wav = tmp_path / "audio.wav"
    env.write_text("DASHSCOPE_BASE=https://env.example\nPARAFORMER_MODEL=env\nDASHSCOPE_API_KEY=fake-env\n")
    monkeypatch.setattr(paraformer, "pieces", lambda path, folder: [(0, path)])
    monkeypatch.setattr(paraformer, "squeeze", lambda path, out: out)
    requests = []

    async def upload(client, path, model):
        requests.append((client.base_url.host, model, client.headers["Authorization"]))
        local.write_text("DASHSCOPE_BASE=https://local.example\nPARAFORMER_MODEL=local\nDASHSCOPE_API_KEY=fake-local\n")
        return "oss://audio"

    async def recognize(client, url, model):
        requests.append((client.base_url.host, model, client.headers["Authorization"]))
        return {"transcripts": []}

    monkeypatch.setattr(paraformer, "_upload", upload)
    monkeypatch.setattr(paraformer, "_transcribe", recognize)
    asyncio.run(paraformer.transcribe(wav))
    asyncio.run(paraformer.transcribe(wav))
    monkeypatch.setenv("DASHSCOPE_BASE", "https://process.example")
    monkeypatch.setenv("PARAFORMER_MODEL", "process")
    asyncio.run(paraformer.transcribe(wav))
    assert requests == (
        [("env.example", "env", "Bearer fake-env")] * 2
        + [("local.example", "local", "Bearer fake-local")] * 2
        + [("process.example", "process", "Bearer fake-local")] * 2
    )


# The deployment owns these settings, including those read lazily by a cached engine.
PROCESS_ONLY = {
    "ALCEDO_VERSION": "Optional override for the pinned alcedo release downloaded by modules.runtime.alcedo_installer.",
    "APP_VERSION": "Version stamped by the image build.",
    "ARCHIVE_DIR": "Operator-selected archive mount and readiness path.",
    "BIND_PLATFORMS": "Member binding policy.",
    "FRAMESEEK_CATALOG": "Operator-selected snapshot catalogue backend (postgres/rds vs sqlite).",
    "FRAMESEEK_PG_DSN": "Server-only PostgreSQL DSN for the snapshot catalogue, never a browser setting.",
    "FRAMESEEK_PG_SERVICE": "Server-only libpq service name for the snapshot catalogue.",
    "FRAMESEEK_STORAGE_PROVIDER": "Operator-selected cloud storage provider override.",
    "GONGJING_CONFIG_DIR": "Config directory resolved at startup (e.g. packaged desktop app userData).",
    "GONGJING_DATA_DIR": "Storage path resolved at startup.",
    "GUESTS_PER_ADDRESS": "Operator-controlled number of guest accounts per network address and day.",
    "KEEP_UPLOADS": "Upload retention policy resolved at startup.",
    "LOCALAPPDATA": "Operating-system location for local application caches (Playwright / Ollama).",
    "OCR_READ_SLOTS": "Semaphore allocated when the module loads.",
    "OCR_SLOTS": "Semaphore allocated when the application loads.",
    "OCR_THREADS": "Thread budget for the cached RapidOCR session.",
    "OWNER_ACCOUNTS": "Operator-controlled ownership privileges.",
    "PLAN_LIMITS": "Operator-controlled membership limits.",
    "PLAYWRIGHT_BROWSERS_PATH": "Operator- or OS-configured Playwright browser cache directory.",
    "PUBLIC_DEMO": "Enables the site's public access model.",
    "PUBLIC_PATH": "Subpath configured by the reverse proxy.",
    "PUBLIC_PLATFORMS": "Platform allowlist on the public site.",
    "PUBLIC_URL": "Canonical public URL and OAuth redirect origin.",
    "SAMPLE_SESSIONS": "Operator-selected public sample sessions.",
    "STORAGE_PROVIDER": "Operator-selected cloud storage provider.",
    "VISITOR_SECRET": "Signing secret for public visitor sessions.",
}
# The CLI must find Electron's userData directory and port before it has a settings file.
# Permit these host hints only in the desktop discovery module.
DESKTOP_PROCESS_ONLY = {
    "APPDATA": "Windows roaming application data root.",
    "XDG_CONFIG_HOME": "Linux user configuration root.",
    "FRAMESEEK_PORT": "Desktop process port, overridden by an explicit CLI --port.",
}
# Bundled Recall keeps private settings in its own SQLite database, independent
# of FrameSeek's layers. These are narrowly scoped process defaults for Recall.
RECALL_PROCESS_ONLY = {
    "FRAMESEEK_DESKTOP": "Electron launcher selects a per-user OCR storage tree before the app is mounted.",
    "SYSTEMROOT": "Windows needs SystemRoot to load native DLLs in isolated public document workers.",
    "LOCALAPPDATA": "Operating-system location for the optional Ollama installation.",
    "OLLAMA_MODELS": "Operating-system location of the Ollama model directory.",
    "REVIEW_RUNTIME_ROOT": "Operator-selected Recall runtime storage root.",
    "REVIEW_OCR_PDF_SCALE": "PDF render scale selected when the Recall API loads.",
    "REVIEW_OCR_WORKERS": "Thread limit set when the Recall API loads.",
    "REVIEW_OCR_ENGINE": "Recall OCR engine selected when the service loads.",
    "REVIEW_OCR_DET_MODEL": "Recall OCR detection model loaded by the cached engine.",
    "REVIEW_OCR_REC_MODEL": "Recall OCR recognition model loaded by the cached engine.",
    "REVIEW_DEEPSEEK_API_KEY": "Explicit Recall provider credential fallback.",
    "REVIEW_DEEPSEEK_BASE_URL": "Explicit Recall provider endpoint fallback.",
    "REVIEW_DEEPSEEK_MODEL": "Explicit Recall cloud model fallback.",
    "REVIEW_OLLAMA_HOST_URL": "Explicit Recall local model endpoint fallback.",
    "REVIEW_OLLAMA_MODEL": "Explicit Recall local generator model fallback.",
    "REVIEW_ASSIST_MODEL": "Explicit Recall local study assistant model fallback.",
}
# Never let a layered user setting select a Python package installation directory.
# The active Electron process supplies these three values only to the runtime modules.
MODULE_PROCESS_READS = {
    ("modules/runtime/optional_python.py", "'FRAMESEEK_DESKTOP'"): "Flag set by the desktop launcher before imports.",
    ("modules/runtime/optional_python.py", "'FRAMESEEK_OPTIONAL_RUNTIME'"): "Desktop userData root for isolated Python.",
    ("modules/runtime/environment.py", "'FRAMESEEK_PYTHON_SOURCE'"): "Provenance of the active Python process.",
    ("modules/accounts/__init__.py", "key"): "Identifies the source of a platform login.",
    ("modules/accounts/members.py", "f'{prefix}_CLIENT_ID'"): "OAuth client identifier supplied by the operator.",
    ("modules/accounts/members.py", "f'{prefix}_CLIENT_SECRET'"): "OAuth client credential supplied by the operator.",
    ("modules/study/recall/import_queue.py", "name"): "Study limits named by their callers: STUDY_IMPORT_CONCURRENCY, STUDY_UPLOAD_CONCURRENCY and STUDY_MAX_ACTIVE.",
}


def test_direct_environment_reads_are_explicitly_allowed():
    root = Path(__file__).resolve().parents[2]
    unexpected = []
    for path in [root / "app.py", *(root / "modules").rglob("*.py")]:
        relative = path.relative_to(root).as_posix()
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call) and ast.unparse(node.func) in {"os.environ.get", "os.getenv"}:
                key = node.args[0] if node.args else next((item.value for item in node.keywords if item.arg == "key"), None)
            elif isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load) and ast.unparse(node.value) == "os.environ":
                key = node.slice
            else:
                continue
            if isinstance(key, ast.Constant) and key.value in PROCESS_ONLY:
                continue
            if (relative == "modules/agent_runtime/desktop.py" and isinstance(key, ast.Constant)
                    and key.value in DESKTOP_PROCESS_ONLY):
                continue
            if (relative.startswith("modules/study/recall/") and isinstance(key, ast.Constant)
                    and key.value in RECALL_PROCESS_ONLY):
                continue
            if key is not None and (relative, ast.unparse(key)) in MODULE_PROCESS_READS:
                continue
            unexpected.append(f"{relative}:{node.lineno}: {ast.unparse(node)}")
    assert not unexpected, "Use layered settings or document a process-only exception:\n" + "\n".join(unexpected)


@pytest.mark.parametrize(("platform", "variable"), [("win32", "APPDATA"), ("linux", "XDG_CONFIG_HOME")])
def test_desktop_discovery_uses_the_platform_config_root(tmp_path, monkeypatch, platform, variable):
    from modules.agent_runtime import desktop

    monkeypatch.setattr(desktop, "sys", SimpleNamespace(platform=platform))
    root = tmp_path / "profile"
    monkeypatch.setenv(variable, str(root))
    profile = root / "帧寻 FrameSeek"
    assert desktop.desktop_dir() == profile
    assert not root.exists()

    profile.mkdir(parents=True)
    (profile / "desktop-config.json").write_text('{"preferredPort":41912}', encoding="utf-8")
    monkeypatch.delenv("FRAMESEEK_PORT", raising=False)
    assert desktop.port_for(None, None) == (41912, "desktop")
    monkeypatch.setenv("FRAMESEEK_PORT", "43811")
    assert desktop.port_for(None, None) == (43811, "environment")
    assert desktop.port_for("42513", None) == (42513, "argument")
