# Changelog

All notable changes to **dsh-agent-bridge** are documented in this file.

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
