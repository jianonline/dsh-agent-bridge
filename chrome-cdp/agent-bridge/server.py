#!/usr/bin/env python3
"""DSH Agent Bridge — local HTTP-to-WebSocket bridge for Chrome CDP extension."""

import asyncio
import base64
import concurrent.futures
import json
import os
import secrets
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    import websockets
except ImportError:
    print("[dsh-agent-bridge] Missing 'websockets' package. Run: pip install websockets", file=sys.stderr)
    sys.exit(1)

HOST = os.environ.get("BRIDGE_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("BRIDGE_HTTP_PORT", "18898"))
WS_PORT = int(os.environ.get("BRIDGE_WS_PORT", "18899"))
MAX_WS_MESSAGE_SIZE = 32 * 1024 * 1024    # 32 MB
MAX_UPLOAD_FILE_BYTES = 16 * 1024 * 1024  # 16 MB

TOKEN_DIR = os.path.join(os.path.expanduser("~"), ".dsh-agent-bridge")
TOKEN_FILE = os.path.join(TOKEN_DIR, "token")


def load_or_create_token() -> str:
    env_tok = os.environ.get("BRIDGE_TOKEN", "").strip()
    if env_tok:
        return env_tok
    os.makedirs(TOKEN_DIR, exist_ok=True)
    if os.path.isfile(TOKEN_FILE):
        with open(TOKEN_FILE, "r", encoding="utf-8") as f:
            tok = f.read().strip()
            if tok:
                return tok
    tok = secrets.token_hex(24)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(tok + "\n")
    return tok


BRIDGE_TOKEN = load_or_create_token()

STATE_LOCK = threading.Lock()
STATE = {
    "ws": None,
    "loop": None,
    "pending": {},
    "connected_at": 0.0,
}


def check_auth(headers, query_token: str = "") -> bool:
    auth_header = headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        token = auth_header[7:].strip()
        if secrets.compare_digest(token, BRIDGE_TOKEN):
            return True
    x_tok = headers.get("X-Bridge-Token", "").strip()
    if x_tok and secrets.compare_digest(x_tok, BRIDGE_TOKEN):
        return True
    if query_token and secrets.compare_digest(query_token, BRIDGE_TOKEN):
        return True
    return False


def send_command(action: str, params: dict, timeout: float = 30.0) -> dict:
    with STATE_LOCK:
        ws = STATE["ws"]
        loop = STATE["loop"]
        if ws is None or loop is None:
            raise RuntimeError("Chrome extension is not connected")
        req_id = uuid.uuid4().hex
        fut = concurrent.futures.Future()
        STATE["pending"][req_id] = fut

    payload = json.dumps({"id": req_id, "action": action, "params": params})

    async def _send():
        await ws.send(payload)

    try:
        send_fut = asyncio.run_coroutine_threadsafe(_send(), loop)
        send_fut.result(timeout=5.0)
        return fut.result(timeout=timeout)
    except Exception as e:
        with STATE_LOCK:
            STATE["pending"].pop(req_id, None)
        raise RuntimeError(f"Bridge command '{action}' failed: {e}") from e


async def ws_handler(websocket):
    req_path = websocket.request.path if hasattr(websocket, "request") else getattr(websocket, "path", "")
    parsed = urlparse(req_path)
    query_token = parse_qs(parsed.query).get("token", [""])[0]

    authed = bool(query_token and secrets.compare_digest(query_token, BRIDGE_TOKEN))
    if not authed:
        try:
            first_raw = await asyncio.wait_for(websocket.recv(), timeout=5.0)
            first_msg = json.loads(first_raw)
            tok = str(first_msg.get("token", ""))
            if first_msg.get("type") == "auth" and secrets.compare_digest(tok, BRIDGE_TOKEN):
                authed = True
                await websocket.send(json.dumps({"type": "auth_ok"}))
        except Exception:
            pass

    if not authed:
        await websocket.close(code=4001, reason="Unauthorized")
        return

    with STATE_LOCK:
        old_ws = STATE["ws"]
        STATE["ws"] = websocket
        STATE["connected_at"] = time.time()

    if old_ws is not None and old_ws is not websocket:
        try:
            await old_ws.close(code=4000, reason="Replaced by new connection")
        except Exception:
            pass

    print(f"[dsh-agent-bridge] Chrome extension connected ({websocket.remote_address})", flush=True)
    try:
        async for raw in websocket:
            try:
                msg = json.loads(raw)
            except Exception:
                continue

            if msg.get("type") == "ping":
                await websocket.send(json.dumps({"type": "pong", "ts": time.time()}))
                continue

            req_id = msg.get("id")
            if req_id:
                with STATE_LOCK:
                    fut = STATE["pending"].pop(req_id, None)
                if fut and not fut.done():
                    fut.set_result(msg)
    except websockets.exceptions.ConnectionClosed:
        pass
    finally:
        stale_futures = []
        with STATE_LOCK:
            if STATE["ws"] is websocket:
                STATE["ws"] = None
                stale_futures = list(STATE["pending"].values())
                STATE["pending"].clear()
        for fut in stale_futures:
            if not fut.done():
                fut.set_exception(ConnectionError("Extension WebSocket disconnected"))
        print("[dsh-agent-bridge] Chrome extension disconnected", flush=True)


class BridgeHTTPHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code: int, obj: dict):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urlparse(self.path)
        query_token = parse_qs(parsed.query).get("token", [""])[0]
        if parsed.path == "/health":
            with STATE_LOCK:
                connected = STATE["ws"] is not None
                connected_at = STATE["connected_at"]
            self._send_json(
                200,
                {
                    "ok": True,
                    "connected": connected,
                    "connectedAt": connected_at,
                    "wsPort": WS_PORT,
                },
            )
            return

        if not check_auth(self.headers, query_token):
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return

        if parsed.path == "/status":
            with STATE_LOCK:
                connected = STATE["ws"] is not None
                pending_count = len(STATE["pending"])
            self._send_json(200, {"ok": True, "connected": connected, "pending": pending_count})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        query_token = parse_qs(parsed.query).get("token", [""])[0]
        if not check_auth(self.headers, query_token):
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return

        content_len = int(self.headers.get("Content-Length", "0"))
        raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except Exception as e:
            self._send_json(400, {"ok": False, "error": f"Invalid JSON: {e}"})
            return

        if parsed.path == "/upload":
            file_path = body.get("filePath", "")
            if not file_path or not isinstance(file_path, str):
                self._send_json(400, {"ok": False, "error": "Missing filePath"})
                return
            abs_path = os.path.abspath(os.path.expanduser(file_path))
            if not os.path.isfile(abs_path):
                self._send_json(404, {"ok": False, "error": f"File not found: {abs_path}"})
                return
            file_size = os.path.getsize(abs_path)
            if file_size > MAX_UPLOAD_FILE_BYTES:
                self._send_json(
                    413,
                    {
                        "ok": False,
                        "error": f"File too large ({file_size} bytes > {MAX_UPLOAD_FILE_BYTES} bytes limit)",
                    },
                )
                return
            try:
                with open(abs_path, "rb") as f:
                    b64 = base64.b64encode(f.read()).decode("ascii")
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "fileName": os.path.basename(abs_path),
                        "size": file_size,
                        "base64": b64,
                    },
                )
            except Exception as e:
                self._send_json(500, {"ok": False, "error": str(e)})
            return

        if parsed.path == "/command":
            action = body.get("action")
            params = body.get("params") or {}
            timeout = float(body.get("timeout", 30.0))
            if not action:
                self._send_json(400, {"ok": False, "error": "Missing action"})
                return
            try:
                res = send_command(action, params, timeout=timeout)
                self._send_json(200, res)
            except Exception as e:
                self._send_json(502, {"ok": False, "error": str(e)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


async def run_ws_server():
    with STATE_LOCK:
        STATE["loop"] = asyncio.get_running_loop()
    async with websockets.serve(
        ws_handler,
        HOST,
        WS_PORT,
        max_size=MAX_WS_MESSAGE_SIZE,
        ping_interval=20,
        ping_timeout=20,
    ):
        print(f"[dsh-agent-bridge] WebSocket server listening on ws://{HOST}:{WS_PORT}", flush=True)
        await asyncio.Future()


def start_ws_thread():
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    loop.run_until_complete(run_ws_server())


def main():
    ws_thread = threading.Thread(target=start_ws_thread, daemon=True)
    ws_thread.start()

    httpd = ThreadingHTTPServer((HOST, HTTP_PORT), BridgeHTTPHandler)
    print(f"[dsh-agent-bridge] HTTP bridge listening on http://{HOST}:{HTTP_PORT}", flush=True)
    print(f"[dsh-agent-bridge] Token file: {TOKEN_FILE}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[dsh-agent-bridge] Shutting down...", flush=True)
        httpd.shutdown()


if __name__ == "__main__":
    main()
