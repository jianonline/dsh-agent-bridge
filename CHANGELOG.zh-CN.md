# 更新日志（Changelog）

本文件记录 **dsh-agent-bridge** 的所有重要变更。  
English changelog: [CHANGELOG.md](CHANGELOG.md)

## [1.8.1] - 2026-12-07

### 修复（Fixed）
- **B1 后台标签页合成输入（`background.js`）**：新增 `ensureInputReady()`，在输入操作前激活后台标签页、聚焦或恢复窗口，并最多等待 2 秒直至页面可见；返回激活状态或警告。
- **B2 macOS Meta 快捷键（`background.js`）**：为 Cmd+A/C/V/X/Z/Y 增加 CDP 编辑命令（`selectAll`、`copy`、`paste`、`cut`、`undo`、`redo`），并将 Cmd+Shift+Z 映射为 redo。
- **B3 HTML5 拖放（`background.js`）**：当拖动起点为 draggable 元素或指定 `mode: "html5"` 时，使用合成的 `DataTransfer` 与 `DragEvent`；默认仍使用 mouse 拖动。
- **B4 JavaScript 对话框竞态（`background.js`）**：新增 `withDialogOpened()`，通过监听对话框打开事件与操作竞速；对 `No dialog is showing` 每 200 ms 重试、最长 1.8 秒；batch 遇到弹窗时停止，并将后续步骤标记为 `skipped`。
- **B5 `browser_batch` 结果回传（`lib/index.js`）**：新增 `buildBatchResults`，回传每步 `eval` 的 data 与 `wait_for` 的 `met`/`waitedMs`，并在文本摘要中显示 eval 短值与 wait 状态。
- **N1 `browser_snapshot` reset/file 输入命名（`background.js`）**：为没有显式标签的 reset 按钮与 file 输入补充可读名称。
- **N2 `browser_wait_for` 非法选择器（`background.js`）**：非法 CSS 选择器现在立即失败，不再持续轮询至超时。
- **N3 `browser_upload` 非 file 输入报错（`background.js`）**：将原始错误替换为清楚、易读的提示。

## [1.8.0] - 2026-12-06

### 修复（Fixed）
- **修复 `browser_snapshot` 模板字符串正则转义严重 Bug 及纯空白回退失效（`background.js`）**：`v1.7.0` 中模板字符串内的 `.replace(/\s+/g, " ")` 未做双重转义，实际在页面中变成了 `.replace(/s+/g, " ")`（会误删元素名里的小写 `s`）；现已修复为 `/\\s+/g`，并改为逐项 `clean()` 判断，彻底解决含换行空白的图标按钮无法回退到 `img[alt]` / `placeholder` / `title` 的问题。
- **修复 `browser_batch` 中 `wait_for` 超时未中断后续步骤（`background.js`）**：此前 `wait_for` 返回 `met: false` 仍会被标记为 `ok: true` 并继续执行后续点击/输入；现改为立即抛错（附带超时时间与 `lastError`）并安全终止批处理。
- **修复中继非对象 JSON 请求体导致 500（`server.py`）**：在 `_body()` 中校验 `/cmd`、`/result` 请求体必须为 JSON 对象（`dict`），数组或原始值统一返回 `400`。
- **增强 `callBridge` 非 JSON 响应错误提示（`dsh-agent-bridge/lib/core.js`）**：当端口被其他服务占用返回 HTML/纯文本时，明确提示 HTTP 状态码与响应片段，避免抛出晦涩的 `SyntaxError`。

### 新增（Added）
- **Windows 一键卸载脚本（`install/uninstall-windows.ps1`）与安装脚本能力对齐（`install/install-windows.ps1`, `start-bridge.cmd`）**：
  - 新增独立一键卸载脚本 `install/uninstall-windows.ps1`（支持 `-Dest`、`-KeepFiles`、`-KeepToken` 及 `DSH_AGENT_BRIDGE_PORT`）：安全停止已校验的 `server.py` 进程、移除开机自启 `agent-bridge.vbs`、清理 `%LOCALAPPDATA%\dsh-agent-bridge` token 目录并删除安装目录（内置 `.git` 源码仓库保护，绝不误删源码目录）。
  - 升级 `install/install-windows.ps1` 补齐与 macOS/Linux 一致的 `-Uninstall`、`-Status`、`-McpConfig`、`-Preset full|core` 及 `DSH_AGENT_BRIDGE_PORT`/`DSH_AGENT_BRIDGE_PYTHON` 支持，并在 `robocopy` 中排除 `__pycache__` 与 `deployment.txt`。
- **新增自动化回归防护（`scripts/check.mjs`）**：新增 `background.js` 模板字符串未转义 `/\s+/` 静态扫描、Windows 卸载脚本存在性校验，以及 `POST /cmd` 非对象 JSON 返回 `400` 的实时测试。

## [1.7.0] - 2026-12-06

### 修复（Fixed）
- **修复 `browser_snapshot` 图标按钮/链接缺名与空白噪声（`background.js`）**：折叠元素 `name` 中的多余换行与连续空白，并在文本与 ARIA 标签均为空时自动回退读取子级 `img[alt]`。
- **修复 `browser_wait_for` 超时吞错（`background.js`, `lib/index.js`, `mcp-server/index.mjs`）**：轮询期间捕获并保留 `lastError`（如非法 CSS 选择器或 `expression` 抛错），超时后在返回信息中直接提示具体错误原因。
- **修复裁剪截图 `clip` 负坐标与极端缩放报错（`background.js`）**：将 `clip.x`/`clip.y` 钳制为 `>= 0`（避免部分滚出视口的元素触发 CDP 异常），并将 `clip.scale` 限制在 `[0.25, 4]`。
- **修复 CLI 整数参数静默变 `NaN`（`scripts/cli.mjs`）**：为 `--tab`、`--max`、`--ref`、`--quality` 增加严格整数校验（`parseIntOpt`），非法输入立即报错退出。

### 新增（Added）
- **MCP 精简工具集 `--preset core`（`mcp-server/index.mjs`, `install/install-unix.sh`）**：支持 `--preset full|core`（及环境变量 `DSH_AGENT_BRIDGE_MCP_PRESET`），在保留默认全部 32 个工具（`full`）的基础上，可选仅暴露 12 个高频核心工具（`core`）以显著节省大模型上下文 Token；同步支持 `--print-config --preset core` 与 `install-unix.sh --mcp-config --preset core`。
- **扩充自动化测试（`scripts/check.mjs`）**：新增 `--preset core`（12 工具）实测、`--print-config --preset core` 断言与 CLI 非法整数参数拒绝校验。

### 变更（Changed）
- **深化共享核心复用（`dsh-agent-bridge/lib/index.js`, `mcp-server/index.mjs`）**：DSH 插件与 MCP Server 的 `browser_shot` 和 `browser_batch` 统一复用 `dsh-agent-bridge/lib/core.js` 中的 `parseShotFormat`、`saveScreenshot` 与 `normalizeBatchSteps`。

## [1.6.0] - 2026-12-06

### 新增（Added）
- **共享核心模块（`dsh-agent-bridge/lib/core.js`）**：将与宿主框架无关的 token 查找、`callBridge`、`probeHealth`、`KEY_MAP`/`resolveKey`/`resolveModifiers`、`tabSelector`/`frameSelector`、`clip`、`normalizeBatchSteps` 与截图保存逻辑统一抽离至 `dsh-agent-bridge/lib/core.js`（位于 bundle 内部，保证 DSH 拷贝部署时 100% 自包含），供 DSH 插件、MCP Server 与 CLI 三端共用。
- **零依赖轻量 CLI（`scripts/cli.mjs`）**：新增命令行入口，支持 `health`、`ping`、`tabs`、`snapshot`、`text`、`goto`、`open`、`history`、`click`、`type`、`key`、`shot`、`eval` 及通用 `call <action> [jsonParams]`（全命令支持 `--json` 输出），便于终端日常排障与具备 Shell 能力的 Agent 直接调用。
- **端到端 CLI 集成测试（`scripts/check.mjs`）**：新增 `core.js` 与 `cli.mjs` 语法校验，以及针对实时 `server.py` 的 `cli.mjs health` 与 `ping --json` 往返测试。

### 变更（Changed）
- 重构 `dsh-agent-bridge/lib/index.js` 与 `mcp-server/index.mjs` 复用 `core.js`，消除了约 450 行重复客户端代码。

## [1.5.0] - 2026-12-06

### 修复（Fixed）
- **MCP 配置稳定 Node 路径（`mcp-server/index.mjs`）**：修复 `--print-config` 与 `install-unix.sh --mcp-config` 在 macOS Homebrew 环境下输出带版本号的 `/opt/homebrew/Cellar/node/X.Y.Z/bin/node` 路径（`brew upgrade node` 后失效）的问题，改为优先输出稳定软链 `/opt/homebrew/bin/node` 或 `/usr/local/bin/node`。
- **修复 `browser_snapshot` 对 `<input type="submit|button|reset">` 命名缺失与过滤遗漏（`background.js`）**：当按钮类 `<input>` 无 `innerText`/`aria-label` 时自动回退取 `e.value` 作为名称，并将 `n.value` 纳入 `filter` 匹配字段。
- **去除复选框/单选框的 `value="on"` 噪声（`background.js`）**：`browser_snapshot` 不再为 `checkbox`/`radio` 输出误导性的默认 `value="on"`。
- **下拉框标签空白归一化（`background.js`）**：`browser_select_option` 按可见文本匹配 `<option>` 时自动折叠内部换行与连续空白。
- **MCP stdout 断开防护（`mcp-server/index.mjs`）**：为 `process.stdout` 增加 `EPIPE` 监听，防止客户端断开时产生未捕获异常。

### 新增（Added）
- **MCP `browser_shot` 内联图片回传（`mcp-server/index.mjs`）**：保存截图文件的同时自动附带标准 MCP `{ type: "image", data, mimeType }` 内容块（可通过 `inlineImage: false` 关闭，单张上限 4 MB），MCP 客户端一步即可直接看图。
- **完善中英文项目文档**：新增 GitHub 主页 `README.md`、中文更新日志 `CHANGELOG.zh-CN.md`、双语发版说明 `RELEASE_NOTES.md`，并在 `scripts/check.mjs` 中新增 `--print-config` 防 Cellar 路径回归断言。

## [1.4.0] - 2026-12-06

### 新增（Added）
- **零依赖通用 MCP stdio 服务（`mcp-server/index.mjs`）**：基于 Node.js 内置模块实现标准 Model Context Protocol（JSON-RPC 2.0），将全部 32 个 `browser_*` 工具暴露给 Claude Code、Cursor、Windsurf、Codex CLI、Gemini CLI、Cline、Zed、OpenCode 等任意 MCP Agent，无需 `npm install`；支持 `--print-config`、`--version`、`--help`。
- **安装脚本 `--mcp-config` 选项（`install/install-unix.sh`）**：一键打印带本机绝对路径的 `mcpServers` JSON 配置，并自动赋予 `mcp-server/index.mjs` 可执行权限。
- **端到端 MCP 集成测试（`scripts/check.mjs`）**：新增实时拉起 `server.py` + `mcp-server/index.mjs` 的 stdio JSON-RPC 集成测试，覆盖 `initialize`、32 个 `tools/list` 校验、`browser_ping` 完整往返与未知工具 `-32602` 错误处理。

## [1.3.0] - 2026-12-06

### 修复（Fixed）
- **同 Tab 严格 FIFO 入队与 `inflightCount` 防泄漏（`background.js`）**：在 `pollLoop` 中 `await enqueueCommand(cmd)` 完成 <1ms 的 `pickTab` 键解析再入队，消除微任务乱序竞态并防止异常时计数泄漏。
- **Shadow DOM 跨边界 `aria-hidden` 过滤（`background.js`）**：用沿 `parentElement` 与 `getRootNode().host` 逐层穿透的 `isAriaHidden()` 替代 `e.closest('[aria-hidden="true"]')`。
- **`batch` 中 `click_at` 补齐双击与组合键透传（`background.js`）**：转发 `clickCount` 与 `modifiers`。
- **CDP Cookie 读取前向兼容（`background.js`）**：`Network.getAllCookies` 失败时自动回退至 `Storage.getCookies`。

## [1.2.0] - 2026-12-06

### 修复（Fixed）
- **同 Tab 命令队列键消歧（`background.js`）**：入队前先通过 `pickTab` 解析真实 `tabId`，避免 `"active"`/`match` 与显式 `tabId` 落入不同队列并发乱序。
- **全工具 CSS 选择器统一穿透 Shadow DOM（`background.js`）**：统一使用 `__qDeep` 覆盖 `click`/`hover`/`contextClick`/`type`/`select`/`check`/`upload`/`shot(clip.selector)`/`waitFor`。
- **长轮询期间 `/health` 在线状态准确追踪（`server.py`）**：新增 `_active_polls` 实时计数并在 `/health` 暴露 `activePolls`，避免长轮询超过 30 秒时误报离线。
- **`browser_cookies` 支持 Tab 定位（`lib/index.js`）**：补齐 `tabId`/`match` 参数。

### 新增（Added）
- **原生历史导航（`browser_history`）**：基于 `chrome.tabs.goBack`/`goForward` 支持前进/后退与 `waitUntil: "load"`（工具总数达 32 个）。
- **双击与组合键点击**：`browser_click` / `browser_click_at` / `browser_batch` 支持 `clickCount: 2` 与 `modifiers`。
- **追加输入模式**：`browser_type` / `browser_batch` 支持 `clear: false` 在末尾追加文本。
- **新开标签等待加载**：`browser_open` 支持 `waitUntil: "load"`。
- **截图格式与压缩**：`browser_shot` 支持 `format`（`png`/`jpeg`/`webp`）与 `quality`（1–100）。

## [1.1.0] - 2026-12-06

### 修复（Fixed）
- **解除 `pollLoop` 队头阻塞与 JS 弹窗死锁（`background.js`）**：改为有界并发派发（上限 16），同 Tab 串行、跨 Tab 并行，控制/诊断类指令（`dialog`/`tabs`/`ping`/`detach`/`console`/`network`）旁路即时执行。
- **补齐 `wait_for`/`text`/`html` 的 iframe 与 Shadow DOM 支持（`background.js`, `lib/index.js`）**。
- **零尺寸点击目标防护（`background.js`）**：宽高 `<= 0` 时报错而非误点 `(0, 0)`。
- **导航 `waitUntil` 竞态修复（`background.js`）**：跟踪 `loading -> complete` 状态转换与目标 URL，防止旧页面假阳性返回。
- **中继队列有界保护与 `_ts` 内部字段防泄漏（`server.py`）**：队列上限 256（满返回 503），返回响应前剔除 `_ts`。

### 新增（Added）
- **macOS 安装体验全面升级（`install/install-unix.sh`, `start-bridge.sh`, `INSTALL.md`）**：自动探测 Apple Silicon / Intel Homebrew 与 python.org Python 3.8+；改用 `plistlib` 生成 XML 安全的 `launchd` plist 并启用 `KeepAlive`；新增 `--status`、`--uninstall`、`--dsh-profile`、`--open-ext`。
- **端到端连通性自检工具（`browser_ping`）**：一次返回 relay 版本、扩展连接状态与 RTT。

## [1.0.0] - 2026-12-06

### 修复（Fixed）
- 修复 `tokenCandidates()` 源码路径查找、安装脚本同步用户配置目录与扩展 token `600` 权限、以及 `launchd`/`systemd` 启动竞态。
- 将 `browser_batch` 收口到扩展端单次调用，修复小写不可达分支、失败错误渲染与 `wait_for` 动态超时。
- 用 `evaluateHandleIn` + `DOM.getContentQuads({ objectId })` 修复跨域 iframe 坐标定位并消除 DOM 属性污染。
- 为 `server.py` 增加超时孤儿命令自动丢弃与 `wait` 参数合法性裁剪。
- 修复 `browser_snapshot` 先过滤再截断、`diff: true` 首次建立基线语义，并将 `disabled`/`readonly`/`expanded` 纳入签名。
- 修复 `Space`/`Enter` 键盘 `text` 载荷、空串 `""` 清空输入框、裁剪截图 `captureBeyondViewport` 与截图文件名防重名。

### 新增（Added）
- 新增 `browser_dialog`、`browser_console`、`browser_network`、`browser_detach`。
- 新增 Shadow DOM 穿透、`browser_key` 组合键 `modifiers`、`goto`/`reload` 的 `waitUntil`、扩展图标 `ON`/`OFF` 角标、`/health` 的 `extensionConnected` 字段及 `scripts/check.mjs` 实时中继集成测试。

## [0.4.0] - 2026-12-06
- 新增跨平台 `scripts/check.mjs` 语法与 Schema 校验、线程安全状态锁、32 MB 请求体上限、跨 frame 支持及 Windows/Unix 一键安装脚本。
