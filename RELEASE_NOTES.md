# Release Notes — v1.5.0

> **Components**: DSH Bundle `1.5.0` · Relay `1.5.0` · MCP Server `1.5.0` · Chrome Extension `1.9.0`

---

## 中文说明

### 核心亮点与修复
- **修复 macOS Homebrew MCP 配置路径失效隐患**：`mcp-server/index.mjs --print-config` 与 `install-unix.sh --mcp-config` 不再输出带具体版本号的 `/opt/homebrew/Cellar/node/X.Y.Z/bin/node`，改为优先输出稳定软链 `/opt/homebrew/bin/node`（或 `/usr/local/bin/node`），执行 `brew upgrade node` 后 MCP 配置不会失效。
- **MCP `browser_shot` 支持内联图片回传**：调用 `browser_shot` 保存本地文件的同时，默认附带标准 MCP `image` 内容块（单张 ≤ 4 MB，可通过 `inlineImage: false` 关闭），Claude Code / Cursor / Codex / Gemini CLI 无需二次读文件即可直接查看截图。
- **修复 `browser_snapshot` 表单元素识别缺陷**：
  - `<input type="submit|button|reset">` 缺少 `innerText`/`aria-label` 时自动回退使用 `value` 作为元素名，并将 `value` 纳入 `filter` 过滤字段。
  - 移除 `checkbox`/`radio` 默认输出的 `value="on"` 噪声，避免误导模型判断勾选状态。
- **增强 `browser_select_option` 匹配稳定性**：按可见标签选择 `<option>` 时自动折叠内部换行与连续空白。
- **完善中英文文档体系**：新增 GitHub 主页 `README.md`、完整中文更新日志 `CHANGELOG.zh-CN.md` 以及本双语发版说明 `RELEASE_NOTES.md`。

### 升级指南
1. 拉取代码并运行安装脚本完成原地升级：
   - macOS / Linux：`./install/install-unix.sh`
   - Windows：`powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`
2. 在 `chrome://extensions` 点击 **DSH Agent Bridge** 卡片刷新按钮（↻）重载至 `1.9.0`。
3. 如使用 MCP 接入其他 Agent，可运行 `./install/install-unix.sh --mcp-config` 获取最新稳定路径配置。

---

## English Notes

### Highlights & Fixes
- **Stable Node.js path in MCP config**: `mcp-server/index.mjs --print-config` and `install-unix.sh --mcp-config` now resolve Homebrew symlinks (`/opt/homebrew/bin/node` or `/usr/local/bin/node`) instead of versioned `/Cellar/node/X.Y.Z/bin/node` paths that break after `brew upgrade node`.
- **Inline MCP image blocks in `browser_shot`**: Returns a standard MCP `{ type: "image", data, mimeType }` block alongside the saved file path (for captures ≤ 4 MB, opt-out via `inlineImage: false`) so MCP agents can inspect screenshots in a single tool call.
- **Improved `browser_snapshot` form fidelity**:
  - Falls back to `e.value` for `<input type="submit|button|reset">` names and includes `value` in `filter` matching.
  - Stops emitting spurious default `value="on"` for `checkbox` and `radio` inputs.
- **Whitespace-tolerant `browser_select_option`**: Normalizes internal newlines and repeated whitespace when matching `<option>` visible labels.
- **Bilingual documentation**: Added `README.md`, `CHANGELOG.zh-CN.md`, and `RELEASE_NOTES.md`, plus automated `--print-config` regression checks in `scripts/check.mjs`.

### Upgrade Steps
1. Pull the latest release and re-run the installer in place:
   - macOS / Linux: `./install/install-unix.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`
2. Reload **DSH Agent Bridge** in `chrome://extensions` (extension `1.9.0`).
3. Refresh your MCP config if needed via `./install/install-unix.sh --mcp-config`.

**Full Changelog**: [CHANGELOG.md](CHANGELOG.md) · [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)
