/**
 * Shared framework-agnostic core for DSH Agent Bridge.
 *
 * Used by:
 *   - dsh-agent-bridge/lib/index.js  (DSH Cordis plugin)
 *   - mcp-server/index.mjs           (Universal MCP stdio server)
 *   - scripts/cli.mjs                (Lightweight CLI wrapper)
 *
 * Lives inside dsh-agent-bridge/lib/ so the DSH bundle stays 100% self-contained
 * even when copied into a DSH profile directory.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_TEXT_MAX = 20000;
export const DEFAULT_WAIT_MS = 15000;
export const DEFAULT_SNAP_MAX = 150;

const DEFAULT_PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function tokenCandidates(pkgRoot = DEFAULT_PKG_ROOT) {
  const out = [];
  if (process.env.DSH_AGENT_BRIDGE_TOKEN_FILE) out.push(process.env.DSH_AGENT_BRIDGE_TOKEN_FILE);
  out.push(join(pkgRoot, "bridge-token.txt"));
  out.push(join(pkgRoot, "chrome-cdp", "agent-bridge", "bridge-token.txt"));
  out.push(join(pkgRoot, "..", "chrome-cdp", "agent-bridge", "bridge-token.txt"));
  const configHome = process.env.XDG_CONFIG_HOME || (homedir() ? join(homedir(), ".config") : "");
  if (configHome) out.push(join(configHome, "dsh-agent-bridge", "bridge-token.txt"));
  if (process.env.LOCALAPPDATA) {
    out.push(join(process.env.LOCALAPPDATA, "dsh-agent-bridge", "bridge-token.txt"));
  }
  return out;
}

const tokenPromiseByRoot = new Map();

export async function getBridgeToken(pkgRoot = DEFAULT_PKG_ROOT) {
  let promise = tokenPromiseByRoot.get(pkgRoot);
  if (!promise) {
    promise = (async () => {
      const tried = [];
      for (const file of tokenCandidates(pkgRoot)) {
        let value;
        try {
          value = await readFile(file, "utf8");
        } catch {
          tried.push(file);
          continue;
        }
        const token = value.trim();
        if (token.length < 40) {
          throw new Error(`browser bridge: local token file is too short: ${file}`);
        }
        return token;
      }
      throw new Error(
        `browser bridge: no local auth token found (looked in: ${tried.join(", ")})`,
      );
    })().catch((error) => {
      tokenPromiseByRoot.delete(pkgRoot);
      throw error;
    });
    tokenPromiseByRoot.set(pkgRoot, promise);
  }
  return promise;
}

export const KEY_MAP = {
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

export const MODIFIER_BITS = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

export function resolveModifiers(modifiers) {
  if (!Array.isArray(modifiers) || !modifiers.length) return 0;
  let mask = 0;
  for (const raw of modifiers) {
    const bit = MODIFIER_BITS[String(raw || "").trim().toLowerCase()];
    if (!bit) throw new Error(`unknown modifier key: ${raw} (expected alt, ctrl, meta, or shift)`);
    mask |= bit;
  }
  return mask;
}

export function resolveKey(name, modifiers = 0) {
  const known = KEY_MAP[name];
  if (known) {
    const out = { key: known.key, code: known.code, vk: known.vk };
    if (known.text && !(modifiers & 7)) out.text = known.text;
    return out;
  }
  if (name.length === 1) {
    const upper = name.toUpperCase();
    const code = /[A-Z]/.test(upper)
      ? `Key${upper}`
      : /[0-9]/.test(name)
        ? `Digit${name}`
        : name;
    const out = { key: name, code, vk: upper.charCodeAt(0) };
    if (!(modifiers & 7)) out.text = name;
    return out;
  }
  return { key: name, code: name, vk: undefined };
}

export async function probeHealth(endpoint) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`${endpoint}/health`, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function callBridge(endpoint, action, params, timeoutMs = 60000, pkgRoot = DEFAULT_PKG_ROOT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const token = await getBridgeToken(pkgRoot);
    const res = await fetch(`${endpoint}/cmd`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        action,
        params: params ?? {},
        wait: Math.max(1, Math.round(timeoutMs / 1000) - 2),
      }),
      signal: ctrl.signal,
    });
    const rawText = await res.text();
    let body;
    try {
      body = rawText ? JSON.parse(rawText) : null;
    } catch {
      throw new Error(
        `browser bridge: relay returned non-JSON response (HTTP ${res.status}): ${rawText.slice(0, 120)}`,
      );
    }
    if (!body || body.ok !== true) {
      const msg = (body && body.error) || "unknown error";
      if (/no response from extension/i.test(msg)) {
        const health = await probeHealth(endpoint);
        if (health && health.ok && health.extensionConnected === false) {
          throw new Error(
            `browser bridge: relay is running at ${endpoint}, but the Chrome extension is not connected (check chrome://extensions or the extension badge).`,
          );
        }
      }
      throw new Error(`browser bridge: ${msg}`);
    }
    return body.data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      const health = await probeHealth(endpoint);
      if (health && health.ok && health.extensionConnected === false) {
        throw new Error(
          `browser bridge: timed out after ${timeoutMs}ms — relay is running at ${endpoint}, but the Chrome extension is not connected.`,
        );
      }
      throw new Error(
        `browser bridge: no answer within ${timeoutMs}ms. Is Chrome open with the extension loaded?`,
      );
    }
    const text = String((err && err.message) || err);
    if (/ECONNREFUSED|fetch failed/i.test(text)) {
      throw new Error(
        `browser bridge: cannot reach ${endpoint}. Start the relay first (start-bridge.sh / start-agent-bridge.cmd).`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function tabSelector(args = {}) {
  const out = {};
  if (args.tabId !== undefined) out.tabId = args.tabId;
  if (args.match !== undefined) out.match = args.match;
  if (args.index !== undefined) out.index = args.index;
  return out;
}

export function frameSelector(args = {}) {
  const out = {};
  if (args.frameId !== undefined) out.frameId = args.frameId;
  if (args.frameUrl !== undefined) out.frameUrl = args.frameUrl;
  if (args.frameIndex !== undefined) out.frameIndex = args.frameIndex;
  return out;
}

export function clip(value, max) {
  const text = String(value ?? "");
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

export function normalizeBatchSteps(rawSteps, defaultWaitMs = DEFAULT_WAIT_MS) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    throw new Error("browser_batch needs a non-empty steps array");
  }
  let extraWaitMs = 0;
  const steps = rawSteps.map((rawStep) => {
    const step = { ...(rawStep || {}) };
    const action = String(step.action || "").toLowerCase();
    if (action === "key" && typeof step.key === "string") {
      const modifiers = resolveModifiers(step.modifiers);
      const resolved = resolveKey(step.key, modifiers);
      step.key = resolved.key;
      step.code = resolved.code;
      step.modifiers = modifiers;
      if (resolved.vk !== undefined) step.vk = resolved.vk;
      if (resolved.text !== undefined) step.text = resolved.text;
    } else if ((action === "click" || action === "click_at" || action === "clickat") && step.modifiers !== undefined) {
      step.modifiers = resolveModifiers(step.modifiers);
    } else if (action === "wait_for" || action === "waitfor") {
      const waitBudget = Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? step.timeoutMs : defaultWaitMs;
      step.timeoutMs = waitBudget;
      extraWaitMs += waitBudget;
    }
    return step;
  });
  return { steps, extraWaitMs };
}

export function parseShotFormat(rawFormat) {
  const raw = String(rawFormat || "png").toLowerCase();
  const format = raw === "jpg" ? "jpeg" : (raw === "jpeg" || raw === "webp" ? raw : "png");
  const ext = format === "jpeg" ? "jpg" : format;
  const mimeType = format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
  return { format, ext, mimeType };
}

export async function saveScreenshot(base64Data, { path: outPath, ext } = {}) {
  const dir = outPath ? resolve(outPath) : join(process.cwd(), ".agent-bridge");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `shot-${Date.now()}-${randomUUID().slice(0, 8)}.${ext || "png"}`);
  const base64 = String(base64Data || "");
  const bytes = Buffer.from(base64, "base64");
  await writeFile(file, bytes);
  return { path: file, bytes: bytes.length, base64 };
}

export const TAB_PARAMS = {
  tabId: {
    type: "integer",
    description: "Chrome tab id from browser_tabs. Omit to use the active tab.",
  },
  match: {
    type: "string",
    description: "Match a tab by title or URL substring when the id is unknown.",
  },
};

export const FRAME_PARAMS = {
  frameId: {
    type: "string",
    description: "CDP frame id from browser_frames, for actions inside one iframe.",
  },
  frameUrl: {
    type: "string",
    description: "Pick the frame whose URL contains this substring. Ignored when frameId is set.",
  },
  frameIndex: {
    type: "integer",
    description: "Pick a frame by depth-first index from browser_frames (0 is the main frame).",
  },
};
