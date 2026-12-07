# DSH Agent Bridge v1.8.1

> Bundle / Relay / MCP / CLI `1.8.1` · Chrome Extension `1.12.1`

## 中文更新说明

### 本次亮点
- **8 个浏览器自动化缺陷集中修复**，全部经实机复验并固化为回归用例：
  - **后台标签页输入不再静默失效**：新增 `ensureInputReady()`，在合成输入前激活标签页、聚焦/恢复窗口，并最多等待 2 秒至页面可见；覆盖 click、click_at、hover、context_click、type、key、check、scroll、drag、upload。返回 `activated` / `warn`，不再假装成功。
  - **macOS 快捷键真正生效**：Cmd+A/C/V/X/Z/Y 通过 CDP `commands` 执行原生编辑命令（此前全选无效、输入变成追加），Cmd+Shift+Z 正确映射为 redo。
  - **HTML5 拖放可用**：起点为 `draggable` 元素或显式 `mode: "html5"` 时，用 `DataTransfer` + `DragEvent` 合成完整 dragstart/dragenter/dragover/drop；默认路径仍是原生 mouse 拖拽，不再因原生拖拽会话把后续 CDP 调用卡满 60 秒。
  - **对话框不再竞态/挂死**：新增 `withDialogOpened()` 与 `Page.javascriptDialogOpening` 竞速，触发弹窗的点击立即返回 `dialogOpened`；处理弹窗时对 `No dialog is showing` 每 200 ms 重试（最长 1.8 秒）；batch 遇弹窗停止并标记后续步骤 `skipped`。
  - **`browser_batch` 结果不再丢失**：`eval` 的 `data.value`、`wait_for` 的 `met`/`waitedMs` 写入每步结果（`results[]`），文本摘要直接显示 eval 短值，长值截断加省略号。
  - **快照命名补全**：`input[type=reset]` / `input[type=file]` 无标签时回退为「重置/Reset」「选择文件/Choose File」，再退 id。
  - **非法 CSS 选择器快速失败**：`browser_wait_for` 解析失败立即返回（实测 8 ms），不再空等到超时。
  - **upload 报错可读**：非 `input[type=file]` 目标返回清楚提示，不再直吐 CDP 原始 JSON。

### 回归防护
- `scripts/check.mjs` 新增 **8 条 live 浏览器回归**（后台点击/勾选、Cmd+A 全选替换、HTML5 拖放、prompt 竞态、快照命名、非法选择器、上传报错），并附带 `scripts/fixtures/` 测试台；扩展未连接时自动 `SKIP`，不会拖垮离线 CI。

### 升级方式
- **macOS / Linux**：拉取代码后执行 `./install/install-unix.sh`，随后在 `chrome://extensions` 点击刷新（↻）重载扩展。
- **Windows**：拉取代码后执行 `powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`，随后重载 Chrome 扩展。
- **DSH 插件**：重启 DSH 桌面端以加载新的 `lib/index.js`。

### 验证
- `node scripts/check.mjs`：全部通过（含 8 条 live 回归，约 4 秒）。
- 独立实机脚本 12/12 通过；`browser_batch` 实测 `eval → "Saya"`、`wait_for (met=true waitedMs=0ms)`。

---

## English Release Notes

### Highlights
- **Eight browser-automation defects fixed**, all verified live and locked in with regression tests:
  - **Background-tab input no longer silently dropped**: new `ensureInputReady()` activates the tab, focuses/restores its window, and waits up to 2 seconds for visibility before synthetic input; covers click, click_at, hover, context_click, type, key, check, scroll, drag, and upload, returning `activated` / `warn`.
  - **macOS shortcuts actually work**: Cmd+A/C/V/X/Z/Y now use CDP `commands` (selectAll/copy/paste/cut/undo/redo); Cmd+Shift+Z maps to redo.
  - **HTML5 drag-and-drop works**: when the source is `draggable` or `mode: "html5"` is requested, full dragstart/dragenter/dragover/drop events are synthesized with `DataTransfer`; the default mouse path is unchanged and no longer hangs later CDP calls for 60 seconds.
  - **Dialogs no longer race or hang**: `withDialogOpened()` races actions against `Page.javascriptDialogOpening`, so the triggering click returns `dialogOpened` immediately; handling retries `No dialog is showing` every 200 ms (up to 1.8 s); batches stop at a dialog and mark remaining steps `skipped`.
  - **`browser_batch` no longer loses results**: `eval` `data.value` and `wait_for` `met`/`waitedMs` are returned per step in `results[]`, with short eval values inlined in the text summary.
  - **Snapshot labels**: unlabeled `input[type=reset]` / `input[type=file]` fall back to “Reset” / “Choose File”, then to their id.
  - **Invalid selectors fail fast**: `browser_wait_for` returns immediately (~8 ms measured) instead of polling until timeout.
  - **Readable upload errors**: non-file targets report a clear message instead of raw CDP JSON.

### Regression guards
- `scripts/check.mjs` now runs **8 live browser regressions** (background click/check, Cmd+A replace, HTML5 drag, prompt race, snapshot labels, invalid selector, upload error) with a bundled `scripts/fixtures/` harness; the section `SKIP`s cleanly when the extension is offline.

### Upgrade
- **macOS / Linux**: pull, run `./install/install-unix.sh`, then click reload (↻) on the extension in `chrome://extensions`.
- **Windows**: pull, run `powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`, then reload the extension.
- **DSH plugin**: restart the DSH desktop app to load the new `lib/index.js`.

### Verification
- `node scripts/check.mjs`: all checks pass, including the 8 live regressions (~4 s).
- Standalone live script: 12/12; `browser_batch` returned `eval → "Saya"` and `wait_for (met=true waitedMs=0ms)`.

Full history: [CHANGELOG.md](CHANGELOG.md) · [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)
