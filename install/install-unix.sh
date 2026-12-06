#!/usr/bin/env bash
# DSH Agent Bridge - one-click installer for macOS and Linux.
#
#   ./install/install-unix.sh                 # install in place (this checkout)
#   ./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge
#   ./install/install-unix.sh --no-autostart  # do not register a login item
#   ./install/install-unix.sh --no-start      # do not start the relay now
#
# It creates the local auth token, starts the relay on 127.0.0.1:9231 and,
# unless disabled, registers a login item (launchd on macOS, systemd --user on
# Linux, XDG autostart as a fallback). The Chrome extension is loaded by hand
# from chrome://extensions - see the path printed at the end.
set -euo pipefail

SRC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_ROOT="$SRC_ROOT"
AUTOSTART=1
START=1

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) DEST_ROOT="$2"; shift 2 ;;
    --no-autostart) AUTOSTART=0; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

PORT=9231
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

if [ "$DEST_ROOT" != "$SRC_ROOT" ]; then
  mkdir -p "$DEST_ROOT"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude '.git' --exclude 'node_modules' --exclude 'bridge-token.txt' \
      "$SRC_ROOT"/ "$DEST_ROOT"/
  else
    (cd "$SRC_ROOT" && tar --exclude='./.git' --exclude='*/node_modules' --exclude='bridge-token.txt' -cf - .) \
      | (cd "$DEST_ROOT" && tar -xf -)
  fi
  say "installed into: $DEST_ROOT"
fi

RELAY_DIR="$DEST_ROOT/chrome-cdp/agent-bridge"
EXT_DIR="$RELAY_DIR/extension"
[ -f "$RELAY_DIR/server.py" ] || die "server.py missing under $RELAY_DIR"
[ -f "$EXT_DIR/manifest.json" ] || die "extension manifest missing under $EXT_DIR"

# One shared token for relay and extension; regenerate only when absent or short.
TOKEN_FILE="$RELAY_DIR/bridge-token.txt"
if [ -s "$TOKEN_FILE" ] && [ "$(tr -d '[:space:]' < "$TOKEN_FILE" | wc -c)" -ge 40 ]; then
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
chmod 644 "$EXT_DIR/bridge-token.txt" 2>/dev/null || true

if [ "$START" -eq 1 ]; then
  "$DEST_ROOT/start-bridge.sh" || die "relay failed to start (see the message above)"
else
  say "relay: not started (--no-start)"
fi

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
      launchctl unload "$PLIST" >/dev/null 2>&1 || true
      launchctl load "$PLIST" >/dev/null 2>&1 || say "warning: launchctl load failed; the login item will load next sign-in"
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

say ""
say "Done. Load the unpacked Chrome extension from:"
say "  $EXT_DIR"
say "Then open chrome://extensions, enable Developer mode, 'Load unpacked', pick that folder,"
say "and make sure the DSH bundle 'dsh-agent-bridge' is installed in your DSH profile."