#!/usr/bin/env bash
# Capture README screenshots with a temporary database.
# Run from the repo root: GREP='test title' ./screenshots/run.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# Keep routine screenshot updates targeted. The full suite is still available
# when deliberately rebuilding the screenshot set.
if [[ -z ${GREP:-} && -z ${PLAYWRIGHT_SPECS:-} && ${SCREENSHOT_ALL:-0} != 1 ]]; then
  echo "Select a capture with GREP='<matching Playwright test title>' ./screenshots/run.sh." >&2
  echo "Use SCREENSHOT_ALL=1 only for an intentional full capture." >&2
  exit 2
fi

SCREENSHOT_BACKEND_PORT=${SCREENSHOT_BACKEND_PORT:-8000}
export VITE_BACKEND_ORIGIN="http://localhost:$SCREENSHOT_BACKEND_PORT"
BACKEND_PID=0
FRONTEND_PID=0

# Kill a server and anything it spawned. `kill $PID` alone is not enough: a
# launcher (npx, python -m) leaves the real server as a child, and an orphaned
# child inherits this script's stdout. When run non-interactively —
# `./screenshots/run.sh | tail`, or from CI — the reader then waits forever on
# a pipe that the orphan is still holding open, long after every screenshot has
# been written. Signal the whole process group so nothing survives to hold it.
kill_tree() {
  local pid=$1
  [[ $pid -gt 0 ]] || return 0
  kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
}

cleanup() {
  kill_tree "$BACKEND_PID"
  kill_tree "$FRONTEND_PID"
  rm -f "${TMPDB:-}" /tmp/screenshot_token.txt
}
trap cleanup EXIT

VENV=/tmp/screenshots-venv
echo "==> Installing backend dependencies into $VENV..."
python3 -m venv "$VENV" --system-site-packages
"$VENV/bin/pip" install -q -r backend/requirements.txt
PY="$VENV/bin/python3"

TMPDB=$(mktemp /tmp/screenshots-XXXXX.db)
export APP_ENV="${APP_ENV:-development}"
export E2E_LOCAL_STAGING=1

echo "==> Seeding temporary database..."
DATABASE_URL="sqlite:///$TMPDB" JWT_SECRET="screenshots-secret" E2E_TEST=1 \
  "$PY" screenshots/seed.py > /tmp/screenshot_token.txt
TOKEN=$(cat /tmp/screenshot_token.txt)

echo "==> Starting backend on :$SCREENSHOT_BACKEND_PORT..."
DATABASE_URL="sqlite:///$TMPDB" \
  OIDC_PROVIDERS='[{"name":"google","label":"Google","client_id":"demo.apps.googleusercontent.com","client_secret":"demo-secret","discovery_url":"https://accounts.google.com/.well-known/openid-configuration"}]' \
  ADMIN_EMAIL="demo@example.com;admin@e2e.test" \
  E2E_TEST=1 JWT_SECRET="screenshots-secret" KEY_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  setsid "$PY" -m uvicorn tests.e2e_app:app --host 127.0.0.1 --port "$SCREENSHOT_BACKEND_PORT" --app-dir backend \
  > /tmp/screenshots-backend.log 2>&1 &
BACKEND_PID=$!

echo "==> Starting frontend on :5173..."
cd frontend
# The local binary rather than `npx vite`: npx adds a wrapper process, and $! is
# then the wrapper, not the server that actually has to be killed.
setsid ./node_modules/.bin/vite --port 5173 --host 127.0.0.1 --strictPort \
  > /tmp/screenshots-frontend.log 2>&1 &
FRONTEND_PID=$!
cd ..

# Wait for backend and frontend to be ready.
echo "==> Waiting for services..."
wait_for() {
  local url=$1 name=$2 log=$3
  for _ in $(seq 1 60); do
    curl -sf "$url" > /dev/null 2>&1 && return 0
    sleep 1
  done
  echo "$name did not come up within 60s — last 40 lines of $log:" >&2
  tail -40 "$log" >&2 || true
  return 1
}
wait_for "http://127.0.0.1:$SCREENSHOT_BACKEND_PORT/api/health" backend  /tmp/screenshots-backend.log
wait_for http://127.0.0.1:5173            frontend /tmp/screenshots-frontend.log
echo "    Both services ready."

echo "==> Capturing screenshots..."
cd frontend
PROJECT=main
PROJECT_ARGS=()
  case "${PLAYWRIGHT_SPECS:-}" in
    *epic-mode*) PROJECT=epic-mode ;;
    *admin-maintenance*) PROJECT=global-admin ;;
    *content-program*) PROJECT=global-content; PROJECT_ARGS=(--no-deps) ;;
  esac
  # Exported, not prefixed to an assignment: a VAR=value prefix on a
  # plain assignment line never reaches the npx child process, and the
  # screenshots spec silently skips every capture without these.
  export SCREENSHOT_EMAIL="demo@example.com" SCREENSHOT_BASE_URL="http://localhost:5173"
  npx playwright test --project=$PROJECT "${PROJECT_ARGS[@]}" ${PLAYWRIGHT_SPECS:-e2e/screenshots.spec.ts} ${GREP:+-g "$GREP"} 2>&1
cd ..

echo "==> Done. Screenshots:"
ls -la screenshots/*.png 2>/dev/null
