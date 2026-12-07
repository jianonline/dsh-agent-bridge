// DSH Agent Bridge - runs inside your real Chrome profile.
// Long-polls a localhost command server, executes each command with the debugger
// (CDP) API, and posts the result back. Local-only: 127.0.0.1:9231.

const BRIDGE = "http://127.0.0.1:9231";
const MAX_CONSOLE_ENTRIES = 100;
const MAX_NETWORK_ENTRIES = 50;
const MAX_PENDING_REQUESTS = 200;

let polling = false;
let tokenPromise;
let badgeState = null;

const nextRefByTab = new Map();
const attachingByTab = new Map();
const domainsEnabledByTab = new Set();
const dialogsByTab = new Map();
const dialogPolicyByTab = new Map();
const consoleByTab = new Map();
const networkByTab = new Map();
const pendingRequestsByTab = new Map();

function pushRing(map, tabId, entry, limit) {
  let list = map.get(tabId);
  if (!list) {
    list = [];
    map.set(tabId, list);
  }
  list.push(entry);
  if (list.length > limit) list.splice(0, list.length - limit);
}

function setBadge(connected) {
  const next = connected ? "ON" : "OFF";
  if (badgeState === next) return;
  badgeState = next;
  try {
    if (chrome.action && chrome.action.setBadgeText) {
      chrome.action.setBadgeText({ text: next });
      chrome.action.setBadgeBackgroundColor({ color: connected ? "#16a34a" : "#dc2626" });
    }
  } catch (_) {}
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of Array.from(nextRefByTab.keys())) {
    if (key === tabId || String(key).startsWith(`${tabId}:`)) {
      nextRefByTab.delete(key);
    }
  }
  attachingByTab.delete(tabId);
  domainsEnabledByTab.delete(tabId);
  dialogsByTab.delete(tabId);
  dialogPolicyByTab.delete(tabId);
  consoleByTab.delete(tabId);
  networkByTab.delete(tabId);
  pendingRequestsByTab.delete(tabId);
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId;
  if (tabId == null) return;
  domainsEnabledByTab.delete(tabId);
  dialogsByTab.delete(tabId);
  pendingRequestsByTab.delete(tabId);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null) return;

  if (method === "Page.javascriptDialogOpening") {
    const info = {
      type: params.type || "alert",
      message: String(params.message || ""),
      url: String(params.url || ""),
      defaultPrompt: params.defaultPrompt != null ? String(params.defaultPrompt) : "",
      hasBrowserHandler: !!params.hasBrowserHandler,
      openedAt: Date.now(),
    };
    dialogsByTab.set(tabId, info);
    const policy = dialogPolicyByTab.get(tabId);
    if (policy && (policy.mode === "accept" || policy.mode === "dismiss")) {
      const accept = policy.mode === "accept";
      const handleParams = { accept };
      if (accept && policy.promptText !== undefined) {
        handleParams.promptText = String(policy.promptText);
      }
      send(tabId, "Page.handleJavaScriptDialog", handleParams)
        .then(() => dialogsByTab.delete(tabId))
        .catch(() => {});
    }
    return;
  }

  if (method === "Page.javascriptDialogClosed") {
    dialogsByTab.delete(tabId);
    return;
  }

  if (method === "Runtime.consoleAPICalled") {
    const args = Array.isArray(params.args) ? params.args : [];
    const text = args
      .map((a) => {
        if (a.value !== undefined) return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
        return a.description || a.type || "";
      })
      .join(" ")
      .slice(0, 1000);
    const frame = params.stackTrace && params.stackTrace.callFrames && params.stackTrace.callFrames[0];
    pushRing(
      consoleByTab,
      tabId,
      {
        level: params.type || "log",
        text,
        url: frame ? frame.url || "" : "",
        line: frame ? (frame.lineNumber || 0) + 1 : 0,
        ts: Date.now(),
      },
      MAX_CONSOLE_ENTRIES,
    );
    return;
  }

  if (method === "Runtime.exceptionThrown") {
    const d = params.exceptionDetails || {};
    const text = String((d.exception && d.exception.description) || d.text || "uncaught exception").slice(0, 1000);
    pushRing(
      consoleByTab,
      tabId,
      {
        level: "error",
        text,
        url: d.url || "",
        line: d.lineNumber != null ? d.lineNumber + 1 : 0,
        ts: Date.now(),
      },
      MAX_CONSOLE_ENTRIES,
    );
    return;
  }

  if (method === "Network.requestWillBeSent") {
    if (!params.requestId || !params.request) return;
    let reqs = pendingRequestsByTab.get(tabId);
    if (!reqs) {
      reqs = new Map();
      pendingRequestsByTab.set(tabId, reqs);
    }
    reqs.set(params.requestId, {
      url: String(params.request.url || "").slice(0, 500),
      method: params.request.method || "GET",
      type: params.type || "",
    });
    if (reqs.size > MAX_PENDING_REQUESTS) {
      const oldest = reqs.keys().next().value;
      if (oldest !== undefined) reqs.delete(oldest);
    }
    return;
  }

  if (method === "Network.responseReceived") {
    const reqs = pendingRequestsByTab.get(tabId);
    const meta = reqs ? reqs.get(params.requestId) : null;
    if (reqs) reqs.delete(params.requestId);
    const resp = params.response || {};
    const status = Number(resp.status || 0);
    if (status >= 400) {
      pushRing(
        networkByTab,
        tabId,
        {
          url: String(resp.url || (meta && meta.url) || "").slice(0, 500),
          method: (meta && meta.method) || "GET",
          status,
          statusText: String(resp.statusText || ""),
          errorText: "",
          type: params.type || (meta && meta.type) || "",
          ts: Date.now(),
        },
        MAX_NETWORK_ENTRIES,
      );
    }
    return;
  }

  if (method === "Network.loadingFailed") {
    const reqs = pendingRequestsByTab.get(tabId);
    const meta = reqs ? reqs.get(params.requestId) : null;
    if (reqs) reqs.delete(params.requestId);
    pushRing(
      networkByTab,
      tabId,
      {
        url: (meta && meta.url) || "",
        method: (meta && meta.method) || "GET",
        status: 0,
        statusText: "",
        errorText: String(params.errorText || (params.canceled ? "canceled" : "loadingFailed")),
        type: params.type || (meta && meta.type) || "",
        ts: Date.now(),
      },
      MAX_NETWORK_ENTRIES,
    );
  }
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
const tabsGet = (id) =>
  new Promise((resolve) => {
    chrome.tabs.get(id, (tab) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(tab || null);
    });
  });
const windowsGet = (id) =>
  new Promise((resolve) => {
    chrome.windows.get(id, (win) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(win || null);
    });
  });
const windowsUpdate = (id, info) =>
  new Promise((resolve, reject) => {
    chrome.windows.update(id, info, (win) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(win || null);
    });
  });

async function ensureInputReady(tabId) {
  const tab = await tabsGet(tabId);
  if (!tab) return { activated: false, warn: "tab is no longer available; input may be dropped" };
  let activated = false;
  let warn = "";
  try {
    if (tab.active === false) {
      await tabsUpdate(tabId, { active: true });
      activated = true;
    }
    const win = await windowsGet(tab.windowId);
    if (win && (win.state === "minimized" || win.focused !== true)) {
      await windowsUpdate(tab.windowId, win.state === "minimized" ? { state: "normal", focused: true } : { focused: true });
      activated = true;
    }
  } catch (err) {
    warn = `could not activate tab for input: ${(err && err.message) || err}`;
  }
  const deadline = Date.now() + 2000;
  let visible = false;
  while (Date.now() < deadline) {
    try {
      visible = (await evaluate(tabId, "document.visibilityState === 'visible'")) === true;
    } catch (_) {}
    if (visible) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!visible && !warn) warn = "tab did not become visible; input may be dropped";
  return { activated, ...(warn ? { warn } : {}) };
}

function waitForTabComplete(tabId, timeoutMs = 15000, expectedUrl = null) {
  const budget = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(180000, timeoutMs) : 15000;
  return new Promise((resolve) => {
    let settled = false;
    let sawLoading = false;
    const finish = (loaded) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve({ loaded });
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading" || info.url) sawLoading = true;
      if (info.status === "complete" && sawLoading) finish(true);
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(false);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    const timer = setTimeout(() => finish(false), budget);
    const fallbackTimer = setTimeout(async () => {
      if (settled) return;
      const cur = await tabsGet(tabId);
      if (!cur || cur.status !== "complete") return;
      if (sawLoading || !expectedUrl || cur.url === expectedUrl || (cur.url && cur.url.startsWith(expectedUrl))) {
        finish(true);
      }
    }, 450);
  });
}

async function enableDomains(tabId) {
  if (domainsEnabledByTab.has(tabId)) return;
  domainsEnabledByTab.add(tabId);
  await Promise.allSettled([
    send(tabId, "Page.enable", {}),
    send(tabId, "Runtime.enable", {}),
    send(tabId, "Network.enable", {}),
  ]);
}

async function attach(tabId) {
  if (attachingByTab.has(tabId)) {
    return attachingByTab.get(tabId);
  }
  const task = (async () => {
    const targets = await chrome.debugger.getTargets();
    const t = targets.find((x) => x.tabId === tabId);
    if (!t || !t.attached) {
      domainsEnabledByTab.delete(tabId);
      await chrome.debugger.attach({ tabId }, "1.3");
    }
    await enableDomains(tabId);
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

async function withDialogOpened(tabId, operation) {
  const existing = dialogsByTab.get(tabId);
  if (existing) return { tabId, dialogOpened: true, message: existing.message };
  let opened = null;
  let resolveOpened;
  const dialogPromise = new Promise((resolve) => { resolveOpened = resolve; });
  const onEvent = (source, method, params) => {
    if (!source || source.tabId !== tabId || method !== "Page.javascriptDialogOpening") return;
    opened = { message: String((params && params.message) || "") };
    resolveOpened(opened);
  };
  chrome.debugger.onEvent.addListener(onEvent);
  const input = async (method, params) => {
    const result = await Promise.race([
      send(tabId, method, params).then((value) => ({ value })),
      dialogPromise.then((dialog) => ({ dialog })),
    ]);
    if (result.dialog) {
      const error = new Error(result.dialog.message);
      error.dialogOpened = true;
      throw error;
    }
    return result.value;
  };
  try {
    const value = await operation(input);
    await Promise.race([dialogPromise, new Promise((resolve) => setTimeout(resolve, 50))]);
    const lateDialog = opened || dialogsByTab.get(tabId);
    if (lateDialog) return { tabId, dialogOpened: true, message: lateDialog.message };
    // Callers spread the return value, so never hand back undefined from a void operation.
    return value && typeof value === "object" ? value : {};
  } catch (err) {
    if (err && err.dialogOpened) return { tabId, dialogOpened: true, message: err.message };
    throw err;
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
  }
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

const QUERY_DEEP_FN = `const __qDeep = (root, selector) => {
  if (!root || !root.querySelector) return null;
  const direct = root.querySelector(selector);
  if (direct) return direct;
  for (const el of root.querySelectorAll("*")) {
    if (el.shadowRoot) {
      const hit = __qDeep(el.shadowRoot, selector);
      if (hit) return hit;
    }
  }
  return null;
};`;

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

/** Evaluate and keep the remote object alive (needed for DOM.setFileInputFiles / DOM.getContentQuads). */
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

/** Locate a click target (ref or selector) inside the main frame, returning its viewport centre. */
function targetExpr(p) {
  if (Number.isInteger(p.ref)) {
    return `(() => {
      const s = window["__dshAgentBridgeRefState_v1"];
      const e = s && s.byRef.get(${Number(p.ref)});
      if (!e || !e.isConnected) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      const r = e.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return {zeroBox: true};
      return {x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height};
    })()`;
  }
  if (p.selector) {
    return `(() => {
      ${QUERY_DEEP_FN}
      const e = __qDeep(document, ${sel(p.selector)});
      if (!e) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      const r = e.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return {zeroBox: true};
      return {x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height};
    })()`;
  }
  return null;
}

/** Locate a target element (ref or selector) and return the element itself after scrolling it into view. */
function targetElementExpr(p) {
  if (Number.isInteger(p.ref)) {
    return `(() => {
      const s = window["__dshAgentBridgeRefState_v1"];
      const e = s && s.byRef.get(${Number(p.ref)});
      if (!e || !e.isConnected) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      return e;
    })()`;
  }
  if (p.selector) {
    return `(() => {
      ${QUERY_DEEP_FN}
      const e = __qDeep(document, ${sel(p.selector)});
      if (!e) return null;
      e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
      return e;
    })()`;
  }
  return null;
}

/**
 * Viewport-space centre of a click target. The main frame keeps the cheap JS
 * path; nested frames resolve the element handle directly in the frame's
 * execution context and query DOM.getContentQuads({ objectId }), whose quad
 * coordinates are always in the top frame's viewport without requiring
 * DOM.getFrameOwner or mutating page attributes.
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
    if (box.zeroBox) {
      throw new Error("target has no layout box (width or height is 0)");
    }
    return box;
  }
  const elExpr = targetElementExpr(p);
  if (!elExpr) throw new Error("target needs ref from snapshot or selector");
  const handle = await evaluateHandleIn(tabId, elExpr, fid);
  if (!handle || !handle.objectId) {
    throw new Error(Number.isInteger(p.ref) ? `stale or unknown ref: ${p.ref}` : `selector not found: ${p.selector}`);
  }
  try {
    const r = await send(tabId, "DOM.getContentQuads", { objectId: handle.objectId });
    const list = r && r.quads;
    if (!list || !list.length) throw new Error("target has no layout box (is it rendered?)");
    let x = 0;
    let y = 0;
    for (const quad of list) {
      x += (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
      y += (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    }
    return { x: x / list.length, y: y / list.length };
  } finally {
    await send(tabId, "Runtime.releaseObject", { objectId: handle.objectId }).catch(() => {});
  }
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
      const wait = p.waitUntil === "load" || p.waitUntil === "complete" || p.waitUntil === true;
      if (wait && t && t.id != null) {
        const res = await waitForTabComplete(t.id, p.timeoutMs, p.url);
        const updated = await tabsGet(t.id);
        return { id: t.id, url: (updated && updated.url) || t.url || p.url, loaded: res.loaded };
      }
      return { id: t.id, url: t.url || p.url };
    }

    case "history": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      const dir = String(p.direction || "").toLowerCase();
      if (dir !== "back" && dir !== "forward") {
        throw new Error("history direction must be 'back' or 'forward'");
      }
      const wait = p.waitUntil === "load" || p.waitUntil === "complete" || p.waitUntil === true;
      const waitTask = wait ? waitForTabComplete(t.id, p.timeoutMs, null) : null;
      await new Promise((resolve, reject) => {
        const cb = () => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve();
        };
        if (dir === "back") chrome.tabs.goBack(t.id, cb);
        else chrome.tabs.goForward(t.id, cb);
      });
      if (waitTask) {
        const res = await waitTask;
        const updated = await tabsGet(t.id);
        return { tabId: t.id, direction: dir, url: (updated && updated.url) || t.url, loaded: res.loaded };
      }
      return { tabId: t.id, direction: dir };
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
      const wait = p.waitUntil === "load" || p.waitUntil === "complete" || p.waitUntil === true;
      const waitTask = wait ? waitForTabComplete(t.id, p.timeoutMs, p.url) : null;
      await tabsUpdate(t.id, { url: p.url });
      if (waitTask) {
        const res = await waitTask;
        return { id: t.id, url: p.url, loaded: res.loaded };
      }
      return { id: t.id, url: p.url };
    }

    case "reload": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      const wait = p.waitUntil === "load" || p.waitUntil === "complete" || p.waitUntil === true;
      const waitTask = wait ? waitForTabComplete(t.id, p.timeoutMs, null) : null;
      await new Promise((r) => chrome.tabs.reload(t.id, {}, r));
      if (waitTask) {
        const res = await waitTask;
        return { reloaded: t.id, loaded: res.loaded };
      }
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
      const frame = await resolveFrame(t.id, p);
      const value = await evaluateIn(t.id, "document.body ? document.body.innerText : ''", evalFrameId(frame));
      return { tabId: t.id, frameId: frame.frameId, value };
    }

    case "html": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const max = p.max || 20000;
      const v = await evaluateIn(t.id, "document.documentElement.outerHTML", evalFrameId(frame));
      return { tabId: t.id, frameId: frame.frameId, value: String(v || "").slice(0, max) };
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
      const filterNeedle = typeof p.filter === "string" ? p.filter.trim().toLowerCase() : "";
      const firstRef = nextRefByTab.get(refScopeKey) || 1;
      const data = await evaluateIn(
        t.id,
        `(() => {
          const key = "__dshAgentBridgeRefState_v1";
          let state = window[key];
          if (!state || !(state.byElement instanceof WeakMap) || !(state.byRef instanceof Map)) {
            state = { next: ${firstRef}, byElement: new WeakMap(), byRef: new Map(), lastSig: new Map(), hasBaseline: false };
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
          const seen = new Set();
          const candidates = [];
          const shadowRoots = [];
          const walkTree = (root) => {
            if (!root || !root.querySelectorAll) return;
            for (const el of root.querySelectorAll(selector)) {
              if (!seen.has(el)) {
                seen.add(el);
                candidates.push(el);
              }
            }
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) {
                shadowRoots.push(el.shadowRoot);
                walkTree(el.shadowRoot);
              }
            }
          };
          walkTree(document);
          const isAriaHidden = (el) => {
            let cur = el;
            while (cur) {
              if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return true;
              if (cur.parentElement) {
                cur = cur.parentElement;
              } else {
                const root = cur.getRootNode && cur.getRootNode();
                cur = root && root.host ? root.host : null;
              }
            }
            return false;
          };
          const visible = candidates.filter((e) => {
            const style = getComputedStyle(e);
            const rect = e.getBoundingClientRect();
            return !e.hidden && !isAriaHidden(e) && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
          });
          const allNodes = [];
          const sigs = [];
          for (const e of visible) {
            let ref = state.byElement.get(e);
            if (!ref) {
              ref = state.next++;
              state.byElement.set(e, ref);
              state.byRef.set(ref, e);
            }
            const tag = e.tagName.toLowerCase();
            const role = e.getAttribute("role");
            const kind = role || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "input" ? (e.type === "checkbox" || e.type === "radio" ? e.type : e.type === "submit" || e.type === "button" ? "button" : "input") : tag === "textarea" ? "textarea" : tag === "select" ? "select" : e.isContentEditable ? "contenteditable" : "widget");
            const rootNode = e.getRootNode && e.getRootNode();
            const labelledBy = (e.getAttribute("aria-labelledby") || "").split(" ").filter(Boolean).map((id) => (rootNode && rootNode.getElementById ? rootNode.getElementById(id) : null) || document.getElementById(id)).filter(Boolean).map((n) => n.innerText || n.textContent || "").join(" ");
            const labels = e.labels ? Array.from(e.labels).map((n) => n.innerText || n.textContent || "").join(" ") : "";
            const clean = (v) => String(v || "").replace(/\\s+/g, " ").trim();
            const inputBtnValue = (tag === "input" && (e.type === "submit" || e.type === "button" || e.type === "reset")) ? e.value : "";
            const childImgAlt = e.querySelector ? (e.querySelector("img[alt]")?.getAttribute("alt") || "") : "";
            const name = (
              clean(e.getAttribute("aria-label")) ||
              clean(labelledBy) ||
              clean(labels) ||
              clean(e.innerText) ||
              clean(e.textContent) ||
              clean(inputBtnValue) ||
              clean(childImgAlt) ||
              clean(e.getAttribute("placeholder")) ||
              clean(e.title) ||
              clean(e.getAttribute("alt")) ||
              (e.tagName === "INPUT" && e.type === "reset" ? (String(document.documentElement.lang || navigator.language || "").toLowerCase().startsWith("zh") ? "重置" : "Reset") : "") ||
              (e.tagName === "INPUT" && e.type === "file" ? (String(document.documentElement.lang || navigator.language || "").toLowerCase().startsWith("zh") ? "选择文件" : "Choose File") : "") ||
              clean(e.id)
            ).slice(0, 200);
            const out = { ref, kind, name };
            if (e.type !== "password" && e.type !== "checkbox" && e.type !== "radio" && "value" in e && e.value !== "") out.value = String(e.value).slice(0, 500);
            if (e.href) out.href = e.href;
            if ("checked" in e) out.checked = !!e.checked;
            out.readonly = !!e.readOnly;
            out.disabled = !!e.disabled;
            if (e.getAttribute("aria-expanded") !== null) out.expanded = e.getAttribute("aria-expanded") === "true";
            allNodes.push(out);
            sigs.push(JSON.stringify([
              kind,
              name,
              out.value || "",
              out.href || "",
              out.checked ? 1 : 0,
              out.readonly ? 1 : 0,
              out.disabled ? 1 : 0,
              out.expanded === undefined ? -1 : (out.expanded ? 1 : 0),
            ]));
          }
          const currentRefs = new Set(allNodes.map((n) => n.ref));
          const nextSig = new Map(allNodes.map((n, i) => [n.ref, sigs[i]]));
          const hadBaseline = state.hasBaseline === true;
          const removed = hadBaseline ? [...state.lastSig.entries()].filter(([r]) => !currentRefs.has(r)).map(([r]) => r) : [];
          let workingNodes = allNodes;
          let changedCount = null;
          if (${diff}) {
            if (!hadBaseline) {
              workingNodes = [];
            } else {
              workingNodes = allNodes.filter((n, i) => !state.lastSig.has(n.ref) || state.lastSig.get(n.ref) !== sigs[i]);
            }
            changedCount = workingNodes.length;
          }
          state.lastSig = nextSig;
          state.hasBaseline = true;
          const needle = ${JSON.stringify(filterNeedle)};
          let filtered = 0;
          if (needle) {
            const beforeLen = workingNodes.length;
            workingNodes = workingNodes.filter((n) =>
              [n.name, n.value, n.href, n.selector, n.kind].some((field) => String(field ?? "").toLowerCase().includes(needle))
            );
            filtered = beforeLen - workingNodes.length;
          }
          const totalAfterFilter = workingNodes.length;
          const finalNodes = workingNodes.slice(0, ${max});
          const truncated = totalAfterFilter > ${max};
          const context = [];
          if (${p.text === true}) {
            const addContext = (kind, value) => {
              const text = String(value || "").replace(/\\s+/g, " ").trim().slice(0, 300);
              if (text && context.length < 80) context.push({kind, text});
            };
            const roots = [document, ...shadowRoots];
            for (const root of roots) {
              for (const e of root.querySelectorAll("h1,h2,h3,h4,h5,h6")) addContext("heading", e.innerText || e.textContent);
              for (const e of root.querySelectorAll("label")) addContext("label", e.innerText || e.textContent);
              for (const e of root.querySelectorAll("th")) addContext("table-header", e.innerText || e.textContent);
            }
          }
          return {
            tabId: ${t.id},
            frameId: ${JSON.stringify(frame.frameId)},
            url: location.href,
            title: document.title,
            total: ${diff} ? totalAfterFilter : (needle ? totalAfterFilter : visible.length),
            nodes: finalNodes,
            changed: changedCount,
            removed,
            filtered,
            truncated,
            iframes: document.querySelectorAll("iframe").length,
            shadowRoots: shadowRoots.length,
            refs: true,
            nextRef: state.next,
            context,
          };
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
      const frame = await resolveFrame(t.id, p);
      const checks = [];
      if (p.selector) checks.push(`!!queryDeep(document, ${sel(p.selector)})`);
      if (p.text) checks.push(`!!document.body && document.body.innerText.includes(${sel(p.text)})`);
      if (p.url) checks.push(`location.href.includes(${sel(p.url)})`);
      if (p.expression) checks.push(`Boolean(await (${p.expression}))`);
      if (!checks.length) throw new Error("waitFor needs selector, text, url, or expression");
      const budget = Number.isInteger(p.timeoutMs) && p.timeoutMs > 0 ? p.timeoutMs : 15000;
      const expr = `(async () => {
        const queryDeep = (root, selector) => {
          if (!root || !root.querySelector) return null;
          const direct = root.querySelector(selector);
          if (direct) return direct;
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot) {
              const hit = queryDeep(el.shadowRoot, selector);
              if (hit) return hit;
            }
          }
          return null;
        };
        const started = Date.now();
        const deadline = started + ${budget};
        let lastError = null;
        while (Date.now() < deadline) {
          try {
            if (${checks.join(" && ")}) return { met: true, waitedMs: Date.now() - started };
            lastError = null;
          } catch (err) {
            lastError = String((err && err.message) || err);
            if ((err && err.name === "SyntaxError") || /not a valid selector|invalid selector/i.test(lastError)) {
              return { met: false, waitedMs: Date.now() - started, lastError, invalidSelector: true };
            }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        return { met: false, waitedMs: Date.now() - started, lastError };
      })()`;
      const r = await evaluateIn(t.id, expr, evalFrameId(frame));
      return { tabId: t.id, frameId: frame.frameId, met: r.met === true, waitedMs: r.waitedMs, ...(r.lastError ? { lastError: r.lastError } : {}) };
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
      if (deltaX === 0 && deltaY === 0) return { tabId: t.id, x: Math.round(x), y: Math.round(y), deltaX, deltaY, method: "no-op", activated: false };
      const inputReady = await ensureInputReady(t.id);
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
      return { tabId: t.id, x: Math.round(x), y: Math.round(y), deltaX, deltaY, method: "synthesizeScrollGesture", ...inputReady };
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
        : `(() => { ${QUERY_DEEP_FN} return __qDeep(document, ${sel(p.selector)}); })()`;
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
            : `(() => { const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim(); const want = norm(${sel(String(p.label))}); return options.find((o) => norm(o.label || o.textContent) === want); })()`};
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
        : `(() => { ${QUERY_DEEP_FN} return __qDeep(document, ${sel(p.selector)}); })()`;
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
      const inputReady = before.current !== p.checked ? await ensureInputReady(t.id) : { activated: false };
      if (before.current !== p.checked) {
        const box = await targetBox(t.id, frame, p);
        const checkResult = await withDialogOpened(t.id, async (input) => {
          await input("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
          await input("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 1 });
          await input("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1, buttons: 0 });
        });
        if (checkResult.dialogOpened) return { ...checkResult, ...inputReady };
      }
      const actual = await evaluateIn(
        t.id,
        `(() => { const e = ${target}; if (!e || !e.isConnected) return null;
          return e instanceof HTMLInputElement ? !!e.checked : e.getAttribute("aria-checked") === "true"; })()`,
        fid,
      );
      return { tabId: t.id, frameId: frame.frameId, checked: actual === true, requested: p.checked, verified: actual === p.checked, ...inputReady };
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
      const clickCount = p.clickCount === 2 ? 2 : 1;
      const modifiers = Number.isInteger(p.modifiers) ? p.modifiers : 0;
      const inputReady = await ensureInputReady(t.id);
      const clickResult = await withDialogOpened(t.id, async (input) => {
        await input("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
        for (let c = 1; c <= clickCount; c += 1) {
          await input("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: c, buttons: 1, modifiers });
          await input("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: c, buttons: 0, modifiers });
        }
      });
      if (clickResult.dialogOpened) return { ...clickResult, ...inputReady };
      return { tabId: t.id, x: Math.round(x), y: Math.round(y), clickCount, viewportWidth: viewport.width, viewportHeight: viewport.height, ...inputReady };
    }

    case "click": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      if (!box) throw new Error("click needs ref from snapshot or selector");
      const clicked = Number.isInteger(p.ref) ? `ref ${p.ref}` : p.selector;
      const clickCount = p.clickCount === 2 ? 2 : 1;
      const modifiers = Number.isInteger(p.modifiers) ? p.modifiers : 0;
      const inputReady = await ensureInputReady(t.id);
      const clickResult = await withDialogOpened(t.id, async (input) => {
        await input("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, modifiers });
        for (let c = 1; c <= clickCount; c += 1) {
          await input("Input.dispatchMouseEvent", {
            type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: c, buttons: 1, modifiers,
          });
          await input("Input.dispatchMouseEvent", {
            type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: c, buttons: 0, modifiers,
          });
        }
      });
      if (clickResult.dialogOpened) return { ...clickResult, ...inputReady };
      return { tabId: t.id, clicked, frameId: frame.frameId, clickCount, x: Math.round(box.x), y: Math.round(box.y), ...inputReady };
    }

    case "type": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const fid = evalFrameId(frame);
      const shouldClear = p.clear !== false;
      const focusPrep = `
        e.scrollIntoView({behavior: "instant", block: "center"});
        e.focus();
        if (${shouldClear}) {
          if (e.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(e);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          } else if (e.select && e.tagName !== "SELECT") {
            e.select();
          }
        } else {
          if (e.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(e);
            range.collapse(false);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          } else if (typeof e.setSelectionRange === "function" && typeof e.value === "string") {
            const end = e.value.length;
            try { e.setSelectionRange(end, end); } catch (_) {}
          }
        }
      `;
      if (Number.isInteger(p.ref)) {
        const ok = await evaluateIn(
          t.id,
          `(() => {
            const state = window["__dshAgentBridgeRefState_v1"];
            const e = state && state.byRef.get(${Number(p.ref)});
            if (!e || !e.isConnected) return false;
            ${focusPrep}
            return true;
          })()`,
          fid,
        );
        if (!ok) throw new Error("stale or unknown ref: " + p.ref);
      } else if (p.selector) {
        const ok = await evaluateIn(
          t.id,
          `(() => {
            ${QUERY_DEEP_FN}
            const e = __qDeep(document, ${sel(p.selector)});
            if (!e) return false;
            ${focusPrep}
            return true;
          })()`,
          fid,
        );
        if (!ok) throw new Error("selector not found: " + p.selector);
      }
      const text = String(p.text ?? "");
      const inputReady = await ensureInputReady(t.id);
      const typeResult = await withDialogOpened(t.id, async (input) => {
        if (text.length === 0) {
          for (const type of ["keyDown", "keyUp"]) {
            await input("Input.dispatchKeyEvent", {
              type,
              key: "Backspace",
              code: "Backspace",
              windowsVirtualKeyCode: 8,
            });
          }
        } else {
          await input("Input.insertText", { text });
        }
      });
      if (typeResult.dialogOpened) return { ...typeResult, ...inputReady };
      return { tabId: t.id, frameId: frame.frameId, typed: text.length, ...inputReady };
    }

    case "key": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const modifiers = Number.isInteger(p.modifiers) ? p.modifiers : 0;
      const base = {
        key: p.key,
        code: p.code || p.key,
        modifiers,
      };
      if (p.vk !== undefined) base.windowsVirtualKeyCode = p.vk;
      const downParams = { ...base, type: "keyDown" };
      if (typeof p.text === "string" && p.text.length > 0 && !(modifiers & 7)) {
        downParams.text = p.text;
        downParams.unmodifiedText = p.text;
      }
      const platform = navigator.userAgentData && navigator.userAgentData.platform ? navigator.userAgentData.platform : navigator.platform;
      if (/Mac/i.test(platform || "") && (modifiers & 8)) {
        const key = String(p.key || "").toLowerCase();
        const command = key === "a" ? "selectAll" : key === "c" ? "copy" : key === "v" ? "paste" : key === "x" ? "cut" : key === "z" ? (modifiers & 2 ? "redo" : "undo") : key === "y" ? "redo" : "";
        if (command) downParams.commands = [command];
      }
      const inputReady = await ensureInputReady(t.id);
      const keyResult = await withDialogOpened(t.id, async (input) => {
        await input("Input.dispatchKeyEvent", downParams);
        await input("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
      });
      if (keyResult.dialogOpened) return { ...keyResult, ...inputReady };
      return { tabId: t.id, key: p.key, modifiers, ...inputReady };
    }

    case "hover": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      const inputReady = await ensureInputReady(t.id);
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
        ...inputReady,
      };
    }

    case "contextClick": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const frame = await resolveFrame(t.id, p);
      const box = await targetBox(t.id, frame, p);
      const inputReady = await ensureInputReady(t.id);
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
        ...inputReady,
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
          ? `(() => { ${QUERY_DEEP_FN} return __qDeep(document, ${sel(p.selector)}); })()`
          : null;
      if (!expr) throw new Error("upload needs ref or selector pointing at an input[type=file]");
      const targetType = await evaluateIn(t.id, `(() => { const e = ${expr}; return e ? { tag: e.tagName.toLowerCase(), type: e.type || "" } : null; })()`, evalFrameId(frame));
      if (!targetType) throw new Error(Number.isInteger(p.ref) ? `stale or unknown ref: ${p.ref}` : `selector not found: ${p.selector}`);
      if (targetType.tag !== "input" || targetType.type !== "file") throw new Error("upload target must be an input[type=file]");
      const inputReady = await ensureInputReady(t.id);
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
        `(() => { ${QUERY_DEEP_FN} const e = ${Number.isInteger(p.ref) ? `(window["__dshAgentBridgeRefState_v1"] && window["__dshAgentBridgeRefState_v1"].byRef.get(${Number(p.ref)}))` : `__qDeep(document, ${sel(p.selector)})`};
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
        ...inputReady,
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
      const inputReady = await ensureInputReady(t.id);
      const fromExpr = Number.isInteger(from.ref) || from.selector ? targetElementExpr(from) : `document.elementFromPoint(${a.x}, ${a.y})`;
      const toExpr = Number.isInteger(to.ref) || to.selector ? targetElementExpr(to) : `document.elementFromPoint(${b.x}, ${b.y})`;
      const isDraggable = await evaluateIn(t.id, `(() => { const e = ${fromExpr}; return !!(e && (e.draggable || (e.closest && e.closest('[draggable="true"]')))); })()`, frameId);
      if (p.mode === "html5" || (p.mode !== "mouse" && isDraggable)) {
        // Fallback: synthesize HTML5 drag events with DataTransfer when CDP drag interception is unavailable.
        const dragResult = await evaluateIn(t.id, `(() => {
          const source = ${fromExpr};
          const target = ${toExpr};
          if (!source || !target) throw new Error("HTML5 drag source or target not found");
          const sourceRect = source.getBoundingClientRect();
          const targetRect = target.getBoundingClientRect();
          const startX = sourceRect.left + sourceRect.width / 2;
          const startY = sourceRect.top + sourceRect.height / 2;
          const endX = targetRect.left + targetRect.width / 2;
          const endY = targetRect.top + targetRect.height / 2;
          const dataTransfer = new DataTransfer();
          dataTransfer.setData("text/plain", "");
          const dispatch = (element, type, x, y) => element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: x, clientY: y }));
          dispatch(source, "dragstart", startX, startY);
          dispatch(target, "dragenter", endX, endY);
          dispatch(target, "dragover", endX, endY);
          dispatch(target, "drop", endX, endY);
          dispatch(source, "dragend", endX, endY);
          return { source: source.tagName.toLowerCase(), target: target.tagName.toLowerCase() };
        })()`, frameId);
        return {
          tabId: t.id,
          frameId,
          from: { x: Math.round(a.x), y: Math.round(a.y) },
          to: { x: Math.round(b.x), y: Math.round(b.y) },
          steps,
          mode: "html5-synthetic",
          ...inputReady,
          ...(dragResult && dragResult.error ? { warn: dragResult.error } : {}),
        };
      }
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
        mode: "mouse",
        ...inputReady,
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
      const clip = p.clip && typeof p.clip === "object" ? p.clip : null;
      const rawFmt = String(p.format || "png").toLowerCase();
      const format = rawFmt === "jpg" ? "jpeg" : (rawFmt === "jpeg" || rawFmt === "webp" ? rawFmt : "png");
      const opts = {
        format,
        captureBeyondViewport: !!p.full || !!clip,
      };
      if (format !== "png" && Number.isFinite(p.quality)) {
        opts.quality = Math.max(1, Math.min(100, Math.round(Number(p.quality))));
      }
      if (clip) {
        if (clip.selector) {
          const box = await evaluate(
            t.id,
            `(() => { ${QUERY_DEEP_FN} const e = __qDeep(document, ${sel(String(clip.selector))}); if (!e) return null;
              e.scrollIntoView({behavior: "instant", block: "center", inline: "center"});
              const r = e.getBoundingClientRect();
              return {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height}; })()`,
          );
          if (!box) throw new Error("clip selector not found: " + clip.selector);
          if (box.width <= 0 || box.height <= 0) {
            throw new Error("clip selector target has zero width or height: " + clip.selector);
          }
          const clipScale = Number.isFinite(Number(clip.scale)) && Number(clip.scale) > 0 ? Math.max(0.25, Math.min(4, Number(clip.scale))) : 1;
          opts.clip = { x: Math.max(0, box.x), y: Math.max(0, box.y), width: box.width, height: box.height, scale: clipScale };
        } else {
          const x = Number(clip.x);
          const y = Number(clip.y);
          const width = Number(clip.width);
          const height = Number(clip.height);
          if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
            throw new Error("clip needs finite x, y, width > 0 and height > 0 (CSS pixels)");
          }
          const clipScale = Number.isFinite(Number(clip.scale)) && Number(clip.scale) > 0 ? Math.max(0.25, Math.min(4, Number(clip.scale))) : 1;
          opts.clip = { x: Math.max(0, x + viewport.scrollX), y: Math.max(0, y + viewport.scrollY), width, height, scale: clipScale };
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
      let r;
      try {
        r = await send(t.id, "Network.getAllCookies", {});
      } catch (_) {
        r = await send(t.id, "Storage.getCookies", {});
      }
      const flt = p.filter || "";
      const cookies = r.cookies
        .filter((c) => !flt || (c.domain || "").includes(flt) || (c.name || "").includes(flt))
        .map((c) => ({ domain: c.domain, name: c.name, len: (c.value || "").length }));
      return { tabId: t.id, total: cookies.length, cookies };
    }

    case "dialog": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      if (p.policy !== undefined) {
        const mode = String(p.policy).toLowerCase();
        if (mode === "manual" || mode === "none" || mode === "") {
          dialogPolicyByTab.delete(t.id);
        } else if (mode === "accept" || mode === "dismiss") {
          dialogPolicyByTab.set(t.id, {
            mode,
            promptText: p.promptText !== undefined ? String(p.promptText) : undefined,
          });
        } else {
          throw new Error("dialog policy must be 'accept', 'dismiss', or 'manual'");
        }
      }
      const openDialog = dialogsByTab.get(t.id) || null;
      let handled = false;
      if (typeof p.accept === "boolean") {
        const handleParams = { accept: p.accept };
        if (p.accept && p.promptText !== undefined) {
          handleParams.promptText = String(p.promptText);
        }
        const deadline = Date.now() + 1800;
        for (;;) {
          try {
            await send(t.id, "Page.handleJavaScriptDialog", handleParams);
            break;
          } catch (err) {
            if (!/No dialog is showing/i.test(String((err && err.message) || err)) || Date.now() >= deadline) throw err;
            await new Promise((r) => setTimeout(r, 200));
          }
        }
        dialogsByTab.delete(t.id);
        handled = true;
      }
      const activePolicy = dialogPolicyByTab.get(t.id) || null;
      return {
        tabId: t.id,
        handled,
        dialog: handled ? openDialog : (dialogsByTab.get(t.id) || null),
        policy: activePolicy ? activePolicy.mode : "manual",
      };
    }

    case "console": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const all = consoleByTab.get(t.id) || [];
      const level = p.level ? String(p.level).toLowerCase() : "all";
      const entries = level === "all"
        ? all.slice()
        : all.filter((e) => String(e.level || "").toLowerCase() === level);
      if (p.clear === true) consoleByTab.set(t.id, []);
      return { tabId: t.id, total: entries.length, entries };
    }

    case "network": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      await attach(t.id);
      const all = networkByTab.get(t.id) || [];
      const flt = p.filter ? String(p.filter).toLowerCase() : "";
      const entries = flt
        ? all.filter((e) => String(e.url || "").toLowerCase().includes(flt))
        : all.slice();
      if (p.clear === true) networkByTab.set(t.id, []);
      return { tabId: t.id, total: entries.length, entries };
    }

    case "batch": {
      const tab = await pickTab(p);
      if (!tab) throw new Error("no matching tab");
      const results = [];
      let done = 0;
      let dialogOpened = false;
      const steps = Array.isArray(p.steps) ? p.steps : [];
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i] || {};
        const action = String(step.action || "").toLowerCase();
        const sub = { action };
        copyFrameParams(p, sub);
        copyFrameParams(step, sub);
        let summary = action || `step ${i}`;
        try {
          switch (action) {
            case "click":
              if (step.ref !== undefined) sub.ref = step.ref;
              if (step.selector !== undefined) sub.selector = step.selector;
              if (step.clickCount !== undefined) sub.clickCount = step.clickCount;
              if (step.modifiers !== undefined) sub.modifiers = step.modifiers;
              if (sub.ref === undefined && sub.selector === undefined) throw new Error("batch click needs ref or selector");
              summary = `${step.clickCount === 2 ? "double-click" : "click"} ${sub.ref !== undefined ? `ref ${sub.ref}` : sub.selector}`;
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
              if (step.clear !== undefined) sub.clear = step.clear;
              if (step.ref !== undefined) sub.ref = step.ref;
              if (step.selector !== undefined) sub.selector = step.selector;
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
            case "clickat":
              sub.action = "clickAt";
              if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) throw new Error("batch click_at needs numeric x and y");
              sub.x = step.x;
              sub.y = step.y;
              if (step.clickCount !== undefined) sub.clickCount = step.clickCount;
              if (step.modifiers !== undefined) sub.modifiers = step.modifiers;
              summary = `${step.clickCount === 2 ? "double-click_at" : "click_at"} (${step.x}, ${step.y})`;
              break;
            case "key":
              if (typeof step.key !== "string") throw new Error("batch key needs a key name");
              sub.key = step.key;
              if (step.code !== undefined) sub.code = step.code;
              if (step.vk !== undefined) sub.vk = step.vk;
              if (step.text !== undefined) sub.text = step.text;
              if (step.modifiers !== undefined) sub.modifiers = step.modifiers;
              summary = `press ${step.key}`;
              break;
            case "wait_for":
            case "waitfor":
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
          const data = await execute({ action: act, params });
          if (act === "waitFor" && data && data.met === false) {
            const errNote = data.lastError ? ` (last error: ${data.lastError})` : "";
            throw new Error(`wait_for timed out after ${data.waitedMs}ms${errNote}`);
          }
          done += 1;
          results.push({ ok: true, summary, data });
          if (data && data.dialogOpened) {
            dialogOpened = true;
            break;
          }
        } catch (err) {
          results.push({ ok: false, summary, error: String((err && err.message) || err) });
          break;
        }
      }
      return { tabId: tab.id, total: steps.length, done, results, ...(dialogOpened ? { dialogOpened: true, skipped: steps.length - done } : {}) };
    }

    case "detach": {
      const t = await pickTab(p);
      if (!t) throw new Error("no matching tab");
      domainsEnabledByTab.delete(t.id);
      dialogsByTab.delete(t.id);
      pendingRequestsByTab.delete(t.id);
      await chrome.debugger.detach({ tabId: t.id });
      return { detached: t.id };
    }

    case "ping":
      return { pong: true, at: Date.now() };

    default:
      throw new Error("unknown action: " + cmd.action);
  }
}

const CONCURRENT_ACTIONS = new Set(["dialog", "tabs", "ping", "detach", "console", "network"]);
const MAX_INFLIGHT = 16;
const tabQueues = new Map();
let inflightCount = 0;

async function resolveCommandQueueKey(cmd) {
  const p = (cmd && cmd.params) || {};
  if (p.tabId != null) return `tab:${p.tabId}`;
  if (cmd && cmd.action !== "open") {
    try {
      const t = await pickTab(p);
      if (t && t.id != null) return `tab:${t.id}`;
    } catch (_) {}
  }
  if (p.match) return `match:${p.match}`;
  if (p.index != null) return `index:${p.index}`;
  return "active";
}

async function enqueueCommand(cmd) {
  const run = async () => {
    let out;
    try {
      out = { id: cmd.id, ok: true, data: await execute(cmd) };
    } catch (e) {
      out = { id: cmd.id, ok: false, error: String((e && e.message) || e) };
    }
    try {
      const posted = await bridgeFetch("/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(out),
      });
      if (!posted.ok) setBadge(false);
    } catch (_) {
      setBadge(false);
    }
  };

  if (CONCURRENT_ACTIONS.has(cmd.action)) {
    inflightCount += 1;
    run().finally(() => {
      inflightCount = Math.max(0, inflightCount - 1);
    });
    return;
  }

  const key = await resolveCommandQueueKey(cmd);
  inflightCount += 1;
  const prev = tabQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  const tail = next.finally(() => {
    inflightCount = Math.max(0, inflightCount - 1);
    if (tabQueues.get(key) === tail) tabQueues.delete(key);
  });
  tabQueues.set(key, tail);
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  let backoffMs = 1500;
  for (;;) {
    if (inflightCount >= MAX_INFLIGHT) {
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 28000);
    try {
      const res = await bridgeFetch("/poll?wait=20", { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) throw new Error("relay poll failed: " + res.status);
      const cmd = await res.json();
      setBadge(true);
      backoffMs = 1500;
      if (!cmd || cmd.none) continue;
      await enqueueCommand(cmd);
    } catch (e) {
      setBadge(false);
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
