# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/config.py
=================================
Environment-aware configuration for the CNH FieldOps API (CaneOS, App ID 4935).

`staging` is the default. `production` is used ONLY when explicitly selected with
CNH_ENVIRONMENT=production, CNH_ENV=production, or --env production (CLI). Unknown
environment names are refused with ValueError.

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
PRODUCTION_API_BASE = "https://api-data.cnh.com/v1"
PRODUCTION_IDENTITY_BASE = "https://identity.cnhind.com"
PRODUCTION_AUTHORIZE_URL = PRODUCTION_IDENTITY_BASE + "/authorize"
PRODUCTION_TOKEN_URL = PRODUCTION_IDENTITY_BASE + "/oauth/token"
PRODUCTION_REVOKE_URL = PRODUCTION_IDENTITY_BASE + "/oauth/revoke"
PRODUCTION_AUDIENCE = "https://api-data.cnh.com/"
DEFAULT_SCOPE = "offline_access"
CNH_ENVIRONMENTS = ("staging", "production")
DEFAULT_ENVIRONMENT = "staging"

ENVIRONMENTS: Dict[str, Dict[str, object]] = {
    "staging": {
        "api_base_url": STAGING_API_BASE,
        "identity_base": STAGING_IDENTITY_BASE,
        "audience": STAGING_AUDIENCE,
        "connections": {"AG": "STG-ADFS-CONN", "CE": "CNHI-OPENID-CON"},
        "audit_dir": Path("outputs") / "cnh_staging_app_4935",
        "hosts": {"stg.api-data.cnh.com", "stg.identity.cnhind.com"},
    },
    "production": {
        "api_base_url": PRODUCTION_API_BASE,
        "identity_base": PRODUCTION_IDENTITY_BASE,
        "audience": PRODUCTION_AUDIENCE,
        "connections": {"AG": "PROD-ADFS-CONN", "CE": "CNHI-OPENID-CON-PROD"},
        "audit_dir": Path("outputs") / "cnh_production_app_4935",
        "hosts": {"api-data.cnh.com", "identity.cnhind.com"},
    },
}
CONNECTIONS = dict(ENVIRONMENTS["staging"]["connections"])  # type: ignore[arg-type]  # backward compatible (staging)
_TRUE = ("1", "true", "yes")

# Env var names (values are never read for display).
ENV_NAMES = (
    "CNH_CLIENT_ID",
    "CNH_CLIENT_SECRET",
    "CNH_SUBSCRIPTION_KEY",
    "CNH_REDIRECT_URI",
    "CNH_CONNECTION",
    "CNH_ENVIRONMENT",
    "CNH_ENV",
    "CNH_ALLOW_PRODUCTION_WRITES",
)

_STAGING_HOSTS = {"stg.api-data.cnh.com", "stg.identity.cnhind.com"}


class NotStagingError(RuntimeError):
    """Raised when a URL does not point at CNH staging (kept for backward compatibility)."""


class EnvironmentMismatchError(NotStagingError):
    """Raised when a URL's host does not belong to the selected CNH environment."""


def normalize_environment(environment: Optional[str]) -> str:
    """Validates an environment name ('staging' or 'production'); empty/None -> 'staging'."""
    raw = (environment or "").strip().lower() or DEFAULT_ENVIRONMENT
    if raw not in CNH_ENVIRONMENTS:
        raise ValueError(f"Unknown CNH environment {environment!r}; use 'staging' or 'production'.")
    return raw


def resolve_environment(environment: Optional[str] = None) -> str:
    """staging (default) unless an explicit argument, CNH_ENVIRONMENT or CNH_ENV selects another environment."""
    if environment is not None and str(environment).strip():
        return normalize_environment(environment)
    return normalize_environment(os.getenv("CNH_ENVIRONMENT") or os.getenv("CNH_ENV") or DEFAULT_ENVIRONMENT)


def production_writes_allowed() -> bool:
    """Production writes need an explicit opt-in (CNH_ALLOW_PRODUCTION_WRITES=1/true/yes or --allow-production-writes)."""
    return (os.getenv("CNH_ALLOW_PRODUCTION_WRITES") or "").strip().lower() in _TRUE


def assert_staging_url(url: str) -> None:
    host = (urlparse(url).hostname or "").lower()
    if host not in _STAGING_HOSTS:
        raise NotStagingError(f"Refusing non-staging CNH host: {host or url!r}")


def assert_environment_url(url: str, environment: str) -> None:
    """Refuses URLs whose host does not belong to `environment` (staging rejects production hosts and vice versa)."""
    env = normalize_environment(environment)
    host = (urlparse(url).hostname or "").lower()
    hosts = ENVIRONMENTS[env]["hosts"]
    if host not in hosts:  # type: ignore[operator]
        if env == "staging":
            raise NotStagingError(f"Refusing non-staging CNH host: {host or url!r}")
        raise EnvironmentMismatchError(f"Refusing CNH host {host or url!r} in environment {env!r}")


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
    connection: str = ""
    scope: str = DEFAULT_SCOPE
    audience: str = ""
    api_base_url: str = ""
    authorize_url: str = ""
    token_url: str = ""
    revoke_url: str = ""
    environment: str = "staging"
    audit_dir: Optional[Path] = None
    allow_production_writes: bool = False

    def __post_init__(self) -> None:
        self.environment = normalize_environment(self.environment)
        prof = ENVIRONMENTS[self.environment]
        identity = str(prof["identity_base"])
        self.api_base_url = self.api_base_url or str(prof["api_base_url"])
        self.authorize_url = self.authorize_url or identity + "/authorize"
        self.token_url = self.token_url or identity + "/oauth/token"
        self.revoke_url = self.revoke_url or identity + "/oauth/revoke"
        self.audience = self.audience or str(prof["audience"])
        self.connection = self.connection or str(prof["connections"]["AG"])  # type: ignore[index]
        self.audit_dir = Path(self.audit_dir) if self.audit_dir else Path(prof["audit_dir"])  # type: ignore[arg-type]
        self.allow_production_writes = bool(self.allow_production_writes)
        for url in (self.api_base_url, self.authorize_url, self.token_url, self.revoke_url):
            assert_environment_url(url, self.environment)


def get_cnh_config(environment: Optional[str] = None, allow_production_writes: Optional[bool] = None) -> CNHConfig:
    """Builds the config for the selected environment (staging by default).

    environment: explicit CLI choice (--env); None -> CNH_ENVIRONMENT / CNH_ENV / staging.
    allow_production_writes: explicit CLI choice (--allow-production-writes); None -> CNH_ALLOW_PRODUCTION_WRITES.
    """
    load_user_env()
    env = resolve_environment(environment)
    allow = production_writes_allowed() if allow_production_writes is None else bool(allow_production_writes)
    conns = ENVIRONMENTS[env]["connections"]  # type: ignore[assignment]
    connection = (os.environ.get("CNH_CONNECTION") or "").strip()
    other = "production" if env == "staging" else "staging"
    other_conns = ENVIRONMENTS[other]["connections"]  # type: ignore[assignment]
    if not connection or connection in other_conns.values():  # type: ignore[union-attr]
        # Unset, or the other environment's default connection name: use this environment's AG connection.
        if connection in other_conns.values():  # type: ignore[union-attr]
            kind = "CE" if "OPENID" in connection else "AG"
            connection = str(conns[kind])  # type: ignore[index]
        else:
            connection = str(conns["AG"])  # type: ignore[index]
    return CNHConfig(
        client_id=os.environ.get("CNH_CLIENT_ID", ""),
        redirect_uri=os.environ.get("CNH_REDIRECT_URI", "http://localhost:3000/"),
        subscription_key_set=bool(os.environ.get("CNH_SUBSCRIPTION_KEY")),
        connection=connection,
        environment=env,
        allow_production_writes=allow,
    )


# --- In-memory token registry -------------------------------------------------
# Mirrors the Deere config's store_org_tokens/credential vault registration.
# Staging keeps the historical keys; production uses its own namespace so tokens never collide.
_TOKENS: Dict[str, Dict[str, str]] = {}
VAULT_PREFIX = "CNH_ACCESS_TOKEN_"
REFRESH_PREFIX = "CNH_REFRESH_TOKEN_"


def _env_of(environment: str = "") -> str:
    # Callers that do not pass an environment keep the historical staging keys.
    return normalize_environment(environment) if environment else DEFAULT_ENVIRONMENT


def _mem_key(org_key: str, environment: str) -> str:
    return org_key if environment == "staging" else f"{environment}:{org_key}"


def vault_token_key(kind: str, org_key: str, environment: str = "") -> str:
    """ChidFlow CredentialVault key for a token. kind: 'access_token' or 'refresh_token'. Staging names unchanged."""
    env = _env_of(environment)
    base = VAULT_PREFIX if kind == "access_token" else REFRESH_PREFIX
    if env == "staging":
        return base + org_key
    return base.replace("CNH_", f"CNH_{env.upper()}_", 1) + org_key


def vault_app_secret_key(name: str, environment: str = "") -> str:
    """Vault key for CNH_CLIENT_SECRET / CNH_SUBSCRIPTION_KEY (staging unchanged, production namespaced)."""
    env = _env_of(environment)
    return name if env == "staging" else name.replace("CNH_", f"CNH_{env.upper()}_", 1)


def is_refresh_vault_key(name: str) -> bool:
    return name.startswith(REFRESH_PREFIX) or name.startswith(REFRESH_PREFIX.replace("CNH_", "CNH_PRODUCTION_", 1))


def store_tokens(org_key: str, access_token: str, refresh_token: str = "", environment: str = "") -> None:
    """Keeps tokens in process memory and registers them in the ChidFlow CredentialVault (same API as Deere)."""
    env = _env_of(environment)
    mk = _mem_key(org_key, env)
    prev = _TOKENS.get(mk, {})
    _TOKENS[mk] = {"access_token": access_token or prev.get("access_token", ""),
                   "refresh_token": refresh_token or prev.get("refresh_token", "")}
    try:
        from ml.chidflow_bridge import CREDENTIAL_VAULT  # type: ignore
    except Exception:
        return
    callers = ["authenticated_mill_operator"]
    if access_token:
        CREDENTIAL_VAULT.register_secret(vault_token_key("access_token", org_key, env), access_token,
                                         allowed_tools=["cnh_api_sync", "cnh_fleet_read"], allowed_callers=callers)
    if refresh_token:
        CREDENTIAL_VAULT.register_secret(vault_token_key("refresh_token", org_key, env), refresh_token,
                                         allowed_tools=["cnh_oauth_exchange"], allowed_callers=callers)


def register_app_secrets(environment: str = "") -> None:
    """Registers CNH_CLIENT_SECRET and CNH_SUBSCRIPTION_KEY from env into the vault, scoped to CNH tools."""
    env = _env_of(environment)
    try:
        from ml.chidflow_bridge import CREDENTIAL_VAULT  # type: ignore
    except Exception:
        return
    callers = ["authenticated_mill_operator"]
    sec = os.environ.get("CNH_CLIENT_SECRET", "")
    if sec:
        CREDENTIAL_VAULT.register_secret(vault_app_secret_key("CNH_CLIENT_SECRET", env), sec,
                                         allowed_tools=["cnh_oauth_exchange"], allowed_callers=callers)
    sub = os.environ.get("CNH_SUBSCRIPTION_KEY", "")
    if sub:
        CREDENTIAL_VAULT.register_secret(vault_app_secret_key("CNH_SUBSCRIPTION_KEY", env), sub,
                                         allowed_tools=["cnh_api_sync", "cnh_fleet_read"], allowed_callers=callers)


def get_token(org_key: str, kind: str = "access_token", environment: str = "") -> Optional[str]:
    return _TOKENS.get(_mem_key(org_key, _env_of(environment)), {}).get(kind) or None
