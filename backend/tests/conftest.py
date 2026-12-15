import pytest

from modules.config import settings

_LEAKABLE_ENV_KEYS = (
    "DEEPSEEK_API_KEY",
    "DEEPSEEK_SEARCH_API_KEY",
    "LLM_API_KEY",
    "OPENAI_API_KEY",
    "VISION_API_KEY",
    "TAVILY_API_KEY",
    "OPENALEX_API_KEY",
    "DASHSCOPE_API_KEY",
    "Paraformer",
    "PARAFORMER_API_KEY",
    "QWEN_ASR_API_KEY",
    "GROQ_ASR_API_KEY",
    "BOCHA_API",
    "YUANBAO_COOKIE",
    "BILIBILI_COOKIE",
    "DOUYIN_COOKIE",
    "XHS_COOKIE",
    "YOUTUBE_COOKIE",
)


@pytest.fixture(autouse=True)
def isolate_local_settings(tmp_path, monkeypatch):
    """Keep tests independent of developer backend/.env files and shell API keys."""
    monkeypatch.setattr(settings, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(settings, "LOCAL_FILE", tmp_path / ".env.local")
    monkeypatch.setattr(settings, "ACCOUNTS_FILE", tmp_path / ".env.accounts")
    for key in _LEAKABLE_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


@pytest.fixture
def classic_video_mode(monkeypatch):
    """Keep tests of the selectable progressive path independent of the product default."""
    monkeypatch.setenv("AGENT_MODE", "classic")
