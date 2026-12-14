#!/usr/bin/env bash
# Start the backend (FastAPI) and frontend (Next.js) together.
#
# Ports are picked automatically: it tries 9000 for the backend and 3000 for the
# frontend, and moves to the next free port if one is taken. The frontend is
# pointed at whatever backend port was chosen, and the backend allows requests
# from whatever frontend port was chosen, so nothing in .env / .env.local needs
# editing.
#
# To start from different ports:  BACKEND_PORT=8000 FRONTEND_PORT=4000 ./run.sh
# Press Ctrl+C to stop both.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

port_in_use() {
  local port=$1
  if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :$port" 2>/dev/null | grep -q .; then
    return 0
  fi
  # Fallback (and catches listeners ss can't see): try to connect
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

# First free port at or after $1, skipping any listed in $2...
find_free_port() {
  local port=$1; shift
  local tries=0
  while port_in_use "$port" || [[ " $* " == *" $port "* ]]; do
    port=$((port + 1)); tries=$((tries + 1))
    if (( tries > 100 )); then
      echo "Could not find a free port near $1" >&2
      exit 1
    fi
  done
  echo "$port"
}

WANT_BACKEND=${BACKEND_PORT:-9000}
WANT_FRONTEND=${FRONTEND_PORT:-3000}
BACKEND_PORT=$(find_free_port "$WANT_BACKEND")
FRONTEND_PORT=$(find_free_port "$WANT_FRONTEND" "$BACKEND_PORT")

[[ $BACKEND_PORT != "$WANT_BACKEND" ]] && echo "Port $WANT_BACKEND is busy, backend will use $BACKEND_PORT"
[[ $FRONTEND_PORT != "$WANT_FRONTEND" ]] && echo "Port $WANT_FRONTEND is busy, frontend will use $FRONTEND_PORT"

# Environment variables take precedence over backend/.env and frontend/.env.local.
export NEXT_PUBLIC_API_URL="http://localhost:$BACKEND_PORT/api"
export CORS_ORIGINS="${CORS_ORIGINS:+$CORS_ORIGINS,}http://localhost:$FRONTEND_PORT,http://127.0.0.1:$FRONTEND_PORT"

cleanup() {
  trap - INT TERM EXIT
  echo
  echo "Stopping servers..."
  # Kill each server's whole process group (uvicorn's reloader, next's workers)
  for pid in ${BACKEND_PID:-} ${FRONTEND_PID:-}; do
    kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

# Each server gets its own process group so cleanup can stop all its children
set -m

(
  cd "$ROOT/backend"
  if [ -f venv/bin/activate ]; then
    source venv/bin/activate
  else
    echo "[backend] venv not found in backend/venv. See SETUP.md step 4." >&2
    exit 1
  fi
  exec uvicorn app.main:app --host 0.0.0.0 --port "$BACKEND_PORT" --reload 2>&1 | sed -u 's/^/[backend]  /'
) &
BACKEND_PID=$!

(
  cd "$ROOT/frontend"
  [ -d node_modules ] || npm install
  exec npm run dev -- --port "$FRONTEND_PORT" 2>&1 | sed -u 's/^/[frontend] /'
) &
FRONTEND_PID=$!

echo "Backend:  http://localhost:$BACKEND_PORT/docs"
echo "Frontend: http://localhost:$FRONTEND_PORT"
echo "Press Ctrl+C to stop both."

# Exit (and stop the other) as soon as either server dies
wait -n
