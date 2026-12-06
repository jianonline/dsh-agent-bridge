# DSH Agent Bridge — 安装与使用说明

版本：DSH bundle `0.4.0` / Chrome extension `1.3.0` / relay `0.4.0`

本仓库保存完整的 DSH Agent Bridge：DSH 工具插件、本地 command relay、Chrome MV3 扩展与启动/安装脚本。
仓库是私有的，**鉴权 token 不入库**——每台机器安装时自行生成。

---

## 一键安装与升级

三平台脚本都会：生成（或复用）本地 token → 自动停止旧版 relay 并启动新进程 → 注册开机/登录自启 → 打印要加载的扩展目录。拉取仓库更新后直接重新运行安装脚本即可完成原地升级。

### Windows 11（10 / Server 同样适用）

```powershell
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1
```

默认装到 `%LOCALAPPDATA%\DSH-Agent-Bridge`，自启写 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\agent-bridge.vbs`。

```powershell
# 指定目录 / 不注册自启 / 先不启动
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Dest "D:\Tools\DSH-Agent-Bridge"
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -NoAutostart
powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -NoStart
```

### macOS

```bash
./install/install-unix.sh
```

自启写 `~/Library/LaunchAgents/com.dsh.agent-bridge.plist`（launchd，登录时启动）。
安装到别处：`./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge`。

### Linux

```bash
./install/install-unix.sh
```

自启优先用 `systemd --user`（`~/.config/systemd/user/dsh-agent-bridge.service`），没有用户会话 systemd 时回落 XDG autostart（`~/.config/autostart/dsh-agent-bridge.desktop`）。
若希望未登录也常驻：`loginctl enable-linger $USER`。

```bash
./install/install-unix.sh --dest ~/apps/DSH-Agent-Bridge --no-autostart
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
   chmod 600 chrome-cdp/agent-bridge/bridge-token.txt
   ```

   token 至少 40 字符，仅本机保存；`.gitignore` 已排除 `bridge-token.txt`。不要提交、打印或分享。

2. **启动 relay**

   Windows：`start-agent-bridge.cmd`
   macOS/Linux：`./start-bridge.sh`

   脚本幂等：已在 `127.0.0.1:9231` 监听就直接退出，不会重复启动。自检：

   ```
   curl http://127.0.0.1:9231/health
   ```

3. **加载 Chrome 扩展**

   `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选
   `chrome-cdp/agent-bridge/extension`。升级扩展代码后点击卡片右下角刷新按钮（↻）重载即可。

   根目录的 `manifest.json` 只是兼容别名（指向同一个 worker），**不要**把它和嵌套目录同时加载。

4. **接入 DSH**

   把 `dsh-agent-bridge/` 作为 bundle 装进 DSH profile（`dsh plugin --profile <name> add <path>` 或写入 profile `package.json` 的 dependencies + bundles），重启 DSH 让 26 个 `browser_*` 工具注册生效。

---

## token 查找顺序

relay 与 DSH 插件都会按下列顺序找第一个可读的 `bridge-token.txt`，因此同一份包在 Windows / macOS / Linux 上无需改路径：

1. `$DSH_AGENT_BRIDGE_TOKEN_FILE` 指向的文件
2. 包根目录 `bridge-token.txt`
3. 包内 `chrome-cdp/agent-bridge/bridge-token.txt`（整包部署）
4. `$XDG_CONFIG_HOME`（缺省 `~/.config`）`/dsh-agent-bridge/bridge-token.txt`
5. `%LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt`（仅 Windows）

扩展侧从自己的 `chrome.runtime.getURL()` 读 `bridge-token.txt`，随扩展目录分发。

---

## 安全模型

- relay 只监听 `127.0.0.1:9231`，不对外网开放。
- `/cmd`、`/poll`、`/result` 全部要求 `Authorization: Bearer <token>`（常量时间比较）。
- `/poll`、`/result` 若带 `Origin`，必须是 `chrome-extension://[a-p]{32}`；Chromium 在 host-permission 请求里可能省略 `Origin`，服务端允许缺省。
- `/cmd` 拒绝任何浏览器 `Origin` 头——网页无法直接驱动 bridge。
- CORS 仅对扩展 Origin 回显，不再是 `*`。请求体上限 32 MB（满足全页高 DPI 截图回传）。
- 扩展用 `chrome.debugger`（等价 CDP）操作真实标签页；`cookies` 只回域名/名称/长度，**不返回 cookie 值**；快照省略密码框的值。

---

## 工具一览（26 个）

| 类别 | 工具 |
| --- | --- |
| 标签页 | `browser_tabs` `browser_open` `browser_close` `browser_activate` `browser_goto` `browser_reload` |
| 读取 | `browser_text` `browser_html` `browser_eval` `browser_snapshot`（含 `diff`）`browser_frames` |
| 交互 | `browser_click` `browser_click_at` `browser_type` `browser_key` `browser_scroll` `browser_select_option` `browser_check` `browser_hover` `browser_context_click` `browser_upload` `browser_drag` |
| 等待 | `browser_wait_for`（selector / text / url / expression，多条件 AND，页面内轮询） |
| 采集 | `browser_shot`（全页 / `clip` 区域或单元素） `browser_cookies` |
| 批量 | `browser_batch`（一次调用顺序执行多步，失败即停并回报已完成的步数） |
| 维护 | `browser_ping` `browser_detach` |

`browser_close` 需要 `confirm: true`；`browser_snapshot` 的 `text: true` 会附标题、标签与表头上下文；支持 DOM 操作与定位的工具（`snapshot`、`click`、`type`、`select_option`、`check`、`hover`、`context_click`、`upload`、`drag`、`eval`、`batch`）均支持 `ref`（来自 snapshot）或 `selector`，并可通过 `frameId`/`frameUrl`/`frameIndex` 深入操作跨域 iframe。

---

## 卸载

1. `chrome://extensions` 移除 DSH Agent Bridge。
2. 停 relay：Windows 结束监听 `127.0.0.1:9231` 的 `pythonw.exe` 进程；macOS `launchctl bootout gui/$(id -u)/com.dsh.agent-bridge`；Linux `systemctl --user disable --now dsh-agent-bridge`。
3. 删除自启项与安装目录。
4. 从 DSH profile 移除 `dsh-agent-bridge` bundle。

---

## 依赖说明

`@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 是 peer 依赖，由 DSH 宿主提供，仓库内不 vendoring。因此本包不能在普通 Node 进程中直接 `import`；用 DSH 加载，或用 `node --check` 做语法校验。
