# DSH Agent Bridge — 安装与使用说明

版本：DSH bundle `1.8.0` / Chrome extension `1.12.0` / relay `1.8.0`

本仓库保存完整的 DSH Agent Bridge：DSH 工具插件、本地 command relay、Chrome MV3 扩展与启动/安装脚本。
仓库是私有的，**鉴权 token 不入库**——每台机器安装时自行生成。

---

## 一键安装与升级

三平台脚本都会：生成（或复用）本地 token 并同步至扩展与用户配置目录 → 自动停止旧版 relay 并启动新进程 → 注册开机/登录自启 → 打印要加载的扩展目录。拉取仓库更新后直接重新运行安装脚本即可完成原地升级。

### macOS（Apple Silicon / Intel）

```bash
# 原地安装/升级（自动定位 Homebrew / python.org Python 3.8+，生成 XML 安全的 launchd plist 并开启崩溃自启）
./install/install-unix.sh

# 一步到位：安装 + 自动注册进 DSH profile + 在 Finder 中打开扩展目录方便加载
./install/install-unix.sh --dsh-profile default --open-ext

# 安装到独立目录
./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge

# 随时查看 relay、扩展在线状态与 launchd 自启状态
./install/install-unix.sh --status

# 一键停止服务并卸载 launchd 自启项
./install/install-unix.sh --uninstall
```

- 自启配置位于 `~/Library/LaunchAgents/com.dsh.agent-bridge.plist`（通过 `plistlib` 生成，完全兼容含空格或中文的路径），日志位于 `~/Library/Logs/dsh-agent-bridge.log`。
- 自动启用 `KeepAlive`（仅非零退出时拉起），异常退出会自动恢复。
- 支持通过 `DSH_AGENT_BRIDGE_PYTHON` 指定 Python 路径，通过 `DSH_AGENT_BRIDGE_PORT` 覆盖默认端口 `9231`。

### Windows 11（10 / Server 同样适用）

```powershell
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
```

默认装到 `%LOCALAPPDATA%\DSH-Agent-Bridge`，自启写 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agent-bridge.vbs`，并同步 token 至 `%LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt`。

```powershell
# 指定目录 / 查看状态 / 输出 MCP 配置 / 一键卸载
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Dest "D:\Tools\DSH-Agent-Bridge"
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Status
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -McpConfig -Preset core
powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1
# 也支持 install\install-windows.ps1 -Uninstall（可选 -KeepFiles / -KeepToken）
```

### Linux

```bash
./install/install-unix.sh
```

自启优先用 `systemd --user`（`~/.config/systemd/user/dsh-agent-bridge.service`），没有用户会话 systemd 时回落 XDG autostart（`~/.config/autostart/dsh-agent-bridge.desktop`）。
若希望未登录也常驻：`loginctl enable-linger $USER`。

```bash
./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge --no-autostart
./install/install-unix.sh --status
./install/install-unix.sh --uninstall
```

> 三平台都需要 Python 3.8+。macOS/Linux 需 `curl`（自检 health 用）。

---

## 手动安装（脚本之外）

1. **生成 token**（relay 与扩展各要一份内容相同的文件）

   ```powershell
   # Windows PowerShell
   $relay = '.\chrome-cdp\agent-bridge\bridge-token.txt'
   $bytes = [byte[]]::new(64)
   [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   $token = ([Convert]::ToBase64String($bytes) -replace '[+/=]', '').Substring(0, 43)
   [System.IO.File]::WriteAllText($relay, $token, (New-Object System.Text.UTF8Encoding($false)))
   Copy-Item $relay '.\chrome-cdp\agent-bridge\extension\bridge-token.txt'
   ```

   ```bash
   # macOS / Linux
   python3 -c "import base64,os;print(base64.b64encode(os.urandom(48)).decode().replace('+','').replace('/','').replace('=','')[:43])" \
     > chrome-cdp/agent-bridge/bridge-token.txt
   cp chrome-cdp/agent-bridge/bridge-token.txt chrome-cdp/agent-bridge/extension/bridge-token.txt
   chmod 600 chrome-cdp/agent-bridge/bridge-token.txt chrome-cdp/agent-bridge/extension/bridge-token.txt
   ```

   token 至少 40 字符，仅本机保存；`.gitignore` 已排除 `bridge-token.txt`。不要提交、打印或分享。

2. **启动 relay**

   Windows：`start-agent-bridge.cmd`
   macOS/Linux：`./start-bridge.sh`

   脚本幂等：已在 `127.0.0.1:9231` 监听就直接退出，不会重复启动。自检：

   ```bash
   curl http://127.0.0.1:9231/health
   ```

3. **加载 Chrome 扩展**

   `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选
   `chrome-cdp/agent-bridge/extension`。扩展图标角标会显示绿 `ON`（已连上 relay）或红 `OFF`（未连接）。升级扩展代码后点击卡片右下角刷新按钮（↻）重载即可。

   根目录的 `manifest.json` 只是兼容别名（指向同一个 worker），**不要**把它和嵌套目录同时加载。

4. **接入 DSH**

   把 `dsh-agent-bridge/` 作为 bundle 装进 DSH profile（`dsh plugin --profile <name> add <path>` 或写入 profile `package.json` 的 dependencies + bundles），重启 DSH 让 32 个 `browser_*` 工具注册生效。

---

## token 查找顺序

relay 与 DSH 插件都会按下列顺序找第一个可读的 `bridge-token.txt`，因此同一份包在 Windows / macOS / Linux 上无需改路径：

1. `$DSH_AGENT_BRIDGE_TOKEN_FILE` 指向的文件
2. 包根目录 `bridge-token.txt`
3. 包内 `chrome-cdp/agent-bridge/bridge-token.txt`（整包部署）
4. 同级上级 `../chrome-cdp/agent-bridge/bridge-token.txt`（源码直连）
5. `$XDG_CONFIG_HOME`（缺省 `~/.config`）`/dsh-agent-bridge/bridge-token.txt`
6. `%LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt`（仅 Windows）

扩展侧从自己的 `chrome.runtime.getURL()` 读 `bridge-token.txt`，随扩展目录分发。

---

## 安全模型

- relay 只监听 `127.0.0.1:9231`，不对外网开放。
- `/cmd`、`/poll`、`/result` 全部要求 `Authorization: Bearer <token>`（常量时间比较）。
- `/poll`、`/result` 若带 `Origin`，必须是 `chrome-extension://[a-p]{32}`；Chromium 在 host-permission 请求里可能省略 `Origin`，服务端允许缺省。
- `/cmd` 拒绝任何浏览器 `Origin` 头——网页无法直接驱动 bridge。
- CORS 仅对扩展 Origin 回显，不再是 `*`。请求体上限 32 MB（满足全页高 DPI 截图回传），待执行队列上限 256 条，超限返回 503。
- 扩展用 `chrome.debugger`（等价 CDP）操作真实标签页；`cookies` 只回域名/名称/长度，**不返回 cookie 值**；快照省略密码框的值。

---

## 工具一览（32 个）

| 类别 | 工具 |
| --- | --- |
| 标签页 | `browser_tabs` `browser_open`（支持 `waitUntil`） `browser_close` `browser_activate` `browser_goto`（支持 `waitUntil`） `browser_reload`（支持 `waitUntil`） `browser_history`（前进/后退） |
| 读取 | `browser_text` `browser_html` `browser_eval` `browser_snapshot`（含 `diff`、Shadow DOM 穿透） `browser_frames` |
| 交互 | `browser_click`（含双击/组合键） `browser_click_at`（含双击/组合键） `browser_type`（支持 `clear: false` 追加） `browser_key`（含 `modifiers` 组合键） `browser_scroll` `browser_select_option` `browser_check` `browser_hover` `browser_context_click` `browser_upload` `browser_drag` |
| 等待与弹窗 | `browser_wait_for`（selector 含 Shadow DOM / text / url / expression，支持 iframe） `browser_dialog`（处理 alert/confirm/prompt/beforeunload 及自动策略） |
| 采集与诊断 | `browser_shot`（全页 / `clip` / PNG·JPEG·WebP） `browser_cookies` `browser_console` `browser_network` |
| 批量 | `browser_batch`（单次中继往返顺序执行多步，失败即停并回报具体错误） |
| 维护 | `browser_ping`（relay 与扩展端到端连通性及 RTT 自检） `browser_detach` |

`browser_close` 需要 `confirm: true`；`browser_snapshot` 的 `text: true` 会附标题、标签与表头上下文；支持 DOM 操作与定位的工具（`snapshot`、`text`、`html`、`wait_for`、`click`、`type`、`select_option`、`check`、`hover`、`context_click`、`upload`、`drag`、`eval`、`batch`）均支持 `frameId`/`frameUrl`/`frameIndex` 深入操作跨域 iframe。

---

## 接入其他 Agent（通用 MCP stdio 服务）

仓库内置零依赖 MCP 服务 `mcp-server/index.mjs`（仅使用 Node.js 内置模块，无需 `npm install`），可将全部 32 个 `browser_*` 工具直接暴露给 Claude Code、Cursor、Windsurf、Codex CLI、Gemini CLI、Cline、Zed、OpenCode 等任意支持 MCP 的 Agent。

一键生成带本机绝对路径的 MCP 配置（支持 `--preset core` 仅暴露 12 个核心工具以节省上下文 Token）：

```bash
node mcp-server/index.mjs --print-config
# 精简 12 工具模式（省 Token）：
node mcp-server/index.mjs --print-config --preset core
# 或通过安装脚本：
./install/install-unix.sh --mcp-config --preset core
```

将输出的 `mcpServers` 配置粘贴到对应客户端的 MCP 配置文件即可使用（共享同一个本地 relay 与 Chrome 扩展登录态）。

### 轻量 CLI（终端调试 / Shell 类 Agent）

```bash
node scripts/cli.mjs ping
node scripts/cli.mjs tabs --json
node scripts/cli.mjs snapshot --filter "登录"
node scripts/cli.mjs click 12
node scripts/cli.mjs shot --full --format jpeg --quality 80
node scripts/cli.mjs call cookies '{"filter":"github.com"}'
```

DSH 插件、MCP Server 与 CLI 均复用同一个共享核心 `dsh-agent-bridge/lib/core.js`。

---

## 卸载

- **macOS / Linux**：直接运行 `./install/install-unix.sh --uninstall`，再在 `chrome://extensions` 移除扩展并从 DSH profile 移除 bundle。
- **Windows**：直接运行 `powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1`（或 `install\install-windows.ps1 -Uninstall`），会自动停止中继、移除开机自启、清理 token 与安装目录（保护源码目录不被误删）；最后在 `chrome://extensions` 移除扩展即可。

---

## 依赖说明

`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 是 peer 依赖，由 DSH 宿主提供，仓库内不 vendoring。因此本包不能在普通 Node 进程中直接 `import`；用 DSH 加载，或运行 `node scripts/check.mjs` 做语法、Schema 与本地中继集成验证。
