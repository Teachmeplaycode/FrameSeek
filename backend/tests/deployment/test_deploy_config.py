"""The linyi.work deployment files agree with each other and with the lock (deploy/linyi/)."""
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
LINYI = ROOT / "deploy" / "linyi"
DOCKERFILE = (LINYI / "Dockerfile").read_text()
COMPOSE = (LINYI / "compose.yaml").read_text()


def app_env() -> dict[str, str]:
    lines = (LINYI / "app.env").read_text().splitlines()
    return dict(ln.split("=", 1) for ln in lines if ln.strip() and not ln.lstrip().startswith("#"))


def dockerfile_env() -> set[str]:
    names = set()
    for block in re.findall(r"^ENV (.+?)(?<!\\)$", DOCKERFILE, flags=re.M | re.S):
        names.update(re.findall(r"([A-Z_]+)=", block))
    return names


def test_the_browser_baked_in_early_is_the_version_the_lock_pins():
    lock = tomllib.loads((ROOT / "backend" / "uv.lock").read_text())
    locked = next(p["version"] for p in lock["package"] if p["name"] == "playwright")
    assert f"ARG PLAYWRIGHT_VERSION={locked}" in DOCKERFILE, "update PLAYWRIGHT_VERSION in deploy/linyi/Dockerfile"


def test_each_setting_has_one_home():
    """Deployment settings live in app.env; the image only sets paths. A name in both is a conflict waiting."""
    image, settings = dockerfile_env(), set(app_env())
    assert not image & settings, f"set in both the Dockerfile and app.env: {image & settings}"
    compose_env = set(re.findall(r"^      ([A-Z_]+):", COMPOSE, flags=re.M))
    assert not compose_env & settings, f"set in both compose.yaml and app.env: {compose_env & settings}"
    assert {"PUBLIC_DEMO", "ASR_BACKEND", "OCR_BACKEND"} <= settings and "PUBLIC_DEMO" not in image


def test_public_demo_does_not_reapply_legacy_account_or_site_limits():
    # Explicit container settings win even when an older server .env has per-plan limits.
    assert app_env()["PUBLIC_DEMO"] == "1"
    assert '      PLAN_LIMITS: "unlimited"' in COMPOSE.splitlines()
    assert '      DAILY_BUDGET_YUAN: "0"' in COMPOSE.splitlines()


def test_only_the_gateway_may_forward_and_shutdown_waits_for_answers():
    assert '"*"' not in DOCKERFILE and "forwarded-allow-ips" not in DOCKERFILE
    allowed = app_env()["FORWARDED_ALLOW_IPS"].split(",")
    assert "*" not in allowed and "127.0.0.1" in allowed
    graceful = int(re.search(r'"--timeout-graceful-shutdown", "(\d+)"', DOCKERFILE)[1])
    stop = int(re.search(r"stop_grace_period: (\d+)s", COMPOSE)[1])
    assert graceful >= 30 and stop > graceful
    assert 'max-size: "20m"' in COMPOSE


def test_the_build_context_keeps_secrets_and_local_installs_out():
    ignored = (ROOT / ".dockerignore").read_text().split()
    for path in ("**/.env", "**/.env.*", "backend/data", "backend/.venv", "front/node_modules", ".git"):
        assert path in ignored, path


HUAWEI = ROOT / "deploy" / "huawei"


def read_env(path: Path) -> dict[str, str]:
    return dict(ln.split("=", 1) for ln in path.read_text().splitlines()
                if ln.strip() and not ln.lstrip().startswith("#"))


def test_each_deployment_keeps_its_settings_in_app_env():
    """The huawei start script used to carry its own defaults; now app.env is the only source."""
    start = (HUAWEI / "start.sh").read_text()
    for name in ("ASR_BACKEND", "ASR_CPU_THREADS", "OCR_BACKEND", "OMP_NUM_THREADS",
                 "OPENBLAS_NUM_THREADS", "DECISION", "BROWSER"):
        assert f"{name}:-" not in start, f"start.sh still defaults {name}; move it to app.env"
    assert "app.env" in start and (HUAWEI / "app.env").exists()


def test_the_cpu_budget_is_written_down_where_the_cores_are():
    budget = {"OCR_THREADS", "OCR_SLOTS", "OCR_READ_SLOTS", "ASR_CPU_THREADS",
              "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "KEEP_UPLOADS"}
    for path in (LINYI / "app.env", HUAWEI / "app.env"):
        settings = read_env(path)
        assert not budget - set(settings), f"{path}: {budget - set(settings)}"
        for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
            assert settings[name], f"{path}: {name} must be explicit"


def test_the_server_address_comes_from_a_repository_variable():
    for path in (ROOT / ".github" / "workflows" / "ci.yml", LINYI / "setup-auto-deploy.sh",
                 LINYI / "README.md"):
        text = path.read_text()
        assert "DEPLOY_HOST" in text, path
        assert not re.search(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", text), f"hardcoded address in {path}"


def test_env_example_lists_every_setting_the_panel_shows():
    from modules.config.settings import SECRET_FIELDS, SETTINGS_FIELDS, read_env_file

    shown = {key for key, field in SETTINGS_FIELDS.items() if not field.get("internal")}
    template = ROOT / "backend" / ".env.example"
    text = template.read_text()
    names = re.findall(r"^(?:# )?([A-Z][A-Z0-9_]*)=", text, flags=re.M)
    listed = read_env_file(template)
    assert len(names) == len(set(names)), "duplicate setting in backend/.env.example"
    assert not shown - set(names), f"missing from backend/.env.example: {shown - set(names)}"
    # OCR selects a platform default only when the key is absent. An empty assignment is an override.
    assert shown - listed.keys() == {"OCR_BACKEND"}
    assert "# OCR_BACKEND=rapidocr" in text.splitlines()
    dynamic = {"ACTIVE_EARLY_STOP_MIN_DURATION", "LLM_FIRST_TOKEN_TIMEOUT", "LLM_MAX_IMAGES",
               "STAGE2_GLOBAL_FRAMES", "SWARM_SHARDS", "SWARM_CONCURRENCY"}
    for name in (SECRET_FIELDS & shown) | dynamic:
        assert not listed[name].strip(), f"{name} must stay blank in backend/.env.example"
    for name in shown - dynamic - {"OCR_BACKEND"}:
        field = SETTINGS_FIELDS[name]
        if "default" in field:
            assert listed[name] == field["default"], f"{name} differs from the panel default"


def test_copying_env_example_preserves_runtime_defaults(monkeypatch):
    from types import SimpleNamespace

    from modules.llm import LLMConfig
    from modules.screentext import ocr
    from modules.config.settings import read_env_file, video_agent_mode

    template = read_env_file(ROOT / "backend" / ".env.example")
    assert video_agent_mode(template) == video_agent_mode({})
    for provider in ("openai", "ollama"):
        config = {"LLM_PROVIDER": provider, "LLM_API_KEY": "synthetic"}
        assert LLMConfig.from_env({**template, **config}).first_token_timeout == LLMConfig.from_env(config).first_token_timeout

    for platform in ("darwin", "linux"):
        monkeypatch.setattr(ocr, "sys", SimpleNamespace(platform=platform))
        monkeypatch.setattr(ocr, "settings", lambda: {})
        default_engine = ocr.backend_name()
        monkeypatch.setattr(ocr, "settings", lambda: template)
        assert ocr.backend_name() == default_engine
