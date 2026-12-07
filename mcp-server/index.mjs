#!/usr/bin/env node
/**
 * Zero-dependency MCP (Model Context Protocol) stdio server for DSH Agent Bridge.
 * Connects any MCP-compatible agent to the local relay (127.0.0.1:9231).
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "dsh-agent-bridge";
const SERVER_VERSION = "1.5.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");

function stableNodeCommand() {
  const exec = process.execPath;
  if (exec.includes("/Cellar/node/")) {
    for (const stable of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
      if (existsSync(stable)) return stable;
    }
    return "node";
  }
  return exec;
}

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write(`${SERVER_NAME} MCP server ${SERVER_VERSION}\n`);
  process.exit(0);
}
if (process.argv.includes("--print-config")) {
  process.stdout.write(
    JSON.stringify(
      { mcpServers: { "agent-bridge": { command: stableNodeCommand(), args: [SCRIPT_PATH] } } },
      null,
      2,
    ) + "\n",
  );
  process.exit(0);
}
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(
    `${SERVER_NAME} MCP stdio server v${SERVER_VERSION}\n` +
      `Usage: node mcp-server/index.mjs [--print-config | --version | --help]\n`,
  );
  process.exit(0);
}

const PORT = process.env.DSH_AGENT_BRIDGE_PORT || "9231";
const ENDPOINT = (process.env.DSH_AGENT_BRIDGE_ENDPOINT || `http://127.0.0.1:${PORT}`).replace(/\/+$/, "");
const TIMEOUT_MS = Math.max(5000, Number(process.env.DSH_AGENT_BRIDGE_TIMEOUT_MS) || 60000);
const DEFAULT_TEXT_MAX = 20000;
const DEFAULT_WAIT_MS = 15000;
const DEFAULT_SNAP_MAX = 150;

function tokenCandidates() {
  const out = [];
  if (process.env.DSH_AGENT_BRIDGE_TOKEN_FILE) out.push(process.env.DSH_AGENT_BRIDGE_TOKEN_FILE);
  out.push(join(REPO_ROOT, "bridge-token.txt"));
  out.push(join(REPO_ROOT, "chrome-cdp", "agent-bridge", "bridge-token.txt"));
  const configHome = process.env.XDG_CONFIG_HOME || (homedir() ? join(homedir(), ".config") : "");
  if (configHome) out.push(join(configHome, "dsh-agent-bridge", "bridge-token.txt"));
  if (process.env.LOCALAPPDATA) {
    out.push(join(process.env.LOCALAPPDATA, "dsh-agent-bridge", "bridge-token.txt"));
  }
  return out;
}

let tokenPromise;
async function getBridgeToken() {
  if (!tokenPromise) {
    tokenPromise = (async () => {
      const tried = [];
      for (const file of tokenCandidates()) {
        try {
          const token = (await readFile(file, "utf8")).trim();
          if (token.length < 40) throw new Error(`local token file is too short: ${file}`);
          return token;
        } catch (err) {
          if (err && err.message && err.message.includes("too short")) throw err;
          tried.push(file);
        }
      }
      throw new Error(`no local auth token found (looked in: ${tried.join(", ")})`);
    })().catch((err) => {
      tokenPromise = null;
      throw err;
    });
  }
  return tokenPromise;
}

const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  " ": { key: " ", code: "Space", vk: 32, text: " " },
};
const MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

function resolveModifiers(modifiers) {
  if (!Array.isArray(modifiers) || !modifiers.length) return 0;
  let mask = 0;
  for (const raw of modifiers) {
    const bit = MODIFIER_BITS[String(raw || "").trim().toLowerCase()];
    if (!bit) throw new Error(`unknown modifier key: ${raw}`);
    mask |= bit;
  }
  return mask;
}

function resolveKey(name, modifiers = 0) {
  const known = KEY_MAP[name];
  if (known) {
    const out = { key: known.key, code: known.code, vk: known.vk };
    if (known.text && !(modifiers & 7)) out.text = known.text;
    return out;
  }
  if (name.length === 1) {
    const upper = name.toUpperCase();
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(name) ? `Digit${name}` : name;
    const out = { key: name, code, vk: upper.charCodeAt(0) };
    if (!(modifiers & 7)) out.text = name;
    return out;
  }
  return { key: name, code: name, vk: undefined };
}

async function probeHealth() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`${ENDPOINT}/health`, { signal: ctrl.signal });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callBridge(action, params, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const token = await getBridgeToken();
    const res = await fetch(`${ENDPOINT}/cmd`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        action,
        params: params ?? {},
        wait: Math.max(1, Math.round(timeoutMs / 1000) - 2),
      }),
      signal: ctrl.signal,
    });
    const body = await res.json();
    if (!body || body.ok !== true) {
      const msg = (body && body.error) || "unknown error";
      if (/no response from extension/i.test(msg)) {
        const health = await probeHealth();
        if (health && health.ok && health.extensionConnected === false) {
          throw new Error(`relay is running at ${ENDPOINT}, but Chrome extension is not connected.`);
        }
      }
      throw new Error(msg);
    }
    return body.data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      const health = await probeHealth();
      if (health && health.ok && health.extensionConnected === false) {
        throw new Error(`timed out after ${timeoutMs}ms — relay is running, but Chrome extension is not connected.`);
      }
      throw new Error(`no answer within ${timeoutMs}ms. Is Chrome open with the extension loaded?`);
    }
    if (/ECONNREFUSED|fetch failed/i.test(String((err && err.message) || err))) {
      throw new Error(`cannot reach relay at ${ENDPOINT}. Start the relay first.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const tabSel = (a) => ({
  ...(a.tabId !== undefined ? { tabId: a.tabId } : {}),
  ...(a.match !== undefined ? { match: a.match } : {}),
  ...(a.index !== undefined ? { index: a.index } : {}),
});
const frameSel = (a) => ({
  ...(a.frameId !== undefined ? { frameId: a.frameId } : {}),
  ...(a.frameUrl !== undefined ? { frameUrl: a.frameUrl } : {}),
  ...(a.frameIndex !== undefined ? { frameIndex: a.frameIndex } : {}),
});
const clipStr = (value, max) => {
  const text = String(value ?? "");
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
};

const TAB_PROPS = {
  tabId: { type: "integer", description: "Chrome tab id from browser_tabs. Omit for active tab." },
  match: { type: "string", description: "Match a tab by title or URL substring." },
};
const FRAME_PROPS = {
  frameId: { type: "string", description: "CDP frame id from browser_frames." },
  frameUrl: { type: "string", description: "Pick frame whose URL contains this substring." },
  frameIndex: { type: "integer", description: "Pick frame by depth-first index (0 = main)." },
};
const objSchema = (properties = {}, required = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

const TOOLS = [
  {
    name: "browser_ping",
    description: "Check end-to-end health of relay and Chrome extension (version, connectivity, RTT).",
    inputSchema: objSchema({}),
    run: async () => {
      const started = Date.now();
      const health = await probeHealth();
      const pong = await callBridge("ping", {}, Math.min(TIMEOUT_MS, 10000));
      return `Relay ${health?.version || "unknown"} (${health?.deployment || "unknown"}) at ${ENDPOINT} · extension: ${health?.extensionConnected ? "connected" : "disconnected"} · pong: ${pong?.pong === true} · RTT: ${Date.now() - started}ms.`;
    },
  },
  {
    name: "browser_tabs",
    description: "List reachable Chrome tabs (index, tab id, active flag, title, URL).",
    inputSchema: objSchema({}),
    run: async () => {
      const tabs = await callBridge("tabs", {});
      return tabs.length
        ? tabs.map((t) => `${t.index}. [${t.id}] ${t.active ? "*" : " "} ${t.title || "(no title)"} — ${t.url}`).join("\n")
        : "No tabs are reachable in Chrome.";
    },
  },
  {
    name: "browser_snapshot",
    description: "Semantic snapshot of visible interactive elements (including open Shadow DOM) with stable [ref] handles.",
    inputSchema: objSchema({
      ...TAB_PROPS,
      ...FRAME_PROPS,
      text: { type: "boolean" },
      max: { type: "integer" },
      filter: { type: "string" },
      diff: { type: "boolean" },
    }),
    run: async (a) => {
      const cap = Number.isInteger(a.max) && a.max > 0 ? a.max : DEFAULT_SNAP_MAX;
      const params = { ...tabSel(a), ...frameSel(a), max: cap, text: a.text === true, diff: a.diff === true };
      if (typeof a.filter === "string" && a.filter.trim()) params.filter = a.filter;
      const d = await callBridge("snapshot", params);
      const nodes = Array.isArray(d.nodes) ? d.nodes : [];
      const lines = nodes.map((n) => {
        const bits = [`[${n.ref}] ${n.kind}`];
        if (n.name) bits.push(JSON.stringify(n.name));
        if (n.value) bits.push(`value=${JSON.stringify(n.value)}`);
        if (n.href) bits.push(`→ ${n.href}`);
        if (n.checked) bits.push("checked");
        if (n.readonly) bits.push("readonly");
        if (n.disabled) bits.push("disabled");
        if (n.expanded) bits.push("expanded");
        return bits.join(" ");
      });
      const summary = [
        `${d.total} element(s)`,
        d.truncated ? `showing the first ${nodes.length}` : null,
        d.filtered ? `${d.filtered} hidden by filter` : null,
        d.changed != null ? `${d.changed} changed/new` : null,
        d.removed?.length ? `${d.removed.length} removed` : null,
      ].filter(Boolean).join(" · ");
      const ctxLines = (a.text === true && Array.isArray(d.context) ? d.context : []).map((c) => `${c.kind}: ${c.text}`);
      return [`Tab ${d.tabId} — ${d.title || "(no title)"}`, d.url, summary, "", ...lines, ...(ctxLines.length ? ["", "Page context:", ...ctxLines] : [])].join("\n");
    },
  },
  {
    name: "browser_text",
    description: "Read visible text (innerText) of a Chrome tab or iframe.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, maxChars: { type: "integer" } }),
    run: async (a) => {
      const d = await callBridge("text", { ...tabSel(a), ...frameSel(a) });
      const cap = Number.isInteger(a.maxChars) && a.maxChars > 0 ? a.maxChars : DEFAULT_TEXT_MAX;
      const { text, truncated } = clipStr(d.value, cap);
      return `Tab ${d.tabId} — ${String(d.value ?? "").length} chars${truncated ? ` (showing ${text.length})` : ""}:\n\n${text}`;
    },
  },
  {
    name: "browser_html",
    description: "Read rendered outerHTML of a Chrome tab or iframe.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, maxChars: { type: "integer" } }),
    run: async (a) => {
      const cap = Number.isInteger(a.maxChars) && a.maxChars > 0 ? a.maxChars : DEFAULT_TEXT_MAX;
      const d = await callBridge("html", { ...tabSel(a), ...frameSel(a), max: cap });
      const { text, truncated } = clipStr(d.value, cap);
      return `Tab ${d.tabId} — ${String(d.value ?? "").length} HTML chars${truncated ? ` (showing ${text.length})` : ""}:\n\n${text}`;
    },
  },
  {
    name: "browser_eval",
    description: "Evaluate a JS expression in a tab or iframe (supports Promises).",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, expr: { type: "string" } }, ["expr"]),
    run: async (a) => {
      const d = await callBridge("eval", { ...tabSel(a), ...frameSel(a), expr: a.expr });
      return `Tab ${d.tabId} → ${JSON.stringify(d.value, null, 2)}`;
    },
  },
  {
    name: "browser_click",
    description: "Click (or double-click / modifier-click) by ref or CSS selector (pierces Shadow DOM).",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, ref: { type: "integer" }, selector: { type: "string" }, clickCount: { type: "integer" }, modifiers: { type: "array", items: { type: "string" } } }),
    run: async (a) => {
      const params = { ...tabSel(a), ...frameSel(a) };
      if (a.ref !== undefined) params.ref = a.ref;
      if (a.selector !== undefined) params.selector = a.selector;
      if (a.clickCount === 2) params.clickCount = 2;
      if (a.modifiers !== undefined) params.modifiers = resolveModifiers(a.modifiers);
      if (params.ref === undefined && !params.selector) throw new Error("browser_click needs ref or selector");
      const d = await callBridge("click", params);
      return `${d.clickCount === 2 ? "Double-clicked" : "Clicked"} ${d.clicked} in tab ${d.tabId} at (${d.x}, ${d.y}).`;
    },
  },
  {
    name: "browser_click_at",
    description: "Click (or double-click / modifier-click) at CSS-pixel viewport coordinates.",
    inputSchema: objSchema({ ...TAB_PROPS, x: { type: "number" }, y: { type: "number" }, clickCount: { type: "integer" }, modifiers: { type: "array", items: { type: "string" } } }, ["x", "y"]),
    run: async (a) => {
      const params = { ...tabSel(a), x: a.x, y: a.y };
      if (a.clickCount === 2) params.clickCount = 2;
      if (a.modifiers !== undefined) params.modifiers = resolveModifiers(a.modifiers);
      const d = await callBridge("clickAt", params);
      return `${d.clickCount === 2 ? "Double-clicked" : "Clicked"} (${d.x}, ${d.y}) in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_type",
    description: "Type text into an input (clear: false appends; text: \"\" clears).",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, text: { type: "string" }, clear: { type: "boolean" }, ref: { type: "integer" }, selector: { type: "string" } }, ["text"]),
    run: async (a) => {
      const params = { ...tabSel(a), ...frameSel(a), text: a.text };
      if (a.clear === false) params.clear = false;
      if (a.ref !== undefined) params.ref = a.ref;
      if (a.selector !== undefined) params.selector = a.selector;
      const d = await callBridge("type", params);
      return d.typed === 0 ? `Cleared field in tab ${d.tabId}.` : `Typed ${d.typed} characters into tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_key",
    description: "Press a key or modifier shortcut (Enter, Tab, Escape, Space, Arrow*, or char + modifiers).",
    inputSchema: objSchema({ ...TAB_PROPS, key: { type: "string" }, modifiers: { type: "array", items: { type: "string" } } }, ["key"]),
    run: async (a) => {
      const modifiers = resolveModifiers(a.modifiers);
      const resolved = resolveKey(String(a.key), modifiers);
      const params = { ...tabSel(a), key: resolved.key, code: resolved.code, modifiers };
      if (resolved.vk !== undefined) params.vk = resolved.vk;
      if (resolved.text !== undefined) params.text = resolved.text;
      const d = await callBridge("key", params);
      return `Pressed ${a.modifiers?.length ? `${a.modifiers.join("+")}+` : ""}${a.key} in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_shot",
    description: "Capture screenshot (png/jpeg/webp, full-page or clipped) and save to disk.",
    inputSchema: objSchema({
      ...TAB_PROPS,
      full: { type: "boolean" },
      format: { type: "string" },
      quality: { type: "integer" },
      path: { type: "string" },
      inlineImage: { type: "boolean", description: "Return inline MCP image content block when <= 4MB (default true)." },
      clip: objSchema({ x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" }, selector: { type: "string" }, scale: { type: "number" } }),
    }),
    run: async (a) => {
      const rawFmt = String(a.format || "png").toLowerCase();
      const format = rawFmt === "jpg" ? "jpeg" : (rawFmt === "jpeg" || rawFmt === "webp" ? rawFmt : "png");
      const ext = format === "jpeg" ? "jpg" : format;
      const mimeType = format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
      const params = { ...tabSel(a), full: a.full === true, format };
      if (format !== "png" && Number.isFinite(a.quality)) params.quality = a.quality;
      if (a.clip && typeof a.clip === "object") params.clip = a.clip;
      const d = await callBridge("shot", params);
      const dir = a.path ? resolve(a.path) : join(process.cwd(), ".agent-bridge");
      await mkdir(dir, { recursive: true });
      const file = join(dir, `shot-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`);
      const b64 = String(d.data || "");
      const bytes = Buffer.from(b64, "base64");
      await writeFile(file, bytes);
      const summary = `Screenshot saved: ${file} (${bytes.length} bytes, viewport ${d.viewportWidth}x${d.viewportHeight} @${d.deviceScaleFactor}x).`;
      const content = [{ type: "text", text: summary }];
      if (a.inlineImage !== false && b64 && bytes.length <= 4 * 1024 * 1024) {
        content.push({ type: "image", data: b64, mimeType });
      }
      return { content };
    },
  },
  {
    name: "browser_goto",
    description: "Navigate a tab to a URL (optional waitUntil: \"load\").",
    inputSchema: objSchema({ ...TAB_PROPS, url: { type: "string" }, waitUntil: { type: "string" }, timeoutMs: { type: "integer" } }, ["url"]),
    run: async (a) => {
      const params = { ...tabSel(a), url: a.url };
      let budget = TIMEOUT_MS;
      if (a.waitUntil) {
        params.waitUntil = a.waitUntil;
        params.timeoutMs = Number.isInteger(a.timeoutMs) && a.timeoutMs > 0 ? a.timeoutMs : DEFAULT_WAIT_MS;
        budget = Math.max(TIMEOUT_MS, params.timeoutMs + 5000);
      }
      const d = await callBridge("goto", params, budget);
      return `Tab ${d.id} → ${d.url}${d.loaded === true ? " (loaded)" : d.loaded === false ? " (load timed out)" : ""}`;
    },
  },
  {
    name: "browser_open",
    description: "Open a new Chrome tab (optional active: false, waitUntil: \"load\").",
    inputSchema: objSchema({ url: { type: "string" }, active: { type: "boolean" }, waitUntil: { type: "string" }, timeoutMs: { type: "integer" } }, ["url"]),
    run: async (a) => {
      const params = { url: a.url, active: a.active !== false };
      let budget = TIMEOUT_MS;
      if (a.waitUntil) {
        params.waitUntil = a.waitUntil;
        params.timeoutMs = Number.isInteger(a.timeoutMs) && a.timeoutMs > 0 ? a.timeoutMs : DEFAULT_WAIT_MS;
        budget = Math.max(TIMEOUT_MS, params.timeoutMs + 5000);
      }
      const d = await callBridge("open", params, budget);
      return `Opened tab ${d.id}: ${d.url}${d.loaded === true ? " (loaded)" : d.loaded === false ? " (load timed out)" : ""}`;
    },
  },
  {
    name: "browser_history",
    description: "Navigate back or forward in native tab session history.",
    inputSchema: objSchema({ ...TAB_PROPS, direction: { type: "string" }, waitUntil: { type: "string" }, timeoutMs: { type: "integer" } }, ["direction"]),
    run: async (a) => {
      const params = { ...tabSel(a), direction: a.direction };
      let budget = TIMEOUT_MS;
      if (a.waitUntil) {
        params.waitUntil = a.waitUntil;
        params.timeoutMs = Number.isInteger(a.timeoutMs) && a.timeoutMs > 0 ? a.timeoutMs : DEFAULT_WAIT_MS;
        budget = Math.max(TIMEOUT_MS, params.timeoutMs + 5000);
      }
      const d = await callBridge("history", params, budget);
      return `Navigated ${d.direction} in tab ${d.tabId}${d.url ? ` → ${d.url}` : ""}${d.loaded === true ? " (loaded)" : ""}.`;
    },
  },
  {
    name: "browser_reload",
    description: "Reload a Chrome tab (optional waitUntil: \"load\").",
    inputSchema: objSchema({ ...TAB_PROPS, waitUntil: { type: "string" }, timeoutMs: { type: "integer" } }),
    run: async (a) => {
      const params = { ...tabSel(a) };
      let budget = TIMEOUT_MS;
      if (a.waitUntil) {
        params.waitUntil = a.waitUntil;
        params.timeoutMs = Number.isInteger(a.timeoutMs) && a.timeoutMs > 0 ? a.timeoutMs : DEFAULT_WAIT_MS;
        budget = Math.max(TIMEOUT_MS, params.timeoutMs + 5000);
      }
      const d = await callBridge("reload", params, budget);
      return `Reloaded tab ${d.reloaded}${d.loaded === true ? " (loaded)" : ""}.`;
    },
  },
  {
    name: "browser_activate",
    description: "Focus and bring a Chrome tab to the foreground.",
    inputSchema: objSchema({ ...TAB_PROPS }),
    run: async (a) => {
      const d = await callBridge("activate", tabSel(a));
      return `Activated tab ${d.activated}: ${d.title || "(no title)"}`;
    },
  },
  {
    name: "browser_close",
    description: "Close a Chrome tab (requires confirm: true).",
    inputSchema: objSchema({ ...TAB_PROPS, confirm: { type: "boolean" } }, ["confirm"]),
    run: async (a) => {
      if (a.confirm !== true) throw new Error("browser_close requires confirm=true");
      const d = await callBridge("close", tabSel(a));
      return `Closed tab ${d.closed}.`;
    },
  },
  {
    name: "browser_wait_for",
    description: "Wait until selector (Shadow DOM aware), text, url, and/or JS expression matches.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, selector: { type: "string" }, text: { type: "string" }, url: { type: "string" }, expression: { type: "string" }, timeoutMs: { type: "integer" } }),
    run: async (a) => {
      const budget = Number.isInteger(a.timeoutMs) && a.timeoutMs > 0 ? a.timeoutMs : DEFAULT_WAIT_MS;
      const params = { ...tabSel(a), ...frameSel(a), timeoutMs: budget };
      if (a.selector !== undefined) params.selector = a.selector;
      if (a.text !== undefined) params.text = a.text;
      if (a.url !== undefined) params.url = a.url;
      if (a.expression !== undefined) params.expression = a.expression;
      const d = await callBridge("waitFor", params, budget + 5000);
      return d.met ? `Condition met after ${d.waitedMs}ms in tab ${d.tabId}.` : `Timed out after ${d.waitedMs}ms in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_scroll",
    description: "Scroll a tab by deltaX/deltaY CSS pixels.",
    inputSchema: objSchema({ ...TAB_PROPS, deltaX: { type: "number" }, deltaY: { type: "number" }, x: { type: "number" }, y: { type: "number" } }),
    run: async (a) => {
      const d = await callBridge("scroll", { ...tabSel(a), deltaX: a.deltaX ?? 0, deltaY: a.deltaY ?? 500, x: a.x, y: a.y });
      return `Scrolled tab ${d.tabId} by (${d.deltaX}, ${d.deltaY}) at (${d.x}, ${d.y}).`;
    },
  },
  {
    name: "browser_select_option",
    description: "Select an option in a native <select> by value or label.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, ref: { type: "integer" }, selector: { type: "string" }, value: { type: "string" }, label: { type: "string" } }),
    run: async (a) => {
      const d = await callBridge("select", { ...tabSel(a), ...frameSel(a), ref: a.ref, selector: a.selector, value: a.value, label: a.label });
      return `Selected ${JSON.stringify(d.label)} (${JSON.stringify(d.value)}) in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_check",
    description: "Set a checkbox, radio, or switch to checked: true|false.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, ref: { type: "integer" }, selector: { type: "string" }, checked: { type: "boolean" } }, ["checked"]),
    run: async (a) => {
      const d = await callBridge("check", { ...tabSel(a), ...frameSel(a), ref: a.ref, selector: a.selector, checked: a.checked });
      return `${d.checked ? "Checked" : "Unchecked"} control in tab ${d.tabId} (verified: ${d.verified}).`;
    },
  },
  {
    name: "browser_hover",
    description: "Hover the real mouse over an element.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, ref: { type: "integer" }, selector: { type: "string" } }),
    run: async (a) => {
      const d = await callBridge("hover", { ...tabSel(a), ...frameSel(a), ref: a.ref, selector: a.selector });
      return `Hovered ${d.target} in tab ${d.tabId} at (${d.x}, ${d.y}).`;
    },
  },
  {
    name: "browser_context_click",
    description: "Right-click an element.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, ref: { type: "integer" }, selector: { type: "string" } }),
    run: async (a) => {
      const d = await callBridge("contextClick", { ...tabSel(a), ...frameSel(a), ref: a.ref, selector: a.selector });
      return `Right-clicked ${d.target} in tab ${d.tabId} at (${d.x}, ${d.y}).`;
    },
  },
  {
    name: "browser_upload",
    description: "Attach local files to an <input type=file> by absolute paths.",
    inputSchema: objSchema({ ...TAB_PROPS, ...FRAME_PROPS, files: { type: "array", items: { type: "string" } }, ref: { type: "integer" }, selector: { type: "string" } }, ["files"]),
    run: async (a) => {
      const d = await callBridge("upload", { ...tabSel(a), ...frameSel(a), files: a.files, ref: a.ref, selector: a.selector });
      return `Attached ${d.accepted?.length || d.requested} file(s) in tab ${d.tabId}: ${(d.accepted || []).join(", ")}.`;
    },
  },
  {
    name: "browser_frames",
    description: "List all frames in a tab.",
    inputSchema: objSchema({ ...TAB_PROPS }),
    run: async (a) => {
      const d = await callBridge("frames", tabSel(a));
      return (d.frames || []).map((f) => `${"  ".repeat(f.depth)}${f.depth === 0 ? "main" : "frame"} ${f.frameId} ${f.url}`).join("\n") || "No frames.";
    },
  },
  {
    name: "browser_drag",
    description: "Drag from one point/element to another in smooth steps.",
    inputSchema: objSchema({
      ...TAB_PROPS,
      ...FRAME_PROPS,
      from: objSchema({ x: { type: "number" }, y: { type: "number" }, ref: { type: "integer" }, selector: { type: "string" } }),
      to: objSchema({ x: { type: "number" }, y: { type: "number" }, ref: { type: "integer" }, selector: { type: "string" } }),
      steps: { type: "integer" },
      holdMs: { type: "integer" },
    }, ["from", "to"]),
    run: async (a) => {
      const d = await callBridge("drag", { ...tabSel(a), ...frameSel(a), from: a.from, to: a.to, steps: a.steps, holdMs: a.holdMs }, Math.max(TIMEOUT_MS, 30000));
      return `Dragged (${d.from.x}, ${d.from.y}) to (${d.to.x}, ${d.to.y}) in ${d.steps} steps.`;
    },
  },
  {
    name: "browser_cookies",
    description: "List cookie metadata (domain, name, length — never values).",
    inputSchema: objSchema({ ...TAB_PROPS, filter: { type: "string" } }),
    run: async (a) => {
      const d = await callBridge("cookies", { ...tabSel(a), filter: a.filter || "" });
      return d.total
        ? `${d.total} cookie(s) in tab ${d.tabId}:\n${d.cookies.map((c) => `${c.domain} · ${c.name} (${c.len} chars)`).join("\n")}`
        : `No cookies in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_dialog",
    description: "Inspect/handle native JS dialogs or set auto policy (accept/dismiss/manual).",
    inputSchema: objSchema({ ...TAB_PROPS, accept: { type: "boolean" }, promptText: { type: "string" }, policy: { type: "string" } }),
    run: async (a) => {
      const d = await callBridge("dialog", { ...tabSel(a), accept: a.accept, promptText: a.promptText, policy: a.policy });
      if (d.handled) return `Handled dialog in tab ${d.tabId}. Policy: ${d.policy}.`;
      if (d.dialog) return `Open ${d.dialog.type} dialog in tab ${d.tabId}: ${JSON.stringify(d.dialog.message)}. Policy: ${d.policy}.`;
      return `No open dialog in tab ${d.tabId}. Policy: ${d.policy}.`;
    },
  },
  {
    name: "browser_console",
    description: "Read buffered console messages and uncaught exceptions.",
    inputSchema: objSchema({ ...TAB_PROPS, level: { type: "string" }, clear: { type: "boolean" } }),
    run: async (a) => {
      const d = await callBridge("console", { ...tabSel(a), level: a.level, clear: a.clear === true });
      return d.total
        ? `${d.total} console entry(ies) in tab ${d.tabId}:\n${d.entries.map((e) => `[${e.level}] ${e.text}${e.url ? ` (${e.url}:${e.line})` : ""}`).join("\n")}`
        : `No buffered console entries in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_network",
    description: "Read buffered failed network requests (4xx/5xx and load errors).",
    inputSchema: objSchema({ ...TAB_PROPS, filter: { type: "string" }, clear: { type: "boolean" } }),
    run: async (a) => {
      const d = await callBridge("network", { ...tabSel(a), filter: a.filter, clear: a.clear === true });
      return d.total
        ? `${d.total} failed request(s) in tab ${d.tabId}:\n${d.entries.map((e) => `${e.method} ${e.status || e.errorText} ${e.url}`).join("\n")}`
        : `No buffered network failures in tab ${d.tabId}.`;
    },
  },
  {
    name: "browser_detach",
    description: "Detach the Chrome debugger from a tab.",
    inputSchema: objSchema({ ...TAB_PROPS }),
    run: async (a) => {
      const d = await callBridge("detach", tabSel(a));
      return `Detached debugger from tab ${d.detached}.`;
    },
  },
  {
    name: "browser_batch",
    description: "Run multiple browser actions sequentially in one relay round-trip.",
    inputSchema: objSchema({
      ...TAB_PROPS,
      ...FRAME_PROPS,
      steps: {
        type: "array",
        items: { type: "object", properties: { action: { type: "string" } }, required: ["action"], additionalProperties: true },
      },
    }, ["steps"]),
    run: async (a) => {
      if (!Array.isArray(a.steps) || !a.steps.length) throw new Error("browser_batch needs a non-empty steps array");
      let extraWaitMs = 0;
      const steps = a.steps.map((raw) => {
        const s = { ...(raw || {}) };
        const act = String(s.action || "").toLowerCase();
        if (act === "key" && typeof s.key === "string") {
          const mods = resolveModifiers(s.modifiers);
          const res = resolveKey(s.key, mods);
          s.key = res.key;
          s.code = res.code;
          s.modifiers = mods;
          if (res.vk !== undefined) s.vk = res.vk;
          if (res.text !== undefined) s.text = res.text;
        } else if ((act === "click" || act === "click_at" || act === "clickat") && s.modifiers !== undefined) {
          s.modifiers = resolveModifiers(s.modifiers);
        } else if (act === "wait_for" || act === "waitfor") {
          s.timeoutMs = Number.isInteger(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : DEFAULT_WAIT_MS;
          extraWaitMs += s.timeoutMs;
        }
        return s;
      });
      const budget = Math.min(240000, Math.max(TIMEOUT_MS, extraWaitMs + 20000));
      const d = await callBridge("batch", { ...tabSel(a), ...frameSel(a), steps }, budget);
      const rows = (d.results || [])
        .map((r, i) => `${i}. ${r.ok ? "ok" : "FAILED"}: ${r.summary}${!r.ok && r.error ? ` — ${r.error}` : ""}`)
        .join("\n");
      return `${d.done}/${d.total} step(s) done in tab ${d.tabId}:\n${rows}`;
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;

  try {
    if (method === "initialize") {
      const protocolVersion = (params && typeof params.protocolVersion === "string" && params.protocolVersion) || DEFAULT_PROTOCOL_VERSION;
      send({ jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } });
      return;
    }
    if (method === "ping") {
      if (!isNotification) send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
      return;
    }
    if (method === "tools/call") {
      const name = params && params.name;
      const args = (params && params.arguments && typeof params.arguments === "object") ? params.arguments : {};
      const tool = TOOL_MAP.get(name);
      if (!tool) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        return;
      }
      try {
        const out = await tool.run(args);
        const result = out && typeof out === "object" && Array.isArray(out.content)
          ? out
          : { content: [{ type: "text", text: String(out) }] };
        send({ jsonrpc: "2.0", id, result });
      } catch (err) {
        send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `browser bridge error: ${String((err && err.message) || err)}` }] } });
      }
      return;
    }
    if (!isNotification) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    if (!isNotification) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String((err && err.message) || err) } });
  }
}

process.stdout.on("error", () => process.exit(0));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleRequest(JSON.parse(trimmed));
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
});
