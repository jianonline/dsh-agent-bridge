# DSH Agent Bridge v1.8.0

> Bundle / Relay / MCP / CLI `1.8.0` · Chrome Extension `1.12.0`

## 中文更新说明

### 本次亮点
- **Windows 一键卸载脚本（`install/uninstall-windows.ps1`）与完整管理能力对齐**：
  - 新增独立卸载脚本，一键停止本机 `server.py` 中继、移除开机自启 `agent-bridge.vbs`、清理 `%LOCALAPPDATA%\dsh-agent-bridge` token 目录并删除安装目录（内置 `.git` 源码仓库保护，绝不误删源码）：
    ```powershell
    powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1
    # 或通过安装脚本调用：
    powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Uninstall
    ```
  - `install/install-windows.ps1` 同步补齐 `-Status`、`-McpConfig`、`-Preset full|core` 及 `DSH_AGENT_BRIDGE_PORT` / `DSH_AGENT_BRIDGE_PYTHON` 环境变量支持，与 macOS/Linux 体验完全一致。

### 重要 Bug 修复
- **修复 `browser_snapshot` 模板正则转义严重 Bug（`background.js`）**：修复 `v1.7.0` 中模板字符串里 `.replace(/\s+/g, " ")` 被解析为 `/s+/g`（误删元素名称中小写字母 `s`）的问题，并改为逐项 `clean()` 回退，确保含空白换行的图标按钮能正确回退取 `img[alt]` / `placeholder` / `title`。（已在 `scripts/check.mjs` 加入静态回归防护。）
- **修复 `browser_batch` 中 `wait_for` 超时不中断（`background.js`）**：当批处理中的 `wait_for` 超时（`met: false`）时，不再标记为 `ok: true` 并继续执行后续步骤，而是立即抛错终止并透出 `lastError`。
- **修复 `server.py` 非对象 JSON 请求体触发 500**：校验 `/cmd`、`/result` 请求体必须为 JSON 对象，非法类型返回标准 HTTP `400`。
- **优化 `core.js` 非 JSON 响应报错**：端口被其他服务占用返回 HTML/纯文本时，明确提示 HTTP 状态码与内容片段。

### 升级方式
- **macOS / Linux**：拉取代码后执行 `./install/install-unix.sh`，随后在 `chrome://extensions` 点击刷新（↻）重载扩展。
- **Windows**：拉取代码后执行 `powershell -ExecutionPolicy Bypass -File install\install-windows.ps1`，随后重载 Chrome 扩展。

---

## English Release Notes

### Highlights
- **Windows one-click uninstaller (`install/uninstall-windows.ps1`) & feature parity**:
  - Added a standalone Windows uninstaller that safely stops verified `server.py` relay processes, removes the Startup `agent-bridge.vbs` shortcut, cleans `%LOCALAPPDATA%\dsh-agent-bridge`, and removes the installed directory (while refusing to delete a `.git` source checkout):
    ```powershell
    powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1
    # or via the installer:
    powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Uninstall
    ```
  - Added `-Status`, `-McpConfig`, `-Preset full|core`, and `DSH_AGENT_BRIDGE_PORT` / `DSH_AGENT_BRIDGE_PYTHON` support to `install/install-windows.ps1` and `start-bridge.cmd`.

### Bug Fixes
- **Critical template-literal regex fix in `browser_snapshot` (`background.js`)**: Fixed `.replace(/\s+/g, " ")` inside the template literal (which stripped lowercase `s` from element names in `v1.7.0`) to `/\\s+/g`, and applied per-candidate `clean()` so whitespace-only `innerText`/`textContent` properly falls back to `img[alt]`, `placeholder`, `title`, and `alt`.
- **`browser_batch` `wait_for` timeout now halts execution (`background.js`)**: A timed-out `wait_for` step (`met: false`) now fails the step with timeout + `lastError` and stops the batch instead of continuing.
- **Relay JSON object validation (`server.py`)**: Rejects non-object JSON payloads on `/cmd` and `/result` with HTTP `400` instead of `500`.
- **Clearer non-JSON response errors (`dsh-agent-bridge/lib/core.js`)**: Reports HTTP status and response snippet if the relay port returns non-JSON.

### Verification
- `node scripts/check.mjs`: all 20 checks pass, including template-regex static guard, Windows script presence, and non-object JSON `400` verification.

Full history: [CHANGELOG.md](CHANGELOG.md) · [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)
