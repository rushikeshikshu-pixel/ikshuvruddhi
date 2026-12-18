# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/token_store.py
======================================
Encrypted persistence for CNH FieldOps OAuth tokens, mirroring johndeere_caneos/token_store.py.
Windows: current-user DPAPI with app entropy. Other OS (tests only): Fernet with a local key file (0600).
Staging tokens stay in the existing file (tokens.enc); production tokens live in a separate
tokens.production.dpapi file, and a file recorded for another environment is never loaded.
Never prints tokens.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, Optional

from integrations.cnh_caneos.config import DEFAULT_ENVIRONMENT, normalize_environment, resolve_environment, store_tokens

TOKEN_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "caneos_cnh"
TOKEN_FILE = TOKEN_DIR / "tokens.enc"  # staging (unchanged historical path)
# Production tokens live in their own file so staging and production tokens can never be mixed.
PRODUCTION_TOKEN_FILE = TOKEN_DIR / "tokens.production.dpapi"
_ENTROPY = b"caneos-cnh-staging-v1"


def _env(environment: str = "") -> str:
    # No explicit environment: follow CNH_ENVIRONMENT / CNH_ENV (staging when unset).
    return normalize_environment(environment) if environment else resolve_environment()


def token_file(environment: str = "") -> Path:
    env = _env(environment)
    if env == "production":
        return TOKEN_FILE.parent / PRODUCTION_TOKEN_FILE.name
    return TOKEN_FILE


def _dpapi(data: bytes, protect: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    def blob(b: bytes):
        buf = ctypes.create_string_buffer(b, len(b))
        return BLOB(len(b), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf

    crypt32, kernel32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    fn.restype = wintypes.BOOL
    din, _a = blob(data)
    dent, _b = blob(_ENTROPY)
    dout = BLOB()
    if not fn(ctypes.byref(din), None, ctypes.byref(dent), None, None, 0, ctypes.byref(dout)):
        raise OSError(f"DPAPI {'protect' if protect else 'unprotect'} failed (winerror={ctypes.GetLastError()})")
    try:
        return ctypes.string_at(dout.pbData, dout.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(dout.pbData, ctypes.c_void_p))


def _fernet():
    from cryptography.fernet import Fernet

    TOKEN_DIR.mkdir(parents=True, exist_ok=True)
    key_file = TOKEN_DIR / "key.bin"
    if not key_file.exists():
        key_file.write_bytes(Fernet.generate_key())
        try:
            os.chmod(key_file, 0o600)
        except OSError:
            pass
    return Fernet(key_file.read_bytes())


def _crypt(data: bytes, protect: bool) -> bytes:
    if sys.platform == "win32":
        return _dpapi(data, protect)
    f = _fernet()
    return f.encrypt(data) if protect else f.decrypt(data)


def save_tokens(org_key: str, access_token: str, refresh_token: str = "", expires_at: Optional[float] = None,
                environment: str = "") -> None:
    env = _env(environment)
    path = token_file(env)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({
        "org_key": org_key, "access_token": access_token, "refresh_token": refresh_token,
        "expires_at": expires_at, "saved_at": time.time(), "environment": env,
    }).encode("utf-8")
    path.write_bytes(_crypt(payload, True))


def read_tokens(environment: str = "") -> Optional[Dict[str, Any]]:
    """Decrypts the token file for the environment. Returns None if missing or recorded for another environment."""
    env = _env(environment)
    path = token_file(env)
    if not path.exists():
        return None
    tok = json.loads(_crypt(path.read_bytes(), False).decode("utf-8"))
    if (tok.get("environment") or "staging") != env:
        return None
    return tok


def load_tokens_into_memory(environment: str = "") -> Dict[str, Any]:
    """Decrypt tokens for the environment and register them. Returns non-secret metadata only."""
    env = _env(environment)
    path = token_file(env)
    if not path.exists():
        raise RuntimeError(f"No encrypted CNH {env} token file found; complete the OAuth consent first.")
    tok = json.loads(_crypt(path.read_bytes(), False).decode("utf-8"))
    stored_env = tok.get("environment") or "staging"
    if stored_env != env:
        raise RuntimeError(f"Stored CNH tokens are for {stored_env!r} but the selected environment is {env!r}; refusing.")
    store_tokens(tok["org_key"], tok["access_token"], tok.get("refresh_token", ""), environment=env)
    return {
        "org_key": tok["org_key"],
        "has_refresh_token": bool(tok.get("refresh_token")),
        "expires_at": tok.get("expires_at"),
        "saved_at_epoch": tok.get("saved_at"),
        "environment": stored_env,
    }
