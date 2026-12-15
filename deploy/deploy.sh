#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

usage() {
  cat <<'EOF'
FrameSeek（帧寻）部署与上线前检查工具

用法:
  ./deploy/deploy.sh check         上线前一键校验：后端部署/环境单测 + 前端单测 + 生产构建 + Git 状态
  ./deploy/deploy.sh docker-smoke  在本地构建生产 Docker 镜像并执行无网冒烟测试（ci-smoke.sh）
  ./deploy/deploy.sh local-docker  一键构建并启动本地/私有单容器部署（deploy/docker-compose.local.yaml）
  ./deploy/deploy.sh help          显示本帮助
EOF
}

cmd_check() {
  echo "==> [1/4] 运行后端配置、环境与启动器测试"
  local py="$ROOT/backend/.venv/bin/python"
  if [ ! -x "$py" ]; then
    echo "未找到 backend/.venv，请先运行 ./dev.sh --check 或 cd backend && uv sync --extra study" >&2
    exit 1
  fi
  "$py" -m pytest -q \
    backend/tests/deployment/test_deploy_config.py \
    backend/tests/deployment/test_launcher.py \
    backend/tests/server/test_settings_api.py \
    backend/tests/server/test_environment_api.py

  echo "==> [2/4] 执行前端生产构建"
  npm --prefix front run build

  echo "==> [3/4] 运行前端单元测试（主站 + 学习工作台）"
  npm --prefix front run test:notes
  npm --prefix front run test:study

  echo "==> [4/4] 检查部署脚本语法与分支状态"
  bash -n dev.sh deploy/deploy.sh
  git status -s -b
  echo "✓ 上线前本地校验全部通过。合入 main 后 GitHub Actions CI 将自动部署到线上环境。"
}

cmd_docker_smoke() {
  local sha
  sha="$(git rev-parse HEAD 2>/dev/null || echo 'local-dev')"
  echo "==> 构建生产镜像 zhenxun:ci (commit: $sha)"
  docker build -f deploy/linyi/Dockerfile \
    --build-arg BASE_PATH=/ZhenXun \
    --build-arg APP_VERSION="$sha" \
    -t zhenxun:ci .
  echo "==> 运行 ci-smoke.sh"
  bash deploy/linyi/ci-smoke.sh zhenxun:ci "$sha"
  echo "✓ 生产 Docker 镜像冒烟测试通过"
}

cmd_local_docker() {
  local port="${ZHENXUN_PORT:-8000}"
  echo "==> 启动本地/私有容器部署 (port: $port)"
  docker compose -f deploy/docker-compose.local.yaml up -d --build
  echo "==> 等待健康检查就绪..."
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/api/health" >/dev/null 2>&1; then
      echo "✓ 服务已就绪: http://127.0.0.1:${port}"
      return 0
    fi
    sleep 2
  done
  echo "健康检查超时，请运行 docker logs zhenxun-local 查看日志" >&2
  return 1
}

case "${1:-help}" in
  check) cmd_check ;;
  docker-smoke) cmd_docker_smoke ;;
  local-docker) cmd_local_docker ;;
  help|-h|--help) usage ;;
  *) echo "未知子命令: $1" >&2; usage; exit 2 ;;
esac
