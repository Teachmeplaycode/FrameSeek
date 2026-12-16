#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
for tool in ffmpeg ffprobe python3 node npm; do
  command -v "$tool" >/dev/null || { echo "缺少 $tool，请安装后再运行部署准备脚本。" >&2; exit 1; }
done
INDEX="${GONGJING_PYPI_INDEX:-https://repo.huaweicloud.com/repository/pypi/simple/}"
cd "$PROJECT_ROOT/backend"
# Both paths install the cloud and study extras from backend/uv.lock.
# [tool.uv] exclude-dependencies in pyproject.toml keeps rapidocr's
# opencv-python (needs libGL, and collides with the project's opencv-python-headless: both ship cv2) out.
if command -v uv >/dev/null; then
  # start.sh runs backend/.venv/bin/uvicorn, even if the platform has its own uv environment.
  UV_PROJECT_ENVIRONMENT="$PROJECT_ROOT/backend/.venv" UV_DEFAULT_INDEX="${UV_DEFAULT_INDEX:-$INDEX}" \
    uv sync --frozen --python python3 --extra cloud --extra study --no-dev --system-certs
else
  # No uv (the Huawei sandbox): the same lock, exported to deploy/huawei/requirements-cloud.txt
  # (`uv export --frozen --extra cloud --extra study --no-dev --no-hashes --no-emit-project`).
  # It lists every package with its version, so --no-deps installs exactly that and nothing else —
  # rapidocr can't pull the libGL opencv-python. Verified without libGL on openEuler aarch64 (2026-10-20).
  python3 -m venv .venv
  .venv/bin/pip install --index-url "$INDEX" --progress-bar off --upgrade pip
  .venv/bin/pip install --index-url "$INDEX" --progress-bar off --no-deps -r "$PROJECT_ROOT/deploy/huawei/requirements-cloud.txt"
fi
.venv/bin/python -c "import uvicorn, cv2, rapidocr_onnxruntime, faster_whisper, fitz, pymupdf; from PIL import Image"
cd "$PROJECT_ROOT/front"
# Both Vite builds need devDependencies, even when the platform sets NODE_ENV=production.
export npm_config_include=dev
npm ci --no-audit --no-fund
# Served from the site root by cloud_app.py, API on the same origin: both bases empty on purpose. Every
# real session has a job, so its requests go to this backend; only the built-in offline sample (no job)
# answers from front/src/api/mock.js.
VITE_BASE=/ VITE_API_BASE= npm run build
for entry in dist/index.html dist/study/index.html; do
  [[ -s "$entry" ]] || { echo "前端构建缺少 $entry" >&2; exit 1; }
done
