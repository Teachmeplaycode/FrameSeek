#!/usr/bin/env bash
set -euo pipefail

image=${1:?usage: ci-smoke.sh IMAGE COMMIT}
revision=${2:?usage: ci-smoke.sh IMAGE COMMIT}
deploy_dir=$(cd "$(dirname "$0")" && pwd)
container=$(docker run -d --network none --env-file "$deploy_dir/app.env" \
    -e PUBLIC_DEMO=0 -e ASR_BACKEND=faster-whisper "$image")
cleanup() {
    local status=$?
    if (( status != 0 )); then
        docker inspect --format '{{json .State.Health}}' "$container" >&2 || true
        docker logs "$container" >&2 || true
    fi
    docker rm -f -v "$container" >/dev/null || true
}
trap cleanup EXIT

health=starting
for ((attempt = 0; attempt < 60; attempt++)); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$container")
    if [[ "$health" == healthy || "$health" == unhealthy ]]; then
        break
    fi
    if [[ "$(docker inspect --format '{{.State.Status}}' "$container")" != running ]]; then
        break
    fi
    sleep 2
done
if [[ "$health" != healthy ]]; then
    echo "Production image did not become healthy: $health" >&2
    exit 1
fi

docker exec -i "$container" .venv/bin/python - "$revision" <<'PY'
import re
import sys

import cv2
import faster_whisper
import PIL.Image
import pymupdf
import httpx

print("Native cloud dependencies imported")
with httpx.Client(base_url="http://127.0.0.1:8000") as client:
    health = client.get("/api/health?deep=1").raise_for_status().json()
    assert health["ok"] and health["version"] == sys.argv[1], health
    html = client.get("/").raise_for_status().text
    assets = re.findall(r'(?:src|href)="(/ZhenXun/assets/[^"]+)"', html)
    assert assets, "frontend has no assets under /ZhenXun"
    for asset in assets:
        # Caddy's handle_path strips the public mount point before proxying.
        response = client.get(asset.removeprefix("/ZhenXun")).raise_for_status()
        assert "text/html" not in response.headers["content-type"], asset
    study = client.get("/study/").raise_for_status().text
    assert "assets/" in study, "missing learning page"
    print("Deep readiness, commit, study dependencies and frontend assets passed")
PY

docker exec "$container" ffmpeg -nostdin -v error -y -f lavfi \
    -i 'color=c=black:s=640x360:r=12:d=5' \
    -c:v libx264 -pix_fmt yuv420p /tmp/ci-video.mp4

docker exec -i "$container" .venv/bin/python - /tmp/ci-video.mp4 \
    --base http://127.0.0.1:8000 < "$deploy_dir/../huawei/smoke.py"
