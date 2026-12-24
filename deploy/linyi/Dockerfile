# syntax=docker/dockerfile:1
# 帧寻 as one container: the built page and the API on port 8000, data in /data.
# Built from the repository root: docker compose -f deploy/linyi/compose.yaml build
# Layers go from what changes least to most, so a front-end edit rebuilds only the page and the final
# copies: alcedo, the browser and the Python packages stay cached. Deployment settings (public demo,
# ASR/OCR, threads) live in compose.yaml and app.env, not here.

# alcedo (github.com/hiyufan/alcedo, MIT): the parser for 抖音, 小红书, 快手, YouTube and 30 more platforms.
FROM node:22-slim AS alcedo
ARG ALCEDO_VERSION=0.2.0
# Set by BuildKit: amd64 on the server, arm64 on an M-series Mac; empty with the old builder, which gets x64.
ARG TARGETARCH
RUN arch=$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64) \
    && mkdir -p /opt/alcedo && cd /tmp && npm pack --silent "alcedo-cli-linux-${arch}@${ALCEDO_VERSION}" \
    && tar -xzf "alcedo-cli-linux-${arch}-${ALCEDO_VERSION}.tgz" -C /opt/alcedo --strip-components=1 && chmod +x /opt/alcedo/bin/alcedo

FROM node:22-slim AS web
WORKDIR /src/front
COPY front/package.json front/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY front/scripts/prepare-study.mjs ./scripts/
COPY front/study/package.json front/study/package-lock.json ./study/
RUN --mount=type=cache,target=/root/.npm node scripts/prepare-study.mjs --install-only
COPY front/ ./
ARG BASE_PATH=/ZhenXun
RUN --mount=type=cache,target=/root/.npm VITE_BASE="${BASE_PATH}/" VITE_API_BASE="${BASE_PATH}" npm run build
RUN node scripts/precompress.mjs

FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.12.9 /uv /usr/local/bin/uv
# Headless Chromium for the 小红书 / 元宝 QR logins and 小红书 comments (not for agent browsing: BROWSER=off).
# Installed before the Python packages, so a change to uv.lock doesn't download it again; the version must
# be the one uv.lock pins (backend/tests/deployment/test_deploy_config.py checks).
ARG PLAYWRIGHT_VERSION=1.64.0
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright UV_LINK_MODE=copy
RUN --mount=type=cache,target=/root/.cache/uv \
    uv tool run --from "playwright==${PLAYWRIGHT_VERSION}" playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
ARG UV_EXTRAS="--extra cloud --extra study"
RUN --mount=type=cache,target=/root/.cache/uv uv sync --locked ${UV_EXTRAS} --no-dev
COPY backend/ ./
COPY --from=web /src/front/dist /app/front/dist
COPY --from=alcedo /opt/alcedo /opt/alcedo
ARG BASE_PATH=/ZhenXun
ENV ALCEDO_BIN=/opt/alcedo/bin/alcedo GONGJING_DATA_DIR=/data HF_HOME=/data/models PUBLIC_PATH=${BASE_PATH} PYTHONUNBUFFERED=1
# The commit this image is built from (receive.sh reads it from the archive's REVISION), in /api/health.
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}
EXPOSE 8000
# Deep: the data volume, the database, the COS archive and ffmpeg must work, not just the process answer
# (modules/runtime/readiness.py). Unhealthy makes receive.sh put the previous image back.
HEALTHCHECK --interval=30s --timeout=15s --start-period=30s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health?deep=1', timeout=14)"
# 30 s for answers and imports in flight to finish when the container is replaced (compose waits 45 s).
# Which proxies may set X-Forwarded-*: FORWARDED_ALLOW_IPS in compose.yaml (the gateway's network).
CMD [".venv/bin/uvicorn", "cloud_app:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--timeout-graceful-shutdown", "30"]
