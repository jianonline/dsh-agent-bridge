/**
 * dsh-agent-bridge — model-facing tools over the local DSH Agent Bridge.
 * Shared transport/token/key helpers live in ./core.js.
 *
 * @module dsh-agent-bridge
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  DEFAULT_SNAP_MAX,
  DEFAULT_TEXT_MAX,
  DEFAULT_WAIT_MS,
  FRAME_PARAMS,
  TAB_PARAMS,
  callBridge,
  clip,
  frameSelector,
  normalizeBatchSteps,
  parseShotFormat,
  probeHealth,
  resolveKey,
  resolveModifiers,
  saveScreenshot,
  tabSelector,
} from "./core.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "agent-bridge";

/** Services required to register tools. */
export const inject = ["tools"];

/** Deployment configuration: relay address and the per-call wait budget. */
export const Config = z.object({
  endpoint: z.string().default("http://127.0.0.1:9231"),
  timeoutMs: z.number().default(60000),
});

/** Longest eval value shown in a batch text summary before it is ellipsized. */
const BATCH_VALUE_MAX = 200;

/**
 * Compact one-line preview of an eval step's value for the batch text summary.
 * Strings keep their JSON quotes so a value is distinguishable from a bare number;
 * anything unsupported falls back to String(), and long values are clipped with "…".
 */
function batchValuePreview(value, max = BATCH_VALUE_MAX) {
  if (typeof value === "string") {
    // Clip the text itself, then re-wrap, so the preview stays a valid JSON string.
    const text = value.replace(/\s+/g, " ");
    return text.length > max ? `"${text.slice(0, max)}…"` : JSON.stringify(text);
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  text = text.replace(/\s+/g, " ");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Per-step detail appended to a batch summary row (eval values, wait_for met/waitedMs). */
function batchStepDetail(entry) {
  const action = entry.action;
  if (action === "eval" && entry.data !== undefined) {
    return ` → ${batchValuePreview(entry.data.value)}`;
  }
  if (action === "wait_for" || action === "waitfor") {
    const bits = [];
    if (entry.met !== undefined) bits.push(`met=${entry.met}`);
    if (Number.isFinite(entry.waitedMs)) bits.push(`waitedMs=${entry.waitedMs}ms`);
    if (bits.length) return ` (${bits.join(" ")})`;
  }
  return "";
}

/**
 * Normalize the relay's per-step results into a stable, machine-readable list.
 *
 * The relay stops at the first failing step, so `rawResults` is usually shorter than
 * `steps`; the remaining entries are filled in as `skipped` so indexes always line up
 * with the caller's `steps` array. Every entry is at least
 * `{ index, action, ok, summary }`, plus `data` (verbatim relay payload), `error`
 * (failure text), or `skipped`/`met`/`waitedMs` where they apply.
 */
function buildBatchResults(steps, rawResults) {
  const entries = Array.isArray(rawResults) ? rawResults : [];
  const results = [];
  let failedIndex = -1;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    const action = String(step.action || "").toLowerCase();
    const fallback = action || `step ${i}`;
    const raw = entries[i];
    if (!raw) {
      results.push({
        index: i,
        action,
        ok: false,
        skipped: true,
        summary: fallback,
        error: failedIndex >= 0 ? `skipped after step ${failedIndex} failed` : "not executed",
      });
      continue;
    }
    const ok = raw.ok !== false;
    const entry = { index: i, action, ok, summary: String(raw.summary ?? fallback) };
    if (raw.data !== undefined) entry.data = raw.data;
    if (action === "wait_for" || action === "waitfor") {
      const data = raw.data || {};
      entry.met = ok ? data.met !== false : false;
      if (Number.isFinite(data.waitedMs)) {
        entry.waitedMs = data.waitedMs;
      }
      if (data.lastError) entry.lastError = String(data.lastError);
    }
    if (ok) {
      results.push(entry);
      continue;
    }
    entry.error = String(raw.error ?? "step failed");
    // A timed-out wait_for is reported as a thrown error by the relay; recover its budget.
    if (entry.waitedMs === undefined) {
      const timedOut = /timed out after (\d+)\s*ms/i.exec(entry.error);
      if (timedOut) entry.waitedMs = Number(timedOut[1]);
    }
    failedIndex = i;
    results.push(entry);
  }
  return results;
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
      ...FRAME_PARAMS,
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
      const data = await callBridge(endpoint, "text", { ...tabSelector(args), ...frameSelector(args) }, timeoutMs);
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
      "every visible interactive element — links, buttons, inputs, selects and custom role=... widgets " +
      "(including inside open Shadow DOM roots) — numbered with a [ref]. Call this before acting on a page you " +
      "have not looked at, then pass that number to browser_click or browser_type as ref. A ref tracks the " +
      "element itself, not a CSS path, so it survives re-renders and re-ordering and goes stale only when the " +
      "page navigates — take a new snapshot then.",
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
          "Applied before max truncation so matching elements further down a long page are never missed.",
      },
      diff: {
        type: "boolean",
        description:
          "Only list elements that are new or changed since the last snapshot in this tab/frame (reuses stable refs). " +
          "Good for watching a page update without re-reading everything. First call returns nothing and seeds the baseline; " +
          "make a plain snapshot first if you want the full initial list.",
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
        if (value.shadowRoots) notes.push(`${value.shadowRoots} shadow root(s) traversed`);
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
      const params = {
        ...tabSelector(args),
        ...frameSelector(args),
        max: cap,
        text: args.text === true,
        diff: args.diff === true,
      };
      if (typeof args.filter === "string" && args.filter.trim()) {
        params.filter = args.filter;
      }
      const data = await callBridge(endpoint, "snapshot", params, timeoutMs);
      const nodes = Array.isArray(data.nodes) ? data.nodes : [];
      return {
        tabId: data.tabId,
        frameId: data.frameId,
        url: data.url,
        title: data.title,
        total: data.total,
        count: nodes.length,
        truncated: data.truncated === true,
        iframes: data.iframes || 0,
        shadowRoots: data.shadowRoots || 0,
        refs: data.refs === true,
        filtered: Number.isInteger(data.filtered) ? data.filtered : 0,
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
      "Click (or double-click / modifier-click) an element in a Chrome tab — by `ref` from browser_snapshot (preferred) or by CSS `selector` (pierces open Shadow DOM). " +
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
        description: "CSS selector of the element to click (pierces open Shadow DOM), for when no ref is available.",
      },
      clickCount: {
        type: "integer",
        description: "Number of clicks: 1 (default) or 2 for double-click.",
      },
      modifiers: {
        type: "array",
        description: 'Optional modifier keys to hold while clicking: "ctrl", "meta", "alt", "shift" (e.g. meta+click to open in new tab).',
        items: { type: "string" },
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: `${value.clickCount === 2 ? "Double-clicked" : "Clicked"} ${value.clicked} in tab ${value.tabId} at (${value.x}, ${value.y}).`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args) };
      if (args.ref !== undefined) params.ref = args.ref;
      if (args.selector !== undefined) params.selector = args.selector;
      if (args.clickCount === 2) params.clickCount = 2;
      if (args.modifiers !== undefined) params.modifiers = resolveModifiers(args.modifiers);
      if (params.ref === undefined && !params.selector) {
        throw new Error("browser_click needs `ref` (from browser_snapshot) or `selector`");
      }
      const data = await callBridge(endpoint, "click", params, timeoutMs);
      return { tabId: data.tabId, clicked: data.clicked, clickCount: data.clickCount || 1, x: data.x, y: data.y };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `${args.clickCount === 2 ? "Double-click" : "Click"} ${args.ref !== undefined ? `ref ${args.ref}` : args.selector}`,
      kind: "other",
    }),
  });

  const typeTool = defineTool({
    name: "browser_type",
    description:
      "Type text into a Chrome tab. With a `ref` (from browser_snapshot) or a `selector` (pierces open Shadow DOM) the element is " +
      "focused and its current text selected first (set clear: false to append instead of replacing); without either, text goes to the element that already has " +
      "focus. Passing an empty string \"\" clears the selected text. Uses a real insertText, so IME-free typing lands exactly as typed.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
      text: {
        type: "string",
        required: true,
        description: "The text to insert (pass \"\" to clear the field).",
      },
      clear: {
        type: "boolean",
        description: "Select and replace existing text before typing. Defaults to true; pass false to append at the end.",
      },
      ref: {
        type: "integer",
        description: "Element ref from browser_snapshot. Preferred over selector.",
      },
      selector: {
        type: "string",
        description: "CSS selector of the input to focus before typing (pierces open Shadow DOM).",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.typed === 0
              ? `Cleared field in tab ${value.tabId}.`
              : `Typed ${value.typed} characters into tab ${value.tabId}.`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), ...frameSelector(args), text: args.text };
      if (args.clear === false) params.clear = false;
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
      "Screenshot a Chrome tab and save it on disk (PNG by default, or JPEG/WebP for smaller full-page captures); returns the file path so it can be shown " +
      "or read back. Use full: true for the whole scrollable page, or clip to capture just one rectangle " +
      "or one element instead of the whole viewport.",
    parameters: {
      ...TAB_PARAMS,
      full: {
        type: "boolean",
        description: "Capture beyond the viewport (whole page). Defaults to false.",
      },
      format: {
        type: "string",
        description: 'Image format: "png" (default), "jpeg", or "webp".',
      },
      quality: {
        type: "integer",
        description: "Compression quality (1-100) for jpeg/webp. Ignored for png.",
      },
      clip: {
        type: "object",
        description:
          "Capture only this region. Give {x, y, width, height} in CSS pixels, or {selector} to clip to an " +
          "element (pierces open Shadow DOM). Optional scale (1 = CSS pixels, 2 = retina).",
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
      const { format, ext } = parseShotFormat(args.format);
      const params = { ...tabSelector(args), full: args.full === true, format };
      if (format !== "png" && Number.isFinite(args.quality)) params.quality = args.quality;
      if (args.clip && typeof args.clip === "object") params.clip = args.clip;
      const data = await callBridge(endpoint, "shot", params, timeoutMs);
      const saved = await saveScreenshot(data.data, { path: args.path, ext });
      return {
        tabId: data.tabId,
        path: saved.path,
        bytes: saved.bytes,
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
    description:
      "Navigate a Chrome tab to a URL, reusing the tab the user already has rather than opening a new one. " +
      "Pass waitUntil: \"load\" to wait until the tab finishes loading before returning.",
    parameters: {
      ...TAB_PARAMS,
      url: { type: "string", required: true, description: "Absolute URL to load." },
      waitUntil: {
        type: "string",
        description: 'Optional: pass "load" to wait until the tab reaches complete status.',
      },
      timeoutMs: {
        type: "integer",
        description: `Wait timeout in ms when waitUntil is set. Defaults to ${DEFAULT_WAIT_MS}ms.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.loaded === true
              ? `Tab ${value.id} loaded ${value.url}`
              : value.loaded === false
                ? `Tab ${value.id} navigated to ${value.url} (load timed out)`
                : `Tab ${value.id} is loading ${value.url}`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), url: args.url };
      let budget = timeoutMs;
      if (args.waitUntil) {
        params.waitUntil = args.waitUntil;
        const waitMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS;
        params.timeoutMs = waitMs;
        budget = Math.max(timeoutMs, waitMs + 5000);
      }
      const data = await callBridge(endpoint, "goto", params, budget);
      return { id: data.id, url: data.url, ...(data.loaded !== undefined ? { loaded: data.loaded } : {}) };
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
      "close a dialog, arrow keys to move a selection, or modifier shortcuts (e.g. ctrl+a, meta+c, shift+Enter). " +
      "Named keys: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space.",
    parameters: {
      ...TAB_PARAMS,
      key: {
        type: "string",
        required: true,
        description: "Key name (Enter, Tab, Escape, ArrowDown, Space, ...) or a single character.",
      },
      modifiers: {
        type: "array",
        description: 'Optional modifier keys to hold: "ctrl", "meta", "alt", "shift".',
        items: { type: "string" },
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (args, value) => {
        const combo = Array.isArray(args.modifiers) && args.modifiers.length
          ? `${args.modifiers.join("+")}+${args.key}`
          : args.key;
        return [{ type: "text", text: `Pressed ${combo} in tab ${value.tabId}.` }];
      },
    },
    execute: async (args) => {
      const modifiers = resolveModifiers(args.modifiers);
      const resolved = resolveKey(String(args.key), modifiers);
      const params = { ...tabSelector(args), key: resolved.key, code: resolved.code, modifiers };
      if (resolved.vk !== undefined) params.vk = resolved.vk;
      if (resolved.text !== undefined) params.text = resolved.text;
      const data = await callBridge(endpoint, "key", params, timeoutMs);
      return { tabId: data.tabId, key: data.key, modifiers: data.modifiers };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Press ${Array.isArray(args.modifiers) && args.modifiers.length ? `${args.modifiers.join("+")}+` : ""}${args.key}`,
      kind: "other",
    }),
  });

  const openTool = defineTool({
    name: "browser_open",
    description:
      "Open a NEW tab in Chrome and return its tab id. Prefer browser_goto when the user already has the " +
      "site open; pass waitUntil: \"load\" to wait until the new tab finishes loading.",
    parameters: {
      url: { type: "string", required: true, description: "Absolute URL to open." },
      active: {
        type: "boolean",
        description: "Bring the new tab to the front. Defaults to true; pass false to work in the background.",
      },
      waitUntil: {
        type: "string",
        description: 'Optional: pass "load" to wait until the new tab reaches complete status.',
      },
      timeoutMs: {
        type: "integer",
        description: `Wait timeout in ms when waitUntil is set. Defaults to ${DEFAULT_WAIT_MS}ms.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.loaded === true
              ? `Opened and loaded tab ${value.id}: ${value.url}`
              : value.loaded === false
                ? `Opened tab ${value.id}: ${value.url} (load timed out)`
                : `Opened tab ${value.id}: ${value.url}`,
        },
      ],
    },
    execute: async (args) => {
      const params = { url: args.url, active: args.active !== false };
      let budget = timeoutMs;
      if (args.waitUntil) {
        params.waitUntil = args.waitUntil;
        const waitMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS;
        params.timeoutMs = waitMs;
        budget = Math.max(timeoutMs, waitMs + 5000);
      }
      const data = await callBridge(endpoint, "open", params, budget);
      return { id: data.id, url: data.url, ...(data.loaded !== undefined ? { loaded: data.loaded } : {}) };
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
      ...FRAME_PARAMS,
      selector: {
        type: "string",
        description: "CSS selector that must resolve to an element (pierces open Shadow DOM).",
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
            : `Condition never became true within ${value.waitedMs}ms in tab ${value.tabId}.${value.lastError ? ` Last error: ${value.lastError}` : ""}`,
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
      const params = { ...tabSelector(args), ...frameSelector(args), timeoutMs: budget };
      if (args.selector !== undefined) params.selector = args.selector;
      if (args.text !== undefined) params.text = args.text;
      if (args.url !== undefined) params.url = args.url;
      if (args.expression !== undefined) params.expression = args.expression;
      const data = await callBridge(endpoint, "waitFor", params, budget + 5000);
      return { tabId: data.tabId, met: data.met === true, waitedMs: data.waitedMs, ...(data.lastError ? { lastError: data.lastError } : {}) };
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Wait for ${args.selector || args.text || args.url || "page state"}`,
      kind: "other",
    }),
  });

  const htmlTool = defineTool({
    name: "browser_html",
    description: "Read the rendered HTML of a Chrome tab (or an iframe when frameId/frameUrl/frameIndex is set). The result is capped; use this when page structure matters.",
    parameters: {
      ...TAB_PARAMS,
      ...FRAME_PARAMS,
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
      const data = await callBridge(endpoint, "html", { ...tabSelector(args), ...frameSelector(args), max: cap }, timeoutMs);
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
    description:
      "Reload a Chrome tab by tab id or title/URL substring. Pass waitUntil: \"load\" to wait until reload completes.",
    parameters: {
      ...TAB_PARAMS,
      waitUntil: {
        type: "string",
        description: 'Optional: pass "load" to wait until the tab reaches complete status.',
      },
      timeoutMs: {
        type: "integer",
        description: `Wait timeout in ms when waitUntil is set. Defaults to ${DEFAULT_WAIT_MS}ms.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.loaded === true
              ? `Reloaded tab ${value.reloaded} (load complete).`
              : value.loaded === false
                ? `Reloaded tab ${value.reloaded} (load timed out).`
                : `Reloaded tab ${value.reloaded}.`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args) };
      let budget = timeoutMs;
      if (args.waitUntil) {
        params.waitUntil = args.waitUntil;
        const waitMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS;
        params.timeoutMs = waitMs;
        budget = Math.max(timeoutMs, waitMs + 5000);
      }
      return callBridge(endpoint, "reload", params, budget);
    },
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
    description: "Click (or double-click / modifier-click) a point in the visible viewport using CSS-pixel coordinates, for controls that have no DOM ref. Use browser_shot metadata to map screenshot pixels; full-page images need scrolling first.",
    parameters: {
      ...TAB_PARAMS,
      x: { type: "number", required: true, description: "Viewport x coordinate in CSS pixels." },
      y: { type: "number", required: true, description: "Viewport y coordinate in CSS pixels." },
      clickCount: { type: "integer", description: "Number of clicks: 1 (default) or 2 for double-click." },
      modifiers: {
        type: "array",
        description: 'Optional modifier keys to hold while clicking: "ctrl", "meta", "alt", "shift".',
        items: { type: "string" },
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `${value.clickCount === 2 ? "Double-clicked" : "Clicked"} viewport point (${value.x}, ${value.y}) in tab ${value.tabId}.` }],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), x: args.x, y: args.y };
      if (args.clickCount === 2) params.clickCount = 2;
      if (args.modifiers !== undefined) params.modifiers = resolveModifiers(args.modifiers);
      const data = await callBridge(endpoint, "clickAt", params, timeoutMs);
      return { tabId: data.tabId, x: data.x, y: data.y, clickCount: data.clickCount || 1, viewportWidth: data.viewportWidth, viewportHeight: data.viewportHeight };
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
      ...TAB_PARAMS,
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
        { ...tabSelector(args), filter: args.filter || "" },
        timeoutMs,
      );
      return { tabId: data.tabId, total: data.total, cookies: data.cookies };
    },
    presentCall: (args) => ({ card: "generic", title: `List cookies${args.filter ? ` · ${args.filter}` : ""}`, kind: "other" }),
  });

  const batchTool = defineTool({
    name: "browser_batch",
    description:
      "Run several browser actions in order against the same tab with a single relay round-trip, so filling a form does " +
      "not cost one tool round-trip per field. Each step reuses the arguments of a single browser_* tool " +
      "(click, hover, context_click, drag, type, select_option, check, scroll, click_at, key, wait_for, eval). " +
      "Steps run sequentially; if one fails the rest are marked skipped and the error is returned. Every step's " +
      "raw payload is returned in `results` (eval values under `data.value`, wait_for `met`/`waitedMs`), and the " +
      "text summary shows eval values inline (long values truncated).",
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
          properties: {
            action: {
              type: "string",
              required: true,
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
          .map((r) => {
            const mark = r.ok ? "ok" : r.skipped ? "skipped" : "FAILED";
            const error = !r.ok && r.error ? ` — ${r.error}` : "";
            return `${r.index}. ${mark}: ${r.summary}${batchStepDetail(r)}${error}`;
          })
          .join("\n");
        return [{ type: "text", text: `${value.done}/${value.total} step(s) done in tab ${value.tabId}:\n${rows}` }];
      },
    },
    timeoutMs: 240000,
    execute: async (args) => {
      const { steps: normalizedSteps, extraWaitMs } = normalizeBatchSteps(args.steps, DEFAULT_WAIT_MS);
      const batchTimeout = Math.min(240000, Math.max(timeoutMs, extraWaitMs + 20000));
      const data = await callBridge(
        endpoint,
        "batch",
        { ...tabSelector(args), ...frameSelector(args), steps: normalizedSteps },
        batchTimeout,
      );
      const results = buildBatchResults(normalizedSteps, data.results);
      return {
        tabId: data.tabId,
        total: normalizedSteps.length,
        done: results.filter((r) => r.ok).length,
        ok: results.every((r) => r.ok),
        results,
      };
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

  const dialogTool = defineTool({
    name: "browser_dialog",
    description:
      "Inspect or handle a native JavaScript dialog (alert, confirm, prompt, beforeunload) in a Chrome tab, " +
      "or set an automatic policy ('accept', 'dismiss', or 'manual') so future dialogs do not block CDP commands.",
    parameters: {
      ...TAB_PARAMS,
      accept: {
        type: "boolean",
        description: "Accept (true) or dismiss (false) the currently open dialog.",
      },
      promptText: {
        type: "string",
        description: "Text to enter into a prompt() dialog when accepting.",
      },
      policy: {
        type: "string",
        description: 'Optional auto-handling policy for future dialogs: "accept", "dismiss", or "manual".',
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => {
        if (value.handled) {
          const msg = value.dialog ? ` (${value.dialog.type}: ${JSON.stringify(value.dialog.message)})` : "";
          return [{ type: "text", text: `Handled dialog in tab ${value.tabId}${msg}. Policy: ${value.policy}.` }];
        }
        if (value.dialog) {
          return [{
            type: "text",
            text: `Open ${value.dialog.type} dialog in tab ${value.tabId}: ${JSON.stringify(value.dialog.message)}. Policy: ${value.policy}.`,
          }];
        }
        return [{ type: "text", text: `No open dialog in tab ${value.tabId}. Policy: ${value.policy}.` }];
      },
    },
    execute: async (args) => {
      const params = { ...tabSelector(args) };
      if (args.accept !== undefined) params.accept = args.accept;
      if (args.promptText !== undefined) params.promptText = args.promptText;
      if (args.policy !== undefined) params.policy = args.policy;
      return callBridge(endpoint, "dialog", params, timeoutMs);
    },
    presentCall: (args) => ({
      card: "generic",
      title: args.accept !== undefined ? (args.accept ? "Accept dialog" : "Dismiss dialog") : "Check/set dialog policy",
      kind: "other",
    }),
  });

  const consoleTool = defineTool({
    name: "browser_console",
    description:
      "Read recent console messages and uncaught exceptions buffered in a Chrome tab since debugger attach.",
    parameters: {
      ...TAB_PARAMS,
      level: {
        type: "string",
        description: 'Optional filter by level: "all" (default), "error", "warning", "log".',
      },
      clear: {
        type: "boolean",
        description: "Clear the console buffer after reading. Defaults to false.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.total
            ? `${value.total} console entry(ies) in tab ${value.tabId}:\n` +
              value.entries
                .map((e) => `[${e.level}] ${e.text}${e.url ? ` (${e.url}:${e.line})` : ""}`)
                .join("\n")
            : `No buffered console entries in tab ${value.tabId}.`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), clear: args.clear === true };
      if (args.level) params.level = args.level;
      return callBridge(endpoint, "console", params, timeoutMs);
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Read console${args.level ? ` · ${args.level}` : ""}`,
      kind: "other",
    }),
  });

  const networkTool = defineTool({
    name: "browser_network",
    description:
      "Read recent failed network requests (HTTP 4xx/5xx responses and network load failures) buffered in a Chrome tab since debugger attach.",
    parameters: {
      ...TAB_PARAMS,
      filter: {
        type: "string",
        description: "Optional URL substring filter (case-insensitive).",
      },
      clear: {
        type: "boolean",
        description: "Clear the failed-request buffer after reading. Defaults to false.",
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [
        {
          type: "text",
          text: value.total
            ? `${value.total} failed network request(s) in tab ${value.tabId}:\n` +
              value.entries
                .map((e) => `${e.method} ${e.status || e.errorText} ${e.url}`)
                .join("\n")
            : `No buffered network failures in tab ${value.tabId}.`,
        },
      ],
    },
    execute: async (args) => {
      const params = { ...tabSelector(args), clear: args.clear === true };
      if (args.filter) params.filter = args.filter;
      return callBridge(endpoint, "network", params, timeoutMs);
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Read network errors${args.filter ? ` · ${args.filter}` : ""}`,
      kind: "other",
    }),
  });

  const detachTool = defineTool({
    name: "browser_detach",
    description:
      "Detach the Chrome debugger from a tab when finished, dismissing Chrome's 'debugging this browser' banner.",
    parameters: { ...TAB_PARAMS },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: `Detached debugger from tab ${value.detached}.` }],
    },
    execute: async (args) => callBridge(endpoint, "detach", tabSelector(args), timeoutMs),
    presentCall: (args) => ({
      card: "generic",
      title: `Detach debugger${args.match ? ` · ${args.match}` : ""}`,
      kind: "other",
    }),
  });

  const pingTool = defineTool({
    name: "browser_ping",
    description:
      "Check end-to-end health of the local relay and Chrome extension, reporting relay version, deployment, extension connectivity, and round-trip latency.",
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{
        type: "text",
        text:
          `Relay ${value.relayVersion || "unknown"} (${value.deployment || "unknown"}) at ${value.endpoint} · ` +
          `extension: ${value.extensionConnected ? "connected" : "disconnected"} · ` +
          `RTT: ${value.rttMs}ms.`,
      }],
    },
    execute: async () => {
      const started = Date.now();
      const health = await probeHealth(endpoint);
      const pong = await callBridge(endpoint, "ping", {}, Math.min(timeoutMs, 10000));
      return {
        endpoint,
        relayVersion: health ? health.version : null,
        deployment: health ? health.deployment : null,
        extensionConnected: health ? health.extensionConnected === true : true,
        pong: pong && pong.pong === true,
        rttMs: Date.now() - started,
      };
    },
    presentCall: () => ({ card: "generic", title: "Ping browser bridge", kind: "other" }),
  });

  const historyTool = defineTool({
    name: "browser_history",
    description:
      "Navigate back or forward in a Chrome tab's native session history (works even on error pages or cross-origin redirects). Pass waitUntil: \"load\" to wait until navigation completes.",
    parameters: {
      ...TAB_PARAMS,
      direction: {
        type: "string",
        required: true,
        description: 'Direction to navigate: "back" or "forward".',
      },
      waitUntil: {
        type: "string",
        description: 'Optional: pass "load" to wait until the tab reaches complete status.',
      },
      timeoutMs: {
        type: "integer",
        description: `Wait timeout in ms when waitUntil is set. Defaults to ${DEFAULT_WAIT_MS}ms.`,
      },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{
        type: "text",
        text:
          `Navigated ${value.direction} in tab ${value.tabId}` +
          (value.url ? ` → ${value.url}` : "") +
          (value.loaded === true ? " (loaded)" : value.loaded === false ? " (load timed out)" : ""),
      }],
    },
    execute: async (args) => {
      const direction = String(args.direction || "").toLowerCase();
      if (direction !== "back" && direction !== "forward") {
        throw new Error("browser_history direction must be 'back' or 'forward'");
      }
      const params = { ...tabSelector(args), direction };
      let budget = timeoutMs;
      if (args.waitUntil) {
        params.waitUntil = args.waitUntil;
        const waitMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_WAIT_MS;
        params.timeoutMs = waitMs;
        budget = Math.max(timeoutMs, waitMs + 5000);
      }
      return callBridge(endpoint, "history", params, budget);
    },
    presentCall: (args) => ({ card: "generic", title: `Navigate ${args.direction}`, kind: "other" }),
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
  ctx.tools.register(dialogTool);
  ctx.tools.register(consoleTool);
  ctx.tools.register(networkTool);
  ctx.tools.register(detachTool);
  ctx.tools.register(pingTool);
  ctx.tools.register(historyTool);
}
