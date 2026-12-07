# Changelog

All notable changes to **dsh-agent-bridge** are documented in this file.  
中文更新日志请见 [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)。

## [1.8.1] - 2026-12-07

### Fixed
- **B1 Background-tab synthetic input (`background.js`)**: Added `ensureInputReady()` to activate background tabs, focus or restore their windows, and wait up to 2 seconds for page visibility before input actions; returns activation status or a warning.
- **B2 macOS Meta shortcuts (`background.js`)**: Added CDP editing commands for Cmd+A/C/V/X/Z/Y (`selectAll`, `copy`, `paste`, `cut`, `undo`, `redo`), including Cmd+Shift+Z for redo.
- **B3 HTML5 drag-and-drop (`background.js`)**: Uses synthetic `DataTransfer` and `DragEvent` events when the source is draggable or `mode: "html5"` is selected; the default remains mouse-based dragging.
- **B4 JavaScript dialog races (`background.js`)**: Added `withDialogOpened()` to race actions against dialog-opening events, retry `No dialog is showing` every 200 ms for up to 1.8 seconds, and stop batches with later steps marked `skipped` when a dialog opens.
- **B5 `browser_batch` result reporting (`lib/index.js`)**: Added `buildBatchResults` to return each step's `eval` data and `wait_for` `met`/`waitedMs` values, with short eval values and wait status included in the text summary.
- **N1 `browser_snapshot` reset/file input labels (`background.js`)**: Added readable fallback names for reset buttons and file inputs without explicit labels.
- **N2 Invalid `browser_wait_for` selectors (`background.js`)**: Invalid CSS selectors now fail immediately instead of polling until the timeout.
- **N3 `browser_upload` errors for non-file inputs (`background.js`)**: Replaced the raw error with a clear, readable message.

## [1.8.0] - 2026-12-06

### Fixed
- **Critical template-literal regex bug & whitespace-only fallback in `browser_snapshot` (`background.js`)**: Fixed `.replace(/\s+/g, " ")` inside the evaluated template literal (which JS parsed as `/s+/g`, stripping lowercase `s` from element names!) to properly double-escaped `/\\s+/g`, and applied `clean()` per candidate so whitespace-only `innerText`/`textContent` properly falls through to `inputBtnValue`, `img[alt]`, `placeholder`, `title`, and `alt`.
- **`browser_batch` `wait_for` timeout now halts the batch (`background.js`)**: Previously a timed-out `wait_for` step (`met: false`) was recorded as `ok: true` and subsequent steps kept executing; it now throws with the timeout duration and `lastError` so the batch stops cleanly.
- **Non-object JSON body validation in relay (`server.py`)**: Validated that decoded JSON payloads on `/cmd` and `/result` are JSON objects (`dict`), returning HTTP `400` instead of an unhandled `500` on arrays/primitives.
- **Graceful non-JSON relay response handling (`dsh-agent-bridge/lib/core.js`)**: `callBridge` now reports HTTP status and body snippet if port 9231 responds with non-JSON instead of throwing a raw `SyntaxError`.

### Added
- **Windows one-click uninstaller (`install/uninstall-windows.ps1`) & installer parity (`install/install-windows.ps1`, `start-bridge.cmd`)**:
  - Added standalone `install/uninstall-windows.ps1` (supports `-Dest`, `-KeepFiles`, `-KeepToken`, and `DSH_AGENT_BRIDGE_PORT`) that safely stops verified `server.py` relay processes, removes the Startup `agent-bridge.vbs` entry, deletes `%LOCALAPPDATA%\dsh-agent-bridge`, and removes the installed directory (with a safety guard preventing accidental deletion of a `.git` source checkout).
  - Upgraded `install/install-windows.ps1` with `-Uninstall`, `-Status`, `-McpConfig`, `-Preset full|core`, `DSH_AGENT_BRIDGE_PORT`/`DSH_AGENT_BRIDGE_PYTHON` support, and `__pycache__`/`deployment.txt` robocopy exclusions.
- **Regression guards in `scripts/check.mjs`**: Added static check blocking unescaped `/\s+/` inside `background.js` template literals, presence check for `install/uninstall-windows.ps1`, and live HTTP `400` assertion for non-object JSON payloads on `POST /cmd`.

## [1.7.0] - 2026-12-06

### Fixed
- **Icon-only buttons/links & whitespace noise in `browser_snapshot` (`background.js`)**: Collapsed multi-line/repeated whitespace in element `name` labels and added fallback to child `img[alt]` when visible text and ARIA labels are empty.
- **Diagnostic visibility on `browser_wait_for` timeout (`background.js`, `lib/index.js`, `mcp-server/index.mjs`)**: Captured `lastError` inside the polling loop (e.g., invalid CSS selector or throwing JS `expression`) and surfaced it in timeout responses instead of silently returning a generic timeout.
- **Screenshot `clip` coordinate & scale clamping (`background.js`)**: Clamped `clip.x`/`clip.y` to `>= 0` (preventing CDP failures on partially off-screen elements) and `clip.scale` to `[0.25, 4]`.
- **Strict integer option validation in CLI (`scripts/cli.mjs`)**: Added `parseIntOpt` validation for `--tab`, `--max`, `--ref`, and `--quality` so non-numeric values fail immediately with a clear error instead of sending `NaN` to the relay.

### Added
- **Lean MCP tool preset (`mcp-server/index.mjs`, `install/install-unix.sh`)**: Added `--preset full|core` (and `DSH_AGENT_BRIDGE_MCP_PRESET` env var) so MCP clients can expose either all 32 tools (`full`, default) or the 12 essential tools (`core`) to reduce LLM context token overhead; supported by `--print-config --preset core` and `install-unix.sh --mcp-config --preset core`.
- **Expanded E2E tests (`scripts/check.mjs`)**: Added assertions for `--preset core` (12 tools exposed), `--print-config --preset core`, and CLI invalid `--tab` rejection.

### Changed
- **Further shared-core deduplication (`dsh-agent-bridge/lib/index.js`, `mcp-server/index.mjs`)**: Migrated `browser_shot` and `browser_batch` in both the DSH plugin and MCP server to reuse `parseShotFormat`, `saveScreenshot`, and `normalizeBatchSteps` from `dsh-agent-bridge/lib/core.js`.

## [1.6.0] - 2026-12-06

### Added
- **Shared core module (`dsh-agent-bridge/lib/core.js`)**: Extracted framework-agnostic token discovery, `callBridge`, `probeHealth`, `KEY_MAP`/`resolveKey`/`resolveModifiers`, `tabSelector`/`frameSelector`, `clip`, `normalizeBatchSteps`, and screenshot helpers into a single self-contained ESM module inside `dsh-agent-bridge/lib/` (keeping DSH profile copies 100% self-contained) shared by the DSH plugin, MCP server, and CLI.
- **Lightweight zero-dependency CLI (`scripts/cli.mjs`)**: Added a standalone CLI (`health`, `ping`, `tabs`, `snapshot`, `text`, `goto`, `open`, `history`, `click`, `type`, `key`, `shot`, `eval`, and raw `call <action> [jsonParams]`, with `--json` output) for terminal debugging and shell-capable agents.
- **Expanded E2E tests (`scripts/check.mjs`)**: Added syntax checks for `core.js` and `cli.mjs`, plus live CLI `health` and `ping --json` integration tests against `server.py`.

### Changed
- Refactored `dsh-agent-bridge/lib/index.js` and `mcp-server/index.mjs` to import shared helpers from `dsh-agent-bridge/lib/core.js`, removing ~450 lines of duplicated client code.

## [1.5.0] - 2026-12-06

### Fixed
- **Stable Node.js binary path in MCP config (`mcp-server/index.mjs`)**: `--print-config` and `install-unix.sh --mcp-config` now resolve Homebrew symlinks (`/opt/homebrew/bin/node` or `/usr/local/bin/node`) instead of emitting versioned `/Cellar/node/X.Y.Z/bin/node` paths that break after `brew upgrade node`.
- **Submit/button `<input>` naming & value filtering in `browser_snapshot` (`background.js`)**: Fallback to `e.value` for `<input type="submit|button|reset">` when `innerText`/`aria-label` are empty, and include `n.value` in `filter` matching.
- **Removed misleading `value="on"` noise on checkboxes/radios (`background.js`)**: `browser_snapshot` no longer emits `value="on"` for `<input type="checkbox">` or `<input type="radio">`.
- **Whitespace normalization in `browser_select_option` (`background.js`)**: Collapses internal newlines and repeated spaces when matching `<option>` visible labels.
- **Graceful MCP stdout disconnect (`mcp-server/index.mjs`)**: Added `EPIPE` error guard on `process.stdout`.

### Added
- **Inline MCP image responses for `browser_shot` (`mcp-server/index.mjs`)**: Returns an MCP `{ type: "image", data, mimeType }` content block alongside the saved file path (when `inlineImage !== false` and <= 4 MB), allowing MCP agents to view screenshots in one step.
- **Complete bilingual documentation**: Added `README.md`, `CHANGELOG.zh-CN.md`, and `RELEASE_NOTES.md`, plus automated `--print-config` validation in `scripts/check.mjs`.

## [1.4.0] - 2026-12-06

### Added
- **Universal zero-dependency MCP stdio server (`mcp-server/index.mjs`)**: Exposes all 32 `browser_*` tools over standard Model Context Protocol JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`), enabling Claude Code, Cursor, Windsurf, Codex CLI, Gemini CLI, Cline, Zed, and other MCP-compatible agents to drive the same real Chrome extension and loopback relay without `npm install`. Includes `--print-config`, `--version`, and `--help`.
- **Installer `--mcp-config` helper (`install/install-unix.sh`)**: Prints ready-to-paste `mcpServers` JSON config with resolved absolute paths and marks `mcp-server/index.mjs` executable during install.
- **End-to-end MCP integration tests (`scripts/check.mjs`)**: Added syntax check and live stdio JSON-RPC integration tests verifying `initialize`, `tools/list` (32 tools + valid JSON Schemas), `tools/call` (`browser_ping` round-trip through live `server.py`), and unknown-tool error handling (`-32602`).

## [1.3.0] - 2026-12-06

### Fixed
- **Strict FIFO per-tab enqueueing & inflight counter safety (`background.js`)**: Refactored `dispatchCommand` into `await enqueueCommand(cmd)` inside `pollLoop` so the <1ms `pickTab` lookup finishes in arrival order before chaining onto `tabQueues`, eliminating microtask ordering races and ensuring `inflightCount` cannot leak if tab resolution throws.
- **Shadow DOM `aria-hidden` inheritance (`background.js`)**: Replaced `e.closest('[aria-hidden="true"]')` in `browser_snapshot` with a Shadow-root-crossing `isAriaHidden()` walker so controls inside hidden Shadow DOM hosts are properly excluded.
- **Batch `click_at` double-click & modifiers (`background.js`)**: Forwarded `clickCount` and `modifiers` inside `batch` `click_at` steps (matching `lib/index.js` normalization).
- **Future-proof CDP cookie retrieval (`background.js`)**: Added automatic fallback from `Network.getAllCookies` to `Storage.getCookies` in `browser_cookies`.

## [1.2.0] - 2026-12-06

### Fixed
- **Per-tab command serialization race (`background.js`)**: `dispatchCommand` now resolves the concrete target `tabId` via `pickTab` before selecting the per-tab queue key, preventing concurrent out-of-order execution when one command targets `"active"`/`match` and another targets explicit `tabId` for the same tab.
- **Consistent Shadow DOM CSS selector piercing (`background.js`)**: Unified open Shadow DOM traversal (`__qDeep`) across `click`, `hover`, `contextClick`, `type`, `select`, `check`, `upload`, `shot(clip.selector)`, and `waitFor` so selectors found by `browser_snapshot` or `browser_wait_for` work everywhere.
- **Accurate `extensionConnected` during long polls (`server.py`)**: Tracked in-flight `_active_polls` (and exposed `activePolls` in `/health`) so `/health` never falsely reports the extension offline while a long-poll (`wait > 30s`) is actively waiting.
- **`browser_cookies` tab targeting (`lib/index.js`)**: Exposed `tabId` / `match` parameters on `browser_cookies` and forwarded them to the extension.

### Added
- **Native session history navigation (`browser_history`)**: Added `browser_history` (`direction: "back" | "forward"`, optional `waitUntil: "load"`) backed by `chrome.tabs.goBack`/`goForward` (32 tools total).
- **Double-click & modifier-click (`browser_click`, `browser_click_at`, `browser_batch`)**: Added `clickCount: 2` and `modifiers` (`ctrl`/`meta`/`alt`/`shift`) support.
- **Append-mode typing (`browser_type`, `browser_batch`)**: Added `clear: false` option to place the caret at the end and append without erasing existing input content.
- **Tab load waiting on `browser_open`**: Added optional `waitUntil: "load"` and `timeoutMs` to `browser_open`.
- **Screenshot format & compression (`browser_shot`)**: Added optional `format` (`"png"` | `"jpeg"` | `"webp"`) and `quality` (1–100) for compact full-page captures.

## [1.1.0] - 2026-12-06

### Fixed
- **Head-of-line blocking & JS dialog deadlock (`background.js`)**: Converted `pollLoop` from strictly serial execution to bounded concurrent dispatch (`MAX_INFLIGHT = 16`) with per-tab command queues and immediate concurrent bypass for control/diagnostic actions (`dialog`, `tabs`, `ping`, `detach`, `console`, `network`). A blocked `click`/`eval` waiting on `alert()` can now be unblocked immediately via `browser_dialog`, and a long `wait_for` on one tab no longer stalls other tabs.
- **Cross-frame support for `wait_for`, `text`, and `html` (`background.js`, `lib/index.js`)**: Added `resolveFrame`/`evaluateIn` and `FRAME_PARAMS` to `browser_wait_for`, `browser_text`, and `browser_html`, plus open Shadow DOM piercing for `browser_wait_for` CSS selectors.
- **Zero-size click target guard (`background.js`)**: `targetExpr` now rejects elements with `width <= 0 || height <= 0` instead of clicking viewport `(0, 0)`.
- **Navigation `waitUntil` race condition (`background.js`)**: `waitForTabComplete` now tracks `loading -> complete` transitions and checks expected URL before accepting an already-`complete` tab status, preventing premature false-positive returns.
- **Relay queue bound & internal field leak (`server.py`)**: Bounded `_pending` to `MAX_PENDING_COMMANDS = 256` (returning `503` when full) and stripped internal `_ts` timestamps before serializing `/cmd` and `/result` responses.

### Added
- **Enhanced macOS & Unix installer (`install/install-unix.sh`, `start-bridge.sh`, `INSTALL.md`)**:
  - Auto-discovers Python 3.8+ across Apple Silicon Homebrew (`/opt/homebrew/bin/python3`), Intel Homebrew (`/usr/local/bin/python3`), python.org Framework, pyenv/asdf, and `DSH_AGENT_BRIDGE_PYTHON`.
  - Generates macOS `launchd` plists via Python `plistlib` (XML-safe for spaces, Chinese, and special characters in paths), ensures `~/Library/Logs` exists, sets `PYTHONUNBUFFERED=1`/`LC_ALL`, and enables `KeepAlive: { SuccessfulExit: false }` for automatic crash recovery.
  - Added `--status`, `--uninstall`, `--dsh-profile <name>`, and `--open-ext` flags.
- **End-to-end connectivity check (`browser_ping`)**: Registered `browser_ping` (31 tools total) to report relay version, deployment, extension connectivity, and end-to-end RTT.
- **Expanded integration tests (`scripts/check.mjs`)**: Added assertions for `_ts` field stripping, concurrent out-of-order command/result matching, and `install-unix.sh --help`.

## [1.0.0] - 2026-12-06

### Fixed
- **Token discovery (`dsh-agent-bridge/lib/index.js`)**: Added `../chrome-cdp/agent-bridge/bridge-token.txt` to `tokenCandidates()` so source checkouts resolve the token out of the box, and updated `install-unix.sh` / `install-windows.ps1` to sync the token to the user config directory (`~/.config/dsh-agent-bridge/` / `%LOCALAPPDATA%\dsh-agent-bridge\`).
- **`browser_batch` execution (`lib/index.js`, `background.js`)**: Routed batches through a single `action: "batch"` relay call instead of N sequential HTTP round-trips, fixed unreachable lowercase `clickat`/`waitfor` cases, forwarded `tabId` and per-step `error` details in rendered output, and scaled batch timeout dynamically for long `wait_for` steps.
- **Cross-frame `targetBox` (`background.js`)**: Replaced `DOM.getFrameOwner` + temporary `data-dsh-dom-ref` attribute injection with `evaluateHandleIn` + `DOM.getContentQuads({ objectId })` + `Runtime.releaseObject`, fixing failures when `DOM.getDocument` has not been called and eliminating DOM pollution.
- **Orphan command eviction & `wait` validation (`server.py`)**: Attached deadlines to queued commands so `/poll` discards expired commands instead of executing stale actions late; validated and clamped `wait` query/body parameters across `/poll`, `/result`, and `/cmd`.
- **`browser_snapshot` `filter` & `diff` (`background.js`, `lib/index.js`)**: Pushed `filter` into the extension before `max` truncation so matching elements further down long pages are not missed; aligned `diff: true` first-call behavior with its baseline-seeding contract; added `disabled`, `readonly`, and `expanded` to element change signatures.
- **Keyboard, typing & screenshot edge cases (`lib/index.js`, `background.js`)**: Fixed `Space` key value (`" "` with `code: "Space"`), added `text` payloads for `Enter`/Space/printable keys, fixed `browser_type` with empty string `""` to clear selected text via Backspace, enabled `captureBeyondViewport` automatically for clipped screenshots, and added UUID suffixes to screenshot filenames to prevent same-millisecond collisions.
- **Unix installer hardening (`install/install-unix.sh`)**: Kept extension `bridge-token.txt` at mode `600` (instead of `644`) and added a health-check wait loop after `launchctl` / `systemctl` start to avoid killing cold-starting managed processes.

### Added
- **Native JS dialog handling (`browser_dialog`)**: Listen to `Page.javascriptDialogOpening`/`Closed` to inspect, accept, or dismiss `alert`/`confirm`/`prompt`/`beforeunload` dialogs or configure automatic `accept`/`dismiss`/`manual` policies.
- **Console & network diagnostics (`browser_console`, `browser_network`)**: Per-tab ring buffers capturing console messages, uncaught exceptions, HTTP 4xx/5xx responses, and network load failures since debugger attach.
- **Debugger detach tool (`browser_detach`)**: Exposed `browser_detach` to disconnect `chrome.debugger` and dismiss Chrome's debugging banner when done.
- **Shadow DOM piercing**: `browser_snapshot` recursively traverses open `shadowRoot` trees for interactive controls and page context.
- **Modifier key shortcuts**: Added `modifiers` (`ctrl`, `meta`, `alt`, `shift`) to `browser_key` and batch `key` steps.
- **Navigation load waiting**: Added optional `waitUntil: "load"` and `timeoutMs` to `browser_goto` and `browser_reload`.
- **Connection observability**: Added Chrome extension action badge (`ON` green / `OFF` red), `extensionConnected` status in `/health`, and enhanced `callBridge` error diagnostics distinguishing relay-down from extension-disconnected states.
- **Live relay integration tests (`scripts/check.mjs`)**: Added automated tests spawning `server.py` on an ephemeral port to verify auth, `/health`, command round-trip, and expired orphan command eviction.

## [0.4.0] - 2026-12-06
- Added cross-platform `scripts/check.mjs` syntax and schema validator, thread-safe relay state lock, 32 MB body cap, cross-frame support, and Windows/Unix installers.
