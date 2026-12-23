"""Tests for desktop/cloud single-port static serving and configurable config directory."""
import importlib
from pathlib import Path

from fastapi.testclient import TestClient


def test_cloud_app_serves_custom_front_dist_and_subapp_index(tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "study" / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html><body>root-spa</body></html>", encoding="utf-8")
    (dist / "study" / "index.html").write_text("<html><body>study-app</body></html>", encoding="utf-8")
    (dist / "assets" / "app.js").write_text("console.log('ok')", encoding="utf-8")
    (dist / "study" / "assets" / "docxText.js").write_text("export const ok = true", encoding="utf-8")

    monkeypatch.setenv("FRAMESEEK_FRONT_DIST", str(dist))
    import app as app_mod

    orig_routes = list(app_mod.app.router.routes)
    try:
        import cloud_app

        reloaded = importlib.reload(cloud_app)
        client = TestClient(reloaded.app)

        assert client.get("/").text == "<html><body>root-spa</body></html>"
        assert client.get("/study/").text == "<html><body>study-app</body></html>"
        assert client.get("/assets/app.js").text == "console.log('ok')"
        assert client.get("/study/assets/docxText.js").text == "export const ok = true"
        assert client.get("/assets/stale-chunk.js").status_code == 404
        assert client.get("/study/assets/stale-chunk.js").status_code == 404
        assert client.get("/study/missing-chunk.js").status_code == 404
        assert client.get("/api/nonexistent-desktop-check").status_code == 404
    finally:
        app_mod.app.router.routes[:] = orig_routes


def test_settings_config_dir_env_override(tmp_path, monkeypatch):
    cfg_dir = tmp_path / "desktop-config"
    cfg_dir.mkdir()
    (cfg_dir / ".env.local").write_text("LLM_MODEL=desktop-test-model\n", encoding="utf-8")

    import modules.config.settings as settings_mod

    monkeypatch.setenv("GONGJING_CONFIG_DIR", str(cfg_dir))
    reloaded = importlib.reload(settings_mod)
    try:
        assert reloaded.ENV_FILE == cfg_dir / ".env"
        assert reloaded.LOCAL_FILE == cfg_dir / ".env.local"
        assert reloaded.ACCOUNTS_FILE == cfg_dir / ".env.accounts"
        assert reloaded.read_local()["LLM_MODEL"] == "desktop-test-model"
    finally:
        monkeypatch.delenv("GONGJING_CONFIG_DIR", raising=False)
        importlib.reload(settings_mod)
