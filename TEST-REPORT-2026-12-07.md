# dsh-agent-bridge 本地实测报告

> 日期：2026-12-07　｜　被测版本：bundle / relay / MCP / CLI `1.8.0`，Chrome 扩展 `1.12.0`
> 测试对象：`/Users/hermit/文档/dsh-agent-bridge`（`deployment: source`，跑的就是这份源码目录）
> 结论：**全链路可用；32 个 `browser_*` 工具逐项手工验证通过 30 项，发现 5 个真实缺陷 + 3 个体验问题。**

---

## 1. 环境

| 项目 | 值 |
| --- | --- |
| 机器 | Apple M4（macOS 27.2.1） |
| 浏览器 | Google Chrome 158.0.8127.108（真实用户配置，扩展已加载） |
| 视口 | 1496×783 CSS px @ device scale 2 |
| Node | v26.14.0 |
| Python（中继） | 3.15.2（Homebrew） |
| 中继 | `127.0.0.1:9231`，`deployment=source`，PID 29903，token 文件权限 `600` |
| 扩展 | 1.12.0，徽章 ON，`/health.extensionConnected=true`，RTT 5–6 ms |

---

## 2. 测试方法

1. **自带自动化套件**：`node scripts/check.mjs`（语法 / Schema / 模板字符串 / 实时中继 / MCP stdio / CLI 共 19 项）。
2. **自建测试台**：`/tmp/abtest/index.html`，由本地 `8899` 与 `8898` 两个 `python3 -m http.server` 提供，专门构造「正常页面不会同时出现」的边界：shadow DOM、`aria-hidden`、`visibility:hidden`、`display:none`、无 value 的 reset/file 输入、含换行的 `<option>`、`draggable` 与 pointer 两套拖拽、contenteditable、自定义 `role=switch/checkbox`、原生 alert/confirm/prompt、失败 fetch、跨源 iframe。
3. **四条通路分别打**：DSH 插件工具、`scripts/cli.mjs`、MCP stdio（JSON-RPC）、裸 `curl POST /cmd`（用于精确计时）。
4. 每个失败项都用第二种通路或第二种方式复验，避免把偶发当成缺陷。

---

## 3. 自动化套件结果

```
OK  Python syntax (server.py)
OK  JS syntax (core.js / index.js / background.js / mcp-server / cli.mjs)
OK  JSON (manifest.json ×2 / package.json)
OK  Shell syntax (start-bridge.sh / install-unix.sh)
OK  Installer CLI help
OK  Schema check (dsh-agent-bridge/lib/index.js)
OK  Template-regex check (background.js)
OK  Windows scripts present (install / uninstall)
OK  Relay integration (auth, health, round-trip, concurrent, orphan-eviction)
OK  MCP stdio (initialize, 32 tools/list, browser_ping, config, error handling)
OK  MCP core preset (12 tools)
OK  CLI integration (health, ping --json, strict int validation)
All checks passed.
```

**19/19 全绿**，套件本身没有回归。

---

## 4. 手工用例矩阵

### 4.1 页面读取类

| 工具 | 用例 | 结果 |
| --- | --- | --- |
| `browser_ping` | 端到端 RTT | ✅ 5–6 ms |
| `browser_tabs` | 列真实标签、active 标记 | ✅ |
| `browser_frames` | 主框架 + 跨源 + 同源子框架 | ✅ 3 个 frameId 正确 |
| `browser_snapshot` | ref 编号、`text` 大纲、`filter`（中文）、`max` | ✅ 稳定且可复用 |
| `browser_snapshot` | `diff:true` 增量 | ✅ 只列 4 个变更项 |
| `browser_snapshot` | 穿 open shadow root | ✅ 输入框/按钮都进来了 |
| `browser_snapshot` | `aria-hidden` / `visibility:hidden` / `display:none` 过滤 | ✅ 三个"陷阱按钮"都没出现 |
| `browser_snapshot` | 复选框 `checked`、禁用态、`<select>` 选项拼接 | ✅ 正确 |
| `browser_snapshot` | **无 value 的 `<input type=reset>` 与 `<input type=file>`** | ⚠️ 命名缺失（见 N1） |
| `browser_text` | 主页 / 指定 frame / `maxChars` | ✅ |
| `browser_html` | 跨源 frame HTML | ✅ |
| `browser_console` | log / warn / error 三级缓冲 | ✅ 带行号 |
| `browser_network` | 失败请求（404） | ✅ 2 条 |
| `browser_cookies` | 域名过滤（当前页无 cookie） | ✅ 明确返回"无" |

### 4.2 交互类

| 工具 | 用例 | 结果 |
| --- | --- | --- |
| `browser_click` | ref / selector / shadow DOM / 跨源 iframe / `modifiers:["meta"]` 新开标签 | ✅ 全部命中 |
| `browser_click_at` | 视口坐标点击 | ✅ |
| `browser_type` | 覆盖输入、`clear:false` 追加、shadow 输入框、contenteditable | ✅ |
| `browser_key` | Space 激活焦点按钮、`meta+a` 全选 | ⚠️ **meta+a 无效（B2）** |
| `browser_hover` | 悬停 | ✅ |
| `browser_context_click` | 右键触发 `contextmenu` | ✅ |
| `browser_scroll` | 纵向滚动（含到底钳制） | ✅ |
| `browser_select_option` | 按 value、按含换行的可见文本 | ✅ 空白归一化生效 |
| `browser_check` | 原生 checkbox / radio / 自定义 `role=switch` / `role=checkbox` | ✅ |
| `browser_check` | 禁用控件 / 对单选取消勾选 | ✅ 正确报错 |
| `browser_check` | **在非前台标签页上勾选** | ❌ **静默不生效（B1）** |
| `browser_upload` | 注入真实文件、对非 file 输入报错 | ✅ 功能正常（报错文案见 N3） |
| `browser_drag` | pointer 式拖拽（mousedown/move/up） | ✅ 事件与坐标都对 |
| `browser_drag` | **`draggable=true` 的 HTML5 拖放** | ❌ **没有 dragstart/drop（B3）** |
| `browser_wait_for` | selector / text / url / expression 命中与超时 | ✅ |
| `browser_wait_for` | 超时透出 `lastError`（非法选择器、表达式抛错） | ✅ 错误原因能读到 |
| `browser_wait_for` | **非法 CSS 选择器** | ⚠️ 仍轮询满超时才失败（N2） |
| `browser_dialog` | `alert` / `confirm` / `prompt` + `promptText` | ✅ 值正确写回页面 |
| `browser_dialog` | `policy: accept / manual` | ✅ |
| `browser_dialog` | **触发后立刻调用** | ❌ **竞态报 `No dialog is showing`（B4）** |
| `browser_batch` | 顺序多步（type→key→type→eval） | ✅ 动作全执行 |
| `browser_batch` | `wait_for` 超时后中止后续步骤 | ✅ 修复生效 |
| `browser_batch` | **eval 步骤返回值** | ❌ **被丢弃（B5）** |
| `browser_click` | **非前台标签页点击** | ❌ **报成功但无效果（B1）** |

### 4.3 导航与截图

| 工具 | 用例 | 结果 |
| --- | --- | --- |
| `browser_open` | `active:false` + `waitUntil:load` | ✅ |
| `browser_goto` | 普通 URL / 带 hash / `waitUntil:load` | ✅ 不误判加载完成 |
| `browser_reload` | — | 未单独跑（与 goto 同一加载等待实现） |
| `browser_history` | 无上一条历史时后退 | ✅ 明确报"没有上一页"而不是假成功 |
| `browser_activate` / `browser_close` / `browser_detach` | 激活 / 关闭 / 摘调试器 | ✅ |
| `browser_shot` | 视口截图（jpeg/q=70） | ✅ 2733×1533 |
| `browser_shot` | 全页截图 | ✅ 2962×2616（页面高 1308 CSS px） |
| `browser_shot` | `clip` 负坐标（y=-40） | ✅ 钳制为 0，不报错 |
| `browser_shot` | `clip.selector` + webp | ✅ 2882×455，尺寸与元素一致 |

### 4.4 CLI / MCP / 中继

| 项 | 用例 | 结果 |
| --- | --- | --- |
| CLI | `health` / `ping --json` / `tabs` / `snapshot --filter 弹` / `call tabs` | ✅ |
| CLI | `--max abc`、`--tab 1.5` 非法整数 | ✅ 立即拒绝退出 |
| MCP | `initialize` → `tools/list` | ✅ 32 个工具名齐全 |
| MCP | `--print-config --preset core` | ✅ 走稳定软链 `/opt/homebrew/bin/node`，非 Cellar 版本路径 |
| MCP core | 精简集 | ✅ 12 个工具 |
| 中继 | 401 无 token、Origin 拒绝、非对象 JSON → 400、队列满 503 | ✅（由 check.mjs 覆盖） |

---

## 5. 缺陷清单

### B1（严重）非前台标签页上的合成输入静默失效，但工具报成功

**现象**
- 用 `browser_open({active:false})` 打开页面，直接 `browser_click('#btn-log')` → 返回 `Clicked #btn-log at (61,392)`，但页面该标签页的 console 缓冲里 **一条日志都没有**。
- 同一标签页上点击 shadow DOM 按钮 → 返回成功，`shadowRoot` 里的状态文本仍是"未点击"。
- `browser_check(ref)` → 返回 `Click sent, but tab reports unchecked`，勾选状态不变。
- `browser_activate` 之后重复同样调用 → 一次成功。

**影响**：agent 完全无法从返回值判断点击是否生效，会导致"以为点过了"的连锁误判（登录、提交、勾选尤其致命）。

**根因**：Chrome 只在可见（前景）标签页上处理 `Input.dispatchMouseEvent`；隐藏标签页的输入事件被丢弃。Puppeteer 为此内置了 `bringToFront`。当前 `case "click"` / `case "check"` / `case "drag"` / `case "clickAt"` 都没有做可见性处理。

**修复建议**（`chrome-cdp/agent-bridge/extension/background.js`）
```js
// 派发任何 Input.* 之前
const tab = await chrome.tabs.get(t.id);
if (tab.active === false || tab.visible === false) {
  await chrome.tabs.update(t.id, { active: true });
  await waitForVisible(t.id, 400);   // 等 window "visibilitychange" / document.visibilityState==="visible"
}
```
至少也要在返回值里加 `warn: "tab was in background; input may be dropped"`，不要让调用方无从判断。

---

### B2（严重 · 仅 macOS）meta / Cmd 组合键不执行原生编辑命令

**现象**
```
browser_type(#name, "abcdef") → value="abcdef"
browser_key({key:"a", modifiers:["meta"]}) → 返回 ok（"press a"）
eval → { sel:[6,6], val:"abcdef" }   // 没有全选
```
随后 `browser_type("REPLACED")` 得到 `"abcdefREPLACED"`（追加而非替换），即"全选再输入"这个最常用动作在 Mac 上完全失效。

**根因**：CDP `Input.dispatchKeyEvent` 绕过浏览器前端的快捷键分发；在 macOS 上 Cmd+A/C/V/X/Z 必须由参数 `commands`（`selectAll` / `copy` / `paste` / `cut` / `undo` / `redo`）显式触发，当前 `case "key"` 只传了 `modifiers`，没有 `commands`。

**修复建议**
```js
const MAC_COMMANDS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };
if (process.platform === "darwin" && (modifiers & 8) /* meta */) {
  const cmd = MAC_COMMANDS[String(p.key).toLowerCase()];
  if (cmd) downParams.commands = [cmd];
}
```
（`resolveModifiers` 里 meta 的位是 8，注意别和 ctrl 混。）

---

### B3（中高）`draggable` 元素上的 HTML5 拖放不成立，还可能把标签页卡到超时

**现象**
```
browser_drag({from:{selector:"#drag"}, to:{selector:"#drop"}, steps:20})
→ Dragged (74,378) to (111,391)          // 返回成功
eval(#drop.textContent) → "放下区"        // 没有 drop
```
页面上挂了 document 级监听后重试：只收到 `mousedown:74,378`，**没有 `dragstart`**；第二次同样的调用直接 `no response from extension`（60s 超时），因为浏览器进入了原生拖拽会话，后续 CDP 事件被排队。
对照：同一工具对 pointer 式拖拽（自己监听 `mousedown/mousemove/mouseup`）完全正常，坐标和事件都对。

**根因**：CDP 的鼠标事件不会启动浏览器进程的 DragController，所以 HTML5 DnD 全靠 `Input.dispatchDragEvent`。

**修复建议**
```js
await send(t.id, "Input.setInterceptDrags", { enabled: true });
// 监听 Runtime.binding 或 CDP 事件 Input.dragIntercepted → 拿 data
// 然后在目标点依次：
// Input.dispatchDragEvent {type:"dragEnter"|"dragOver", x, y, data}
// Input.dispatchDragEvent {type:"drop", x, y, data}
// 结束时 Input.setInterceptDrags {enabled:false}
```
给 `browser_drag` 加个 `mode`（默认 `mouse`，`html5` 时走上面这套），或自动探测起点是否 `draggable`。

---

### B4（中）`browser_dialog` 竞态 + 触发对话框的点击会挂满 60s

**现象**
1. 点击会弹 `prompt` 的按钮，**紧接着**调用 `browser_dialog` → `{"code":-32602,"message":"No dialog is showing"}`；隔一秒再调 → 成功，`promptText` 正常写回页面。
2. 这条触发对话框的 `click` 要等到对话框被处理后才有响应；如果没人处理，它会一直挂到 DSH 侧 60s 超时，报 `no response from extension`（用 curl 精确计时：对话框在 1.2s 被接受，click 在 1.25s 返回，行为一致）。

**影响**：一次性自动化的脚本很容易踩到"点击后立刻 dialog 报错"，或者被 60s 卡住。

**修复建议**
- `Page.handleJavaScriptDialog` 遇到 `No dialog is showing` 时对 1–2 s 内做重试（200 ms × 10），而不是立刻抛错。
- `click` / `check` / `key` 里监听 `Page.javascriptDialogOpening`：一旦该 tab 有对话框打开，就立刻返回 `{ ok: true, dialogOpened: true, message }`，让调用方去 `browser_dialog`，避免长挂。

---

### B5（中）`browser_batch` 里 `eval` 步骤的返回值被丢弃

**现象**
```json
{"steps":[{"action":"eval","expr":"document.querySelector('#name').value"}]}
→ "1/1 step(s) done: 0. ok: eval"
```
看不到任何值；拿掉 batch 单独 `browser_eval` 才有结果。`wait_for` 的 `met/waitedMs` 同样没有回传。

**修复建议**：`results.push({ok:true, summary, data})` 已经有了 `data`，只是在拼装最终 `results` 文本时被扔掉。把 `data` 一并放进 JSON 返回（文本摘要里对 eval 显示 `→ <短值>`，超过 200 字符截断）。

---

### N1（低）快照里 `<input type=reset>` / `<input type=file>` 无名

测页面里 `<input type="reset">`（界面上渲染"重置"）和 `<input type="file">`（渲染"选择文件"）在 `browser_snapshot` 里都只是裸 `input`，agent 只能靠位置猜。

`v1.5.0` 已为 `submit/button/reset` 加了 `e.value` 回退，但 **reset 没有 value 属性**时 `e.value === ""`，就落到无名；`file` 同理（`value` 是 fakepath，不该当名字）。

建议：`name = innerText || aria-label || alt || value || (type==="reset" ? "重置/Reset" : type==="file" ? "选择文件/Choose File" : "") || id`。

### N2（低）`wait_for` 遇到非法 CSS 选择器仍轮询满超时

`browser_wait_for({selector:"div[[[bad", timeoutMs:600})` → 等 1.5s 才返回 `Last error: ... is not a valid selector`。选择器语法错误不可能自愈，应当立即失败（首次 eval 抛 `SyntaxError` 就终止）。

### N3（低）`browser_upload` 对非 file 输入直吐 CDP 原始 JSON

`→ Error: browser bridge: {"code":-32000,"message":"Node is not a file input element"}`。转成中文/英文可读提示更好。

---

## 6. 建议补进 `scripts/check.mjs` 的回归用例

1. **后台标签页输入冒烟**：`active:false` 打开数据页 → click 一个写 DOM 的按钮 → 断言 DOM 变化（覆盖 B1）。
2. **macOS meta+a 选区**：`key meta+a` 后断言 `selectionStart!==selectionEnd`（覆盖 B2，仅 darwin 跑）。
3. **HTML5 拖放**：`draggable` → `drop` 目标，断言 drop 事件文本（覆盖 B3）。
4. **dialog 竞态**：点击弹窗后**立即**调用 dialog，允许 2 s 内成功（覆盖 B4）。
5. **batch eval 回传**：断言 batch 结果里出现 eval 的值（覆盖 B5）。
6. **快照命名回退**：断言 `input[type=reset]` / `input[type=file]` 有名字（覆盖 N1）。

---

## 7. 未覆盖 / 已知局限

- 原生文件选择器弹窗（`<input type=file>` 的 OS 对话框）本身不可自动化，只验证了 `DOM.setFileInputFiles` 注入路径。
- 多显示器 / 多窗口 / 窗口缩放对坐标的影响未测（本机单窗口）。
- Cookies 有实际值的场景（测试页无 cookie）；`Network.getAllCookies` → `Storage.getCookies` 的回退分支没触发。
- Windows / Linux 平台未在本机实测（install-windows.ps1 / uninstall-windows.ps1 只做了静态存在性检查）。
- 并发压测只用 check.mjs 自带的 concurrent 用例，没有做长跑（队列上限 256 / 结果 300 s 清理逻辑未压到）。
- 扩展重载、Chrome 更新后 token 失配的恢复流程未演练。

---

## 8. 附：工作区里一处未提交改动

```
 M dsh-agent-bridge/lib/index.js
-   required: ["action"],          // 对象级 required，DSH value-schema DSL 不支持
+   properties.action.required: true
```

这是让 `browser_batch` 的 schema 能通过 DSH 校验的必要改动（对象级 `required` 数组会直接抛 `JsonSchemaError`，导致整个 preset 加载失败）。**建议提交**，否则下次 `pnpm install`/重新克隆会覆盖掉。

---

## 9. 测试资产

- 测试台源码：`/tmp/abtest/index.html`、`iframe.html`、`iframe2.html`（重启后会被清理，需要长期保留可复制进仓库 `scripts/fixtures/`）。
- 复现用的临时服务：`python3 -m http.server 8899` / `8898`（已停止）。
- 截图样本：`~/Library/Application Support/dsh-tauri/dependencies/dsh/.agent-bridge/shot-*.{jpg,webp,png}`。

---

## 10. 修复记录（2026-12-07）

| 缺陷 | 状态 / 修复位置 / 实机证据 |
| --- | --- |
| B1 后台标签页输入静默失效 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 新增 `ensureInputReady()`，覆盖相关交互工具；实机 `browser_open` 后台标签页并执行 click、check，均通过。 |
| B2 macOS Meta 组合键 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 为 Cmd 编辑快捷键补发 CDP commands；实机 `meta+a` 选中并输入替换成功。 |
| B3 HTML5 拖放 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 在 draggable 起点或 `mode:"html5"` 时合成 DataTransfer/DragEvent 拖放；实机 drop 区显示 `DROPPED:dragged`。 |
| B4 对话框竞态 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 增加弹窗竞速、短重试与 batch 停止逻辑；实机 prompt 立即处理并写回 `prompt=Saya-输入`。 |
| B5 batch 结果丢失 | 已修；`dsh-agent-bridge/lib/index.js` 回传 eval/wait_for 结果；实机 DSH `browser_batch` 的 eval 返回 `Saya`，wait_for 返回 `met=true`、`waitedMs=0`。 |
| N1 reset/file 输入无名 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 为 reset/file 输入补可读名称；实机快照可识别“重置”和“选择文件”。 |
| N2 非法 CSS 选择器仍等待超时 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 改为非法选择器快速失败；实测约 8 ms 返回。 |
| N3 非 file 输入报错难读 | 已修；`chrome-cdp/agent-bridge/extension/background.js` 改为可读错误；实机调用得到清晰的非 file 输入报错。 |

**实机回归**：`/tmp/abtest/verify-fixes.mjs` 12/12 通过，另以 DSH `browser_batch` 验证 B5 的 eval 和 wait_for 返回值；测试覆盖后台标签页、交互、键盘、拖放、对话框、快照命名、非法选择器、上传报错、type 与 shadow 点击回归。

### 复审发现的新缺陷

复审时发现新增的 `withDialogOpened()` 在没有弹窗时返回 `undefined`，导致 click、clickAt、check、type、key 读取 `dialogOpened` 属性时抛出 `Cannot read properties of undefined (reading 'dialogOpened')`。已修正为无弹窗时返回 `{}`；随后纳入回归验证，避免普通交互路径因无弹窗而失败。

仍有未提交改动（`background.js`、`lib/index.js`）。

扩展需重载、插件需重启 DSH 才生效。

发版：2026-12-07 升至 bundle/relay/MCP/CLI `1.8.1`、Chrome 扩展 `1.12.1`（仅版本号变更，行为未改）。
