// DSH Agent Bridge - runs inside your real Chrome profile.
// Long-polls a localhost command server, executes each command with the debugger
// (CDP) API, and posts the result back. Local-only: 127.0.0.1:9231.

const BRIDGE = "http://127.0.0.1:9231";
let polling = false;
let tokenPromise;
const nextRefByTab = new Map();
const attachingByTab = new Map();

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of Array.from(nextRefByTab.keys())) {
    if (key === tabId || String(key).startsWith(`${tabId}:`)) {
      nextRefByTab.delete(key);
    }
  }
  attachingByTab.delete(tabId);
});

async function getBridgeToken() {
  if (!tokenPromise) {
    tokenPromise = (async () => {
      const paths = [
        "bridge-token.txt",
        "chrome-cdp/agent-bridge/extension/bridge-token.txt",
      ];
      for (const path of paths) {
        try {
          const response = await fetch(chrome.runtime.getURL(path), { cache: "no-store" });
          if (response.ok) {
            const token = (await response.text()).trim();
            if (token.length >= 40) return token;
          }
        } catch (_) {}
      }
      throw new Error("local bridge token file is missing or invalid");
    })().catch((error) => {
      tokenPromise = null;
      throw error;
    });
  }
  return tokenPromise;
}

async function bridgeFetch(path, init = {}) {
  const token = await getBridgeToken();
  const headers = { ...(init.headers || {}), Authorization: `Bearer ${token}` };
  return fetch(BRIDGE + path, { ...init, headers });
}

const tabsQuery = (q) => new Promise((r) => chrome.tabs.query(q || {}, r));
const tabsUpdate = (id, p) => new Promise((r) => chrome.tabs.update(id, p, r));
const tabsCreate = (p) => new Promise((r) => chrome.tabs.create(p, r));

async function attach(tabId) {
  if (attachingByTab.has(tabId)) {
    return attachingByTab.get(tabId);
  }
  const task = (async () => {
    const targets = await chrome.debugger.getTargets();
    const t = targets.find((x) => x.tabId === tabId);
    if (t && t.attached) return;
    await chrome.debugger.attach({ tabId }, "1.3");
  })().finally(() => {
    attachingByTab.delete(tabId);
  });
  attachingByTab.set(tabId, task);
  return task;
}

function send(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(res);
    });
  });
}

async function pickTab(p) {
  const all = (await tabsQuery({})).filter((t) => !t.url || !/^chrome(-extension)?:\/\//.test(t.url));
  if (p.tabId != null) return all.find((t) => t.id === p.tabId) || null;
  if (p.match) {
    const m = String(p.match);
    return all.find((t) => (t.title || "").includes(m) || (t.url || "").includes(m)) || null;
  }
  if (p.index != null) return all[Number(p.index)] || null;
  return all.find((t) => t.active) || all[0] || null;
}

async function evaluate(tabId, expression) {
  const r = await send(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || "eval error");
  }
  return r.result ? r.result.value : undefined;
}

const sel = (s) => JSON.stringify(s);

/**
 * Flatten Page.getFrameTree into a list of frames (id, parentId, url, name).
 * Frames are needed because same-origin-only DOM access cannot reach
 * cross-origin iframes; CDP can, one execution context per frame.
 */
async function listFrames(tabId) {
  const tree = await send(tabId, "Page.getFrameTree", {});
  const out = [];
  const walk = (node, depth) => {
    if (!node || !node.frame) return;
    const f = node.frame;
    out.push({
      frameId: f.id,
      parentId: f.parentId || null,
      depth,
      url: (f.url || "").slice(0, 300),
      name: f.name || "",
      securityOrigin: f.securityOrigin || "",
    });
    for (const child of node.childFrames || []) walk(child, depth + 1);
  };
  walk(tree && tree.frameTree, 0);
  return out;
}

/** Resolve a frame by index, frameId, or URL substring; default is the main frame. */
async function resolveFrame(tabId, p) {
  const frames = await listFrames(tabId);
  if (!frames.length) throw new Error("no frames in tab " + tabId);
  let hit = frames[0];
  if (p.frameId) {
    hit = frames.find((f) => f.frameId === p.frameId);
    if (!hit) throw new Error("unknown frameId: " + p.frameId);
  } else if (p.frameUrl) {
    hit = frames.find((f) => f.url.includes(String(p.frameUrl)));
    if (!hit) throw new Error("no frame whose url contains: " + p.frameUrl);
  } else if (Number.isInteger(p.frameIndex)) {
    hit = frames[Number(p.frameIndex)];
    if (!hit) throw new Error("frameIndex out of range: " + p.frameIndex);
  }
  return hit;
}

/**
 * The context to evaluate a frame's DOM in. The main frame runs in its own
 * default world so refs live where page scripts and `__dshAgentBridgeRefState_v1`
 * already are; sub-frames get an isolated world because their default world is
 * not addressable without tracking executionContextCreated events.
 */
function evalFrameId(frame) {
  return frame && frame.depth > 0 ? frame.frameId : undefined;
}

/**
 * Create an isolated world in a frame and return its execution context id.
 * IsolatedWorld keeps our probes out of the page's own globals, so refs and
 * helpers cannot collide with page scripts.
 */
async function frameContext(tabId, frameId) {
  const r = await send(tabId, "Page.createIsolatedWorld", {
    frameId,
    worldName: "__dshAgentBridgeWorld",
    grantUniveralAccess: true,
  });
  return r.executionContextId;
}

/** Evaluate inside one frame (falls back to the tab's main world). */
async function evaluateIn(tabId, expression, frameId) {
  if (!frameId) return evaluate(tabId, expression);
  const contextId = await frameContext(tabId, frameId);
  const r = await send(tabId, "Runtime.evaluate", {
    expression,
    contextId,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || "eval error");
  }
  return r.result ? r.result.value : undefined;
}

/** Evaluate and keep the remote object alive (needed for DOM.setFileInputFiles). */
async function evaluateHandleIn(tabId, expression, frameId) {
  const contextId = frameId ? await frameContext(tabId, frameId) : undefined;
  const r = await send(tabId, "Runtime.evaluate", {
    expression,
    ...(contextId ? { contextId } : {}),
    returnByValue: false,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || "eval error");
  }
  return r.result || {};
}

/** Locate a click target (ref or selector) inside a frame, returning its viewport centre. */
function targetExpr(p) {
  if (Number.isInteger(p.ref)) {
    return `(() => {
      const s = window["__dshAgentBridgeRefState_v1"];
      const e = s && s.byRef.get(${Number(p.ref)});
      if (!e || !e.isConnected) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      const r = e.getBoundingClientRect();
      return {x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height};
    })()`;
  }
  if (p.selector) {
    return `(() => {
      const e = document.querySelector(${sel(p.selector)});
      if (!e) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      const r = e.getBoundingClientRect();
      return {x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height};
    })()`;
  }
  return null;
}

/**
 * Viewport-space centre of a click target. The main frame keeps the cheap JS
 * path; nested frames go through the DOM agent, whose quad coordinates are
 * always in the top frame's viewport. A child-frame getBoundingClientRect is
 * relative to that child frame, so feeding it to Input events would click next
 * to the real element.
 */
async function targetBox(tabId, frame, p) {
  const fid = evalFrameId(frame);
  if (!fid) {
    const expr = targetExpr(p);
    if (!expr) throw new Error("target needs ref from snapshot or selector");
    const box = await evaluate(tabId, expr);
    if (!box) {
      throw new Error(Number.isInteger(p.ref) ? `stale or unknown ref: ${p.ref}` : `selector not found: ${p.selector}`);
    }
    return box;
  }
  const owner = await send(tabId, "DOM.getFrameOwner", { frameId: fid });
  if (!owner || !owner.nodeId) throw new Error("frame owner element not found");
  await send(tabId, "DOM.requestChildNodes", { nodeId: owner.nodeId, pierce: true, depth: 2 });
  const desc = await send(tabId, "DOM.describeNode", { nodeId: owner.nodeId, pierce: true, depth: 2 });
  const docNode = desc && desc.node && desc.node.contentDocument;
  if (!docNode || !docNode.nodeId) throw new Error("frame content document not exposed");
  let selector;
  let mark = null;
  if (Number.isInteger(p.ref)) {
    mark = "dsh-dom-ref-" + Number(p.ref) + "-" + Date.now().toString(36);
    const ok = await evaluateIn(
      tabId,
      `(() => {
        const s = window["__dshAgentBridgeRefState_v1"];
        const e = s && s.byRef.get(${Number(p.ref)});
        if (!e || !e.isConnected) return false;
        e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
        e.setAttribute("data-dsh-dom-ref", ${JSON.stringify(mark)});
        return true;
      })()`,
      fid,
    );
    if (!ok) throw new Error(`stale or unknown ref: ${p.ref}`);
    selector = `[data-dsh-dom-ref="${mark}"]`;
  } else if (p.selector) {
    selector = String(p.selector);
    await evaluateIn(
      tabId,
      `(() => {
        const e = document.querySelector(${sel(selector)});
        if (e) e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      })()`,
      fid,
    ).catch(() => {});
  } else {
    throw new Error("target needs ref from snapshot or selector");
  }
  let nodeId;
  try {
    const q = await send(tabId, "DOM.querySelector", { nodeId: docNode.nodeId, selector });
    nodeId = q && q.nodeId;
  } finally {
    if (mark) {
      await evaluateIn(
        tabId,
        `(() => { const e = document.querySelector('[data-dsh-dom-ref="${mark}"]'); if (e) e.removeAttribute("data-dsh-dom-ref"); })()`,
        fid,
      ).catch(() => {});
    }
  }
  if (!nodeId) {
    throw new Error(Number.isInteger(p.ref) ? `stale or unknown ref: ${p.ref}` : `selector not found: ${p.selector}`);
  }
  const r = await send(tabId, "DOM.getContentQuads", { nodeId });
  const list = r && r.quads;
  if (!list || !list.length) throw new Error("target has no layout box (is it rendered?)");
  let x = 0, y = 0;
  for (const quad of list) {
    x += (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    y += (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  }
  return { x: x / list.length, y: y / list.length };
}

function copyFrameParams(src, dst) {
  if (!src || !dst) return;
  if (src.frameId !== undefined) dst.frameId = src.frameId;
  if (src.frameUrl !== undefined) dst.frameUrl = src.frameUrl;
  if (src.frameIndex !== undefined) dst.frameIndex = src.frameIndex;
}

async function execute(cmd) {
  const p = cmd.params || {};
  switch (cmd.action) {
    case "tabs": {
      const all = await tabsQuery({});
      return all
        .filter((t) => !t.url || !/^chrome(-extension)?:\/\//.test(t.url))
        .map((t, i) => ({
          index: i,
          id: t.id,
          title: t.title,
          url: (t.url || "").slice(0, 200),
          active: t.active,
          windowId: t.windowId,
        }));
    }

    case "activate": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await tabsUpdate(t.id, { active: true });
      await new Promise((r) => chrome.windows.update(t.windowId, { focused: true }, r));
      return { activated: t.id, title: t.title };
    }

    case "open": {
      const t = await tabsCreate({ url: p.url, active: p.active !== false });
      return { id: t.id, url: t.url };
    }

    case "close": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await new Promise((r) => chrome.tabs.remove(t.id, r));
      return { closed: t.id };
    }

    case "goto": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await tabsUpdate(t.id, { url: p.url });
      return { id: t.id, url: p.url };
    }

    case "reload": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await new Promise((r) => chrome.tabs.reload(t.id, {}, r));
      return { reloaded: t.id };
    }

    case "eval": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const value = await evaluateIn(t.id, p.expr, evalFrameId(frame));
      return { tabId: t.id, frameId: frame.frameId, value };
    }

    case "text": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      return { tabId: t.id, value: await evaluate(t.id, "document.body ? document.body.innerText : ''") };
    }

    case "html": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const max = p.max || 20000;
      const v = await evaluate(t.id, "document.documentElement.outerHTML");
      return { tabId: t.id, value: String(v || "").slice(0, max) };
    }

    case "snapshot": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const fid = evalFrameId(frame);
      const refScopeKey = `${t.id}:${frame.frameId}`;
      const max = Number.isInteger(p.max) ? Math.min(500, Math.max(1, p.max)) : 150;
      const diff = p.diff === true;
      const firstRef = nextRefByTab.get(refScopeKey) || 1;
      const data = await evaluateIn(
        t.id,
        `(() => {
          const key = "__dshAgentBridgeRefState_v1";
          let state = window[key];
          if (!state || !(state.byElement instanceof WeakMap) || !(state.byRef instanceof Map)) {
            state = { next: ${firstRef}, byElement: new WeakMap(), byRef: new Map(), lastSig: new Map() };
            Object.defineProperty(window, key, { value: state, writable: true, configurable: true });
          }
          if (!(state.lastSig instanceof Map)) state.lastSig = new Map();
          for (const [ref, el] of state.byRef.entries()) {
            if (!el || !el.isConnected) {
              state.byRef.delete(ref);
              if (el) state.byElement.delete(el);
            }
          }
          const selector = 'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';
          const candidates = Array.from(document.querySelectorAll(selector));
          const visible = candidates.filter((e) => {
            const style = getComputedStyle(e);
            const rect = e.getBoundingClientRect();
            return !e.hidden && !e.closest('[aria-hidden="true"]') && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
          });
          const sliced = visible.slice(0, ${max});
          const nodes = [];
          const sigs = [];
          for (const e of sliced) {
            let ref = state.byElement.get(e);
            if (!ref) {
              ref = state.next++;
              state.byElement.set(e, ref);
              state.byRef.set(ref, e);
            }
            const tag = e.tagName.toLowerCase();
            const role = e.getAttribute("role");
            const kind = role || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "input" ? (e.type === "checkbox" || e.type === "radio" ? e.type : e.type === "submit" || e.type === "button" ? "button" : "input") : tag === "textarea" ? "textarea" : tag === "select" ? "select" : e.isContentEditable ? "contenteditable" : "widget");
            const labelledBy = (e.getAttribute("aria-labelledby") || "").split(" ").filter(Boolean).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.innerText || n.textContent || "").join(" ");
            const labels = e.labels ? Array.from(e.labels).map((n) => n.innerText || n.textContent || "").join(" ") : "";
            const name = String(e.getAttribute("aria-label") || labelledBy || labels || e.innerText || e.textContent || e.getAttribute("placeholder") || e.title || e.getAttribute("alt") || "").trim().slice(0, 200);
            const out = { ref, kind, name };
            if (e.type !== "password" && "value" in e && e.value !== "") out.value = String(e.value).slice(0, 500);
            if (e.href) out.href = e.href;
            if ("checked" in e) out.checked = !!e.checked;
            out.readonly = !!e.readOnly;
            out.disabled = !!e.disabled;
            if (e.getAttribute("aria-expanded") !== null) out.expanded = e.getAttribute("aria-expanded") === "true";
            nodes.push(out);
            sigs.push(JSON.stringify([kind, name, out.value || "", out.href || "", out.checked ? 1 : 0]));
          }
          const currentRefs = new Set(nodes.map((n) => n.ref));
          const nextSig = new Map(nodes.map((n, i) => [n.ref, sigs[i]]));
          const removed = [...state.lastSig.entries()].filter(([r]) => !currentRefs.has(r)).map(([r]) => r);
          let finalNodes = nodes;
          if (${diff}) {
            finalNodes = nodes.filter((n, i) => !state.lastSig.has(n.ref) || state.lastSig.get(n.ref) !== sigs[i]);
          }
          state.lastSig = nextSig;
          const context = [];
          if (${p.text === true}) {
            const addContext = (kind, value) => {
              const text = String(value || "").replace(/\\s+/g, " ").trim().slice(0, 300);
              if (text && context.length < 80) context.push({kind, text});
            };
            for (const e of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) addContext("heading", e.innerText || e.textContent);
            for (const e of document.querySelectorAll("label")) addContext("label", e.innerText || e.textContent);
            for (const e of document.querySelectorAll("th")) addContext("table-header", e.innerText || e.textContent);
          }
          return { tabId: ${t.id}, frameId: ${JSON.stringify(frame.frameId)}, url: location.href, title: document.title, total: ${diff} ? finalNodes.length : visible.length, nodes: finalNodes, changed: ${diff} ? finalNodes.length : null, removed, truncated: visible.length > ${max}, iframes: document.querySelectorAll("iframe").length, refs: true, nextRef: state.next, context };
        })()`,
        fid,
      );
      if (Number.isInteger(data.nextRef)) nextRefByTab.set(refScopeKey, data.nextRef);
      return data;
    }

    case "waitFor": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const checks = [];
      if (p.selector) checks.push(`!!document.querySelector(${sel(p.selector)})`);
      if (p.text) checks.push(`!!document.body && document.body.innerText.includes(${sel(p.text)})`);
      if (p.url) checks.push(`location.href.includes(${sel(p.url)})`);
      if (p.expression) checks.push(`Boolean(await (${p.expression}))`);
      if (!checks.length) throw new Error("waitFor needs selector, text, url, or expression");
      const budget = Number.isInteger(p.timeoutMs) && p.timeoutMs > 0 ? p.timeoutMs : 15000;
      const expr = `(async () => {
        const started = Date.now();
        const deadline = started + ${budget};
        while (Date.now() < deadline) {
          try { if (${checks.join(" && ")}) return { met: true, waitedMs: Date.now() - started }; } catch (_) {}
          await new Promise((r) => setTimeout(r, 100));
        }
        return { met: false, waitedMs: Date.now() - started };
      })()`;
      const r = await evaluate(t.id, expr);
      return { tabId: t.id, met: r.met === true, waitedMs: r.waitedMs };
    }

    case "scroll": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const viewport = await evaluate(t.id, "({width: innerWidth, height: innerHeight})");
      const x = Number.isFinite(p.x) ? Number(p.x) : viewport.width / 2;
      const y = Number.isFinite(p.y) ? Number(p.y) : viewport.height / 2;
      const deltaX = Number.isFinite(p.deltaX) ? Math.max(-5000, Math.min(5000, Number(p.deltaX))) : 0;
      const deltaY = Number.isFinite(p.deltaY) ? Math.max(-5000, Math.min(5000, Number(p.deltaY))) : 500;
      if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) throw new Error("scroll point is outside the viewport");
      if (deltaX === 0 && deltaY === 0) return { tabId: t.id, x: Math.round(x), y: Math.round(y), deltaX, deltaY, method: "no-op" };
      let timer;
      try {
        await Promise.race([
          send(t.id, "Input.synthesizeScrollGesture", {
            x,
            y,
            xDistance: -deltaX,
            yDistance: -deltaY,
            speed: 800,
            gestureSourceType: "mouse",
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("scroll gesture timed out after 10s")), 10000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return { tabId: t.id, x: Math.round(x), y: Math.round(y), deltaX, deltaY, method: "synthesizeScrollGesture" };
    }

    case "select": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const fid = evalFrameId(frame);
      if ((Number.isInteger(p.ref) && !!p.selector) || (!Number.isInteger(p.ref) && !p.selector)) {
        throw new Error("select needs exactly one of ref or selector");
      }
      if ((p.value !== undefined) === (p.label !== undefined)) throw new Error("select needs exactly one of value or label");
      const target = Number.isInteger(p.ref)
        ? `(() => { const s = window["__dshAgentBridgeRefState_v1"]; return s && s.byRef.get(${Number(p.ref)}); })()`
        : `document.querySelector(${sel(p.selector)})`;
      const result = await evaluateIn(
        t.id,
        `(() => {
          const e = ${target};
          if (!e || !e.isConnected) return {error: "stale or missing select target"};
          if (!(e instanceof HTMLSelectElement)) return {error: "target is not a native select"};
          if (e.disabled) return {error: "select is disabled"};
          const options = Array.from(e.options);
          const option = ${p.value !== undefined
            ? `options.find((o) => o.value === ${sel(String(p.value))})`
            : `options.find((o) => (o.label || o.textContent || "").trim() === ${sel(String(p.label))})`};
          if (!option || option.disabled) return {error: "matching option not found or disabled"};
          e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
          setter.call(e, option.value);
          e.dispatchEvent(new Event("input", {bubbles: true}));
          e.dispatchEvent(new Event("change", {bubbles: true}));
          const selected = e.selectedOptions[0];
          return {value: e.value, label: selected ? (selected.label || selected.textContent || "").trim() : ""};
        })()`,
        fid,
      );
      if (result && result.error) throw new Error(result.error);
      return { tabId: t.id, frameId: frame.frameId, value: result.value, label: result.label };
    }

    case "check": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const fid = evalFrameId(frame);
      if ((Number.isInteger(p.ref) && !!p.selector) || (!Number.isInteger(p.ref) && !p.selector)) {
        throw new Error("check needs exactly one of ref or selector");
      }
      if (typeof p.checked !== "boolean") throw new Error("check needs a boolean checked value");
      const target = Number.isInteger(p.ref)
        ? `(() => { const s = window["__dshAgentBridgeRefState_v1"]; return s && s.byRef.get(${Number(p.ref)}); })()`
        : `document.querySelector(${sel(p.selector)})`;
      const before = await evaluateIn(
        t.id,
        `(() => {
          const e = ${target};
          if (!e || !e.isConnected) return {error: "stale or missing control"};
          const role = e.getAttribute("role");
          const native = e instanceof HTMLInputElement && ["checkbox", "radio"].includes(e.type);
          const custom = ["checkbox", "radio", "switch"].includes(role);
          if (!native && !custom) return {error: "target is not a checkbox, radio, or switch"};
          if (e.disabled || e.getAttribute("aria-disabled") === "true") return {error: "control is disabled"};
          const current = native ? !!e.checked : e.getAttribute("aria-checked") === "true";
          if (native && e.type === "radio" && ${p.checked === false} && current) return {error: "a checked radio control cannot be unchecked directly"};
          return {current};
        })()`,
        fid,
      );
      if (before && before.error) throw new Error(before.error);
      if (!before) throw new Error("control target not found");
      if (before.current !== p.checked) {
        const box = await targetBox(t.id, frame, p);
        await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
        await send(t.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 1 });
        await send(t.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 0 });
      }
      const actual = await evaluateIn(
        t.id,
        `(() => { const e = ${target}; if (!e || !e.isConnected) return null;
          return e instanceof HTMLInputElement ? !!e.checked : e.getAttribute("aria-checked") === "true"; })()`,
        fid,
      );
      return { tabId: t.id, frameId: frame.frameId, checked: actual === true, requested: p.checked, verified: actual === p.checked };
    }

    case "clickAt": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error("clickAt needs numeric x and y");
      await attach(t.id);
      const viewport = await evaluate(t.id, "({width: innerWidth, height: innerHeight})");
      const x = Number(p.x);
      const y = Number(p.y);
      if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw new Error("click point is outside the viewport");
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send(t.id, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1 });
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, buttons: 0 });
      return { tabId: t.id, x: Math.round(x), y: Math.round(y), viewportWidth: viewport.width, viewportHeight: viewport.height };
    }

    case "click": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      if (!box) throw new Error("click needs ref from snapshot or selector");
      const clicked = Number.isInteger(p.ref) ? `ref ${p.ref}` : p.selector;
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 1,
      });
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 0,
      });
      return { tabId: t.id, clicked, frameId: frame.frameId, x: Math.round(box.x), y: Math.round(box.y) };
    }

    case "type": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const fid = evalFrameId(frame);
      if (Number.isInteger(p.ref)) {
        const ok = await evaluateIn(
          t.id,
          `(() => {
            const state = window["__dshAgentBridgeRefState_v1"];
            const e = state && state.byRef.get(${Number(p.ref)});
            if (!e || !e.isConnected) return false;
            e.scrollIntoView({behavior: "instant", block: "center"});
            e.focus();
            if (e.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(e);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
            } else if (e.select && e.tagName !== "SELECT") {
              e.select();
            }
            return true;
          })()`,
          fid,
        );
        if (!ok) throw new Error("stale or unknown ref: " + p.ref);
      } else if (p.selector) {
        const ok = await evaluateIn(
          t.id,
          `(() => { const e = document.querySelector(${sel(p.selector)}); if (!e) return false;
            e.scrollIntoView({behavior: "instant", block: "center"}); e.focus();
            if (e.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(e);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
            } else if (e.select && e.tagName !== 'SELECT') {
              e.select();
            }
            return true; })()`,
          fid,
        );
        if (!ok) throw new Error("selector not found: " + p.selector);
      }
      await send(t.id, "Input.insertText", { text: p.text });
      return { tabId: t.id, frameId: frame.frameId, typed: String(p.text).length };
    }

    case "key": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      for (const type of ["keyDown", "keyUp"]) {
        await send(t.id, "Input.dispatchKeyEvent", { type, key: p.key, code: p.code || p.key, windowsVirtualKeyCode: p.vk });
      }
      return { tabId: t.id, key: p.key };
    }

    case "hover": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, buttons: 0 });
      await new Promise((r) => setTimeout(r, 80));
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + 1, y: box.y, buttons: 0 });
      await new Promise((r) => setTimeout(r, 80));
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, buttons: 0 });
      return {
        tabId: t.id,
        target: Number.isInteger(p.ref) ? `ref ${p.ref}` : p.selector,
        frameId: frame.frameId,
        x: Math.round(box.x),
        y: Math.round(box.y),
      };
    }

    case "contextClick": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, buttons: 0 });
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mousePressed", x: box.x, y: box.y, button: "right", clickCount: 1, buttons: 2,
      });
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: box.x, y: box.y, button: "right", clickCount: 1, buttons: 0,
      });
      return {
        tabId: t.id,
        target: Number.isInteger(p.ref) ? `ref ${p.ref}` : p.selector,
        frameId: frame.frameId,
        x: Math.round(box.x),
        y: Math.round(box.y),
      };
    }

    case "upload": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const files = Array.isArray(p.files) ? p.files.filter((f) => typeof f === "string" && f) : [];
      if (!files.length) throw new Error("upload needs a non-empty files array of absolute paths");
      const frame = await resolveFrame(t.id, p);
      const expr = Number.isInteger(p.ref)
        ? `(() => { const s = window["__dshAgentBridgeRefState_v1"]; const e = s && s.byRef.get(${Number(p.ref)});
            if (!e || !e.isConnected) return null; return e; })()`
        : p.selector
          ? `(() => { const e = document.querySelector(${sel(p.selector)}); return e; })()`
          : null;
      if (!expr) throw new Error("upload needs ref or selector pointing at an input[type=file]");
      const handle = await evaluateHandleIn(t.id, expr, evalFrameId(frame));
      if (!handle || !handle.objectId) {
        throw new Error(Number.isInteger(p.ref) ? `stale or unknown ref: ${p.ref}` : `selector not found: ${p.selector}`);
      }
      try {
        await send(t.id, "DOM.setFileInputFiles", { files, objectId: handle.objectId });
      } finally {
        await send(t.id, "Runtime.releaseObject", { objectId: handle.objectId }).catch(() => {});
      }
      const after = await evaluateIn(
        t.id,
        `(() => { const e = ${Number.isInteger(p.ref) ? `(window["__dshAgentBridgeRefState_v1"] && window["__dshAgentBridgeRefState_v1"].byRef.get(${Number(p.ref)}))` : `document.querySelector(${sel(p.selector)})`};
          if (!e) return null;
          return { name: e.name || "", files: Array.from(e.files || []).map((f) => f.name), accept: e.accept || "" }; })()`,
        evalFrameId(frame),
      );
      return {
        tabId: t.id,
        frameId: frame.frameId,
        requested: files.length,
        accepted: after ? after.files : [],
        name: after ? after.name : "",
      };
    }

    case "drag": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const from = p.from || {};
      const to = p.to || {};
      const frame = await resolveFrame(t.id, p);
      const frameId = evalFrameId(frame);
      const pointOf = async (spec, label) => {
        if (Number.isFinite(spec.x) && Number.isFinite(spec.y)) return { x: Number(spec.x), y: Number(spec.y) };
        const box = await targetBox(t.id, frame, spec);
        if (!box) throw new Error(`drag ${label} needs x/y or ref/selector`);
        return { x: box.x, y: box.y };
      };
      const a = await pointOf(from, "from");
      const b = await pointOf(to, "to");
      const viewport = await evaluateIn(t.id, "({width: innerWidth, height: innerHeight})", undefined);
      for (const [pt, label] of [[a, "from"], [b, "to"]]) {
        if (pt.x < 0 || pt.y < 0 || pt.x >= viewport.width || pt.y >= viewport.height) {
          throw new Error(`drag ${label} point is outside the viewport`);
        }
      }
      const steps = Number.isInteger(p.steps) ? Math.max(2, Math.min(50, p.steps)) : 12;
      const holdMs = Number.isInteger(p.holdMs) ? Math.max(0, Math.min(2000, p.holdMs)) : 60;
      await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y, buttons: 0 });
      await new Promise((r) => setTimeout(r, 30));
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mousePressed", x: a.x, y: a.y, button: "left", clickCount: 1, buttons: 1,
      });
      for (let i = 1; i <= steps; i += 1) {
        const x = a.x + ((b.x - a.x) * i) / steps;
        const y = a.y + ((b.y - a.y) * i) / steps;
        await send(t.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
        await new Promise((r) => setTimeout(r, 12));
      }
      if (holdMs) await new Promise((r) => setTimeout(r, holdMs));
      await send(t.id, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: 1, buttons: 0,
      });
      return {
        tabId: t.id,
        frameId,
        from: { x: Math.round(a.x), y: Math.round(a.y) },
        to: { x: Math.round(b.x), y: Math.round(b.y) },
        steps,
      };
    }

    case "frames": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      return { tabId: t.id, frames: await listFrames(t.id) };
    }

    case "shot": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const viewport = await evaluate(t.id, "({width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, scrollX, scrollY})");
      const opts = {
        format: "png",
        captureBeyondViewport: !!p.full,
      };
      const clip = p.clip && typeof p.clip === "object" ? p.clip : null;
      if (clip) {
        if (clip.selector) {
          const box = await evaluate(
            t.id,
            `(() => { const e = document.querySelector(${sel(String(clip.selector))}); if (!e) return null;
              e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
              const r = e.getBoundingClientRect();
              return {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height}; })()`,
          );
          if (!box) throw new Error("clip selector not found: " + clip.selector);
          if (box.width <= 0 || box.height <= 0) {
            throw new Error("clip selector target has zero width or height: " + clip.selector);
          }
          opts.clip = { x: box.x, y: box.y, width: box.width, height: box.height, scale: clip.scale || 1 };
        } else {
          const x = Number(clip.x);
          const y = Number(clip.y);
          const width = Number(clip.width);
          const height = Number(clip.height);
          if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
            throw new Error("clip needs finite x, y, width > 0 and height > 0 (CSS pixels)");
          }
          opts.clip = { x: x + viewport.scrollX, y: y + viewport.scrollY, width, height, scale: clip.scale || 1 };
        }
      }
      const r = await send(t.id, "Page.captureScreenshot", opts);
      return {
        tabId: t.id,
        title: t.title,
        data: r.data,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        clip: opts.clip || null,
      };
    }

    case "cookies": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const r = await send(t.id, "Network.getAllCookies", {});
      const flt = p.filter || "";
      const cookies = r.cookies
        .filter((c) => !flt || (c.domain || "").includes(flt) || (c.name || "").includes(flt))
        .map((c) => ({ domain: c.domain, name: c.name, len: (c.value || "").length }));
      return { tabId: t.id, total: cookies.length, cookies };
    }

    case "batch": {
      const tab = await pickTab(p);
      if (!tab) throw new Error("no matching tab");
      const results = [];
      let done = 0;
      const steps = Array.isArray(p.steps) ? p.steps : [];
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i] || {};
        const action = String(step.action || "").toLowerCase();
        let sub = { action };
        copyFrameParams(p, sub);
        copyFrameParams(step, sub);
        let summary;
        switch (action) {
          case "click":
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            if (sub.ref === undefined && sub.selector === undefined) throw new Error("batch click needs ref or selector");
            summary = `click ${sub.ref !== undefined ? `ref ${sub.ref}` : sub.selector}`;
            break;
          case "hover":
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            if (sub.ref === undefined && sub.selector === undefined) throw new Error("batch hover needs ref or selector");
            summary = `hover ${sub.ref !== undefined ? `ref ${sub.ref}` : sub.selector}`;
            break;
          case "context_click":
          case "contextclick":
            sub.action = "contextClick";
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            if (sub.ref === undefined && sub.selector === undefined) throw new Error("batch context_click needs ref or selector");
            summary = `context_click ${sub.ref !== undefined ? `ref ${sub.ref}` : sub.selector}`;
            break;
          case "drag":
            sub.from = step.from;
            sub.to = step.to;
            if (step.steps !== undefined) sub.steps = step.steps;
            if (step.holdMs !== undefined) sub.holdMs = step.holdMs;
            summary = "drag";
            break;
          case "type":
            if (typeof step.text !== "string") throw new Error("batch type needs text");
            sub.text = step.text;
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            if (sub.ref === undefined && sub.selector === undefined) throw new Error("batch type needs ref or selector");
            summary = `type ${step.text.length} chars`;
            break;
          case "select_option":
          case "select":
            sub.action = "select";
            if ((step.ref === undefined) === (step.selector === undefined)) throw new Error("batch select needs exactly one of ref or selector");
            if ((step.value !== undefined) === (step.label !== undefined)) throw new Error("batch select needs exactly one of value or label");
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            sub.value = step.value;
            sub.label = step.label;
            summary = `select ${step.label ?? step.value}`;
            break;
          case "check":
            if ((step.ref === undefined) === (step.selector === undefined)) throw new Error("batch check needs exactly one of ref or selector");
            if (typeof step.checked !== "boolean") throw new Error("batch check needs a boolean checked");
            if (step.ref !== undefined) sub.ref = step.ref;
            if (step.selector !== undefined) sub.selector = step.selector;
            sub.checked = step.checked;
            summary = `${step.checked ? "check" : "uncheck"}`;
            break;
          case "scroll":
            sub.deltaX = step.deltaX;
            sub.deltaY = step.deltaY;
            sub.x = step.x;
            sub.y = step.y;
            summary = `scroll (${step.deltaX ?? 0}, ${step.deltaY ?? 500})`;
            break;
          case "click_at":
          case "clickAt":
            sub.action = "clickAt";
            if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) throw new Error("batch click_at needs numeric x and y");
            sub.x = step.x;
            sub.y = step.y;
            summary = `click_at (${step.x}, ${step.y})`;
            break;
          case "key":
            if (typeof step.key !== "string") throw new Error("batch key needs a key name");
            sub.key = step.key;
            summary = `press ${step.key}`;
            break;
          case "wait_for":
          case "waitFor":
            sub.action = "waitFor";
            if (step.selector === undefined && step.text === undefined && step.url === undefined && step.expression === undefined) {
              throw new Error("batch wait_for needs selector, text, url, or expression");
            }
            if (step.selector !== undefined) sub.selector = step.selector;
            if (step.text !== undefined) sub.text = step.text;
            if (step.url !== undefined) sub.url = step.url;
            if (step.expression !== undefined) sub.expression = step.expression;
            sub.timeoutMs = Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? step.timeoutMs : 15000;
            summary = "wait_for";
            break;
          case "eval":
            if (typeof step.expr !== "string") throw new Error("batch eval needs expr");
            sub.expr = step.expr;
            summary = "eval";
            break;
          default:
            throw new Error(`unknown batch action: ${action}`);
        }
        sub.tabId = tab.id;
        const act = sub.action;
        const params = { ...sub };
        delete params.action;
        try {
          const data = await execute({ action: act, params });
          done += 1;
          results.push({ ok: true, summary, data });
        } catch (err) {
          results.push({ ok: false, summary, error: String((err && err.message) || err) });
          break;
        }
      }
      return { tabId: tab.id, total: steps.length, done, results };
    }

    case "detach": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await chrome.debugger.detach({ tabId: t.id });
      return { detached: t.id };
    }

    case "ping":
      return { pong: true, at: Date.now() };

    default:
      throw new Error("unknown action: " + cmd.action);
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  let backoffMs = 1500;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 28000);
    try {
      const res = await bridgeFetch("/poll?wait=20", { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) throw new Error("relay poll failed: " + res.status);
      const cmd = await res.json();
      backoffMs = 1500;
      if (!cmd || cmd.none) continue;
      let out;
      try {
        out = { id: cmd.id, ok: true, data: await execute(cmd) };
      } catch (e) {
        out = { id: cmd.id, ok: false, error: String((e && e.message) || e) };
      }
      const posted = await bridgeFetch("/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(out),
      });
      if (!posted.ok) throw new Error("relay result post failed: " + posted.status);
    } catch (e) {
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(5000, Math.round(backoffMs * 1.5));
    } finally {
      clearTimeout(timer);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => pollLoop());
chrome.runtime.onStartup.addListener(() => pollLoop());
chrome.alarms.create("bridge-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => pollLoop());
pollLoop();
