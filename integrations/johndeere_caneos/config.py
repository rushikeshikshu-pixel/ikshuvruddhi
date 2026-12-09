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
    env_mode = (os.getenv("DEERE_ENVIRONMENT") or "sandbox").strip().lower()
    api_base = (
        os.getenv("DEERE_API_BASE_URL")
        or (DEERE_PROD_API_BASE if env_mode == "production" else DEERE_SANDBOX_API_BASE)
    ).rstrip("/")
    redirect_uri = (
        os.getenv("DEERE_REDIRECT_URI") or "http://localhost:8000/api/deere/callback"
    ).strip()
    scopes = (os.getenv("DEERE_SCOPES") or DEERE_DEFAULT_SCOPES).strip()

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
    )


def generate_pkce_pair() -> Tuple[str, str]:
    """Generates RFC 7636 PKCE (code_verifier, code_challenge_S256)."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def store_org_tokens(org_key: str, access_token: str, refresh_token: str = "") -> None:
    """Stores per-organization Deere OAuth tokens inside ChidFlow CredentialVault."""
    if access_token:
        CREDENTIAL_VAULT.register_secret(
            f"DEERE_ACCESS_TOKEN_{org_key}",
            access_token,
            allowed_tools=["deere_api_sync"],
            allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
        )
    if refresh_token:
        CREDENTIAL_VAULT.register_secret(
            f"DEERE_REFRESH_TOKEN_{org_key}",
            refresh_token,
            allowed_tools=["deere_oauth_exchange", "deere_api_sync"],
            allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
        )
