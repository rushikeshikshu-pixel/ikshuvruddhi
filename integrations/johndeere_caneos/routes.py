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


def _deere_client() -> DeereOperationsClient:
    """Lazily built so importing this module has no filesystem side effects."""
    global _client
    if _client is None:
        _client = DeereOperationsClient()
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
    code: str = Query(...),
    state: Optional[str] = Query(None),
    org_key: str = Query("default"),
):
    """Handles John Deere OAuth 2.0 callback and stores org tokens in ChidFlow CredentialVault."""
    deere = _deere_client()
    deere.config = get_deere_config()
    try:
        return deere.exchange_code_for_tokens(code, state=state, org_key=org_key)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Deere OAuth exchange failed: {exc}")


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
