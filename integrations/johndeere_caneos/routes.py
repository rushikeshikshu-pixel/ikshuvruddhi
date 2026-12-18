# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/routes.py
=======================================
Self-contained FastAPI APIRouter for the CaneOS John Deere Operations Center SANDBOX connector (ticket 4703312).

    from integrations.johndeere_caneos.routes import router      # mount into an existing app
    app.include_router(router)

    from integrations.johndeere_caneos.routes import create_app  # or a stand-alone app (used by the tests)

Endpoints (all under /api/deere): GET /status, GET /auth/url (tenant JWT), GET /callback, POST /sync_demo
(tenant JWT + ChidFlow execution guard: max_plots 1-10, untrusted callers blocked). No secrets are returned.
"""
from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query
from pydantic import BaseModel

from integrations.johndeere_caneos.client import DeereOperationsClient
from integrations.johndeere_caneos.config import get_deere_config
from integrations.johndeere_caneos.exporter import get_deere_sync_telemetry, run_ticket_4703312_sync
from ml.chidflow_bridge import (
    EXECUTION_GUARD,
    ParameterRule,
    install_fastapi_exception_handler,
    require_verified_tenant,
)

router = APIRouter(prefix="/api/deere", tags=["john-deere-caneos"])

_deere_sync_guard = EXECUTION_GUARD.fastapi_dependency(
    "deere_api_sync",
    reads_from=["deere_sync_bundle"],
    writes_to=["deere_operations_center"],
    default_caller="authenticated_mill_operator",
    parameter_rules={
        "max_plots": ParameterRule(min_value=1, max_value=10),
    },
)

_client: Optional[DeereOperationsClient] = None


_tokens_loaded_for: Optional[str] = None


def _deere_client() -> DeereOperationsClient:
    """Lazily built so importing this module has no filesystem side effects.

    On first use per environment, restores persisted encrypted tokens (token_store) into the in-memory
    ChidFlow CredentialVault so a sign-in survives restarts.
    """
    global _client, _tokens_loaded_for
    if _client is None:
        _client = DeereOperationsClient()
    _client.config = get_deere_config()
    env = _client.config.environment
    if _tokens_loaded_for != env:
        _tokens_loaded_for = env
        try:
            from integrations.johndeere_caneos import token_store

            meta = token_store.load_tokens_into_vault()
            if meta.get("expires_at"):
                _client.token_expires_at = float(meta["expires_at"])
        except Exception:  # no stored tokens yet (or undecryptable): sign in via /auth/url
            pass
    return _client


def require_mill_tenant(
    authorization: Optional[str] = Header(default=None),
    x_chidflow_tenant: Optional[str] = Header(default=None, alias="X-ChidFlow-Tenant"),
) -> str:
    """Enforce verified HS256 JWT tenant authentication via ChidFlow TenantAuthVerifier."""
    return require_verified_tenant(authorization, x_chidflow_tenant)


class DeereSyncRequest(BaseModel):
    org_id: str = "sandbox-org"
    max_plots: int = 3
    live: bool = False
    incremental: bool = False


@router.get("/status")
def deere_sandbox_status():
    """Returns CaneOS John Deere Sandbox (Ticket 4703312) readiness status without exposing secrets."""
    cfg = get_deere_config()
    telemetry = get_deere_sync_telemetry()
    return {
        "application": "CaneOS",
        "ticket_id": cfg.ticket_id,
        "environment": cfg.environment,
        "api_base_url": cfg.api_base_url,
        "redirect_uri": cfg.redirect_uri,
        "deere_configured": cfg.configured,
        "scopes": cfg.scopes,
        "audit_log_path": str(_deere_client().audit_log_path),
        **telemetry,
    }


@router.get("/auth/url")
def deere_auth_url(_tenant: str = Depends(require_mill_tenant)):
    """Generates an OAuth 2.0 Authorization Code + PKCE URL for John Deere Operations Center."""
    cfg = get_deere_config()
    deere = _deere_client()
    deere.config = cfg
    if not cfg.client_id:
        raise HTTPException(status_code=400, detail="DEERE_CLIENT_ID is not configured in environment.")
    auth_req = deere.create_authorization_request()
    return {
        "authorize_url": auth_req["authorize_url"],
        "state": auth_req["state"],
        "ticket_id": cfg.ticket_id,
        "tenant_id": _tenant,
    }


@router.get("/callback")
def deere_oauth_callback(
    code: Optional[str] = Query(None),
    state: Optional[str] = Query(None),
    org_key: str = Query("default"),
    error: Optional[str] = Query(None),
):
    """Handles John Deere OAuth 2.0 callback: validates + consumes the single-use state, exchanges the code,
    stores tokens in the ChidFlow CredentialVault and persists them encrypted via token_store."""
    deere = _deere_client()
    deere.config = get_deere_config()
    try:
        verifier = deere.consume_oauth_state(state)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if error:
        raise HTTPException(status_code=400, detail=f"Deere authorization failed: {error[:60]}")
    if not code:
        raise HTTPException(status_code=400, detail="Missing authorization code.")
    try:
        result = deere.exchange_code_for_tokens(code, code_verifier=verifier, org_key=org_key)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Deere OAuth exchange failed: {exc}")
    persisted = False
    backend_name = "unknown"
    try:
        from integrations.johndeere_caneos import token_store
        from integrations.johndeere_caneos.config import resolve_vault_secret, vault_token_key

        env = deere.config.environment
        backend_name = token_store.backend()
        access = resolve_vault_secret(vault_token_key("ACCESS", org_key, env), tool_name="deere_api_sync")
        refresh = resolve_vault_secret(vault_token_key("REFRESH", org_key, env), tool_name="deere_oauth_exchange")
        if access:
            token_store.save_tokens(org_key, access, refresh, expires_in=result.get("expires_in"))
            persisted = True
    except Exception:
        persisted = False
    return {**result, "persisted_encrypted": persisted, "token_store_backend": backend_name}


@router.post("/sync_demo")
def deere_sync_demo_endpoint(
    req: DeereSyncRequest,
    _tenant: str = Depends(require_mill_tenant),
    _verdict: Any = Depends(_deere_sync_guard),
):
    """Exports 1-3 real Gangamai plots & 3 CaneOS Map Layers for Ticket 4703312."""
    return run_ticket_4703312_sync(
        org_id=req.org_id,
        max_plots=req.max_plots,
        live=req.live,
        incremental=req.incremental,
    )


def create_app() -> FastAPI:
    """Stand-alone app with just the Deere router and ChidFlow's policy-denied handler (no full backend needed)."""
    app = FastAPI(title="CaneOS John Deere sandbox connector", version="1.0.0")
    install_fastapi_exception_handler(app)
    app.include_router(router)
    return app
