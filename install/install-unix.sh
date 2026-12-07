#!/usr/bin/env bash
# DSH Agent Bridge - one-click installer, upgrader, status & uninstaller for macOS and Linux.
#
#   ./install/install-unix.sh                        # install/upgrade in place (this checkout)
#   ./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge
#   ./install/install-unix.sh --dsh-profile default  # also register bundle in a DSH profile
#   ./install/install-unix.sh --open-ext             # macOS: reveal extension folder in Finder
#   ./install/install-unix.sh --status               # show relay, extension & autostart status
#   ./install/install-unix.sh --mcp-config           # print mcpServers JSON for Claude Code/Cursor/Codex/Gemini CLI
#   ./install/install-unix.sh --uninstall            # stop relay and remove login autostart
#   ./install/install-unix.sh --no-autostart         # do not register a login item
#   ./install/install-unix.sh --no-start             # do not start the relay now
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_ROOT="$SRC_ROOT"
AUTOSTART=1
START=1
MODE="install"
DSH_PROFILE=""
MCP_PRESET="full"
OPEN_EXT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dest)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: --dest requires a directory path" >&2; exit 2; }
      DEST_ROOT="$2"
      shift 2
      ;;
    --dsh-profile)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: --dsh-profile requires a profile name" >&2; exit 2; }
      DSH_PROFILE="$2"
      shift 2
      ;;
    --preset)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: --preset requires 'full' or 'core'" >&2; exit 2; }
      MCP_PRESET="$2"
      shift 2
      ;;
    --open-ext) OPEN_EXT=1; shift ;;
    --status) MODE="status"; shift ;;
    --mcp-config) MODE="mcp-config"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --no-autostart) AUTOSTART=0; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

PORT="${DSH_AGENT_BRIDGE_PORT:-9231}"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/dsh-agent-bridge"
USER_TOKEN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/dsh-agent-bridge"
PLIST="$HOME/Library/LaunchAgents/com.dsh.agent-bridge.plist"
SYSTEMD_UNIT="$HOME/.config/systemd/user/dsh-agent-bridge.service"
XDG_DESKTOP="$HOME/.config/autostart/dsh-agent-bridge.desktop"
OS_NAME="$(uname -s)"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

find_python() {
  local cand resolved
  local candidates=(
    "${DSH_AGENT_BRIDGE_PYTHON:-}"
    "/opt/homebrew/bin/python3"
    "/usr/local/bin/python3"
    "/Library/Frameworks/Python.framework/Versions/Current/bin/python3"
    "$HOME/.pyenv/shims/python3"
    "$HOME/.asdf/shims/python3"
    "python3"
    "python"
  )
  for cand in "${candidates[@]}"; do
    [ -n "$cand" ] || continue
    if [[ "$cand" == /* ]]; then
      [ -x "$cand" ] || continue
      resolved="$cand"
    else
      resolved="$(command -v "$cand" 2>/dev/null || true)"
      [ -n "$resolved" ] || continue
    fi
    if "$resolved" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)' 2>/dev/null; then
      printf '%s\n' "$resolved"
      return 0
    fi
  done
  return 1
}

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

if [ "$MODE" = "status" ]; then
  say "=== DSH Agent Bridge Status ==="
  health_json="$(curl -fsS -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)"
  if [ -n "$health_json" ]; then
    PY_STATUS="$(find_python || true)"
    if [ -n "$PY_STATUS" ]; then
      "$PY_STATUS" - "$health_json" <<'PYEOF'
import json, sys
try:
    d = json.loads(sys.argv[1])
except Exception:
    print("relay: reachable (non-JSON response)")
    raise SystemExit(0)
print(f"relay:      running (version={d.get('version')}, deployment={d.get('deployment')})")
print(f"serverDir:  {d.get('serverDir')}")
print(f"extension:  {'connected' if d.get('extensionConnected') else 'NOT connected'}")
stats = d.get("stats") or {}
print(f"stats:      polls={stats.get('polls', 0)}, cmds={stats.get('cmds', 0)}, expired={stats.get('expired', 0)}")
PYEOF
    else
      say "relay:      running ($health_json)"
    fi
  else
    say "relay:      NOT running on 127.0.0.1:$PORT"
  fi
  if [ "$OS_NAME" = "Darwin" ]; then
    if [ -f "$PLIST" ]; then
      if launchctl print "gui/$(id -u)/com.dsh.agent-bridge" >/dev/null 2>&1; then
        say "autostart:  loaded ($PLIST)"
      else
        say "autostart:  installed but not loaded ($PLIST)"
      fi
    else
      say "autostart:  not configured"
    fi
  else
    if [ -f "$SYSTEMD_UNIT" ]; then
      say "autostart:  $SYSTEMD_UNIT"
    elif [ -f "$XDG_DESKTOP" ]; then
      say "autostart:  $XDG_DESKTOP"
    else
      say "autostart:  not configured"
    fi
  fi
  if [ -f "$USER_TOKEN_DIR/bridge-token.txt" ]; then
    say "user token: $USER_TOKEN_DIR/bridge-token.txt"
  fi
  exit 0
fi

if [ "$MODE" = "mcp-config" ]; then
  MCP_SCRIPT="$DEST_ROOT/mcp-server/index.mjs"
  [ -f "$MCP_SCRIPT" ] || die "mcp-server/index.mjs not found under $DEST_ROOT"
  NODE_BIN="$(command -v node 2>/dev/null || echo /opt/homebrew/bin/node)"
  if [ -x "$NODE_BIN" ]; then
    "$NODE_BIN" "$MCP_SCRIPT" --print-config --preset "$MCP_PRESET"
  else
    printf '{\n  "mcpServers": {\n    "agent-bridge": {\n      "command": "node",\n      "args": ["%s"]\n    }\n  }\n}\n' "$MCP_SCRIPT"
  fi
  exit 0
fi

if [ "$MODE" = "uninstall" ]; then
  if [ "$OS_NAME" = "Darwin" ]; then
    launchctl bootout "gui/$(id -u)/com.dsh.agent-bridge" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
    rm -f "$PLIST"
    say "removed launchd agent: $PLIST"
  else
    if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
      systemctl --user disable --now dsh-agent-bridge.service >/dev/null 2>&1 || true
    fi
    rm -f "$SYSTEMD_UNIT" "$XDG_DESKTOP"
    say "removed autostart entries"
  fi
  stop_existing_relay
  say "stopped relay on 127.0.0.1:$PORT"
  say ""
  say "Uninstall complete. Remember to also:"
  say "  1. Remove 'DSH Agent Bridge' from chrome://extensions"
  say "  2. Remove 'dsh-agent-bridge' from your DSH profile if no longer needed"
  exit 0
fi

PY="$(find_python)" || die "Python 3.8+ not found (macOS: brew install python3; Linux: install python3)"
say "python: $PY"

mkdir -p "$DEST_ROOT"
DEST_ROOT="$(cd "$DEST_ROOT" && pwd)"

if [ "$DEST_ROOT" != "$SRC_ROOT" ]; then
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude '.git' --exclude 'node_modules' --exclude '__pycache__' --exclude 'bridge-token.txt' --exclude '*.bak-*' \
      "$SRC_ROOT"/ "$DEST_ROOT"/
  else
    (cd "$SRC_ROOT" && tar --exclude='./.git' --exclude='*/node_modules' --exclude='*/__pycache__' --exclude='bridge-token.txt' --exclude='*.bak-*' -cf - .) \
      | (cd "$DEST_ROOT" && tar -xf -)
  fi
  say "installed into: $DEST_ROOT"
fi

chmod +x "$DEST_ROOT/start-bridge.sh" "$DEST_ROOT/install/install-unix.sh" "$DEST_ROOT/mcp-server/index.mjs" "$DEST_ROOT/scripts/cli.mjs" 2>/dev/null || true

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

# One shared token for relay, extension, and user config; regenerate only when absent or short.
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
mkdir -p "$USER_TOKEN_DIR" 2>/dev/null || true
cp -f "$TOKEN_FILE" "$USER_TOKEN_DIR/bridge-token.txt" 2>/dev/null || true
chmod 600 "$USER_TOKEN_DIR/bridge-token.txt" 2>/dev/null || true

if [ "$AUTOSTART" -eq 1 ]; then
  case "$OS_NAME" in
    Darwin)
      mkdir -p "$(dirname "$PLIST")" "$HOME/Library/Logs"
      # Generate plist via Python plistlib so paths containing spaces, Chinese, or '&' stay XML-valid.
      "$PY" - "$PLIST" "$PY" "$RELAY_DIR" "$HOME/Library/Logs/dsh-agent-bridge.log" "$PORT" <<'PYEOF'
import plistlib, sys
plist_path, py_bin, relay_dir, log_path, port = sys.argv[1:6]
data = {
    "Label": "com.dsh.agent-bridge",
    "ProgramArguments": [py_bin, f"{relay_dir}/server.py"],
    "WorkingDirectory": relay_dir,
    "RunAtLoad": True,
    "KeepAlive": {"SuccessfulExit": False},
    "EnvironmentVariables": {
        "PYTHONUNBUFFERED": "1",
        "LC_ALL": "en_US.UTF-8",
        "DSH_AGENT_BRIDGE_PORT": str(port),
    },
    "StandardOutPath": log_path,
    "StandardErrorPath": log_path,
}
with open(plist_path, "wb") as fh:
    plistlib.dump(data, fh)
PYEOF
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
        mkdir -p "$(dirname "$SYSTEMD_UNIT")"
        cat > "$SYSTEMD_UNIT" <<UNITEOF
[Unit]
Description=DSH Agent Bridge relay (127.0.0.1:$PORT)

[Service]
Type=simple
WorkingDirectory=$RELAY_DIR
Environment=PYTHONUNBUFFERED=1
Environment=DSH_AGENT_BRIDGE_PORT=$PORT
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
        say "autostart: $SYSTEMD_UNIT"
        say "note: run 'loginctl enable-linger $USER' once if the relay should start before login."
      else
        mkdir -p "$(dirname "$XDG_DESKTOP")"
        cat > "$XDG_DESKTOP" <<DESKEOF
[Desktop Entry]
Type=Application
Name=DSH Agent Bridge relay
Exec=$DEST_ROOT/start-bridge.sh
X-GNOME-Autostart-enabled=true
NoDisplay=true
DESKEOF
        say "autostart: $XDG_DESKTOP"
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

if [ -n "$DSH_PROFILE" ]; then
  if command -v dsh >/dev/null 2>&1; then
    say "dsh: adding bundle to profile '$DSH_PROFILE'..."
    dsh plugin --profile "$DSH_PROFILE" add "$DEST_ROOT/dsh-agent-bridge" \
      || say "warning: 'dsh plugin add' failed; add '$DEST_ROOT/dsh-agent-bridge' manually"
  else
    say "warning: 'dsh' not found in PATH; add '$DEST_ROOT/dsh-agent-bridge' to your DSH profile manually"
  fi
fi

if [ "$OPEN_EXT" -eq 1 ] && [ "$OS_NAME" = "Darwin" ] && command -v open >/dev/null 2>&1; then
  open "$EXT_DIR" >/dev/null 2>&1 || true
fi

say ""
say "Done. Next steps:"
say "  1. Load (or reload) the unpacked Chrome extension from:"
say "       $EXT_DIR"
say "     Open chrome://extensions -> Developer mode -> 'Load unpacked' -> pick that folder."
if [ -z "$DSH_PROFILE" ]; then
  say "  2. Install the DSH bundle in your DSH profile (if not already added):"
  say "       dsh plugin --profile <name> add \"$DEST_ROOT/dsh-agent-bridge\""
fi
say "  3. Verify anytime with:"
say "       $DEST_ROOT/install/install-unix.sh --status"
