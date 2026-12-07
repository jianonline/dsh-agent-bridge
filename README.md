# DSH Agent Bridge

> **Version**: Bundle / Relay / MCP / CLI `1.8.0` · Chrome Extension `1.12.0`  
> **Docs**: [安装与使用说明 (中文)](INSTALL.md) · [Changelog (EN)](CHANGELOG.md) · [更新日志 (中文)](CHANGELOG.zh-CN.md) · [Release Notes](RELEASE_NOTES.md)

A **local-only** Chrome MV3 extension + loopback relay (`127.0.0.1:9231`) + **DSH bundle** + **zero-dependency MCP stdio server** that lets AI agents drive tabs in your **real Chrome profile** (preserving your existing logins, sessions, extensions, and cookies) via `chrome.debugger` (CDP).

Works seamlessly with **DSH** as well as any **MCP-compatible agent** — **Claude Code, Cursor, Windsurf, Codex CLI, Gemini CLI, Cline, Zed, OpenCode**, and more.

## Architecture

```
DSH / Claude Code / Cursor / Codex / Gemini CLI
        │  (DSH plugin OR stdio MCP JSON-RPC 2.0)
        ▼
Local Loopback Relay (127.0.0.1:9231, Bearer token auth)
        │  (Long-poll /poll & /result, Chrome extension Origin check)
        ▼
Chrome MV3 Extension (chrome.debugger / CDP 1.3, ON/OFF badge)
        │
        ▼
Your Real Chrome Tabs (Shadow DOM, cross-origin iframes, dialogs, console & network)
```

## Key Highlights

- **32 `browser_*` tools**: tabs, semantic snapshots with stable `[ref]` handles & `diff`, open Shadow DOM piercing, cross-origin iframes, double-click/modifier-click, append typing, native `alert`/`confirm`/`prompt` dialog handling, console & network failure ring buffers, full-page/clipped screenshots (PNG/JPEG/WebP + inline MCP image blocks), drag-and-drop, file uploads, single-round-trip `browser_batch`, native history back/forward, and end-to-end `browser_ping`.
- **Non-blocking concurrent dispatch**: per-tab strict FIFO queues with immediate concurrent bypass for control/diagnostic commands (`browser_dialog`, `browser_tabs`, `browser_ping`, `browser_console`, `browser_network`, `browser_detach`) so native JS dialogs never deadlock the bridge.
- **Strict local security boundary**: binds `127.0.0.1:9231` only, constant-time Bearer token auth (`600` file permissions, never committed), rejects browser `Origin` on `/cmd`, restricts `/poll` & `/result` to `chrome-extension://`, never exposes cookie values or password inputs.
- **Zero-dependency MCP server**: `mcp-server/index.mjs` uses only Node.js built-ins (no `npm install`), exposing all 32 tools to any MCP client.

## Quick Start

### 1. Install & start the local relay

**macOS (Apple Silicon / Intel) & Linux**
```bash
./install/install-unix.sh
# Optional: register DSH profile & open extension folder in Finder (macOS)
./install/install-unix.sh --dsh-profile default --open-ext
# Check status / print MCP config / uninstall
./install/install-unix.sh --status
./install/install-unix.sh --mcp-config
./install/install-unix.sh --uninstall
```

**Windows 10 / 11 / Server**
```powershell
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
# Check status / print MCP config / one-click uninstall
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Status
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -McpConfig -Preset core
powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1
```

### 2. Load the Chrome extension

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `chrome-cdp/agent-bridge/extension` (do not load the repository root).
3. Confirm the extension icon shows a green **`ON`** badge.

### 3. Connect your Agent

- **DSH**:
  ```bash
  dsh plugin --profile <name> add /path/to/dsh-agent-bridge/dsh-agent-bridge
  ```
- **Claude Code / Cursor / Windsurf / Codex CLI / Gemini CLI (MCP)**:
  ```bash
  ./install/install-unix.sh --mcp-config
  # Lean 12-tool preset to save LLM context tokens:
  ./install/install-unix.sh --mcp-config --preset core
  # or: node mcp-server/index.mjs --print-config [--preset core]
  ```
  Paste the generated `mcpServers` block into your client's MCP configuration file.
- **Terminal / Shell Agents (Zero-Dependency CLI)**:
  ```bash
  node scripts/cli.mjs ping
  node scripts/cli.mjs tabs --json
  node scripts/cli.mjs snapshot --filter "登录"
  node scripts/cli.mjs shot --full --format jpeg --quality 80
  ```

## Verification

Run the full syntax, schema, live relay, and live MCP stdio end-to-end test suite:

```bash
node scripts/check.mjs
```

## Repository Layout

| Path | Purpose |
| --- | --- |
| `chrome-cdp/agent-bridge/server.py` | Localhost loopback relay (`127.0.0.1:9231`) |
| `chrome-cdp/agent-bridge/extension/` | Chrome MV3 extension (CDP driver, ON/OFF badge) |
| `dsh-agent-bridge/` | DSH plugin bundle (`package.json`, `cordis.patch.yml`, `lib/core.js` shared core, `lib/index.js`) |
| `mcp-server/index.mjs` | Zero-dependency MCP stdio server for non-DSH agents (reuses `lib/core.js`) |
| `scripts/cli.mjs` | Zero-dependency lightweight CLI for terminal debugging and shell agents (reuses `lib/core.js`) |
| `install/` | One-click installers/upgraders for macOS, Linux, and Windows |
| `scripts/check.mjs` | Syntax, DSH schema, live relay, live MCP, and live CLI E2E verifier |
| `INSTALL.md` | Detailed Chinese installation, security, and 32-tool reference |
| `CHANGELOG.md` / `CHANGELOG.zh-CN.md` | Full English and Chinese version history |
| `RELEASE_NOTES.md` | Bilingual release notes for the current version |
