#!/usr/bin/env python
"""Local command bridge for the DSH Agent Bridge Chrome extension.

The extension long-polls GET /poll, executes the command inside your real Chrome
(via chrome.debugger == CDP privileges), and posts the result to POST /result.
The agent posts to POST /cmd and blocks until the result comes back.
"""
import hmac
import json
import math
import os
import queue
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT = int(os.environ.get("DSH_AGENT_BRIDGE_PORT") or "9231")
VERSION = "1.8.0"
MAX_BODY_BYTES = 32 * 1024 * 1024  # 32 MB for base64 screenshots/uploads
MAX_PENDING_COMMANDS = 256
EXTENSION_ONLINE_WINDOW_SECS = 30.0
_HERE = Path(__file__).resolve().parent


def _parse_wait(raw, default, min_val=1.0, max_val=180.0):
    """Parse and clamp a timeout/wait value safely."""
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return default
    if math.isnan(val) or math.isinf(val):
        return default
    return max(min_val, min(max_val, val))


def _deployment_name():
    """Label for /health diagnostics: env var, else deployment.txt, else source."""
    env = os.environ.get("DSH_AGENT_BRIDGE_DEPLOYMENT", "").strip()
    if env:
        return env
    try:
        label = (_HERE / "deployment.txt").read_text(encoding="utf-8").strip()
        return label or "source"
    except OSError:
        return "source"


DEPLOYMENT = _deployment_name()


def _token_candidates():
    """Token search order; keeps one deployment layout working on all platforms."""
    out = []
    env = os.environ.get("DSH_AGENT_BRIDGE_TOKEN_FILE", "").strip()
    if env:
        out.append(Path(env))
    out.append(_HERE / "bridge-token.txt")
    # full deployment: relay lives in chrome-cdp/agent-bridge/, token also at package root
    out.append(_HERE.parent.parent / "bridge-token.txt")
    config_home = os.environ.get("XDG_CONFIG_HOME") or (
        str(Path.home() / ".config") if Path.home() else ""
    )
    if config_home:
        out.append(Path(config_home) / "dsh-agent-bridge" / "bridge-token.txt")
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        out.append(Path(local_app) / "dsh-agent-bridge" / "bridge-token.txt")
    return out


def _load_token():
    tried = []
    for path in _token_candidates():
        try:
            value = path.read_text(encoding="utf-8").strip()
        except OSError:
            tried.append(str(path))
            continue
        if len(value) < 40:
            raise RuntimeError(f"bridge token file is too short: {path}")
        return value
    raise RuntimeError("missing local bridge token file; looked in: " + ", ".join(tried))


TOKEN = _load_token()
_EXTENSION_ORIGIN = re.compile(r"^chrome-extension://[a-p]{32}$")
_pending = queue.Queue(maxsize=MAX_PENDING_COMMANDS)
_results = {}
_cond = threading.Condition()
_stats_lock = threading.Lock()
_stats = {"polls": 0, "cmds": 0, "expired": 0, "last_poll": 0}
_active_polls = 0


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            origin = self.headers.get("Origin")
            if origin and _EXTENSION_ORIGIN.fullmatch(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # The long-poll client (extension worker) often drops idle sockets;
            # a write to that dead socket is expected and not an error.
            self.close_connection = True

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0:
            raise ValueError("invalid request body length")
        if n > MAX_BODY_BYTES:
            raise ValueError(f"request body too large ({n} > {MAX_BODY_BYTES})")
        raw = self.rfile.read(n) if n else b"{}"
        data = json.loads(raw or b"{}")
        if not isinstance(data, dict):
            raise ValueError("request body must be a JSON object")
        return data

    def _authorized(self, path):
        header = self.headers.get("Authorization", "")
        supplied = header[7:].strip() if header.startswith("Bearer ") else ""
        if not hmac.compare_digest(supplied, TOKEN):
            self._json({"ok": False, "error": "unauthorized"}, 401)
            return False
        origin = self.headers.get("Origin")
        if path == "/cmd":
            if origin:
                self._json({"ok": False, "error": "origin not allowed"}, 403)
                return False
        elif path in ("/poll", "/result"):
            # Chromium extension requests with host_permissions may omit Origin
            # on GET. The bearer token is mandatory; reject any Origin if present
            # unless it is this extension-origin shape.
            if origin and not _EXTENSION_ORIGIN.fullmatch(origin):
                self._json({"ok": False, "error": "origin not allowed"}, 403)
                return False
        return True

    def do_OPTIONS(self):
        u = urlparse(self.path)
        origin = self.headers.get("Origin", "")
        if u.path not in ("/poll", "/result") or not _EXTENSION_ORIGIN.fullmatch(origin):
            return self._json({"ok": False, "error": "origin not allowed"}, 403)
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        global _active_polls
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/health":
            origin = self.headers.get("Origin")
            if origin and not _EXTENSION_ORIGIN.fullmatch(origin):
                return self._json({"ok": False, "error": "origin not allowed"}, 403)
            now = time.time()
            with _stats_lock:
                stats_snap = dict(_stats)
                active_polls = _active_polls
            last_poll = stats_snap.get("last_poll", 0)
            ext_connected = bool(active_polls > 0 or (last_poll and (now - last_poll) < EXTENSION_ONLINE_WINDOW_SECS))
            return self._json({
                "ok": True,
                "version": VERSION,
                "deployment": DEPLOYMENT,
                "serverDir": str(Path(__file__).resolve().parent),
                "ts": now,
                "extensionConnected": ext_connected,
                "activePolls": active_polls,
                "stats": stats_snap,
            })
        if u.path == "/poll":
            if not self._authorized(u.path):
                return
            with _stats_lock:
                _stats["polls"] += 1
                _stats["last_poll"] = time.time()
                _active_polls += 1
            wait = _parse_wait((q.get("wait") or ["20"])[0], 20.0, 0.1, 60.0)
            poll_deadline = time.time() + wait
            try:
                while True:
                    remaining = poll_deadline - time.time()
                    if remaining <= 0:
                        return self._json({"none": True})
                    try:
                        cmd_deadline, cmd = _pending.get(timeout=remaining)
                    except queue.Empty:
                        return self._json({"none": True})
                    if time.time() > cmd_deadline:
                        with _stats_lock:
                            _stats["expired"] += 1
                        continue
                    with _stats_lock:
                        _stats["cmds"] += 1
                    return self._json(cmd)
            finally:
                with _stats_lock:
                    _active_polls = max(0, _active_polls - 1)
                    _stats["last_poll"] = time.time()
        if u.path == "/result":
            if not self._authorized(u.path):
                return
            cid = (q.get("id") or [""])[0]
            wait = _parse_wait((q.get("wait") or ["30"])[0], 30.0, 0.1, 180.0)
            with _cond:
                deadline = time.time() + wait
                while cid not in _results and time.time() < deadline:
                    _cond.wait(0.2)
                res = _results.pop(cid, None)
            if res is not None:
                res.pop("_ts", None)
            return self._json(res or {"ok": False, "error": "timeout waiting for extension"})
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        if u.path not in ("/cmd", "/result"):
            return self._json({"ok": False, "error": "not found"}, 404)
        if not self._authorized(u.path):
            return
        try:
            payload = self._body()
        except (ValueError, json.JSONDecodeError) as exc:
            return self._json({"ok": False, "error": f"invalid request body: {exc}"}, 400)
        if u.path == "/cmd":
            cid = payload.get("id") or uuid.uuid4().hex
            wait = _parse_wait(payload.get("wait", 90), 90.0, 0.5, 240.0)
            deadline = time.time() + wait
            cmd = {
                "id": cid,
                "action": payload.get("action"),
                "params": payload.get("params") or {},
            }
            try:
                _pending.put_nowait((deadline, cmd))
            except queue.Full:
                return self._json({
                    "ok": False,
                    "error": "relay command queue is full (is the Chrome extension running?)",
                }, 503)
            with _cond:
                while cid not in _results and time.time() < deadline:
                    _cond.wait(0.2)
                res = _results.pop(cid, None)
            if res is None:
                return self._json({
                    "ok": False,
                    "error": "no response from extension (loaded? enabled? bridge reachable?)",
                })
            res.pop("_ts", None)
            return self._json(res)
        if u.path == "/result":
            cid = payload.get("id")
            if not cid:
                return self._json({"ok": False, "error": "missing result id"}, 400)
            with _cond:
                # Evict stale unconsumed results older than 300s to prevent memory leak
                now = time.time()
                stale_ids = [k for k, v in _results.items() if now - v.get("_ts", now) > 300]
                for k in stale_ids:
                    _results.pop(k, None)
                payload["_ts"] = now
                _results[cid] = payload
                _cond.notify_all()
            return self._json({"ok": True})
        return self._json({"ok": False, "error": "not found"}, 404)


class BridgeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return  # idle long-poll sockets closing is normal
        super().handle_error(request, client_address)


if __name__ == "__main__":
    srv = BridgeServer(("127.0.0.1", PORT), Handler)
    print(f"agent bridge listening on http://127.0.0.1:{PORT}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
