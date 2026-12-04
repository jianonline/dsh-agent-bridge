# DSH Agent Bridge — 私有仓库安装说明

版本：DSH bundle `0.2.0` / Chrome extension `1.1.0` / relay `0.2.0`

本仓库保存完整的 DSH Agent Bridge 包：DSH 工具插件、本地 command relay、Chrome MV3 扩展与启动脚本。仓库是私有的；但**鉴权 token 不入库**，请在每台机器上单独生成。

## 1. 生成本地 token

relay 与扩展各需要一份内容相同的随机 token：

```powershell
$path = '.\chrome-cdp\agent-bridge\bridge-token.txt'
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = [byte[]]::new(43)
$rng.GetBytes($bytes)
$token = ([Convert]::ToBase64String($bytes) -replace '[+/=]', '').Substring(0, 43)
$token | Set-Content -LiteralPath $path -Encoding ascii
Copy-Item -LiteralPath $path -Destination '.\chrome-cdp\agent-bridge\extension\bridge-token.txt'
```

token 至少 40 字符，仅本地保存；`.gitignore` 已排除 `bridge-token.txt`。不要提交、打印或分享它。DSH 插件和 relay 默认都读各自目录下的 `bridge-token.txt`；部署在其它路径时，设置环境变量 `DSH_AGENT_BRIDGE_TOKEN_FILE` 指向 token 文件即可（两者都支持）。

## 2. 启动 relay

在本目录执行 `start-agent-bridge.cmd`，或通过开机启动项运行。脚本绑定 `127.0.0.1:9231`，已监听时会直接退出，不会重复启动。检查：

```powershell
Invoke-RestMethod http://127.0.0.1:9231/health
```

## 3. 加载 Chrome 扩展

打开 `chrome://extensions` → 开启开发者模式 → “加载已解压的扩展程序” → 选择 `chrome-cdp\agent-bridge\extension`。根目录的 `manifest.json` 只是兼容别名；不要同时加载两个目录。按需允许扩展调试/控制。

## 4. 接入 DSH

DSH 插件通过 `http://127.0.0.1:9231` 调用 relay。DSH 版本需要与 `@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 兼容——这两个 peer 依赖由 DSH 宿主提供，未打包入库。

## 安全说明

- relay 只监听 `127.0.0.1:9231`，所有 `/cmd`、`/poll`、`/result` 路由要求 bearer token。
- `/poll`、`/result` 若带 `Origin`，必须是 `chrome-extension://[a-p]{32}`；Chromium 在 host-permission 请求中可能不带 Origin，服务端允许缺省。
- `/cmd` 拒绝任何浏览器 Origin 头，避免网页直接操纵 bridge。
- CORS 只对扩展 Origin 生效，不再是 `*`。请求体上限 1 MB。
