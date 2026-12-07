# DSH Agent Bridge v1.7.0

> Bundle / Relay / MCP / CLI `1.7.0` · Chrome Extension `1.11.0`

## 中文更新说明

### 本次亮点
- **MCP 精简工具集（`--preset core`）**：`mcp-server/index.mjs` 与 `install/install-unix.sh` 新增 `--preset full|core`（及 `DSH_AGENT_BRIDGE_MCP_PRESET` 环境变量）。默认 `full` 暴露全部 32 个工具；开启 `--preset core` 仅暴露 12 个高频核心工具（`ping`/`tabs`/`snapshot`/`text`/`click`/`type`/`key`/`goto`/`wait_for`/`shot`/`dialog`/`batch`），大幅降低 MCP 工具定义的上下文 Token 占用。
  ```bash
  ./install/install-unix.sh --mcp-config --preset core
  # 或
  node mcp-server/index.mjs --print-config --preset core
  ```
- **核心逻辑进一步收口**：DSH 插件（`lib/index.js`）与 MCP Server（`mcp-server/index.mjs`）的 `browser_shot` 和 `browser_batch` 全面改用 `dsh-agent-bridge/lib/core.js` 共享实现。

### Bug 修复
- **图标按钮与链接识别增强（`background.js`）**：`browser_snapshot` 折叠元素 `name` 中的连续空白/换行，并在无文本/ARIA 标签时自动回退取子元素 `img[alt]`。
- **`browser_wait_for` 超时错误可见（`background.js`, `lib/index.js`, `mcp-server/index.mjs`）**：轮询期间捕获非法选择器或 `expression` 异常为 `lastError`，超时后明确返回原因而非静默超时。
- **裁剪截图坐标与缩放防护（`background.js`）**：将 `clip.x`/`clip.y` 钳制在 `>= 0`、`clip.scale` 钳制在 `[0.25, 4]`，避免部分滚出视口的元素或非法缩放触发 CDP 错误。
- **CLI 严格整数参数校验（`scripts/cli.mjs`）**：`--tab`/`--max`/`--ref`/`--quality` 拒绝非整数输入并立即报错退出，不再向中继发送 `NaN`。

### 升级方式
- **macOS / Linux**：拉取代码后执行 `./install/install-unix.sh`（自动原地升级并重启 relay），随后在 `chrome://extensions` 点击刷新（↻）重载扩展。
- **Windows**：拉取代码后重新运行 `powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`，随后重载 Chrome 扩展。

---

## English Release Notes

### Highlights
- **Lean MCP tool preset (`--preset core`)**: `mcp-server/index.mjs` and `install/install-unix.sh` now support `--preset full|core` (and `DSH_AGENT_BRIDGE_MCP_PRESET`). Use `full` (default) for all 32 tools or `core` to expose only the 12 essential tools (`ping`, `tabs`, `snapshot`, `text`, `click`, `type`, `key`, `goto`, `wait_for`, `shot`, `dialog`, `batch`) to save LLM context tokens.
  ```bash
  ./install/install-unix.sh --mcp-config --preset core
  # or
  node mcp-server/index.mjs --print-config --preset core
  ```
- **Deeper shared-core deduplication**: `browser_shot` and `browser_batch` in both `dsh-agent-bridge/lib/index.js` and `mcp-server/index.mjs` now reuse `parseShotFormat`, `saveScreenshot`, and `normalizeBatchSteps` from `dsh-agent-bridge/lib/core.js`.

### Bug Fixes
- **Icon-only control naming & whitespace cleanup (`background.js`)**: `browser_snapshot` collapses internal whitespace in element `name` and falls back to child `img[alt]` for icon-only buttons/links.
- **Diagnostic `lastError` on `browser_wait_for` timeout (`background.js`, `lib/index.js`, `mcp-server/index.mjs`)**: Surfaces selector or JS `expression` errors encountered during polling when a wait times out.
- **Screenshot `clip` bounds clamping (`background.js`)**: Clamps `clip.x`/`clip.y` to `>= 0` and `clip.scale` to `[0.25, 4]` to prevent CDP errors on partially off-screen elements.
- **Strict integer argument validation in CLI (`scripts/cli.mjs`)**: Rejects non-integer `--tab`, `--max`, `--ref`, and `--quality` values immediately with a clear error instead of forwarding `NaN`.

### Verification
- `node scripts/check.mjs`: all 17 checks pass, including live MCP `--preset core` (12 tools) and CLI integer validation tests.

Full history: [CHANGELOG.md](CHANGELOG.md) · [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)
