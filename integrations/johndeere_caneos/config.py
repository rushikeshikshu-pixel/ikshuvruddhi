# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/config.py
=======================================
Environment-driven John Deere Developer Sandbox / Production configuration
with ChidFlow CredentialVault secret isolation.
"""

from __future__ import annotations

import base64
import hashlib
import os
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Tuple

from ml.chidflow_bridge import CREDENTIAL_VAULT

ROOT_DIR = Path(__file__).resolve().parents[2]
TICKET_4703312_DIR = ROOT_DIR / "outputs" / "deere_sandbox_ticket_4703312"

DEERE_AUTHORIZE_URL = "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/authorize"
DEERE_TOKEN_URL = "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/token"
DEERE_SANDBOX_API_BASE = "https://sandboxapi.deere.com/platform"
DEERE_PROD_API_BASE = "https://partnerapi.deere.com/platform"
DEERE_DEFAULT_SCOPES = "ag1 ag2 ag3 org1 org2 offline_access"
DEERE_READONLY_SCOPES = "ag1 org1 offline_access"
DEERE_ENVIRONMENTS = ("sandbox", "production")
_API_HOSTS = {"sandbox": "sandboxapi.deere.com", "production": "partnerapi.deere.com"}
_TRUE = ("1", "true", "yes")


CLOUD_FALLBACK_DIR = Path("/tmp/caneos_deere")


def _dir_writable(path: Path) -> bool:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".caneos_write_probe"
        probe.write_bytes(b"")
        probe.unlink()
        return True
    except OSError:
        return False


def resolve_audit_log_dir() -> Path:
    """Audit log directory: DEERE_AUDIT_LOG_DIR if set and writable, else outputs/deere_sandbox_ticket_4703312,
    else /tmp/caneos_deere (read-only or missing app dirs on cloud hosts such as Render)."""
    override = (os.getenv("DEERE_AUDIT_LOG_DIR") or "").strip()
    candidates = ([Path(override)] if override else []) + [TICKET_4703312_DIR, CLOUD_FALLBACK_DIR]
    for cand in candidates:
        if _dir_writable(cand):
            return cand
    return CLOUD_FALLBACK_DIR


def resolve_environment() -> str:
    """sandbox (default) unless DEERE_ENVIRONMENT (or alias DEERE_ENV) explicitly selects production."""
    raw = (os.getenv("DEERE_ENVIRONMENT") or os.getenv("DEERE_ENV") or "sandbox").strip().lower() or "sandbox"
    if raw not in DEERE_ENVIRONMENTS:
        raise ValueError(f"Unknown Deere environment {raw!r}; use 'sandbox' or 'production'.")
    return raw


def expected_api_host(environment: str) -> str:
    return _API_HOSTS[environment]


def production_writes_allowed() -> bool:
    """Production writes need an explicit opt-in (DEERE_ALLOW_PRODUCTION_WRITES=1 or --allow-production-writes)."""
    return (os.getenv("DEERE_ALLOW_PRODUCTION_WRITES") or "").strip().lower() in _TRUE


def vault_token_key(kind: str, org_key: str, environment: str) -> str:
    """ChidFlow CredentialVault key. Sandbox keeps the historical names; production gets its own namespace."""
    prefix = "" if environment == "sandbox" else f"{environment.upper()}_"
    return f"DEERE_{prefix}{kind}_TOKEN_{org_key}"


@dataclass(frozen=True)
class DeereConfig:
    """Resolved John Deere Operations Center API configuration."""

    client_id: str
    environment: str
    api_base_url: str
    authorize_url: str
    token_url: str
    redirect_uri: str
    scopes: str
    ticket_id: str = "4703312"
    read_only: bool = False

    @property
    def configured(self) -> bool:
        secret = resolve_vault_secret("DEERE_CLIENT_SECRET", tool_name="deere_oauth_exchange") or os.getenv(
            "DEERE_CLIENT_SECRET", ""
        )
        return bool(self.client_id.strip() and str(secret).strip())


def resolve_vault_secret(
    key: str,
    *,
    tool_name: str = "deere_api_sync",
    caller_node: str = "authenticated_mill_operator",
) -> str:
    """Resolves a scoped credential from ChidFlow CredentialVault without leaking it to logs."""
    placeholder = f"$CREDENTIAL{{{key}}}"
    resolved = CREDENTIAL_VAULT.inject_credentials(
        placeholder,
        tool_name=tool_name,
        caller_node=caller_node,
    )
    if not isinstance(resolved, str) or resolved == placeholder:
        return ""
    return resolved


def get_deere_config() -> DeereConfig:
    """Loads Deere Sandbox/Prod settings from env and registers secret in ChidFlow CredentialVault."""
    client_id = (os.getenv("DEERE_CLIENT_ID") or "").strip()
    client_secret = (os.getenv("DEERE_CLIENT_SECRET") or "").strip()
    env_mode = resolve_environment()
    api_base = (
        os.getenv("DEERE_API_BASE_URL")
        or (DEERE_PROD_API_BASE if env_mode == "production" else DEERE_SANDBOX_API_BASE)
    ).rstrip("/")
    from urllib.parse import urlparse

    host = (urlparse(api_base).hostname or "").lower()
    if host != _API_HOSTS[env_mode]:
        raise ValueError(
            f"DEERE_API_BASE_URL host {host!r} does not match Deere environment {env_mode!r} "
            f"(expected {_API_HOSTS[env_mode]})."
        )
    redirect_uri = (
        os.getenv("DEERE_REDIRECT_URI") or "http://localhost:8000/api/deere/callback"
    ).strip()
    read_only = (os.getenv("DEERE_READ_ONLY") or "").strip().lower() in ("1", "true", "yes")
    default_scopes = DEERE_READONLY_SCOPES if read_only else DEERE_DEFAULT_SCOPES
    scopes = (os.getenv("DEERE_SCOPES") or default_scopes).strip()

    if client_secret:
        CREDENTIAL_VAULT.register_secret(
            "DEERE_CLIENT_SECRET",
            client_secret,
            allowed_tools=["deere_oauth_exchange", "deere_api_sync"],
            allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
        )

    return DeereConfig(
        client_id=client_id,
        environment=env_mode,
        api_base_url=api_base,
        authorize_url=os.getenv("DEERE_AUTHORIZE_URL", DEERE_AUTHORIZE_URL).strip(),
        token_url=os.getenv("DEERE_TOKEN_URL", DEERE_TOKEN_URL).strip(),
        redirect_uri=redirect_uri,
        scopes=scopes,
        read_only=read_only,
    )


def generate_pkce_pair() -> Tuple[str, str]:
    """Generates RFC 7636 PKCE (code_verifier, code_challenge_S256)."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def store_org_tokens(org_key: str, access_token: str, refresh_token: str = "", environment: str = "") -> None:
    """Stores per-organization Deere OAuth tokens inside ChidFlow CredentialVault (separate keys per environment)."""
    env = environment or resolve_environment()
    if access_token:
        CREDENTIAL_VAULT.register_secret(
            vault_token_key("ACCESS", org_key, env),
            access_token,
            allowed_tools=["deere_api_sync"],
            allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
        )
    if refresh_token:
        CREDENTIAL_VAULT.register_secret(
            vault_token_key("REFRESH", org_key, env),
            refresh_token,
            allowed_tools=["deere_oauth_exchange", "deere_api_sync"],
            allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
        )
