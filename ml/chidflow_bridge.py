# -*- coding: utf-8 -*-
"""
ml/chidflow_bridge.py
=====================
Shared zero-trust security, Ed25519 RFC-001 VAEP clearinghouse, and FastAPI
execution-guard bridge powered by ChidFlow (`chidflow`).
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
from typing import Any, Dict, Optional

from chidflow.auth import TenantAuthVerifier
from chidflow.graph import DynamicFlowGraph
from chidflow.integrations.python_guard import (
    ChidFlowExecutionGuard,
    ChidFlowPolicyDenied,
    install_fastapi_exception_handler,
)
from chidflow.models import AuditReceipt, ParameterRule, SecurityClassification, ToolCallRequest
from chidflow.policy import PolicyEngine
from chidflow.proof import ClearinghouseSigner
from chidflow.vault import CredentialVault


def _resolve_vaep_signer() -> ClearinghouseSigner:
    """Initializes an Ed25519 ClearinghouseSigner from env secret or ephemeral keypair."""
    secret = (os.getenv("CHIDFLOW_VAEP_SIGNING_SECRET") or "").strip()
    if secret:
        return ClearinghouseSigner(signing_secret=secret)
    return ClearinghouseSigner()


def _resolve_auth_verifier() -> TenantAuthVerifier:
    """Initializes HS256 JWT TenantAuthVerifier without hardcoded literal secrets."""
    secret = (os.getenv("CHIDFLOW_AUTH_SECRET") or "").strip()
    if len(secret) < 16:
        secret = secrets.token_hex(32)
    return TenantAuthVerifier(auth_secret=secret, issuer="caneos.ikshuintelligence.com")


def _build_flow_graph() -> DynamicFlowGraph:
    """Initializes the zero-trust DynamicFlowGraph topology for CaneOS endpoints."""
    graph = DynamicFlowGraph()
    graph.add_node("satellite_telemetry", SecurityClassification.CONFIDENTIAL_ASSET, "Verified Sentinel-2 / S1D telemetry")
    graph.add_node("cloud_sync_db", SecurityClassification.CONFIDENTIAL_ASSET, "Validated local/Postgres plot registry")
    graph.add_node("quality_prediction_output", SecurityClassification.AGENT_CONTEXT, "Stateless sucrose quality response")
    graph.add_node("real54_prediction_bundle", SecurityClassification.AGENT_CONTEXT, "Anti-overfitting 54-real-parameter prediction bundle")
    graph.add_node("api_client_payload", SecurityClassification.AGENT_CONTEXT, "Authenticated JSON payload")
    graph.add_node("deere_sync_bundle", SecurityClassification.AGENT_CONTEXT, "Validated CaneOS GeoJSON and MapLayer bundle")
    graph.add_node("cadastral_geojson_upload", SecurityClassification.AGENT_CONTEXT, "Authenticated village GeoJSON upload")
    graph.add_node("internal_vaep_ledger", SecurityClassification.CRITICAL_SINK, "Immutable Ed25519 VAEP settlement ledger")
    graph.add_node("cloud_persistence_store", SecurityClassification.CRITICAL_SINK, "Supabase / SQLite persistence store")
    graph.add_node("cadastral_sqlite_store", SecurityClassification.CRITICAL_SINK, "BhuNaksha cadastral SQLite store")
    graph.add_node("deere_operations_center", SecurityClassification.CRITICAL_SINK, "John Deere Operations Center API")
    graph.add_node("public_internet", SecurityClassification.UNTRUSTED_SOURCE, "External untrusted web/webhook caller")
    graph.add_node("untrusted_whatsapp", SecurityClassification.UNTRUSTED_SOURCE, "Unverified farmer/field WhatsApp input")
    return graph


_FLOW_GRAPH = _build_flow_graph()
VAEP_SIGNER = _resolve_vaep_signer()
AUTH_VERIFIER = _resolve_auth_verifier()
CREDENTIAL_VAULT = CredentialVault()
POLICY_ENGINE = PolicyEngine(
    graph=_FLOW_GRAPH,
    signer=VAEP_SIGNER,
    allow_unregistered_tools=False,
)
EXECUTION_GUARD = ChidFlowExecutionGuard(policy_engine=POLICY_ENGINE, vault=CREDENTIAL_VAULT)


def mint_vaep_receipt(
    tool_name: str,
    arguments: Dict[str, Any],
    graph_state_hash: Optional[str] = None,
) -> AuditReceipt:
    """Mints a verifiable Ed25519 RFC-001 VAEP AuditReceipt."""
    state_hash = graph_state_hash or hashlib.sha256(
        json.dumps(
            {
                "tool": tool_name,
                "phi_t": 0,
                "signer": VAEP_SIGNER.public_key_id,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()
    return VAEP_SIGNER.sign_transaction(
        tool_name=tool_name,
        arguments=arguments,
        graph_state_hash=state_hash,
    )


def verify_vaep_receipt(receipt_dict: Dict[str, Any]) -> bool:
    """Verifies a serialized AuditReceipt solely via its embedded or active Ed25519 public key."""
    try:
        receipt = AuditReceipt(**receipt_dict)
    except TypeError:
        return False
    return ClearinghouseSigner.verify_receipt_with_public_key(receipt)


def require_verified_tenant(authorization: Optional[str], claimed_tenant: Optional[str] = None) -> str:
    """Verifies an HS256 Bearer JWT and returns the authenticated tenant_id."""
    from fastapi import HTTPException

    allowed, tenant_id, error_code, detail = AUTH_VERIFIER.verify_authorization_header(
        authorization,
        claimed_tenant_id=claimed_tenant,
    )
    if not allowed or not tenant_id:
        raise HTTPException(
            status_code=401,
            detail={
                "error": error_code,
                "message": detail,
            },
            headers={"WWW-Authenticate": "Bearer"},
        )
    return tenant_id


__all__ = [
    "AUTH_VERIFIER",
    "CREDENTIAL_VAULT",
    "ChidFlowExecutionGuard",
    "ChidFlowPolicyDenied",
    "EXECUTION_GUARD",
    "POLICY_ENGINE",
    "ParameterRule",
    "ToolCallRequest",
    "VAEP_SIGNER",
    "install_fastapi_exception_handler",
    "mint_vaep_receipt",
    "require_verified_tenant",
    "verify_vaep_receipt",
]
