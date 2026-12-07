DSH Agent Bridge 1.8.0 / Chrome extension 1.12.0 / relay 1.8.0
==============================================================

A local-only bridge that lets a DSH agent drive tabs in your own Chrome, using
chrome.debugger (CDP) inside a Chrome MV3 extension plus a loopback relay.

Layout
------
  manifest.json ................ compatibility alias (root-unpacked loading)
  chrome-cdp/agent-bridge/ ..... relay server.py, token, unpacked extension
    extension/ ................. canonical extension folder for chrome://extensions
  dsh-agent-bridge/ ............ DSH bundle (lib/core.js shared core + 32 browser_* tools)
  mcp-server/index.mjs ......... zero-dependency MCP stdio server (Claude Code/Cursor/Codex/Gemini CLI)
  scripts/cli.mjs .............. zero-dependency CLI wrapper for terminal debugging & shell agents
  install/install-windows.ps1 .. one-click installer/manager (Windows 10/11/Server)
  install/uninstall-windows.ps1  one-click uninstaller (Windows 10/11/Server)
  install/install-unix.sh ...... one-click installer/manager (macOS + Linux)
  start-agent-bridge.cmd ....... Windows relay launcher (idempotent)
  start-bridge.sh .............. macOS/Linux relay launcher (idempotent)
  INSTALL.md ................... full install, token, autostart and security notes

Quick start
-----------
  Windows : powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
  macOS   : ./install/install-unix.sh
  Linux   : ./install/install-unix.sh
  Then load (or reload) the unpacked extension from chrome-cdp/agent-bridge/extension
  and install the dsh-agent-bridge bundle into your DSH profile.

Notes
-----
- Re-running the installer automatically stops any stale relay on 127.0.0.1:9231
  and restarts it with the updated code while preserving bridge-token.txt.
- Load the nested extension folder, not the package root; do not load both.
- The auth token is generated per machine and never enters this repository
  (see .gitignore). Keep bridge-token.txt out of commits and chat.
- The relay binds only 127.0.0.1:9231. All command routes require the bearer
  token; /poll and /result accept a chrome-extension:// Origin or none at all
  (Chromium may omit Origin on host-permission requests); /cmd rejects any
  browser Origin header. Max request body size is 32 MB.
- The peer dependencies @deepseek-ai/dsh-tools and @deepseek-ai/schemastery are
  supplied by the DSH host and are intentionally not vendored. The bundle
  therefore cannot be imported by a plain Node process; load it with DSH, or use
  node --check for syntax verification.
- Restart DSH after changing tool registrations so the new tools appear.
