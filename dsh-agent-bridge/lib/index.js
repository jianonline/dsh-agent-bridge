/**
 * dsh-agent-bridge — model-facing tools over the local DSH Agent Bridge.
 *
 * The bridge is a Chrome extension (chrome.debugger == CDP on the user's own
 * tabs) plus a loopback relay on 127.0.0.1:9231. This plugin only owns the
 * model-facing schemas, argument validation, result shaping and presentation;
 * every action is a JSON POST to the relay.
 *
 * @module dsh-agent-bridge
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Cordis plugin name used by loader diagnostics. */
export const name = "agent-bridge";

/** Services required to register tools. */
export const inject = ["tools"];

/** Deployment configuration: relay address and the per-call wait budget. */
export const Config = z.object({
  endpoint: z.string().default("http://127.0.0.1:9231"),
  timeoutMs: z.number().default(60000),
});

/** Default cap on characters returned by a page read. */
const DEFAULT_TEXT_MAX = 20000;

/** Default budget for `browser_wait_for`. */
const DEFAULT_WAIT_MS = 15000;

/**
 * Shared machine-local token; never printed in tool results.
 *
 * Resolution order (first readable file wins), so the same package works on
 * Windows, macOS and Linux without embedding a machine-specific path:
 *   1. $DSH_AGENT_BRIDGE_TOKEN_FILE
 *   2. <package>/bridge-token.txt              (flat deployment)
 *   3. <package>/chrome-cdp/agent-bridge/bridge-token.txt  (full deployment)
 *   4. $XDG_CONFIG_HOME|~/.config/dsh-agent-bridge/bridge-token.txt
 *   5. %LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt      (Windows)
 */
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function tokenCandidates() {
  const out = [];
  if (process.env.DSH_AGENT_BRIDGE_TOKEN_FILE) out.push(process.env.DSH_AGENT_BRIDGE_TOKEN_FILE);
  out.push(join(PKG_ROOT, "bridge-token.txt"));
  out.push(join(PKG_ROOT, "chrome-cdp", "agent-bridge", "bridge-token.txt"));
  const configHome =
    process.env.XDG_CONFIG_HOME || (homedir() ? join(homedir(), ".config") : "");
  if (configHome) out.push(join(configHome, "dsh-agent-bridge", "bridge-token.txt"));
  if (process.env.LOCALAPPDATA) {
    out.push(join(process.env.LOCALAPPDATA, "dsh-agent-bridge", "bridge-token.txt"));
  }
  return out;
}

let bridgeTokenPromise;

async function getBridgeToken() {
  if (!bridgeTokenPromise) {
    bridgeTokenPromise = (async () => {
      const tried = [];
      for (const file of tokenCandidates()) {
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
      bridgeTokenPromise = null;
      throw error;
    });
  }
  return bridgeTokenPromise;
}

/** Default cap on elements listed by `browser_snapshot`. */
const DEFAULT_SNAP_MAX = 150;

/**
 * Virtual key codes for the keys a form flow actually needs. The extension
 * forwards `windowsVirtualKeyCode`, which is what makes Enter submit instead of
 * only firing a keydown listener.
 */
const KEY_MAP = {
  Enter: { code: "Enter", vk: 13 },
  Tab: { code: "Tab", vk: 9 },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  Space: { code: "Space", vk: 32 },
};

/** Resolve a named key to the CDP key/code/vk triple. */
function resolveKey(name) {
  const known = KEY_MAP[name];
  if (known) return { key: name, code: known.code, vk: known.vk };
  if (name.length === 1) {
    const upper = name.toUpperCase();
    return { key: name, code: /[a-zA-Z]/.test(upper) ? `Key${upper}` : name, vk: upper.charCodeAt(0) };
  }
  return { key: name, code: name, vk: undefined };
}

/**
 * POST one action to the relay and unwrap its answer.
 */
async function callBridge(endpoint, action, params, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const token = await getBridgeToken();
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
    const body = await res.json();
    if (!body || body.ok !== true) {
      throw new Error(`browser bridge: ${(body && body.error) || "unknown error"}`);
    }
    return body.data;
  } catch (err) {
    if (err && err.name === "AbortError") {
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

/**
 * Build the tab selector shared by every tab-scoped tool.
 */
function tabSelector(args) {
  const out = {};
  if (args.tabId !== undefined) out.tabId = args.tabId;
  if (args.match !== undefined) out.match = args.match;
  if (args.index !== undefined) out.index = args.index;
  return out;
}

/** Shared parameters for tab-scoped tools. */
const TAB_PARAMS = {
  tabId: {
    type: "integer",
    description: "Chrome tab id from browser_tabs. Omit to use the active tab.",
  },
  match: {
    type: "string",
    description: "Match a tab by title or URL substring when the id is unknown.",
  },
};

/**
 * Optional frame targeting.
 */
const FRAME_PARAMS = {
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

/** Copy the frame selector arguments onto a bridge payload. */
function frameSelector(args) {
  const out = {};
  if (args.frameId !== undefined) out.frameId = args.frameId;
  if (args.frameUrl !== undefined) out.frameUrl = args.frameUrl;
  if (args.frameIndex !== undefined) out.frameIndex = args.frameIndex;
  return out;
}

/**
 * Clip a long string without splitting a surrogate pair.
 */
function clip(value, max) {
  const text = String(value ?? "");
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/**
 * Register every browser tool on `ctx.tools`.
 */
export function apply(ctx, config) {
  const endpoint = config.endpoint;
  const timeoutMs = config.timeoutMs;

  const tabsTool = defineTool({
    name: "browser_tabs",
    description:
      "List the tabs in the user's Chrome. Returns index, tab id, title, URL and which tab is active. " +
      "Call this first whenever you need a tab id for another browser_* tool.",
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.tabs.length
            ? value.tabs
                .map(
                  (t) =>
                    `${t.index}. [${t.id}] ${t.active ? "*" : " "} ${t.title || "(no title)"} — ${t.url}`,
                )
                .join("\n")
            : "No tabs are reachable in Chrome.",
        },
      ],
    },
    execute: async () => {
      const tabs = await callBridge(endpoint, "tabs", {}, timeoutMs);
      return { tabs };
    },
    presentCall: () => ({ card: "generic", title: "List Chrome tabs", kind: "other" }),
  });

  const textTool = defineTool({
    name: "browser_text",
    description:
      "Read the visible text of a Chrome tab (document.body.innerText). This is the cheapest way to " +
      "read a page the user already has open — including pages behind their login.",
    parameters: {
      ...TAB_PARAMS,
      maxChars: {
        type: "integer",
        description: `Character cap for the returned text. Defaults to ${DEFAULT_TEXT_MAX}.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `Tab ${value.tabId} — ${value.chars} characters` +
            (value.truncated ? ` (showing the first ${value.text.length})` : "") +
            `:\n\n${value.text}`,
        },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(endpoint, "text", tabSelector(args), timeoutMs);
      const cap = Number.isInteger(args.maxChars) && args.maxChars > 0 ? args.maxChars : DEFAULT_TEXT_MAX;
      const { text, truncated } = clip(data.value, cap);
      return { tabId: data.tabId, chars: String(data.value ?? "").length, truncated, text };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Read page text${args.match ? ` · ${args.match}` : ""}`,
      kind: "other",
    }),
  });

  const snapshotTool = defineTool({
    name: "browser_snapshot",
    description:
      "Take a semantic snapshot of a Chrome tab (or an iframe when frameId/frameUrl/frameIndex is set): " +
      "every visible interactive element — links, buttons, inputs, selects and custom role=... widgets — " +
      "numbered with a [ref]. Call this before acting on a page you have not looked at, then pass that number " +
      "to browser_click or browser_type as ref. A ref tracks the element itself, not a CSS path, so it survives " +
      "re-renders and re-ordering and goes stale only when the page navigates — take a new snapshot then.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      text: {
        type: "boolean",
        description:
          "Also list headings, labels and table headers as context. Costs tokens; use it to understand page " +
          "structure rather than for plain clicks. Defaults to false.",
      },
      max: {
        type: "integer",
        description: `Cap on listed elements. Defaults to ${DEFAULT_SNAP_MAX}.`,
      },
      filter: {
        type: "string",
        description:
          "Only list elements whose name, href, selector or kind contains this text (case-insensitive). " +
          "Useful on long pages when you already know what you are looking for, e.g. \"登录\".",
      },
      diff: {
        type: "boolean",
        description:
          "Only list elements that are new or changed since the last snapshot in this tab/frame (reuses stable refs). " +
          "Good for watching a page update without re-reading everything. First call returns nothing; " +
          "make a plain snapshot first to seed the baseline.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => {
        const lines = value.nodes.map((n) => {
          const bits = [`[${n.ref}] ${n.kind}`];
          if (n.name) bits.push(JSON.stringify(n.name));
          if (n.value) bits.push(`value=${JSON.stringify(n.value)}`);
          if (n.href) bits.push(`→ ${n.href}`);
          if (n.checked) bits.push("checked");
          if (n.readonly) bits.push("readonly");
          if (n.disabled) bits.push("disabled");
          if (n.expanded) bits.push("expanded");
          if (n.selector) bits.push(`{${n.selector}}`);
          return bits.join(" ");
        });
        const summary = [
          `${value.total} element(s)`,
          value.truncated ? `showing the first ${value.count}` : null,
          value.filtered ? `${value.filtered} hidden by filter` : null,
          value.changed != null ? `${value.changed} changed/new` : null,
          value.removed && value.removed.length ? `${value.removed.length} removed` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        const notes = [];
        if (value.iframes) notes.push(`${value.iframes} child iframe(s) present (use browser_frames)`);
        if (!value.refs) notes.push("refs are not addressable here — fall back to selector");
        const tail = value.nodes.length
          ? "Act with browser_click / browser_type using ref: <number>."
          : "Nothing matched — try browser_text or widen the filter.";
        const contextLines = (value.context || []).map((item) => `${item.kind}: ${item.text}`);
        const text = [
          `Tab ${value.tabId} — ${value.title || "(no title)"}`,
          value.url,
          summary,
          ...(notes.length ? [notes.join(" · ")] : []),
          "",
          ...lines,
          ...(contextLines.length ? ["", "Page context:", ...contextLines] : []),
          "",
          tail,
        ].join("\n");
        return [{ type: "text", text }];
      },
    },
    execute: async (args) => {
      const cap = Number.isInteger(args.max) && args.max > 0 ? args.max : DEFAULT_SNAP_MAX;
      const data = await callBridge(
        endpoint,
        "snapshot",
        { ...tabSelector(args), ...frameSelector(args), max: cap, text: args.text === true, diff: args.diff === true },
        timeoutMs,
      );
      let nodes = Array.isArray(data.nodes) ? data.nodes : [];
      let filtered = 0;
      if (args.filter) {
        const needle = String(args.filter).toLowerCase();
        const keep = nodes.filter((n) =>
          [n.name, n.href, n.selector, n.kind].some((field) =>
            String(field ?? "").toLowerCase().includes(needle),
          ),
        );
        filtered = nodes.length - keep.length;
        nodes = keep;
      }
      return {
        tabId: data.tabId,
        frameId: data.frameId,
        url: data.url,
        title: data.title,
        total: data.total,
        count: nodes.length,
        truncated: data.truncated === true,
        iframes: data.iframes || 0,
        refs: data.refs === true,
        filtered,
        removed: Array.isArray(data.removed) ? data.removed : [],
        changed: data.changed,
        nodes,
        context: args.text === true && Array.isArray(data.context) ? data.context.slice(0, 80) : [],
      };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Snapshot${args.filter ? ` · ${args.filter}` : ""}`,
      kind: "other",
    }),
  });

  const clickTool = defineTool({
    name: "browser_click",
    description:
      "Click an element in a Chrome tab — by `ref` from browser_snapshot (preferred) or by CSS `selector`. " +
      "The element is scrolled into view and the click is a real mouse press at its center, so framework " +
      "handlers and links behave normally. Refs survive re-renders; if the page navigates the ref goes stale " +
      "and you should take a new snapshot.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      ref: {
        type: "integer",
        description: "Element ref from browser_snapshot. Preferred over selector.",
      },
      selector: {
        type: "string",
        description: "CSS selector of the element to click, for when no ref is available.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: `Clicked ${value.clicked} in tab ${value.tabId} at (${value.x}, ${value.y}).`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args) };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      if (params.ref === undefined && !params.selector) {
        throw new Error("browser_click needs `ref` (from browser_snapshot) or `selector`");
      }
      const data = await callBridge(endpoint, "click", params, timeoutMs);
      return { tabId: data.tabId, clicked: data.clicked, x: data.x, y: data.y };
    },
    presentCall: (args) => ({
      card: "generic",
      title: args.ref !== undefined ? `Click ref ${args.ref}` : `Click ${args.selector}`,
      kind: "other",
    }),
  });

  const typeTool = defineTool({
    name: "browser_type",
    description:
      "Type text into a Chrome tab. With a `ref` (from browser_snapshot) or a `selector` the element is " +
      "focused and its current text selected first; without either, text goes to the element that already has " +
      "focus. Uses a real insertText, so IME-free typing lands exactly as typed.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      text: {
        type: "string",
        required: true,
        description: "The text to insert.",
      },
      ref: {
        type: "integer",
        description: "Element ref from browser_snapshot. Preferred over selector.",
      },
      selector: {
        type: "string",
        description: "CSS selector of the input to focus before typing.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Typed ${value.typed} characters into tab ${value.tabId}.` },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args), text: args.text };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      const data = await callBridge(endpoint, "type", params, timeoutMs);
      return { tabId: data.tabId, typed: data.typed };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Type into ${args.ref !== undefined ? `ref ${args.ref}` : args.selector || "focused element"}`,
      kind: "other",
    }),
  });

  const shotTool = defineTool({
    name: "browser_shot",
    description:
      "Screenshot a Chrome tab and save it as a PNG on disk; returns the file path so it can be shown " +
      "or read back. Use full: true for the whole scrollable page, or clip to capture just one rectangle " +
      "or one element instead of the whole viewport.",
    parameters: {
      ...TAB_PARAMS,
      full: {
        type: "boolean",
        description: "Capture beyond the viewport (whole page). Defaults to false.",
      },
      clip: {
        type: "object",
        description:
          "Capture only this region. Give {x, y, width, height} in CSS pixels, or {selector} to clip to an " +
          "element. Optional scale (1 = CSS pixels, 2 = retina).",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          selector: { type: "string" },
          scale: { type: "number" },
        },
        additionalProperties: false,
      },
      path: {
        type: "string",
        description: "Optional output directory. Defaults to .agent-bridge under the working directory.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `Screenshot saved: ${value.path} (${value.bytes} bytes); ` +
            (value.clip
              ? `clip ${Math.round(value.clip.width)}×${Math.round(value.clip.height)} CSS px`
              : `viewport ${value.viewportWidth}×${value.viewportHeight} CSS px`) +
            ` at device scale ${value.deviceScaleFactor}.`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), full: args.full === true };
      if (args.clip && typeof args.clip === "object") params.clip = args.clip;
      const data = await callBridge(endpoint, "shot", params, timeoutMs);
      const dir = args.path ? resolve(args.path) : join(process.cwd(), ".agent-bridge");
      await mkdir(dir, { recursive: true });
      const file = join(dir, `shot-${Date.now()}.png`);
      const bytes = Buffer.from(String(data.data || ""), "base64");
      await writeFile(file, bytes);
      return {
        tabId: data.tabId,
        path: file,
        bytes: bytes.length,
        viewportWidth: data.viewportWidth,
        viewportHeight: data.viewportHeight,
        deviceScaleFactor: data.deviceScaleFactor,
        clip: data.clip,
      };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Screenshot${args.full ? " (full page)" : args.clip ? " (region)" : ""}`,
      kind: "other",
    }),
  });

  const gotoTool = defineTool({
    name: "browser_goto",
    description: "Navigate a Chrome tab to a URL, reusing the tab the user already has rather than opening a new one.",
    parameters: {
      ...TAB_PARAMS,
      url: { type: "string", required: true, description: "Absolute URL to load." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Tab ${value.id} is loading ${value.url}` },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(endpoint, "goto", { ...tabSelector(args), url: args.url }, timeoutMs);
      return { id: data.id, url: data.url };
    },
    presentCall: (args) => ({ card: "generic", title: `Open ${args.url}`, kind: "other" }),
  });

  const evalTool = defineTool({
    name: "browser_eval",
    description:
      "Evaluate a JavaScript expression in a Chrome tab and return its JSON-serializable value. " +
      "Await promises, and use it for reading page state that innerText does not expose.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      expr: {
        type: "string",
        required: true,
        description: "Expression evaluated in the page (top-level await is allowed).",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: `Tab ${value.tabId} → ${JSON.stringify(value.value, null, 2)}`,
        },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(endpoint, "eval", { ...tabSelector(args), ...frameSelector(args), expr: args.expr }, timeoutMs);
      return { tabId: data.tabId, value: data.value };
    },
    presentCall: () => ({ card: "generic", title: "Evaluate in page", kind: "other" }),
  });

  const keyTool = defineTool({
    name: "browser_key",
    description:
      "Press a key in a Chrome tab — Enter to submit a form or search box, Tab to move focus, Escape to " +
      "close a dialog, arrow keys to move a selection. Use browser_type first to fill the field, then this " +
      "to confirm. Named keys: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, " +
      "PageUp, PageDown, Space.",
    parameters: {
      ...TAB_PARAMS,
      key: {
        type: "string",
        required: true,
        description: "Key name (Enter, Tab, Escape, ArrowDown, ...) or a single character.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Pressed ${value.key} in tab ${value.tabId}.` },
      ],
    },
    execute: async (args) => {
      const resolved = resolveKey(String(args.key));
      const params = { ...tabSelector(args), key: resolved.key, code: resolved.code };
      if (resolved.vk !== undefined) params.vk = resolved.vk;
      const data = await callBridge(endpoint, "key", params, timeoutMs);
      return { tabId: data.tabId, key: data.key };
    },
    presentCall: (args) => ({ card: "generic", title: `Press ${args.key}`, kind: "other" }),
  });

  const openTool = defineTool({
    name: "browser_open",
    description:
      "Open a NEW tab in Chrome and return its tab id. Prefer browser_goto when the user already has the " +
      "site open; use this to start a separate task without disturbing the tab they are reading.",
    parameters: {
      url: { type: "string", required: true, description: "Absolute URL to open." },
      active: {
        type: "boolean",
        description: "Bring the new tab to the front. Defaults to true; pass false to work in the background.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Opened tab ${value.id}: ${value.url}` },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(
        endpoint,
        "open",
        { url: args.url, active: args.active !== false },
        timeoutMs,
      );
      return { id: data.id, url: data.url };
    },
    presentCall: (args) => ({ card: "generic", title: `Open ${args.url}`, kind: "other" }),
  });

  const waitForTool = defineTool({
    name: "browser_wait_for",
    description:
      "Wait until the supplied CSS selector, visible text, URL substring, and/or JavaScript state expression " +
      "matches. When multiple conditions are supplied, all must match. Returns met:false on timeout.",
    parameters: {
      ...TAB_PARAMS,
      selector: {
        type: "string",
        description: "CSS selector that must resolve to an element.",
      },
      text: {
        type: "string",
        description: "Substring that must appear in the page's visible text.",
      },
      url: {
        type: "string",
        description: "URL substring that must appear in location.href.",
      },
      expression: {
        type: "string",
        description: "JavaScript expression that must evaluate truthy; supports a Promise result.",
      },
      timeoutMs: {
        type: "integer",
        description: `How long to wait before giving up. Defaults to ${DEFAULT_WAIT_MS}ms.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.met
            ? `Condition met after ${value.waitedMs}ms in tab ${value.tabId}.`
            : `Condition never became true within ${value.waitedMs}ms in tab ${value.tabId}.`,
        },
      ],
    },
    timeoutMs: 180000,
    execute: async (args) => {
      const checks = [];
      if (args.selector) checks.push("selector");
      if (args.text) checks.push("text");
      if (args.url) checks.push("url");
      if (args.expression) checks.push("expression");
      if (!checks.length) throw new Error("browser_wait_for needs selector, text, url, or expression");
      const budget = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS;
      const params = { ...tabSelector(args), timeoutMs: budget };
      if (args.selector !== undefined) params.selector = args.selector;
      if (args.text !== undefined) params.text = args.text;
      if (args.url !== undefined) params.url = args.url;
      if (args.expression !== undefined) params.expression = args.expression;
      const data = await callBridge(endpoint, "waitFor", params, budget + 5000);
      return { tabId: data.tabId, met: data.met === true, waitedMs: data.waitedMs };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Wait for ${args.selector || args.text || args.url || "page state"}`,
      kind: "other",
    }),
  });

  const htmlTool = defineTool({
    name: "browser_html",
    description: "Read the rendered HTML of a Chrome tab. The result is capped; use this when page structure matters.",
    parameters: {
      ...TAB_PARAMS,
      maxChars: { type: "integer", description: "Character cap. Defaults to 20000." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{
        type: "text",
        text: `Tab ${value.tabId} — ${value.chars} HTML characters${value.truncated ? ` (showing ${value.html.length})` : ""}:\n\n${value.html}`,
      }],
    },
    execute: async (args) => {
      const cap = Number.isInteger(args.maxChars) && args.maxChars > 0 ? args.maxChars : DEFAULT_TEXT_MAX;
      const data = await callBridge(endpoint, "html", { ...tabSelector(args), max: cap }, timeoutMs);
      const { text, truncated } = clip(data.value, cap);
      return { tabId: data.tabId, chars: String(data.value ?? "").length, truncated, html: text };
    },
    presentCall: (args) => ({ card: "generic", title: `Read HTML${args.match ? ` · ${args.match}` : ""}`, kind: "other" }),
  });

  const activateTool = defineTool({
    name: "browser_activate",
    description: "Bring a Chrome tab to the foreground by tab id or title/URL substring.",
    parameters: { ...TAB_PARAMS },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Activated tab ${value.activated}: ${value.title || "(no title)"}` }],
    },
    execute: async (args) => callBridge(endpoint, "activate", tabSelector(args), timeoutMs),
    presentCall: (args) => ({ card: "generic", title: `Activate tab${args.match ? ` · ${args.match}` : ""}`, kind: "other" }),
  });

  const closeTool = defineTool({
    name: "browser_close",
    description: "Close a Chrome tab. This is destructive; set confirm=true only when the user requested closing that tab.",
    parameters: {
      ...TAB_PARAMS,
      confirm: { type: "boolean", required: true, description: "Must be true to close the selected tab." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Closed tab ${value.closed}.` }],
    },
    execute: async (args) => {
      if (args.confirm !== true) throw new Error("browser_close requires confirm=true");
      return callBridge(endpoint, "close", tabSelector(args), timeoutMs);
    },
    presentCall: (args) => ({ card: "generic", title: `Close tab${args.match ? ` · ${args.match}` : ""}`, kind: "other" }),
  });

  const reloadTool = defineTool({
    name: "browser_reload",
    description: "Reload a Chrome tab by tab id or title/URL substring.",
    parameters: { ...TAB_PARAMS },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Reloaded tab ${value.reloaded}.` }],
    },
    execute: async (args) => callBridge(endpoint, "reload", tabSelector(args), timeoutMs),
    presentCall: (args) => ({ card: "generic", title: `Reload tab${args.match ? ` · ${args.match}` : ""}`, kind: "other" }),
  });

  const scrollTool = defineTool({
    name: "browser_scroll",
    description: "Scroll a Chrome tab by signed pixel deltas. Defaults to 500 CSS pixels down; x/y target a viewport point.",
    parameters: {
      ...TAB_PARAMS,
      deltaY: { type: "number", description: "Vertical wheel delta in CSS pixels; positive scrolls down." },
      deltaX: { type: "number", description: "Horizontal wheel delta in CSS pixels." },
      x: { type: "number", description: "Viewport x coordinate; defaults to the center." },
      y: { type: "number", description: "Viewport y coordinate; defaults to the center." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Scrolled tab ${value.tabId} by (${value.deltaX}, ${value.deltaY}) at (${value.x}, ${value.y}).` }],
    },
    execute: async (args) => {
      const deltaX = Number.isFinite(args.deltaX) ? Math.max(-5000, Math.min(5000, args.deltaX)) : 0;
      const deltaY = Number.isFinite(args.deltaY) ? Math.max(-5000, Math.min(5000, args.deltaY)) : 500;
      const data = await callBridge(endpoint, "scroll", { ...tabSelector(args), deltaX, deltaY, x: args.x, y: args.y }, timeoutMs);
      return { tabId: data.tabId, deltaX: data.deltaX, deltaY: data.deltaY, x: data.x, y: data.y };
    },
    presentCall: (args) => ({ card: "generic", title: `Scroll${args.match ? ` · ${args.match}` : ""}`, kind: "other" }),
  });

  const selectTool = defineTool({
    name: "browser_select_option",
    description: "Choose an option in a native HTML select by ref or selector and by option value or exact visible label.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      ref: { type: "integer", description: "Select element ref from browser_snapshot." },
      selector: { type: "string", description: "CSS selector for the select element." },
      value: { type: "string", description: "Exact option value; provide this or label." },
      label: { type: "string", description: "Exact visible option label; provide this or value." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Selected ${JSON.stringify(value.label)} (${JSON.stringify(value.value)}) in tab ${value.tabId}.` }],
    },
    execute: async (args) => {
      if ((args.ref === undefined) === !args.selector) throw new Error("provide exactly one of ref or selector");
      if ((args.value === undefined) === (args.label === undefined)) throw new Error("provide exactly one of value or label");
      const params = { ...tabSelector(args), ...frameSelector(args), value: args.value, label: args.label };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      const data = await callBridge(endpoint, "select", params, timeoutMs);
      return { tabId: data.tabId, value: data.value, label: data.label };
    },
    presentCall: () => ({ card: "generic", title: "Select option", kind: "other" }),
  });

  const checkTool = defineTool({
    name: "browser_check",
    description: "Set a checkbox, radio, or role=checkbox/switch to the requested checked state using a real click.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      ref: { type: "integer", description: "Control ref from browser_snapshot." },
      selector: { type: "string", description: "CSS selector for the control." },
      checked: { type: "boolean", required: true, description: "Whether the control should be checked." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{
        type: "text",
        text: value.verified
          ? `${value.checked ? "Checked" : "Unchecked"} control in tab ${value.tabId}.`
          : `Click sent, but tab ${value.tabId} reports ${value.checked ? "checked" : "unchecked"}; the requested state was not confirmed.`,
      }],
    },
    execute: async (args) => {
      if ((args.ref === undefined) === !args.selector) throw new Error("provide exactly one of ref or selector");
      const params = { ...tabSelector(args), ...frameSelector(args), checked: args.checked };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      return callBridge(endpoint, "check", params, timeoutMs);
    },
    presentCall: (args) => ({ card: "generic", title: `${args.checked ? "Check" : "Uncheck"} control`, kind: "other" }),
  });

  const clickAtTool = defineTool({
    name: "browser_click_at",
    description: "Click a point in the visible viewport using CSS-pixel coordinates, for controls that have no DOM ref. Use browser_shot metadata to map screenshot pixels; full-page images need scrolling first.",
    parameters: {
      ...TAB_PARAMS,
      x: { type: "number", required: true, description: "Viewport x coordinate in CSS pixels." },
      y: { type: "number", required: true, description: "Viewport y coordinate in CSS pixels." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Clicked viewport point (${value.x}, ${value.y}) in tab ${value.tabId}.` }],
    },
    execute: async (args) => {
      const data = await callBridge(endpoint, "clickAt", { ...tabSelector(args), x: args.x, y: args.y }, timeoutMs);
      return { tabId: data.tabId, x: data.x, y: data.y, viewportWidth: data.viewportWidth, viewportHeight: data.viewportHeight };
    },
    presentCall: () => ({ card: "generic", title: "Click viewport point", kind: "other" }),
  });

  const cookiesTool = defineTool({
    name: "browser_cookies",
    description:
      "List the cookies Chrome currently holds, filtered by a domain or name substring. Values are never " +
      "returned — only the domain, name and value length — so use this to check login/session presence, not " +
      "to read secret values.",
    parameters: {
      filter: {
        type: "string",
        description: "Substring matched against the cookie domain (e.g. \"github.com\").",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.total
            ? `${value.total} cookie(s) in tab ${value.tabId}:\n` +
              value.cookies.map((c) => `${c.domain} · ${c.name} (${c.len} chars)`).join("\n")
            : `No cookies in tab ${value.tabId}.`,
        },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(
        endpoint,
        "cookies",
        { filter: args.filter || "" },
        timeoutMs,
      );
      return { tabId: data.tabId, total: data.total, cookies: data.cookies };
    },
    presentCall: (args) => ({ card: "generic", title: `List cookies${args.filter ? ` · ${args.filter}` : ""}`, kind: "other" }),
  });

  const batchTool = defineTool({
    name: "browser_batch",
    description:
      "Run several browser actions in order against the same tab with a single call, so filling a form does " +
      "not cost one tool round-trip per field. Each step reuses the arguments of a single browser_* tool " +
      "(click, hover, context_click, drag, type, select_option, check, scroll, click_at, key, wait_for, eval). " +
      "Steps run sequentially; if one fails the rest are skipped and the error is returned.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      steps: {
        type: "array",
        required: true,
        description:
          "Ordered actions. Each item is {action, ...args}; action is one of click|hover|context_click|drag|type|select_option|check|scroll|click_at|key|wait_for|eval.",
        items: {
          type: "object",
          required: ["action"],
          properties: {
            action: {
              type: "string",
              description: "Action name: click|hover|context_click|drag|type|select_option|check|scroll|click_at|key|wait_for|eval.",
            },
          },
          additionalProperties: true,
        },
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => {
        const rows = value.results
          .map((r, i) => `${i}. ${r.ok ? "ok" : "FAILED"}: ${r.summary}`)
          .join("\n");
        return [{ type: "text", text: `${value.done}/${value.total} step(s) done in tab ${value.tabId}:\n${rows}` }];
      },
    },
    execute: async (args) => {
      if (!Array.isArray(args.steps) || !args.steps.length) throw new Error("browser_batch needs a non-empty steps array");
      const tab = tabSelector(args);
      const topFrame = frameSelector(args);
      const results = [];
      let done = 0;
      for (let i = 0; i < args.steps.length; i += 1) {
        const step = args.steps[i] || {};
        const action = String(step.action || "").toLowerCase();
        const stepFrame = { ...topFrame, ...frameSelector(step) };
        let bridgeAction;
        let params = { ...tab, ...stepFrame };
        let summary;
        try {
          switch (action) {
            case "click":
              bridgeAction = "click";
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              if (params.ref === undefined && !params.selector) throw new Error("click needs ref or selector");
              summary = `click ${step.ref !== undefined ? `ref ${step.ref}` : step.selector}`;
              break;
            case "hover":
              bridgeAction = "hover";
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              if (params.ref === undefined && !params.selector) throw new Error("hover needs ref or selector");
              summary = `hover ${step.ref !== undefined ? `ref ${step.ref}` : step.selector}`;
              break;
            case "context_click":
              bridgeAction = "contextClick";
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              if (params.ref === undefined && !params.selector) throw new Error("context_click needs ref or selector");
              summary = `context_click ${step.ref !== undefined ? `ref ${step.ref}` : step.selector}`;
              break;
            case "drag":
              bridgeAction = "drag";
              params.from = step.from;
              params.to = step.to;
              if (step.steps !== undefined) params.steps = step.steps;
              if (step.holdMs !== undefined) params.holdMs = step.holdMs;
              summary = "drag";
              break;
            case "type":
              bridgeAction = "type";
              if (typeof step.text !== "string") throw new Error("type needs text");
              params.text = step.text;
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              summary = `type ${step.text.length} chars`;
              break;
            case "select_option":
              bridgeAction = "select";
              if ((step.ref === undefined) === !step.selector) throw new Error("select_option needs exactly one of ref or selector");
              if ((step.value === undefined) === (step.label === undefined)) throw new Error("select_option needs exactly one of value or label");
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              params.value = step.value;
              params.label = step.label;
              summary = `select ${step.label ?? step.value}`;
              break;
            case "check":
              bridgeAction = "check";
              if ((step.ref === undefined) === !step.selector) throw new Error("check needs exactly one of ref or selector");
              if (typeof step.checked !== "boolean") throw new Error("check needs a boolean checked");
              if (step.ref !== undefined) params.ref = step.ref;
              if (step.selector !== undefined) params.selector = step.selector;
              params.checked = step.checked;
              summary = `${step.checked ? "check" : "uncheck"}`;
              break;
            case "scroll":
              bridgeAction = "scroll";
              params.deltaX = step.deltaX;
              params.deltaY = step.deltaY;
              params.x = step.x;
              params.y = step.y;
              summary = `scroll (${step.deltaX ?? 0}, ${step.deltaY ?? 500})`;
              break;
            case "click_at":
              bridgeAction = "clickAt";
              if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) throw new Error("click_at needs numeric x and y");
              params.x = step.x;
              params.y = step.y;
              summary = `click_at (${step.x}, ${step.y})`;
              break;
            case "key":
              bridgeAction = "key";
              if (typeof step.key !== "string") throw new Error("key needs a key name");
              const resolved = resolveKey(step.key);
              params.key = resolved.key;
              params.code = resolved.code;
              if (resolved.vk !== undefined) params.vk = resolved.vk;
              summary = `press ${step.key}`;
              break;
            case "wait_for":
              bridgeAction = "waitFor";
              if (step.selector === undefined && step.text === undefined && step.url === undefined && step.expression === undefined) {
                throw new Error("wait_for needs selector, text, url, or expression");
              }
              if (step.selector !== undefined) params.selector = step.selector;
              if (step.text !== undefined) params.text = step.text;
              if (step.url !== undefined) params.url = step.url;
              if (step.expression !== undefined) params.expression = step.expression;
              params.timeoutMs = Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? step.timeoutMs : DEFAULT_WAIT_MS;
              summary = `wait_for`;
              break;
            case "eval":
              bridgeAction = "eval";
              if (typeof step.expr !== "string") throw new Error("eval needs expr");
              params.expr = step.expr;
              summary = "eval";
              break;
            default:
              throw new Error(`unknown batch action: ${action}`);
          }
          await callBridge(endpoint, bridgeAction, params, timeoutMs);
          done += 1;
          results.push({ ok: true, summary });
        } catch (err) {
          results.push({ ok: false, summary, error: String((err && err.message) || err) });
          break;
        }
      }
      return { tabId: tab.tabId, total: args.steps.length, done, results };
    },
    presentCall: () => ({ card: "generic", title: "Run browser batch", kind: "other" }),
  });

  const hoverTool = defineTool({
    name: "browser_hover",
    description:
      "Move the real mouse over an element so hover-only UI (dropdown menus, tooltips, hover cards) opens. " +
      "Moves in a small pattern and dwells, because a single jump is often ignored by menus that open on mouseenter.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      ref: { type: "integer", description: "Element ref from browser_snapshot. Preferred over selector." },
      selector: { type: "string", description: "CSS selector of the element to hover." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Hovered ${value.target} in tab ${value.tabId} at (${value.x}, ${value.y}).` },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args) };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      if (params.ref === undefined && !params.selector) {
        throw new Error("browser_hover needs `ref` (from browser_snapshot) or `selector`");
      }
      const data = await callBridge(endpoint, "hover", params, timeoutMs);
      return data;
    },
    presentCall: (args) => ({
      card: "generic",
      title: args.ref !== undefined ? `Hover ref ${args.ref}` : `Hover ${args.selector}`,
      kind: "other",
    }),
  });

  const contextClickTool = defineTool({
    name: "browser_context_click",
    description:
      "Right-click an element to open its browser context menu (save image, copy link, inspect). " +
      "The menu itself is Chrome UI, not page DOM, so follow up with browser_key if you need to pick an item.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      ref: { type: "integer", description: "Element ref from browser_snapshot. Preferred over selector." },
      selector: { type: "string", description: "CSS selector of the element to right-click." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        { type: "text", text: `Right-clicked ${value.target} in tab ${value.tabId} at (${value.x}, ${value.y}).` },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args) };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      if (params.ref === undefined && !params.selector) {
        throw new Error("browser_context_click needs `ref` (from browser_snapshot) or `selector`");
      }
      return await callBridge(endpoint, "contextClick", params, timeoutMs);
    },
    presentCall: (args) => ({
      card: "generic",
      title: args.ref !== undefined ? `Right-click ref ${args.ref}` : `Right-click ${args.selector}`,
      kind: "other",
    }),
  });

  const uploadTool = defineTool({
    name: "browser_upload",
    description:
      "Set the files on an <input type=file> using real local paths, which no click can do — the OS file " +
      "dialog is outside the page. Paths must exist on this machine; the browser reads them directly.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      files: {
        type: "array",
        required: true,
        description: "Absolute paths of the files to attach.",
        items: { type: "string" },
      },
      ref: { type: "integer", description: "Ref of the file input from browser_snapshot." },
      selector: { type: "string", description: 'CSS selector of the file input, e.g. `input[type=file]`.' },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.accepted.length
            ? `Attached ${value.accepted.length} file(s) in tab ${value.tabId}: ${value.accepted.join(", ")}.`
            : `Set ${value.requested} file(s) on tab ${value.tabId}; the input did not report files back.`,
        },
      ],
    },
    execute: async (args) => {
      if (!Array.isArray(args.files) || !args.files.length) {
        throw new Error("browser_upload needs a non-empty `files` array of absolute paths");
      }
      const params = { ...tabSelector(args), ...frameSelector(args), files: args.files };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      if (params.ref === undefined && !params.selector) {
        throw new Error("browser_upload needs `ref` or `selector` pointing at the file input");
      }
      return await callBridge(endpoint, "upload", params, timeoutMs);
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Upload ${Array.isArray(args.files) ? args.files.length : 0} file(s)`,
      kind: "other",
    }),
  });

  const framesTool = defineTool({
    name: "browser_frames",
    description:
      "List the frames in a tab (id, parent, depth, URL) so a cross-origin iframe can be targeted by " +
      "frameId, frameUrl, or frameIndex on the other browser_* tools.",
    parameters: { ...TAB_PARAMS },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.frames.length
            ? value.frames
                .map((f) => `${f.depth === 0 ? "main" : `  ${"  ".repeat(f.depth - 1)}frame`} ${f.frameId}\n      ${f.url}`)
                .join("\n")
            : "No frames reported.",
        },
      ],
    },
    execute: async (args) => {
      const data = await callBridge(endpoint, "frames", { ...tabSelector(args) }, timeoutMs);
      return { tabId: data.tabId, frames: data.frames };
    },
    presentCall: () => ({ card: "generic", title: "List frames", kind: "other" }),
  });

  const dragTool = defineTool({
    name: "browser_drag",
    description:
      "Drag from one point or element to another with the real mouse, moving in intermediate steps while the " +
      "button is held — a single jump is ignored by most drag-and-drop libraries. Endpoints take either " +
      "CSS-pixel x/y or ref/selector.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      from: {
        type: "object",
        required: true,
        description: "Start point: {x, y} or {ref} or {selector}.",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          ref: { type: "integer" },
          selector: { type: "string" },
        },
        additionalProperties: false,
      },
      to: {
        type: "object",
        required: true,
        description: "End point: {x, y} or {ref} or {selector}.",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          ref: { type: "integer" },
          selector: { type: "string" },
        },
        additionalProperties: false,
      },
      steps: {
        type: "integer",
        description: "Intermediate mouse moves. Defaults to 12; more makes libraries see a smoother drag.",
      },
      holdMs: {
        type: "integer",
        description: "How long to hold the button on the target before releasing, in ms. Defaults to 60.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: `Dragged (${value.from.x}, ${value.from.y}) to (${value.to.x}, ${value.to.y}) in ${value.steps} steps.`,
        },
      ],
    },
    execute: async (args) => {
      const from = args.from || {};
      const to = args.to || {};
      for (const [spec, label] of [[from, "from"], [to, "to"]]) {
        const hasPoint = Number.isFinite(spec.x) && Number.isFinite(spec.y);
        const hasTarget = spec.ref !== undefined || spec.selector !== undefined;
        if (!hasPoint && !hasTarget) throw new Error(`browser_drag \`${label}\` needs x/y, ref, or selector`);
      }
      const params = { ...tabSelector(args), ...frameSelector(args), from, to };
      if (args.steps !== undefined) params.steps = args.steps;
      if (args.holdMs !== undefined) params.holdMs = args.holdMs;
      return await callBridge(endpoint, "drag", params, Math.max(timeoutMs, 30000));
    },
    presentCall: () => ({ card: "generic", title: "Drag", kind: "other" }),
  });

  ctx.tools.register(tabsTool);
  ctx.tools.register(snapshotTool);
  ctx.tools.register(textTool);
  ctx.tools.register(clickTool);
  ctx.tools.register(typeTool);
  ctx.tools.register(shotTool);
  ctx.tools.register(gotoTool);
  ctx.tools.register(evalTool);
  ctx.tools.register(keyTool);
  ctx.tools.register(openTool);
  ctx.tools.register(waitForTool);
  ctx.tools.register(htmlTool);
  ctx.tools.register(activateTool);
  ctx.tools.register(closeTool);
  ctx.tools.register(reloadTool);
  ctx.tools.register(scrollTool);
  ctx.tools.register(selectTool);
  ctx.tools.register(checkTool);
  ctx.tools.register(clickAtTool);
  ctx.tools.register(batchTool);
  ctx.tools.register(cookiesTool);
  ctx.tools.register(hoverTool);
  ctx.tools.register(contextClickTool);
  ctx.tools.register(uploadTool);
  ctx.tools.register(framesTool);
  ctx.tools.register(dragTool);
}
