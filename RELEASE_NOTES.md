# Release Notes — v1.6.0

> **Components**: DSH Bundle `1.6.0` · Relay `1.6.0` · MCP Server `1.6.0` · CLI `1.6.0` · Chrome Extension `1.10.0`

---

## 中文说明

### 核心亮点
- **抽离三端共享核心（`dsh-agent-bridge/lib/core.js`）**：将 token 查找、`callBridge`、`probeHealth`、键位/修饰键映射、`tabSelector`/`frameSelector`、`clip`、批量步骤归一化与截图保存统一收口到 `dsh-agent-bridge/lib/core.js`，重构 `lib/index.js` 和 `mcp-server/index.mjs` 消除约 450 行重复代码；模块放在 bundle 内部，确保 DSH 拷贝安装时依然 100% 自包含。
- **新增零依赖轻量 CLI（`scripts/cli.mjs`）**：支持 `health`、`ping`、`tabs`、`snapshot`、`text`、`goto`、`open`、`history`、`click`、`type`、`key`、`shot`、`eval` 与万能 `call <action> [jsonParams]`，支持 `--json` 结构化输出，方便终端调试或给任何具备 Shell 能力的 Agent（Claude Code、Codex、Aider 等）直接调用。
- **全链路自动化验证升级（`scripts/check.mjs`）**：覆盖 Python/JS/JSON/Shell 语法、DSH Schema、本地中继并发与孤儿命令丢弃、MCP stdio 32 工具往返，以及新版 CLI 的端到端集成测试。

### 快速体验 CLI
```bash
node scripts/cli.mjs ping
node scripts/cli.mjs tabs --json
node scripts/cli.mjs snapshot --filter "登录"
```

---

## English Notes

### Highlights
- **Shared core module (`dsh-agent-bridge/lib/core.js`)**: Extracted token discovery, `callBridge`, `probeHealth`, key/modifier mapping, selectors, clipping, batch normalization, and screenshot saving into a single self-contained ESM module inside `dsh-agent-bridge/lib/`. Refactored both `dsh-agent-bridge/lib/index.js` and `mcp-server/index.mjs` to share it, eliminating ~450 lines of duplicated logic.
- **Zero-dependency lightweight CLI (`scripts/cli.mjs`)**: Added a standalone CLI supporting `health`, `ping`, `tabs`, `snapshot`, `text`, `goto`, `open`, `history`, `click`, `type`, `key`, `shot`, `eval`, and raw `call <action> [jsonParams]` with `--json` output for terminal debugging and shell-capable agents.
- **Expanded E2E verification (`scripts/check.mjs`)**: Added syntax and live integration tests for `core.js` and `scripts/cli.mjs` alongside relay and MCP stdio E2E suites.

**Full Changelog**: [CHANGELOG.md](CHANGELOG.md) · [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)
