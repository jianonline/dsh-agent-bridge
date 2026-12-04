DSH Agent Bridge 0.2.0 / Chrome extension 1.1.0
================================================

Canonical Chrome extension (load this folder in chrome://extensions):
D:\Program Files\soft\DSH-Agent-Bridge\chrome-cdp\agent-bridge\extension

This nested extension folder is the default. Do not load it and the package-root manifest together. The root manifest is a convenience alias that points to the same worker.

Relay deployment:
- Relay server: chrome-cdp\agent-bridge\server.py
- Local auth token: chrome-cdp\agent-bridge\bridge-token.txt (do not share or print it)
- Start this copy: start-agent-bridge.cmd
- The legacy D:\codex\start-agent-bridge.cmd and the existing Startup VBS delegate to this Program Files copy. Startup VBS runs at user sign-in.

Package contents:
- dsh-agent-bridge: DSH bundle package, patch, and model-facing browser tools.
- chrome-cdp\agent-bridge: relay, token, unpacked extension, and local launcher.
- Relay binds only to 127.0.0.1:9231. All command routes require the bearer token. For /poll and /result, a supplied Origin must be chrome-extension://; Chromium may omit Origin on host-permission requests. /cmd rejects any browser Origin header.

The DSH peer dependencies @deepseek-ai/dsh-tools and @deepseek-ai/schemastery are provided by the DSH host and are not vendored here. The profile-root configuration at C:\Users\HERMIT\dsh\profiles\tauri\cordis.patch.yml is unchanged; the currently linked DSH package remains D:\codex\dsh-agent-bridge. Restart DSH to reload changed tool registrations after deployment.
