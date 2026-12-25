#!/usr/bin/env bash
# Local regression selection. The browser suite owns port 5199 and mocks the API.
set -euo pipefail
cd "$(dirname "$0")/../../.."
suite=docs/testing/agent-tools
printf 'Source revision: '
git rev-parse HEAD
git status --short
node --version
python3 --version
backend/.venv/bin/python --version
python3 -B "$suite/gate.py" catalog
python3 -B "$suite/test_gate.py" -v
node --test "$suite/routes.test.mjs"
(
  cd front
  node --test test/taskIntent.test.mjs test/expression.test.mjs \
    test/activeSteps.test.mjs test/agentChatFallback.test.mjs test/requestScope.test.mjs
  npm run test:e2e -- e2e/task-intent.spec.js e2e/expression.spec.js \
    e2e/agent-recovery.spec.js e2e/composer-commands.spec.js e2e/agent-route-matrix.spec.js \
    e2e/session-multi-video.spec.js e2e/skills.spec.js e2e/object-finder.spec.js \
    --workers=3 --retries=0
)
(
  cd backend
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/agent-baseline.XXXXXXXX")"
  trap 'rm -rf -- "$tmp"' EXIT
  GONGJING_DATA_DIR="$tmp" .venv/bin/python -m pytest -q -p no:cacheprovider -ra \
    tests/agent/test_command_requests.py tests/agent/test_agent_recovery.py tests/agent/test_request_scope.py \
    tests/agent/test_resume.py tests/agent/test_skills.py tests/agent/test_intent.py \
    tests/agent/test_attachments.py tests/agent/test_tools.py tests/frames/test_locate.py \
    tests/frames/test_locate_multiscale.py tests/frames/test_find_object.py tests/frames/test_replay.py
)
