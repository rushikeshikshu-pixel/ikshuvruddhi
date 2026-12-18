# -*- coding: utf-8 -*-
"""
One-shot John Deere OAuth callback listener (SANDBOX sign-in helper).

Run:  python -m integrations.johndeere_caneos.oauth_callback_server
- builds the authorize URL via DeereOperationsClient.create_authorization_request
- listens on localhost:9090/callback (127.0.0.1 and ::1), validates `state`
- exchanges the code via client.exchange_code_for_tokens (tokens -> ChidFlow CredentialVault)
- ALSO persists tokens to %LOCALAPPDATA%/caneos_deere/tokens.json (user-only ACL, outside the repo)
  because the in-memory CredentialVault dies with this process and exporter.py runs separately.
- shows "Signed in, you can close this tab", then exits. Times out after 30 minutes.
Never prints/logs codes, secrets or tokens.
"""
from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from integrations.johndeere_caneos import client as client_mod, token_store  # noqa: E402
from integrations.johndeere_caneos.client import DeereOperationsClient  # noqa: E402
from integrations.johndeere_caneos.config import get_deere_config, store_org_tokens  # noqa: E402

PORT = 9090
TOKEN_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "caneos_deere"
TOKEN_FILE = TOKEN_DIR / "tokens.json"
URL_FILE = TOKEN_DIR / "authorize_url.txt"
TIMEOUT_S = 30 * 60

DONE = threading.Event()
RESULT = {"ok": False}


def log(msg: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def _persist(org_key: str, access_token: str, refresh_token: str = "") -> None:
    store_org_tokens(org_key, access_token, refresh_token)  # ChidFlow CredentialVault (in-memory)
    token_store.save_tokens(org_key, access_token, refresh_token)  # DPAPI-encrypted copy for the next process


client_mod.store_org_tokens = _persist  # client.exchange_code_for_tokens calls this by module-global name

CFG = get_deere_config()
from integrations.johndeere_caneos.config import expected_api_host  # noqa: E402

if expected_api_host(CFG.environment) not in CFG.api_base_url:
    sys.exit(f"Refusing to run: API base URL does not match the Deere {CFG.environment} environment.")
# Tokens are saved by token_store into the file for CFG.environment (sandbox: tokens.dpapi, production:
# tokens.production.dpapi). Production sign-in only happens when DEERE_ENVIRONMENT=production is set explicitly.
CLIENT = DeereOperationsClient(config=CFG)
AUTH = CLIENT.create_authorization_request(state=f"caneos_{secrets.token_urlsafe(16)}")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # request lines contain the auth code; never log them
        pass

    def _send(self, code: int, text: str) -> None:
        body = f"<html><body style='font-family:sans-serif'><h3>{text}</h3></body></html>".encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path != "/callback":
            return self._send(404, "Not found")
        q = parse_qs(u.query)
        if q.get("error"):
            log(f"authorization error from Deere: {q['error'][0][:60]}")
            self._send(400, "Sign-in was denied or failed. You can close this tab.")
            RESULT["error"] = "denied"
            return DONE.set()
        code, state = (q.get("code") or [""])[0], (q.get("state") or [""])[0]
        if not code or not secrets.compare_digest(state, AUTH["state"]):
            log("callback rejected: missing code or state mismatch")
            return self._send(400, "Invalid state. Ignored.")
        try:
            res = CLIENT.exchange_code_for_tokens(code, state=state, org_key="default")
            log(f"token exchange OK status={res.get('status')} expires_in={res.get('expires_in')} scope={res.get('scope')}")
            RESULT["ok"] = True
            self._send(200, "Signed in, you can close this tab.")
        except Exception as exc:  # message only, no payloads
            log(f"token exchange FAILED: {type(exc).__name__}: {str(exc)[:150]}")
            self._send(500, "Token exchange failed. See log. You can close this tab.")
            RESULT["error"] = "exchange_failed"
        DONE.set()


def main() -> None:
    TOKEN_DIR.mkdir(parents=True, exist_ok=True)
    URL_FILE.write_text(AUTH["authorize_url"], encoding="utf-8")
    servers = []
    for addr, cls in (("127.0.0.1", HTTPServer),):
        servers.append(cls((addr, PORT), Handler))
    try:
        import socket
        class V6(HTTPServer):
            address_family = socket.AF_INET6
        servers.append(V6(("::1", PORT), Handler))
    except Exception as exc:
        log(f"no IPv6 loopback listener: {exc}")
    for s in servers:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    log(f"listening on localhost:{PORT}/callback env={CFG.environment} redirect={CFG.redirect_uri}")
    log(f"authorize URL saved to {URL_FILE}")
    DONE.wait(TIMEOUT_S)
    time.sleep(1)
    for s in servers:
        s.shutdown()
    log("done: " + ("tokens stored" if RESULT["ok"] else f"no tokens ({RESULT.get('error', 'timeout')})"))


if __name__ == "__main__":
    main()

