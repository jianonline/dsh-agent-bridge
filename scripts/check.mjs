#!/usr/bin/env node
/**
 * Local & CI verification script for dsh-agent-bridge.
 * 1. Checks Python, JavaScript, JSON, Shell syntax.
 * 2. Ensures every `type: "object"` schema in dsh-agent-bridge/lib/index.js
 *    declares an explicit `additionalProperties` boolean (required by DSH 0.2.3+).
 * 3. Runs live relay integration tests against chrome-cdp/agent-bridge/server.py
 *    on an ephemeral localhost port (auth, health/extensionConnected, wait clamping,
 *    command round-trip, and expired orphan command eviction).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { callBridge as callLiveBridge, probeHealth as probeLiveHealth } from "../dsh-agent-bridge/lib/core.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function runCheck(label, cmd, args) {
  try {
    execFileSync(cmd, args, { cwd: ROOT, stdio: "pipe" });
    console.log(`OK   ${label}`);
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : String(err.message || err);
    errors.push(`FAIL ${label}:\n${stderr}`);
  }
}

// 1. Python syntax check
const pyBins = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
const pyCmd = pyBins.find((bin) => {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

if (pyCmd) {
  runCheck("Python syntax (server.py)", pyCmd, [
    "-m",
    "py_compile",
    "chrome-cdp/agent-bridge/server.py",
  ]);
} else {
  console.log("SKIP Python syntax (python not found in PATH)");
}

// 2. JavaScript ESM syntax check
for (const jsFile of [
  "dsh-agent-bridge/lib/core.js",
  "dsh-agent-bridge/lib/index.js",
  "chrome-cdp/agent-bridge/extension/background.js",
  "mcp-server/index.mjs",
  "scripts/cli.mjs",
]) {
  if (existsSync(join(ROOT, jsFile))) {
    runCheck(`JS syntax (${jsFile})`, process.execPath, ["--check", jsFile]);
  }
}

// 3. JSON files check
for (const jsonFile of [
  "manifest.json",
  "chrome-cdp/agent-bridge/extension/manifest.json",
  "dsh-agent-bridge/package.json",
]) {
  try {
    JSON.parse(readFileSync(join(ROOT, jsonFile), "utf8"));
    console.log(`OK   JSON (${jsonFile})`);
  } catch (err) {
    errors.push(`FAIL JSON (${jsonFile}): ${err.message}`);
  }
}

// 4. Shell scripts syntax check (if bash is available)
let hasBash = false;
try {
  execFileSync("bash", ["--version"], { stdio: "ignore" });
  hasBash = true;
} catch {}

if (hasBash) {
  for (const shFile of ["start-bridge.sh", "install/install-unix.sh"]) {
    if (existsSync(join(ROOT, shFile))) {
      runCheck(`Shell syntax (${shFile})`, "bash", ["-n", shFile]);
    }
  }
  runCheck("Installer CLI help (install-unix.sh --help)", "bash", ["install/install-unix.sh", "--help"]);
} else {
  console.log("SKIP Shell syntax (bash not found in PATH)");
}

// 5. Verify every `type: "object"` schema in dsh-agent-bridge/lib/index.js
// explicitly sets `additionalProperties: true | false`.
function verifyObjectSchemas(relPath) {
  const src = readFileSync(join(ROOT, relPath), "utf8");
  const lines = src.split(/\r?\n/);
  const schemaErrors = [];

  for (let i = 0; i < lines.length; i++) {
    if (!/\btype\s*:\s*["']object["']/.test(lines[i])) continue;

    let depth = 0;
    let startLine = i;
    let startCol = -1;
    for (let r = i; r >= 0; r--) {
      const line = lines[r];
      const maxC = r === i ? line.indexOf("type") : line.length - 1;
      for (let c = maxC; c >= 0; c--) {
        const ch = line[c];
        if (ch === "}") depth++;
        else if (ch === "{") {
          if (depth === 0) {
            startLine = r;
            startCol = c;
            break;
          }
          depth--;
        }
      }
      if (startCol !== -1) break;
    }

    if (startCol === -1) {
      schemaErrors.push(`Line ${i + 1}: could not locate enclosing '{' for type: "object"`);
      continue;
    }

    depth = 0;
    let endLine = -1;
    let inStr = null;
    let escaped = false;
    for (let r = startLine; r < lines.length; r++) {
      const line = lines[r];
      const minC = r === startLine ? startCol : 0;
      for (let c = minC; c < line.length; c++) {
        const ch = line[c];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === inStr) {
            inStr = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          inStr = ch;
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            endLine = r;
            break;
          }
        }
      }
      if (endLine !== -1) break;
    }

    if (endLine === -1) {
      schemaErrors.push(`Line ${i + 1}: could not locate closing '}' for type: "object"`);
      continue;
    }

    const block = lines.slice(startLine, endLine + 1).join("\n");
    if (!/\badditionalProperties\s*:\s*(true|false)\b/.test(block)) {
      schemaErrors.push(
        `Line ${i + 1} (object block lines ${startLine + 1}-${endLine + 1}): missing explicit additionalProperties: true|false`,
      );
    }
  }

  if (schemaErrors.length) {
    errors.push(`FAIL Schema check (${relPath}):\n  ${schemaErrors.join("\n  ")}`);
  } else {
    console.log(`OK   Schema check (${relPath})`);
  }
}

verifyObjectSchemas("dsh-agent-bridge/lib/index.js");

// 5b. Guard against unescaped /\s+/ inside template-literal page scripts in background.js
{
  const bgSrc = readFileSync(join(ROOT, "chrome-cdp/agent-bridge/extension/background.js"), "utf8");
  if (/\.replace\(\/\\s\+/.test(bgSrc)) {
    errors.push("FAIL Template-regex check (background.js): found unescaped /\\s+/ inside template literal (must be /\\\\s+/)");
  } else {
    console.log("OK   Template-regex check (background.js)");
  }
}

// 5c. Verify Windows installer & uninstaller scripts exist
for (const psFile of ["install/install-windows.ps1", "install/uninstall-windows.ps1"]) {
  if (!existsSync(join(ROOT, psFile))) {
    errors.push(`FAIL Missing Windows script (${psFile})`);
  } else {
    console.log(`OK   Windows script present (${psFile})`);
  }
}

// 6. Live relay integration tests
function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function runRelayIntegrationTests() {
  if (!pyCmd) {
    console.log("SKIP Relay integration tests (python not found)");
    return;
  }
  const port = await getFreePort();
  const token = randomBytes(36).toString("base64url").slice(0, 48);
  const tokenPath = join(tmpdir(), `dsh-bridge-test-token-${process.pid}-${Date.now()}.txt`);
  writeFileSync(tokenPath, token + "\n", { encoding: "utf8", mode: 0o600 });

  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const child = spawn(pyCmd, ["chrome-cdp/agent-bridge/server.py"], {
    cwd: ROOT,
    env: {
      ...process.env,
      DSH_AGENT_BRIDGE_PORT: String(port),
      DSH_AGENT_BRIDGE_TOKEN_FILE: tokenPath,
    },
    stdio: "pipe",
  });

  try {
    // Wait for /health
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, "relay did not start within 3s");

    // 6a. /health reports extensionConnected: false before first poll
    const h1 = await (await fetch(`${base}/health`)).json();
    assert.equal(h1.ok, true);
    assert.equal(h1.extensionConnected, false);

    // 6b. Unauthorized /poll returns 401; non-object JSON body on /cmd returns 400
    const unauth = await fetch(`${base}/poll?wait=0.2`);
    assert.equal(unauth.status, 401);
    const badBody = await fetch(`${base}/cmd`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "[]",
    });
    assert.equal(badBody.status, 400);

    // 6c. /poll and /result clamp invalid/out-of-range wait safely & track activePolls / extensionConnected
    const clampedResult = await (await fetch(`${base}/result?id=missing&wait=-5`, { headers: auth })).json();
    assert.equal(clampedResult.ok, false);
    const activePollPromise = fetch(`${base}/poll?wait=0.5`, { headers: auth }).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 100));
    const hActive = await (await fetch(`${base}/health`)).json();
    assert.equal(hActive.extensionConnected, true);
    assert.ok(hActive.activePolls >= 1, "activePolls should be >= 1 during in-flight /poll");
    const emptyPoll = await activePollPromise;
    assert.equal(emptyPoll.none, true);
    const h2 = await (await fetch(`${base}/health`)).json();
    assert.equal(h2.extensionConnected, true);
    assert.equal(h2.activePolls, 0);

    // 6d. Command round-trip: POST /cmd -> GET /poll -> POST /result -> POST /cmd resolves
    const cmdPromise = fetch(`${base}/cmd`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping", params: { hello: "world" }, wait: 5 }),
    }).then((r) => r.json());

    const polled = await (await fetch(`${base}/poll?wait=2`, { headers: auth })).json();
    assert.equal(polled.action, "ping");
    assert.equal(polled.params.hello, "world");

    const postRes = await (
      await fetch(`${base}/result`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ id: polled.id, ok: true, data: { pong: true } }),
      })
    ).json();
    assert.equal(postRes.ok, true);

    const cmdResult = await cmdPromise;
    assert.equal(cmdResult.ok, true);
    assert.equal(cmdResult.data.pong, true);
    assert.equal("_ts" in cmdResult, false, "internal _ts field must not leak into /cmd response");

    // 6e. Concurrent commands can be answered out of order and matched by id
    const cmdA = fetch(`${base}/cmd`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping", params: { seq: "A" }, wait: 5 }),
    }).then((r) => r.json());
    const cmdB = fetch(`${base}/cmd`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ping", params: { seq: "B" }, wait: 5 }),
    }).then((r) => r.json());

    const poll1 = await (await fetch(`${base}/poll?wait=2`, { headers: auth })).json();
    const poll2 = await (await fetch(`${base}/poll?wait=2`, { headers: auth })).json();
    await fetch(`${base}/result`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ id: poll2.id, ok: true, data: { seq: poll2.params.seq } }),
    });
    await fetch(`${base}/result`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ id: poll1.id, ok: true, data: { seq: poll1.params.seq } }),
    });
    const [resA, resB] = await Promise.all([cmdA, cmdB]);
    assert.equal(resA.data.seq, "A");
    assert.equal(resB.data.seq, "B");

    // 6f. Expired orphan command is discarded by /poll and never executed late
    const expiredCmd = await (
      await fetch(`${base}/cmd`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close", params: { tabId: 999 }, wait: 0.5 }),
      })
    ).json();
    assert.equal(expiredCmd.ok, false);

    const afterExpirePoll = await (await fetch(`${base}/poll?wait=0.2`, { headers: auth })).json();
    assert.equal(afterExpirePoll.none, true, "expired orphan command must not be delivered to extension");

    const h3 = await (await fetch(`${base}/health`)).json();
    assert.ok(h3.stats.expired >= 1, "expired stat should increment");

    console.log("OK   Relay integration tests (auth, health, round-trip, concurrent, orphan-eviction)");

    // 7. Live MCP stdio server end-to-end integration test
    if (existsSync(join(ROOT, "mcp-server/index.mjs"))) {
      const mcpChild = spawn(process.execPath, ["mcp-server/index.mjs"], {
        cwd: ROOT,
        env: {
          ...process.env,
          DSH_AGENT_BRIDGE_PORT: String(port),
          DSH_AGENT_BRIDGE_TOKEN_FILE: tokenPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = createInterface({ input: mcpChild.stdout });
      const pendingRpc = new Map();
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.id != null && pendingRpc.has(msg.id)) {
          pendingRpc.get(msg.id)(msg);
          pendingRpc.delete(msg.id);
        }
      });
      const rpc = (id, method, params) =>
        new Promise((resolveRpc, rejectRpc) => {
          const t = setTimeout(() => rejectRpc(new Error(`MCP RPC timeout: ${method}`)), 5000);
          pendingRpc.set(id, (msg) => {
            clearTimeout(t);
            resolveRpc(msg);
          });
          mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      try {
        const initRes = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "check", version: "1.0" } });
        assert.equal(initRes.result.serverInfo.name, "dsh-agent-bridge");
        assert.ok(initRes.result.capabilities.tools);

        mcpChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

        const listRes = await rpc(2, "tools/list", {});
        assert.equal(listRes.result.tools.length, 32, "MCP server should expose all 32 browser_* tools");
        for (const tool of listRes.result.tools) {
          assert.equal(tool.inputSchema.type, "object");
        }

        // Call browser_ping via MCP while mock-answering relay /poll -> /result
        const mcpPingPromise = rpc(3, "tools/call", { name: "browser_ping", arguments: {} });
        const mcpPolled = await (await fetch(`${base}/poll?wait=3`, { headers: auth })).json();
        assert.equal(mcpPolled.action, "ping");
        await fetch(`${base}/result`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ id: mcpPolled.id, ok: true, data: { pong: true, at: Date.now() } }),
        });
        const mcpPingRes = await mcpPingPromise;
        assert.ok(!mcpPingRes.result.isError);
        assert.match(mcpPingRes.result.content[0].text, /pong: true/);

        // Unknown tool returns JSON-RPC invalid params (-32602)
        const badToolRes = await rpc(4, "tools/call", { name: "browser_nonexistent", arguments: {} });
        assert.equal(badToolRes.error.code, -32602);

        // --print-config outputs valid JSON and avoids fragile Homebrew /Cellar/node/ paths
        const cfgOut = execFileSync(process.execPath, ["mcp-server/index.mjs", "--print-config"], { cwd: ROOT, encoding: "utf8" });
        const cfgJson = JSON.parse(cfgOut);
        assert.ok(cfgJson.mcpServers && cfgJson.mcpServers["agent-bridge"]);
        assert.equal(cfgJson.mcpServers["agent-bridge"].command.includes("/Cellar/node/"), false, "MCP config must not hardcode versioned Cellar node path");

        // --print-config --preset core includes ["--preset", "core"] in args
        const coreCfgOut = execFileSync(process.execPath, ["mcp-server/index.mjs", "--print-config", "--preset", "core"], { cwd: ROOT, encoding: "utf8" });
        const coreCfgJson = JSON.parse(coreCfgOut);
        assert.deepEqual(coreCfgJson.mcpServers["agent-bridge"].args.slice(-2), ["--preset", "core"]);

        console.log("OK   MCP stdio integration tests (initialize, 32 tools/list, browser_ping round-trip, config, error handling)");
      } finally {
        rl.close();
        mcpChild.kill("SIGTERM");
      }

      // 7b. MCP --preset core exposes exactly 12 essential tools
      const coreChild = spawn(process.execPath, ["mcp-server/index.mjs", "--preset", "core"], {
        cwd: ROOT,
        env: { ...process.env, DSH_AGENT_BRIDGE_PORT: String(port), DSH_AGENT_BRIDGE_TOKEN_FILE: tokenPath },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const coreRl = createInterface({ input: coreChild.stdout });
      const corePending = new Map();
      coreRl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.id != null && corePending.has(msg.id)) {
          corePending.get(msg.id)(msg);
          corePending.delete(msg.id);
        }
      });
      const coreRpc = (id, method, params) =>
        new Promise((resolveRpc, rejectRpc) => {
          const t = setTimeout(() => rejectRpc(new Error(`MCP core RPC timeout: ${method}`)), 5000);
          corePending.set(id, (msg) => {
            clearTimeout(t);
            resolveRpc(msg);
          });
          coreChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      try {
        const coreList = await coreRpc(1, "tools/list", {});
        assert.equal(coreList.result.tools.length, 12, "MCP --preset core should expose exactly 12 tools");
        console.log("OK   MCP core preset test (12 tools exposed)");
      } finally {
        coreRl.close();
        coreChild.kill("SIGTERM");
      }
    }

    // 8. Live CLI integration test (health + ping --json + invalid integer arg rejection)
    if (existsSync(join(ROOT, "scripts/cli.mjs"))) {
      const cliEnv = {
        ...process.env,
        DSH_AGENT_BRIDGE_PORT: String(port),
        DSH_AGENT_BRIDGE_TOKEN_FILE: tokenPath,
      };
      const cliHealth = JSON.parse(
        execFileSync(process.execPath, ["scripts/cli.mjs", "health"], { cwd: ROOT, env: cliEnv, encoding: "utf8" }),
      );
      assert.equal(cliHealth.ok, true);

      const cliPingChild = spawn(process.execPath, ["scripts/cli.mjs", "ping", "--json"], { cwd: ROOT, env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
      let cliOut = "";
      cliPingChild.stdout.on("data", (chunk) => { cliOut += String(chunk); });
      const cliPolled = await (await fetch(`${base}/poll?wait=3`, { headers: auth })).json();
      assert.equal(cliPolled.action, "ping");
      await fetch(`${base}/result`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ id: cliPolled.id, ok: true, data: { pong: true, at: Date.now() } }),
      });
      await new Promise((resolveExit, rejectExit) => {
        cliPingChild.on("exit", (code) => (code === 0 ? resolveExit() : rejectExit(new Error(`CLI ping exited ${code}`))));
      });
      const cliPingJson = JSON.parse(cliOut);
      assert.equal(cliPingJson.pong, true);

      let rejectedInvalidTab = false;
      try {
        execFileSync(process.execPath, ["scripts/cli.mjs", "tabs", "--tab", "abc"], { cwd: ROOT, env: cliEnv, stdio: "pipe" });
      } catch (err) {
        rejectedInvalidTab = /invalid --tab integer/.test(String(err.stderr || ""));
      }
      assert.equal(rejectedInvalidTab, true, "CLI must reject non-integer --tab values");
      console.log("OK   CLI integration tests (health, ping --json round-trip, strict int validation)");
    }
  } catch (err) {
    errors.push(`FAIL Relay integration tests:\n${err.stack || err.message || err}`);
  } finally {
    child.kill("SIGTERM");
    try {
      rmSync(tokenPath, { force: true });
    } catch {}
  }
}

async function runLiveBrowserRegressionTests() {
  const endpoint = (process.env.DSH_AGENT_BRIDGE_ENDPOINT || `http://127.0.0.1:${process.env.DSH_AGENT_BRIDGE_PORT || "9231"}`).replace(/\/+$/, "");
  const health = await probeLiveHealth(endpoint);
  if (!health || health.extensionConnected !== true) {
    const reason = !health ? "relay unavailable" : "Chrome extension disconnected";
    console.log(`SKIP Live browser regression tests (${reason})`);
    return;
  }

  const fixtureNames = new Map([
    ["/index.html", "index.html"],
    ["/iframe.html", "iframe.html"],
    ["/iframe2.html", "iframe2.html"],
  ]);
  const fixtureServer = createHttpServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }
    const fixtureName = fixtureNames.get(pathname);
    if (!fixtureName) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readFileSync(join(ROOT, "scripts", "fixtures", fixtureName)));
  });
  const openedTabIds = new Set();

  try {
    await new Promise((resolveListen, rejectListen) => {
      fixtureServer.once("error", rejectListen);
      fixtureServer.listen(0, "127.0.0.1", resolveListen);
    });
    const address = fixtureServer.address();
    assert.ok(address && typeof address === "object", "fixture server did not bind an ephemeral TCP port");
    const fixtureUrl = `http://127.0.0.1:${address.port}/index.html`;
    const call = (action, params, timeoutMs = 8000) => callLiveBridge(endpoint, action, params, timeoutMs);

    const opened = await call("open", { url: fixtureUrl, active: false, waitUntil: "load", timeoutMs: 5000 }, 9000);
    assert.ok(Number.isInteger(opened.id), "open should return the new tab id in id");
    openedTabIds.add(opened.id);
    const tabId = opened.id;

    // B1a: dispatch a click in a tab initially opened in the background and observe its console.
    await call("console", { tabId, clear: true });
    await call("click", { tabId, selector: "#btn-log" });
    const consoleResult = await call("console", { tabId });
    assert.ok(
      Array.isArray(consoleResult.entries) && consoleResult.entries.some((entry) => String(entry.text || "").includes("debug-log-line")),
      "background-tab click should emit debug-log-line in the console buffer",
    );
    console.log("OK   Live browser B1a (background-tab click reaches console)");

    // B1b: the same initially-background tab must report the checkbox state as verified.
    const checkResult = await call("check", { tabId, selector: "#cb1", checked: true });
    assert.equal(checkResult.checked, true);
    assert.equal(checkResult.requested, true);
    assert.equal(checkResult.verified, true);
    console.log("OK   Live browser B1b (background-tab checkbox verified)");

    // B2: modifier bit 8 is Cmd on macOS; verify selection and replacement, not append.
    await call("type", { tabId, selector: "#name", text: "abcdef" });
    await call("key", { tabId, key: "a", modifiers: 8 });
    const selection = await call("eval", {
      tabId,
      expr: "({selectionStart: document.querySelector('#name').selectionStart, selectionEnd: document.querySelector('#name').selectionEnd})",
    });
    assert.equal(selection.value.selectionStart, 0);
    assert.equal(selection.value.selectionEnd, 6);
    await call("type", { tabId, selector: "#name", text: "REPLACED" });
    const replaced = await call("eval", { tabId, expr: "document.querySelector('#name').value" });
    assert.equal(replaced.value, "REPLACED");
    console.log("OK   Live browser B2 (macOS Cmd+A selects all and replaces)");

    // B3: draggable elements use the HTML5 synthetic drag path and dispatch drop.
    const dragResult = await call("drag", {
      tabId,
      from: { selector: "#drag" },
      to: { selector: "#drop" },
    });
    const dropped = await call("eval", { tabId, expr: "document.querySelector('#drop').textContent" });
    assert.equal(dragResult.mode, "html5-synthetic");
    assert.ok(String(dropped.value).startsWith("DROPPED:"), `drop text should begin with DROPPED:, got ${JSON.stringify(dropped.value)}`);
    console.log("OK   Live browser B3 (HTML5 drag dispatches drop)");

    // B4: click returns once the prompt opens, then dialog handling resolves the race.
    const promptClick = await call("click", { tabId, selector: "#btn-prompt" });
    assert.equal(promptClick.dialogOpened, true, "click should report dialogOpened before returning");
    const dialogResult = await call("dialog", { tabId, accept: true, promptText: "Saya-输入" });
    assert.equal(dialogResult.handled, true);
    const promptValue = await call("eval", { tabId, expr: "document.getElementById('fname').textContent" });
    assert.equal(promptValue.value, "prompt=Saya-输入");
    console.log("OK   Live browser B4 (prompt click/dialog race handled)");

    // N1: snapshot gives both no-value native controls useful accessible names.
    const snapshot = await call("snapshot", { tabId, max: 150 });
    const snapshotNames = (snapshot.nodes || []).map((node) => String(node.name || ""));
    assert.ok(snapshotNames.includes("重置") || snapshotNames.includes("Reset"), "reset input should have the name 重置/Reset");
    assert.ok(snapshotNames.includes("选择文件") || snapshotNames.includes("Choose File"), "file input should have the name 选择文件/Choose File");
    console.log("OK   Live browser N1 (reset/file inputs have snapshot names)");

    // N2: invalid CSS must terminate promptly with a useful SyntaxError message.
    const waitStarted = Date.now();
    const waitResult = await call("waitFor", { tabId, selector: "div[[[bad", timeoutMs: 1200 }, 5000);
    const waitElapsed = Date.now() - waitStarted;
    assert.equal(waitResult.met, false);
    assert.match(String(waitResult.lastError || ""), /not a valid selector/i);
    assert.ok(waitResult.waitedMs < 1000, `invalid selector should return in under 1s (waitedMs=${waitResult.waitedMs})`);
    assert.ok(waitElapsed < 1000, `invalid selector request should complete in under 1s (elapsed=${waitElapsed}ms)`);
    console.log("OK   Live browser N2 (invalid selector fails fast with lastError)");

    // N3: a non-file target gets a concise input[type=file] hint, not raw relay JSON.
    let uploadError = "";
    try {
      await call("upload", { tabId, selector: "#name", files: ["/tmp/not-needed.txt"] });
    } catch (err) {
      uploadError = String((err && err.message) || err);
    }
    assert.match(uploadError, /input\[type=file\]/i, "upload error should mention input[type=file]");
    assert.doesNotMatch(uploadError, /\{"code"/, "upload error should not expose raw JSON error details");
    console.log("OK   Live browser N3 (upload error explains file-input requirement)");
  } catch (err) {
    errors.push(`FAIL Live browser regression tests:\n${err.stack || err.message || err}`);
  } finally {
    for (const tabId of openedTabIds) {
      try {
        await callLiveBridge(endpoint, "close", { tabId }, 5000);
      } catch (err) {
        errors.push(`FAIL Live browser cleanup (tab ${tabId}): ${String((err && err.message) || err)}`);
      }
    }
    await new Promise((resolveClose) => fixtureServer.close(() => resolveClose()));
  }
}

await runRelayIntegrationTests();
await runLiveBrowserRegressionTests();

if (errors.length) {
  console.error("\n" + errors.join("\n\n"));
  process.exit(1);
}

console.log("\nAll checks passed.");
