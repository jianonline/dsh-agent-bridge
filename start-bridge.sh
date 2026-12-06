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

# Detect if port 9231 is occupied by an unrelated or unresponsive process
port_busy=0
if command -v lsof >/dev/null 2>&1; then
  lsof -iTCP:9231 -sTCP:LISTEN >/dev/null 2>&1 && port_busy=1
elif command -v ss >/dev/null 2>&1; then
  ss -tln "sport = :9231" 2>/dev/null | grep -q ':9231' && port_busy=1
fi
if [ "$port_busy" -eq 1 ]; then
  echo "error: port 9231 is occupied by an unresponsive or unrelated process; stop it first" >&2
  exit 2
fi

PY=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
      PY="$(command -v "$cand")"
      break
    fi
  fi
done
[ -n "$PY" ] || { echo "error: Python 3.8+ not found" >&2; exit 1; }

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
