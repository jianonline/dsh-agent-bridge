#!/usr/bin/env node
/**
 * Lightweight zero-dependency CLI for DSH Agent Bridge.
 * Shares the exact same core client as the DSH plugin and MCP server.
 */
import {
  DEFAULT_SNAP_MAX,
  DEFAULT_TEXT_MAX,
  DEFAULT_WAIT_MS,
  callBridge,
  clip,
  parseShotFormat,
  probeHealth,
  resolveKey,
  resolveModifiers,
  saveScreenshot,
} from "../dsh-agent-bridge/lib/core.js";

const CLI_VERSION = "1.8.1";
const PORT = process.env.DSH_AGENT_BRIDGE_PORT || "9231";
const ENDPOINT = (process.env.DSH_AGENT_BRIDGE_ENDPOINT || `http://127.0.0.1:${PORT}`).replace(/\/+$/, "");
const TIMEOUT_MS = Math.max(5000, Number(process.env.DSH_AGENT_BRIDGE_TIMEOUT_MS) || 60000);

function printHelp() {
  process.stdout.write(
    `agent-bridge CLI v${CLI_VERSION} (relay: ${ENDPOINT})\n\n` +
      `Usage: node scripts/cli.mjs <command> [args] [options]\n\n` +
      `Commands:\n` +
      `  health                              Check local relay /health status\n` +
      `  ping                                End-to-end relay + extension RTT check\n` +
      `  tabs                                List reachable Chrome tabs\n` +
      `  snapshot [--filter s] [--max n] [--diff] [--text]\n` +
      `  text [--max n]                      Read visible page text\n` +
      `  goto <url> [--wait]                 Navigate tab to URL\n` +
      `  open <url> [--bg] [--wait]          Open a new tab\n` +
      `  history <back|forward> [--wait]     Navigate native tab history\n` +
      `  click <ref|selector> [--dbl] [--mod ctrl,meta]\n` +
      `  type <text> [--ref n | --selector s] [--append]\n` +
      `  key <key> [--mod ctrl,shift]        Press a key or shortcut\n` +
      `  shot [--full] [--format png|jpeg|webp] [--quality n] [--out dir]\n` +
      `  eval <expr>                         Evaluate JS expression in page\n` +
      `  call <action> [jsonParams]          Call any raw relay action\n\n` +
      `Global options:\n` +
      `  --tab <id>      Target specific tab id\n` +
      `  --match <str>   Target tab matching title/URL substring\n` +
      `  --frame <id>    Target specific iframe frameId\n` +
      `  --json          Output raw JSON\n` +
      `  -v, --version   Show version\n` +
      `  -h, --help      Show help\n`,
  );
}

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (["--json", "--diff", "--text", "--full", "--wait", "--bg", "--dbl", "--append"].includes(a)) {
      opts[a.slice(2)] = true;
    } else if (a.startsWith("--") && i + 1 < argv.length) {
      opts[a.slice(2)] = argv[++i];
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

function parseIntOpt(name, raw, min = 0) {
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`invalid --${name} integer: ${raw}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min} (got ${raw})`);
  return n;
}

function baseTarget(opts) {
  const out = {};
  if (opts.tab !== undefined) out.tabId = parseIntOpt("tab", opts.tab, 0);
  if (opts.match !== undefined) out.match = opts.match;
  if (opts.frame !== undefined) out.frameId = opts.frame;
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes("-h") || argv.includes("--help")) {
    printHelp();
    return;
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    process.stdout.write(`agent-bridge CLI ${CLI_VERSION}\n`);
    return;
  }

  const { pos, opts } = parseArgs(argv);
  const cmd = pos[0];
  const rest = pos.slice(1);
  const target = baseTarget(opts);

  if (cmd === "health") {
    const h = await probeHealth(ENDPOINT);
    if (!h) {
      process.stderr.write(`error: relay not reachable at ${ENDPOINT}\n`);
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(h, null, 2) + "\n");
    return;
  }
  if (cmd === "ping") {
    const started = Date.now();
    const h = await probeHealth(ENDPOINT);
    const pong = await callBridge(ENDPOINT, "ping", {}, Math.min(TIMEOUT_MS, 10000));
    const out = { endpoint: ENDPOINT, relayVersion: h?.version ?? null, extensionConnected: h?.extensionConnected ?? true, pong: pong?.pong === true, rttMs: Date.now() - started };
    process.stdout.write(opts.json ? JSON.stringify(out, null, 2) + "\n" : `OK · relay ${out.relayVersion} · extension=${out.extensionConnected ? "connected" : "disconnected"} · RTT=${out.rttMs}ms\n`);
    return;
  }
  if (cmd === "tabs") {
    const tabs = await callBridge(ENDPOINT, "tabs", {}, TIMEOUT_MS);
    if (opts.json) process.stdout.write(JSON.stringify(tabs, null, 2) + "\n");
    else for (const t of tabs) process.stdout.write(`${t.index}. [${t.id}] ${t.active ? "*" : " "} ${t.title || "(no title)"} — ${t.url}\n`);
    return;
  }
  if (cmd === "snapshot") {
    const params = { ...target, max: opts.max !== undefined ? parseIntOpt("max", opts.max, 1) : DEFAULT_SNAP_MAX, diff: !!opts.diff, text: !!opts.text, ...(opts.filter ? { filter: opts.filter } : {}) };
    const d = await callBridge(ENDPOINT, "snapshot", params, TIMEOUT_MS);
    if (opts.json) process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    else {
      process.stdout.write(`Tab ${d.tabId} — ${d.title || "(no title)"}\n${d.url}\n${d.total} element(s)\n\n`);
      for (const n of d.nodes || []) {
        const bits = [`[${n.ref}] ${n.kind}`];
        if (n.name) bits.push(JSON.stringify(n.name));
        if (n.value) bits.push(`value=${JSON.stringify(n.value)}`);
        if (n.href) bits.push(`→ ${n.href}`);
        process.stdout.write(bits.join(" ") + "\n");
      }
    }
    return;
  }
  if (cmd === "text") {
    const d = await callBridge(ENDPOINT, "text", target, TIMEOUT_MS);
    const { text } = clip(d.value, opts.max !== undefined ? parseIntOpt("max", opts.max, 1) : DEFAULT_TEXT_MAX);
    process.stdout.write(opts.json ? JSON.stringify({ tabId: d.tabId, text }, null, 2) + "\n" : text + "\n");
    return;
  }
  if (cmd === "goto") {
    const url = rest[0];
    if (!url) throw new Error("goto requires <url>");
    const d = await callBridge(ENDPOINT, "goto", { ...target, url, ...(opts.wait ? { waitUntil: "load", timeoutMs: DEFAULT_WAIT_MS } : {}) }, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Tab ${d.id} → ${d.url}\n`);
    return;
  }
  if (cmd === "open") {
    const url = rest[0];
    if (!url) throw new Error("open requires <url>");
    const d = await callBridge(ENDPOINT, "open", { url, active: !opts.bg, ...(opts.wait ? { waitUntil: "load", timeoutMs: DEFAULT_WAIT_MS } : {}) }, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Opened tab ${d.id}: ${d.url}\n`);
    return;
  }
  if (cmd === "history") {
    const direction = rest[0];
    if (!direction) throw new Error("history requires <back|forward>");
    const d = await callBridge(ENDPOINT, "history", { ...target, direction, ...(opts.wait ? { waitUntil: "load", timeoutMs: DEFAULT_WAIT_MS } : {}) }, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Navigated ${d.direction} in tab ${d.tabId}\n`);
    return;
  }
  if (cmd === "click") {
    const raw = rest[0];
    if (!raw) throw new Error("click requires <ref|selector>");
    const params = { ...target, ...(/^\d+$/.test(raw) ? { ref: Number(raw) } : { selector: raw }), ...(opts.dbl ? { clickCount: 2 } : {}), ...(opts.mod ? { modifiers: resolveModifiers(opts.mod.split(",")) } : {}) };
    const d = await callBridge(ENDPOINT, "click", params, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Clicked ${d.clicked} at (${d.x}, ${d.y})\n`);
    return;
  }
  if (cmd === "type") {
    const params = { ...target, text: rest[0] ?? "", ...(opts.ref !== undefined ? { ref: parseIntOpt("ref", opts.ref, 1) } : {}), ...(opts.selector !== undefined ? { selector: opts.selector } : {}), ...(opts.append ? { clear: false } : {}) };
    const d = await callBridge(ENDPOINT, "type", params, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Typed ${d.typed} chars into tab ${d.tabId}\n`);
    return;
  }
  if (cmd === "key") {
    const key = rest[0];
    if (!key) throw new Error("key requires <key>");
    const modifiers = opts.mod ? resolveModifiers(opts.mod.split(",")) : 0;
    const resolved = resolveKey(key, modifiers);
    const d = await callBridge(ENDPOINT, "key", { ...target, key: resolved.key, code: resolved.code, modifiers, ...(resolved.vk !== undefined ? { vk: resolved.vk } : {}), ...(resolved.text !== undefined ? { text: resolved.text } : {}) }, TIMEOUT_MS);
    process.stdout.write(opts.json ? JSON.stringify(d, null, 2) + "\n" : `Pressed ${key} in tab ${d.tabId}\n`);
    return;
  }
  if (cmd === "shot") {
    const { format, ext } = parseShotFormat(opts.format);
    const d = await callBridge(ENDPOINT, "shot", { ...target, full: !!opts.full, format, ...(opts.quality !== undefined ? { quality: parseIntOpt("quality", opts.quality, 1) } : {}) }, TIMEOUT_MS);
    const saved = await saveScreenshot(d.data, { path: opts.out, ext });
    process.stdout.write(opts.json ? JSON.stringify({ path: saved.path, bytes: saved.bytes, tabId: d.tabId }, null, 2) + "\n" : `Screenshot saved: ${saved.path} (${saved.bytes} bytes)\n`);
    return;
  }
  if (cmd === "eval") {
    const expr = rest.join(" ");
    if (!expr) throw new Error("eval requires <expr>");
    const d = await callBridge(ENDPOINT, "eval", { ...target, expr }, TIMEOUT_MS);
    process.stdout.write(JSON.stringify(d.value, null, 2) + "\n");
    return;
  }
  if (cmd === "call") {
    const action = rest[0];
    if (!action) throw new Error("call requires <action> [jsonParams]");
    const params = rest[1] ? JSON.parse(rest[1]) : {};
    const d = await callBridge(ENDPOINT, action, { ...target, ...params }, TIMEOUT_MS);
    process.stdout.write(JSON.stringify(d, null, 2) + "\n");
    return;
  }
  throw new Error(`unknown command: ${cmd} (run with --help)`);
}

main().catch((err) => {
  process.stderr.write(`error: ${String((err && err.message) || err)}\n`);
  process.exit(1);
});
