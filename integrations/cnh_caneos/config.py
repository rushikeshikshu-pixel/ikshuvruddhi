# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/config.py
=================================
Staging-only configuration for the CNH FieldOps API (CaneOS, App ID 4935).

Sources (public CNH developer docs):
  https://develop.cnh.com/api-guides/fieldops-api/environment-variable
  https://develop.cnh.com/openapi/fieldops-swagger-v1.0.0.yaml

Secrets are read from environment variables (Windows User scope is loaded first by
integrations.windows_user_env when available) and are never printed or logged.
"""
from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional
from urllib.parse import urlparse

STAGING_API_BASE = "https://stg.api-data.cnh.com/v1"
STAGING_IDENTITY_BASE = "https://stg.identity.cnhind.com"
STAGING_AUTHORIZE_URL = STAGING_IDENTITY_BASE + "/authorize"
STAGING_TOKEN_URL = STAGING_IDENTITY_BASE + "/oauth/token"
STAGING_REVOKE_URL = STAGING_IDENTITY_BASE + "/oauth/revoke"
STAGING_AUDIENCE = "https://sandbox.api-data.cnh.com/"
DEFAULT_SCOPE = "offline_access"
CONNECTIONS = {"AG": "STG-ADFS-CONN", "CE": "CNHI-OPENID-CON"}

# Env var names (values are never read for display).
ENV_NAMES = (
    "CNH_CLIENT_ID",
    "CNH_CLIENT_SECRET",
    "CNH_SUBSCRIPTION_KEY",
    "CNH_REDIRECT_URI",
    "CNH_CONNECTION",
)

_STAGING_HOSTS = {"stg.api-data.cnh.com", "stg.identity.cnhind.com"}


class NotStagingError(RuntimeError):
    """Raised when a URL does not point at CNH staging."""


def assert_staging_url(url: str) -> None:
    host = (urlparse(url).hostname or "").lower()
    if host not in _STAGING_HOSTS:
        raise NotStagingError(f"Refusing non-staging CNH host: {host or url!r}")


def load_user_env() -> None:
    """Loads CNH_* (and ChidFlow signing) Windows User env vars if the shared helper exists."""
    try:
        from integrations.windows_user_env import load_user_env as _load  # type: ignore
    except Exception:
        _load = None
    if _load is not None:
        try:
            _load(tuple(ENV_NAMES) + ("CHIDFLOW_VAEP_SIGNING_SECRET", "CHIDFLOW_AUTH_SECRET"))
            return
        except TypeError:
            try:
                _load()
                return
            except Exception:
                pass
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
                for name in ENV_NAMES:
                    if os.environ.get(name):
                        continue
                    try:
                        value, _ = winreg.QueryValueEx(key, name)
                    except OSError:
                        continue
                    if value:
                        os.environ[name] = str(value)
        except OSError:
            pass


def env_presence() -> Dict[str, bool]:
    """{name: is_set} for the CNH env vars. Never returns values."""
    load_user_env()
    return {name: bool(os.environ.get(name)) for name in ENV_NAMES}


@dataclass
class CNHConfig:
    client_id: str = ""
    redirect_uri: str = ""
    subscription_key_set: bool = False
    connection: str = CONNECTIONS["AG"]
    scope: str = DEFAULT_SCOPE
    audience: str = STAGING_AUDIENCE
    api_base_url: str = STAGING_API_BASE
    authorize_url: str = STAGING_AUTHORIZE_URL
    token_url: str = STAGING_TOKEN_URL
    environment: str = "staging"
    audit_dir: Path = field(default_factory=lambda: Path("outputs") / "cnh_staging_app_4935")

    def __post_init__(self) -> None:
        for url in (self.api_base_url, self.authorize_url, self.token_url):
            assert_staging_url(url)
        if self.environment != "staging":
            raise NotStagingError("CNH integration is staging-only.")


def get_cnh_config() -> CNHConfig:
    load_user_env()
    return CNHConfig(
        client_id=os.environ.get("CNH_CLIENT_ID", ""),
        redirect_uri=os.environ.get("CNH_REDIRECT_URI", "http://localhost:3000/"),
        subscription_key_set=bool(os.environ.get("CNH_SUBSCRIPTION_KEY")),
        connection=os.environ.get("CNH_CONNECTION", CONNECTIONS["AG"]),
    )


# --- In-memory token registry -------------------------------------------------
# Mirrors the Deere config's store_org_tokens/credential vault registration.
_TOKENS: Dict[str, Dict[str, str]] = {}
VAULT_PREFIX = "CNH_ACCESS_TOKEN_"
REFRESH_PREFIX = "CNH_REFRESH_TOKEN_"


def store_tokens(org_key: str, access_token: str, refresh_token: str = "") -> None:
    """Keeps tokens in process memory and registers them in the ChidFlow CredentialVault (same API as Deere)."""
    prev = _TOKENS.get(org_key, {})
    _TOKENS[org_key] = {"access_token": access_token or prev.get("access_token", ""),
                        "refresh_token": refresh_token or prev.get("refresh_token", "")}
    try:
        from ml.chidflow_bridge import CREDENTIAL_VAULT  # type: ignore
    except Exception:
        return
    callers = ["authenticated_mill_operator"]
    if access_token:
        CREDENTIAL_VAULT.register_secret(VAULT_PREFIX + org_key, access_token,
                                         allowed_tools=["cnh_api_sync", "cnh_fleet_read"], allowed_callers=callers)
    if refresh_token:
        CREDENTIAL_VAULT.register_secret(REFRESH_PREFIX + org_key, refresh_token,
                                         allowed_tools=["cnh_oauth_exchange"], allowed_callers=callers)


def register_app_secrets() -> None:
    """Registers CNH_CLIENT_SECRET and CNH_SUBSCRIPTION_KEY from env into the vault, scoped to CNH tools."""
    try:
        from ml.chidflow_bridge import CREDENTIAL_VAULT  # type: ignore
    except Exception:
        return
    callers = ["authenticated_mill_operator"]
    sec = os.environ.get("CNH_CLIENT_SECRET", "")
    if sec:
        CREDENTIAL_VAULT.register_secret("CNH_CLIENT_SECRET", sec, allowed_tools=["cnh_oauth_exchange"], allowed_callers=callers)
    sub = os.environ.get("CNH_SUBSCRIPTION_KEY", "")
    if sub:
        CREDENTIAL_VAULT.register_secret("CNH_SUBSCRIPTION_KEY", sub, allowed_tools=["cnh_api_sync", "cnh_fleet_read"], allowed_callers=callers)


def get_token(org_key: str, kind: str = "access_token") -> Optional[str]:
    return _TOKENS.get(org_key, {}).get(kind) or None
