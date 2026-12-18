# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/token_store.py
============================================
Encrypted persistence for Deere OAuth tokens. ChidFlow's CredentialVault is memory-only, so tokens are kept
encrypted at rest and registered straight into the ChidFlow CredentialVault on load. Never prints tokens.

Backends (selected from the environment, see ``backend()``):
- ``dpapi``    Windows DPAPI (current user), used on Windows when DEERE_TOKEN_ENC_KEY is not set (unchanged).
- ``file``     Fernet (AES-128-CBC + HMAC-SHA256) encrypted files keyed by (environment, org_key) under
               DEERE_TOKEN_STORE_DIR (default /tmp/caneos_deere) when DEERE_TOKEN_ENC_KEY is set.
- ``supabase`` Fernet-encrypted rows in the Supabase table ``deere_tokens`` (see sql/deere_tokens.sql) when
               DEERE_TOKEN_ENC_KEY, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are all set.

Sandbox and production tokens are always stored separately and a token saved for one environment is never
loaded for the other.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, Optional

from integrations.johndeere_caneos.config import resolve_environment, store_org_tokens

TOKEN_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "caneos_deere"
TOKEN_FILE = TOKEN_DIR / "tokens.dpapi"  # sandbox (unchanged historical path)
LEGACY_PLAINTEXT_FILE = TOKEN_DIR / "tokens.json"
# Production tokens live in their own file so sandbox and production tokens can never be mixed.
PRODUCTION_TOKEN_FILE = TOKEN_DIR / "tokens.production.dpapi"

DEFAULT_CLOUD_DIR = "/tmp/caneos_deere"
DEFAULT_ORG_KEY = "default"
SUPABASE_TABLE = "deere_tokens"
_ENTROPY = b"caneos-deere-sandbox-v1"


def token_file(environment: str = "") -> Path:
    env = environment or resolve_environment()
    return PRODUCTION_TOKEN_FILE if env == "production" else TOKEN_FILE


def _is_windows() -> bool:
    return os.name == "nt"


# --- backend selection -------------------------------------------------------------------------------------
def _enc_key() -> str:
    return (os.getenv("DEERE_TOKEN_ENC_KEY") or "").strip()


def _supabase_configured() -> bool:
    return bool((os.getenv("SUPABASE_URL") or "").strip() and (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip())


def backend() -> str:
    """'supabase' | 'file' | 'dpapi' | 'none'."""
    if _enc_key():
        return "supabase" if _supabase_configured() else "file"
    return "dpapi" if _is_windows() else "none"


def _fernet():
    from cryptography.fernet import Fernet

    # Accept any passphrase: derive a 32-byte Fernet key from DEERE_TOKEN_ENC_KEY.
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(_enc_key().encode("utf-8")).digest()))


def _encrypt(payload: bytes) -> bytes:
    return _fernet().encrypt(payload)


def _decrypt(blob: bytes) -> bytes:
    from cryptography.fernet import InvalidToken

    try:
        return _fernet().decrypt(blob)
    except InvalidToken as exc:
        raise RuntimeError("Deere token decryption failed (wrong DEERE_TOKEN_ENC_KEY or tampered data).") from exc


def _safe_name(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", value) or DEFAULT_ORG_KEY


def cloud_dir() -> Path:
    return Path((os.getenv("DEERE_TOKEN_STORE_DIR") or "").strip() or DEFAULT_CLOUD_DIR)


def cloud_token_file(environment: str, org_key: str = DEFAULT_ORG_KEY) -> Path:
    return cloud_dir() / f"tokens.{_safe_name(environment)}.{_safe_name(org_key)}.enc"


def _supabase_request(method: str, *, params: Optional[Dict[str, str]] = None, body: Any = None,
                      prefer: str = "") -> Any:
    import requests

    url = os.environ["SUPABASE_URL"].strip().rstrip("/") + f"/rest/v1/{SUPABASE_TABLE}"
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip()
    headers = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    if prefer:
        headers["Prefer"] = prefer
    resp = requests.request(method, url, headers=headers, params=params, json=body, timeout=15)
    if resp.status_code >= 400:
        raise RuntimeError(f"Supabase {SUPABASE_TABLE} {method} failed with HTTP {resp.status_code}.")
    return resp.json() if resp.content else None


# --- Windows DPAPI -----------------------------------------------------------------------------------------
def _crypt(data: bytes, protect: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class _BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    def _blob(d: bytes):
        buf = ctypes.create_string_buffer(d, len(d))
        return _BLOB(len(d), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf

    crypt32, kernel32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    fn.restype = wintypes.BOOL
    din, _k1 = _blob(data)
    dent, _k2 = _blob(_ENTROPY)
    dout = _BLOB()
    ok = fn(ctypes.byref(din), None, ctypes.byref(dent), None, None, 0, ctypes.byref(dout))
    if not ok:
        raise OSError(f"DPAPI {'protect' if protect else 'unprotect'} failed (winerror={ctypes.GetLastError()})")
    try:
        return ctypes.string_at(dout.pbData, dout.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(dout.pbData, ctypes.c_void_p))


# --- public API --------------------------------------------------------------------------------------------
def _payload(org_key: str, access_token: str, refresh_token: str, expires_in: Optional[float], env: str) -> bytes:
    return json.dumps(
        {"org_key": org_key, "access_token": access_token, "refresh_token": refresh_token,
         "saved_at": time.time(), "environment": env,
         **({"expires_at": time.time() + float(expires_in)} if expires_in else {})}
    ).encode("utf-8")


def save_tokens(org_key: str, access_token: str, refresh_token: str = "", expires_in: Optional[float] = None) -> None:
    env = resolve_environment()
    payload = _payload(org_key, access_token, refresh_token, expires_in, env)
    be = backend()
    if be == "dpapi":
        TOKEN_DIR.mkdir(parents=True, exist_ok=True)
        token_file(env).write_bytes(_crypt(payload, True))
    elif be == "file":
        path = cloud_token_file(env, org_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(_encrypt(payload))
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    elif be == "supabase":
        _supabase_request(
            "POST",
            body={"environment": env, "org_key": org_key, "ciphertext": _encrypt(payload).decode("ascii"),
                  "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
            prefer="resolution=merge-duplicates,return=minimal",
        )
    else:
        raise RuntimeError("No Deere token store available: set DEERE_TOKEN_ENC_KEY (non-Windows hosts).")


def _read(environment: str = "", org_key: str = DEFAULT_ORG_KEY) -> Optional[Dict[str, Any]]:
    env = environment or resolve_environment()
    be = backend()
    if be == "dpapi":
        path = token_file(env)
        if not path.exists():
            return None
        return json.loads(_crypt(path.read_bytes(), False).decode("utf-8"))
    if be == "file":
        path = cloud_token_file(env, org_key)
        if not path.exists():
            return None
        return json.loads(_decrypt(path.read_bytes()).decode("utf-8"))
    if be == "supabase":
        rows = _supabase_request(
            "GET", params={"environment": f"eq.{env}", "org_key": f"eq.{org_key}", "select": "ciphertext", "limit": "1"}
        ) or []
        if not rows:
            return None
        return json.loads(_decrypt(rows[0]["ciphertext"].encode("ascii")).decode("utf-8"))
    return None


def migrate_plaintext() -> bool:
    """Encrypt legacy plaintext tokens.json, verify the round trip, then delete the plaintext."""
    if not LEGACY_PLAINTEXT_FILE.exists():
        return False
    tok = json.loads(LEGACY_PLAINTEXT_FILE.read_text(encoding="utf-8"))
    save_tokens(tok["org_key"], tok["access_token"], tok.get("refresh_token", ""))
    back = _read()
    if not back or back["access_token"] != tok["access_token"] or back.get("refresh_token", "") != tok.get("refresh_token", ""):
        raise RuntimeError("DPAPI round-trip verification failed; plaintext file kept.")
    size = LEGACY_PLAINTEXT_FILE.stat().st_size
    LEGACY_PLAINTEXT_FILE.write_bytes(b"\\x00" * size)  # best-effort overwrite before delete
    LEGACY_PLAINTEXT_FILE.unlink()
    return True


def _expires_at(tok: Dict[str, Any]) -> Optional[float]:
    """Known expiry, else a conservative estimate (Deere access tokens live 12h; assume 11h from save)."""
    if tok.get("expires_at"):
        return float(tok["expires_at"])
    if tok.get("saved_at"):
        return float(tok["saved_at"]) + 11 * 3600
    return None


def load_tokens_into_vault(org_key: str = DEFAULT_ORG_KEY) -> Dict[str, Any]:
    """Decrypt tokens and register them in the ChidFlow CredentialVault. Returns non-secret metadata only."""
    env = resolve_environment()
    be = backend()
    migrated = migrate_plaintext() if (env == "sandbox" and be == "dpapi") else False
    tok = _read(env, org_key)
    if not tok:
        raise RuntimeError(f"No encrypted Deere {env} token file found; run the OAuth sign-in for {env} first.")
    stored_env = tok.get("environment") or "sandbox"
    if stored_env != env:
        raise RuntimeError(f"Deere token file is for {stored_env!r} but the selected environment is {env!r}; refusing.")
    if be != "dpapi" and (tok.get("org_key") or DEFAULT_ORG_KEY) != org_key:
        raise RuntimeError("Deere token record belongs to a different org_key; refusing.")
    store_org_tokens(tok["org_key"], tok["access_token"], tok.get("refresh_token", ""), environment=env)
    return {
        "org_key": tok["org_key"],
        "has_refresh_token": bool(tok.get("refresh_token")),
        "saved_at_epoch": tok.get("saved_at"),
        "expires_at": _expires_at(tok),
        "environment": tok.get("environment"),
        "migrated_plaintext": migrated,
        "backend": be,
    }
