#!/usr/bin/env python
"""Local command bridge for the DSH Agent Bridge Chrome extension.

The extension long-polls GET /poll, executes the command inside your real Chrome
(via chrome.debugger == CDP privileges), and posts the result to POST /result.
The agent posts to POST /cmd and blocks until the result comes back.
"""
import hmac
import json
import os
import queue
import re
import threading
import time
import uuid
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PORT = 9231
VERSION = "0.2.0"
DEPLOYMENT = os.environ.get("DSH_AGENT_BRIDGE_DEPLOYMENT", "source")
TOKEN_FILE = Path(os.environ.get("DSH_AGENT_BRIDGE_TOKEN_FILE", "") or Path(__file__).resolve().with_name("bridge-token.txt"))
try:
    TOKEN = TOKEN_FILE.read_text(encoding="ascii").strip()
except OSError as exc:
    raise RuntimeError(f"missing local bridge token file: {TOKEN_FILE}") from exc
if len(TOKEN) < 40:
    raise RuntimeError("bridge-token.txt must contain a random token of at least 40 characters")
_EXTENSION_ORIGIN = re.compile(r"^chrome-extension://[a-p]{32}$")
_pending = queue.Queue()
_results = {}
_cond = threading.Condition()
_stats = {"polls": 0, "cmds": 0, "last_poll": 0}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        origin = self.headers.get("Origin")
        if origin and _EXTENSION_ORIGIN.fullmatch(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0:
            raise ValueError("invalid request body length")
        if n > 1_000_000:
            raise ValueError("request body too large")
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw or b"{}")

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
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/health":
            origin = self.headers.get("Origin")
            if origin and not _EXTENSION_ORIGIN.fullmatch(origin):
                return self._json({"ok": False, "error": "origin not allowed"}, 403)
            return self._json({"ok": True, "version": VERSION, "deployment": DEPLOYMENT, "serverDir": str(Path(__file__).resolve().parent), "ts": time.time(), "stats": _stats})
        if u.path == "/poll":
            if not self._authorized(u.path):
                return
            _stats["polls"] += 1
            _stats["last_poll"] = time.time()
            wait = float((q.get("wait") or ["20"])[0])
            try:
                cmd = _pending.get(timeout=wait)
            except queue.Empty:
                return self._json({"none": True})
            _stats["cmds"] += 1
            return self._json(cmd)
        if u.path == "/result":
            if not self._authorized(u.path):
                return
            cid = (q.get("id") or [""])[0]
            wait = float((q.get("wait") or ["30"])[0])
            with _cond:
                deadline = time.time() + wait
                while cid not in _results and time.time() < deadline:
                    _cond.wait(0.2)
                res = _results.pop(cid, None)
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
            cmd = {"id": cid,
                   "action": payload.get("action"),
                   "params": payload.get("params") or {}}
            _pending.put(cmd)
            wait = float(payload.get("wait", 90))
            with _cond:
                deadline = time.time() + wait
                while cid not in _results and time.time() < deadline:
                    _cond.wait(0.2)
                res = _results.pop(cid, None)
            if res is None:
                return self._json({"ok": False,
                                   "error": "no response from extension (loaded? enabled? bridge reachable?)"})
            return self._json(res)
        if u.path == "/result":
            cid = payload.get("id")
            with _cond:
                _results[cid] = payload
                _cond.notify_all()
            return self._json({"ok": True})
        return self._json({"ok": False, "error": "not found"}, 404)


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"agent bridge listening on http://127.0.0.1:{PORT}", flush=True)
    srv.serve_forever()
