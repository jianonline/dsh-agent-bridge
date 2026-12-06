#!/usr/bin/env bash
# DSH Agent Bridge - one-click installer for macOS and Linux.
#
#   ./install/install-unix.sh                 # install in place (this checkout)
#   ./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge
#   ./install/install-unix.sh --no-autostart  # do not register a login item
#   ./install/install-unix.sh --no-start      # do not start the relay now
#
# It creates the local auth token, restarts/starts the relay on 127.0.0.1:9231
# and, unless disabled, registers a login item (launchd on macOS, systemd --user
# on Linux, XDG autostart as a fallback). The Chrome extension is loaded by hand
# from chrome://extensions - see the path printed at the end.
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_ROOT="$SRC_ROOT"
AUTOSTART=1
START=1

while [ $# -gt 0 ]; do
  case "$1" in
    --dest)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: --dest requires a directory path" >&2; exit 2; }
      DEST_ROOT="$2"
      shift 2
      ;;
    --no-autostart) AUTOSTART=0; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

PORT=9231
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-agent-bridge"
say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

PY=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
      PY="$(command -v "$cand")"
      break
    fi
  fi
done
[ -n "$PY" ] || die "Python 3.8+ not found (install python3 and retry)"
say "python: $PY"

mkdir -p "$DEST_ROOT"
DEST_ROOT="$(cd "$DEST_ROOT" && pwd)"

if [ "$DEST_ROOT" != "$SRC_ROOT" ]; then
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude '.git' --exclude 'node_modules' --exclude 'bridge-token.txt' --exclude '*.bak-*' \
      "$SRC_ROOT"/ "$DEST_ROOT"/
  else
    (cd "$SRC_ROOT" && tar --exclude='./.git' --exclude='*/node_modules' --exclude='bridge-token.txt' --exclude='*.bak-*' -cf - .) \
      | (cd "$DEST_ROOT" && tar -xf -)
  fi
  say "installed into: $DEST_ROOT"
fi

chmod +x "$DEST_ROOT/start-bridge.sh" "$DEST_ROOT/install/install-unix.sh" 2>/dev/null || true

RELAY_DIR="$DEST_ROOT/chrome-cdp/agent-bridge"
EXT_DIR="$RELAY_DIR/extension"
[ -f "$RELAY_DIR/server.py" ] || die "server.py missing under $RELAY_DIR"
[ -f "$EXT_DIR/manifest.json" ] || die "extension manifest missing under $EXT_DIR"

if [ ! -f "$RELAY_DIR/deployment.txt" ]; then
  if [ "$DEST_ROOT" = "$SRC_ROOT" ]; then
    printf 'source\n' > "$RELAY_DIR/deployment.txt"
  else
    printf 'installed\n' > "$RELAY_DIR/deployment.txt"
  fi
fi

# One shared token for relay and extension; regenerate only when absent or short.
TOKEN_FILE="$RELAY_DIR/bridge-token.txt"
if [ -f "$TOKEN_FILE" ] && "$PY" -c 'import sys; t=open(sys.argv[1], encoding="utf-8").read().strip(); raise SystemExit(0 if len(t) >= 40 else 1)' "$TOKEN_FILE" 2>/dev/null; then
  say "token: reusing $TOKEN_FILE"
else
  "$PY" - "$TOKEN_FILE" <<'PYEOF'
import base64, os, sys
raw = base64.b64encode(os.urandom(48)).decode("ascii").replace("+", "").replace("/", "").replace("=", "")
token = raw[:43]
with open(sys.argv[1], "w", encoding="ascii", newline="\n") as fh:
    fh.write(token + "\n")
PYEOF
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  say "token: generated $TOKEN_FILE"
fi
cp -f "$TOKEN_FILE" "$EXT_DIR/bridge-token.txt"
chmod 600 "$EXT_DIR/bridge-token.txt" 2>/dev/null || true
USER_TOKEN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dsh-agent-bridge"
mkdir -p "$USER_TOKEN_DIR" 2>/dev/null || true
cp -f "$TOKEN_FILE" "$USER_TOKEN_DIR/bridge-token.txt" 2>/dev/null || true
chmod 600 "$USER_TOKEN_DIR/bridge-token.txt" 2>/dev/null || true

stop_existing_relay() {
  # Stop tracked PID first if it points to server.py
  if [ -f "$LOG_DIR/relay.pid" ]; then
    old_pid="$(tr -d '[:space:]' < "$LOG_DIR/relay.pid" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      if ps -p "$old_pid" -o args= 2>/dev/null | grep -q 'server\.py'; then
        kill "$old_pid" 2>/dev/null || true
      fi
    fi
    rm -f "$LOG_DIR/relay.pid"
  fi

  # Also stop any stray server.py listening on PORT so upgrades load new code
  pids=""
  if command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
  elif command -v ss >/dev/null 2>&1; then
    pids="$(ss -tlnp "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9]\+\).*/\1/p' | sort -u || true)"
  fi
  for pid in $pids; do
    if ps -p "$pid" -o args= 2>/dev/null | grep -q 'server\.py'; then
      kill "$pid" 2>/dev/null || true
    fi
  done

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if ! curl -fsS -m 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
}

if [ "$AUTOSTART" -eq 1 ]; then
  case "$(uname -s)" in
    Darwin)
      PLIST="$HOME/Library/LaunchAgents/com.dsh.agent-bridge.plist"
      mkdir -p "$(dirname "$PLIST")"
      cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.dsh.agent-bridge</string>
  <key>ProgramArguments</key><array><string>$PY</string><string>$RELAY_DIR/server.py</string></array>
  <key>WorkingDirectory</key><string>$RELAY_DIR</string>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/dsh-agent-bridge.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/dsh-agent-bridge.log</string>
</dict></plist>
PLISTEOF
      launchctl bootout "gui/$(id -u)/com.dsh.agent-bridge" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
      if [ "$START" -eq 1 ]; then
        stop_existing_relay
        if ! launchctl bootstrap "gui/$(id -u)" "$PLIST" >/dev/null 2>&1; then
          launchctl load "$PLIST" >/dev/null 2>&1 || say "warning: launchctl load failed; falling back to direct start"
        fi
      else
        say "note: autostart plist written; run 'launchctl bootstrap gui/$(id -u) $PLIST' or re-login to start"
      fi
      say "autostart: $PLIST"
      ;;
    *)
      if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
        UNIT_DIR="$HOME/.config/systemd/user"
        mkdir -p "$UNIT_DIR"
        cat > "$UNIT_DIR/dsh-agent-bridge.service" <<UNITEOF
[Unit]
Description=DSH Agent Bridge relay (127.0.0.1:9231)

[Service]
Type=simple
WorkingDirectory=$RELAY_DIR
ExecStart=$PY $RELAY_DIR/server.py
Restart=on-failure

[Install]
WantedBy=default.target
UNITEOF
        systemctl --user daemon-reload
        systemctl --user enable dsh-agent-bridge.service >/dev/null 2>&1 || true
        if [ "$START" -eq 1 ]; then
          stop_existing_relay
          systemctl --user restart dsh-agent-bridge.service >/dev/null 2>&1 || true
        fi
        say "autostart: $UNIT_DIR/dsh-agent-bridge.service"
        say "note: run 'loginctl enable-linger $USER' once if the relay should start before login."
      else
        AUTODIR="$HOME/.config/autostart"
        mkdir -p "$AUTODIR"
        cat > "$AUTODIR/dsh-agent-bridge.desktop" <<DESKEOF
[Desktop Entry]
Type=Application
Name=DSH Agent Bridge relay
Exec=$DEST_ROOT/start-bridge.sh
X-GNOME-Autostart-enabled=true
NoDisplay=true
DESKEOF
        say "autostart: $AUTODIR/dsh-agent-bridge.desktop"
      fi
      ;;
  esac
fi

if [ "$START" -eq 1 ]; then
  healthy=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS -m 1 "http://127.0.0.1:$PORT/health" 2>/dev/null | grep -q '"ok": *true'; then
      healthy=1
      break
    fi
    sleep 0.3
  done
  if [ "$healthy" -eq 0 ]; then
    stop_existing_relay
  fi
  "$DEST_ROOT/start-bridge.sh" || die "relay failed to start (see the message above)"
else
  say "relay: not started (--no-start)"
fi

say ""
say "Done. Load the unpacked Chrome extension from:"
say "  $EXT_DIR"
say "Then open chrome://extensions, enable Developer mode, 'Load unpacked', pick that folder,"
say "and make sure the DSH bundle 'dsh-agent-bridge' is installed in your DSH profile."
