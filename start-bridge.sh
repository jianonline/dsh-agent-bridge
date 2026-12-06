#!/usr/bin/env bash
# Start the DSH Agent Bridge relay for this checkout (idempotent).
# Binds 127.0.0.1:9231 only. Safe to call from a login item.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
RELAY_DIR="$(pwd)/chrome-cdp/agent-bridge"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-agent-bridge"
mkdir -p "$LOG_DIR"

health() { curl -fsS -m 2 "http://127.0.0.1:9231/health" 2>/dev/null || true; }
if health | grep -q '"ok": *true'; then
  echo "agent bridge already running on http://127.0.0.1:9231"
  exit 0
fi

for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1; then PY="$(command -v "$cand")"; break; fi
done
[ -n "${PY:-}" ] || { echo "error: Python 3 not found" >&2; exit 1; }

nohup "$PY" "$RELAY_DIR/server.py" >>"$LOG_DIR/relay.log" 2>&1 &
echo $! > "$LOG_DIR/relay.pid"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 0.3
  if health | grep -q '"ok": *true'; then
    echo "agent bridge listening on http://127.0.0.1:9231 (pid $(cat "$LOG_DIR/relay.pid"))"
    exit 0
  fi
done
echo "error: relay did not become healthy; see $LOG_DIR/relay.log" >&2
exit 3