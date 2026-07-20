#!/usr/bin/env bash
set -euo pipefail

HOST="127.0.0.1"
PORT="8000"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PIDS="$(lsof -tiTCP:${PORT} -sTCP:LISTEN || true)"

if [[ -n "${PIDS}" ]]; then
  echo "Port ${PORT} is already in use. Stopping existing listener(s): ${PIDS}"
  kill ${PIDS}

  for _ in {1..20}; do
    if ! lsof -tiTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done

  REMAINING_PIDS="$(lsof -tiTCP:${PORT} -sTCP:LISTEN || true)"
  if [[ -n "${REMAINING_PIDS}" ]]; then
    echo "Existing listener did not stop gracefully. Force stopping: ${REMAINING_PIDS}"
    kill -9 ${REMAINING_PIDS}
  fi
fi

echo "Starting backend at http://${HOST}:${PORT}"
cd "${ROOT_DIR}"
exec python3 backend/server.py
