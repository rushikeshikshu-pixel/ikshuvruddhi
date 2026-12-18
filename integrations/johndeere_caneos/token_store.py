# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/token_store.py
============================================
Windows DPAPI-encrypted persistence for Deere OAuth tokens. ChidFlow's CredentialVault is
memory-only, so tokens are kept on disk encrypted (current-user DPAPI + app entropy) and are
registered straight into the ChidFlow CredentialVault on load. Never prints tokens.
"""
from __future__ import annotations

import ctypes
import json
import os
import time
from ctypes import wintypes
from pathlib import Path
from typing import Any, Dict, Optional

from integrations.johndeere_caneos.config import resolve_environment, store_org_tokens

TOKEN_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "caneos_deere"
TOKEN_FILE = TOKEN_DIR / "tokens.dpapi"  # sandbox (unchanged historical path)
LEGACY_PLAINTEXT_FILE = TOKEN_DIR / "tokens.json"
# Production tokens live in their own file so sandbox and production tokens can never be mixed.
PRODUCTION_TOKEN_FILE = TOKEN_DIR / "tokens.production.dpapi"


def token_file(environment: str = "") -> Path:
    env = environment or resolve_environment()
    return PRODUCTION_TOKEN_FILE if env == "production" else TOKEN_FILE
_ENTROPY = b"caneos-deere-sandbox-v1"


class _BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _blob(data: bytes) -> tuple:
    buf = ctypes.create_string_buffer(data, len(data))
    return _BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf


def _crypt(data: bytes, protect: bool) -> bytes:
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


def save_tokens(org_key: str, access_token: str, refresh_token: str = "", expires_in: Optional[float] = None) -> None:
    TOKEN_DIR.mkdir(parents=True, exist_ok=True)
    env = resolve_environment()
    payload = json.dumps(
        {"org_key": org_key, "access_token": access_token, "refresh_token": refresh_token,
         "saved_at": time.time(), "environment": env,
         **({"expires_at": time.time() + float(expires_in)} if expires_in else {})}
    ).encode("utf-8")
    token_file(env).write_bytes(_crypt(payload, True))


def _read(environment: str = "") -> Optional[Dict[str, Any]]:
    path = token_file(environment)
    if not path.exists():
        return None
    return json.loads(_crypt(path.read_bytes(), False).decode("utf-8"))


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
    LEGACY_PLAINTEXT_FILE.write_bytes(b"\x00" * size)  # best-effort overwrite before delete
    LEGACY_PLAINTEXT_FILE.unlink()
    return True


def _expires_at(tok: Dict[str, Any]) -> Optional[float]:
    """Known expiry, else a conservative estimate (Deere access tokens live 12h; assume 11h from save)."""
    if tok.get("expires_at"):
        return float(tok["expires_at"])
    if tok.get("saved_at"):
        return float(tok["saved_at"]) + 11 * 3600
    return None


def load_tokens_into_vault() -> Dict[str, Any]:
    """Decrypt tokens and register them in the ChidFlow CredentialVault. Returns non-secret metadata only."""
    env = resolve_environment()
    migrated = migrate_plaintext() if env == "sandbox" else False
    tok = _read(env)
    if not tok:
        raise RuntimeError(f"No encrypted Deere {env} token file found; run the OAuth sign-in for {env} first.")
    stored_env = tok.get("environment") or "sandbox"
    if stored_env != env:
        raise RuntimeError(f"Deere token file is for {stored_env!r} but the selected environment is {env!r}; refusing.")
    store_org_tokens(tok["org_key"], tok["access_token"], tok.get("refresh_token", ""), environment=env)
    return {
        "org_key": tok["org_key"],
        "has_refresh_token": bool(tok.get("refresh_token")),
        "saved_at_epoch": tok.get("saved_at"),
        "expires_at": _expires_at(tok),
        "environment": tok.get("environment"),
        "migrated_plaintext": migrated,
    }
