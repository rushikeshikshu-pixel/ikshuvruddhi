# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/client.py
=======================================
John Deere Operations Center OAuth 2.0 + Map Layers API client with:
- ETag conditional GET caching (`If-None-Match` -> `304 Not Modified`)
- Automatic JSONL audit logging for Ticket 4703312 Technical & Business Review
- ChidFlow CredentialVault scrubbing & Ed25519 VAEP receipt minting per API call
"""

from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode, urlparse

import requests

from integrations.johndeere_caneos.config import (
    resolve_audit_log_dir,
    DeereConfig,
    expected_api_host,
    generate_pkce_pair,
    get_deere_config,
    production_writes_allowed,
    vault_token_key,
    resolve_vault_secret,
    store_org_tokens,
)
from ml.chidflow_bridge import CREDENTIAL_VAULT, EXECUTION_GUARD, POLICY_ENGINE, mint_vaep_receipt


def _register_deere_tools() -> None:
    """Registers the outbound Deere tools on the ChidFlow PolicyEngine (idempotent, CLI + API paths)."""
    for tool in ("deere_oauth_exchange", "deere_api_sync"):
        if not POLICY_ENGINE.is_tool_registered(tool):
            POLICY_ENGINE.register_tool(
                tool,
                reads_from=["deere_sync_bundle"],
                writes_to=["deere_operations_center"],
            )


class DeereOperationsClient:
    """Client for John Deere Operations Center Sandbox & Production APIs."""

    DEERE_ACCEPT = "application/vnd.deere.axiom.v3+json"
    # Single vault key suffix for the access token: store (exchange/token_store) and lookup (request_json) agree.
    TOKEN_ORG_KEY = "default"
    CALLER_NODE = "authenticated_mill_operator"

    def __init__(
        self,
        config: Optional[DeereConfig] = None,
        audit_dir: Optional[Path] = None,
        session: Optional[requests.Session] = None,
        read_only: Optional[bool] = None,
    ) -> None:
        self.config = config or get_deere_config()
        self.read_only = self.config.read_only if read_only is None else bool(read_only)
        self.audit_dir = Path(audit_dir) if audit_dir else resolve_audit_log_dir()
        self.audit_dir.mkdir(parents=True, exist_ok=True)
        self.audit_log_path = self.audit_dir / "api_audit_log.jsonl"
        self.http = session or requests.Session()
        self._etag_cache: Dict[str, Dict[str, Any]] = {}
        # state -> {"verifier", "created_at", "environment"}; single-use, STATE_TTL_SECONDS lifetime.
        self._pkce_pending: Dict[str, Dict[str, Any]] = {}
        self._state_lock = threading.Lock()
        # Epoch seconds when the access token expires (None = unknown). Callers set it after loading tokens.
        self.token_expires_at: Optional[float] = None
        self.last_status_code: Optional[int] = None
        self.last_receipt_id: str = ""
        _register_deere_tools()

    def _guarded_http(self, tool_name: str, call, arguments: Dict[str, Any]):
        """Runs an outbound HTTP call through ChidFlowExecutionGuard.

        Policy check -> scoped $CREDENTIAL{...} injection just in time -> call -> output scrub.
        Returns (response, guard_receipt, latency_ms).
        """
        timing: Dict[str, float] = {}

        def _timed(**kwargs: Any) -> Dict[str, Any]:
            t0 = time.perf_counter()
            resp = call(**kwargs)
            timing["ms"] = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"response": resp}

        result = EXECUTION_GUARD.call(tool_name, _timed, arguments, caller_node=self.CALLER_NODE)
        return result.value["response"], result.receipt, timing.get("ms", 0.0)

    STATE_TTL_SECONDS = 600

    def _purge_expired_states(self) -> None:
        now = time.time()
        for k in [k for k, v in self._pkce_pending.items() if now - float(v.get("created_at", 0)) > self.STATE_TTL_SECONDS]:
            self._pkce_pending.pop(k, None)

    def consume_oauth_state(self, state: Optional[str]) -> str:
        """Validates and consumes a pending OAuth state (single use). Returns the PKCE verifier.

        Raises ValueError for a missing, unknown, already-used, expired (> 10 min) state or one issued for the
        other Deere environment.
        """
        if not state:
            raise ValueError("Missing OAuth state.")
        with self._state_lock:
            pending = self._pkce_pending.pop(state, None)
        if not isinstance(pending, dict):
            raise ValueError("Unknown or already used OAuth state.")
        if time.time() - float(pending.get("created_at", 0)) > self.STATE_TTL_SECONDS:
            raise ValueError("OAuth state expired; start the sign-in again.")
        if pending.get("environment") != self.config.environment:
            raise ValueError("OAuth state was issued for a different Deere environment.")
        return pending["verifier"]

    def create_authorization_request(self, state: Optional[str] = None) -> Dict[str, str]:
        """Builds an OAuth 2.0 Authorization Code + PKCE URL for Operations Center."""
        verifier, challenge = generate_pkce_pair()
        oauth_state = state or secrets.token_urlsafe(32)
        with self._state_lock:
            self._purge_expired_states()
            self._pkce_pending[oauth_state] = {
                "verifier": verifier,
                "created_at": time.time(),
                "environment": self.config.environment,
            }
        params = {
            "response_type": "code",
            "client_id": self.config.client_id,
            "redirect_uri": self.config.redirect_uri,
            "scope": self.config.scopes,
            "state": oauth_state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        return {
            "authorize_url": f"{self.config.authorize_url}?{urlencode(params)}",
            "state": oauth_state,
            "code_verifier": verifier,
        }

    def exchange_code_for_tokens(
        self,
        code: str,
        *,
        state: Optional[str] = None,
        code_verifier: Optional[str] = None,
        org_key: str = "default",
    ) -> Dict[str, Any]:
        """Exchanges an OAuth 2.0 authorization code for access + refresh tokens."""
        if code_verifier:
            verifier = code_verifier
        elif state:
            pending = self._pkce_pending.pop(state, None)
            verifier = pending["verifier"] if isinstance(pending, dict) else (pending or "")
        else:
            verifier = ""
        if not self.config.client_id or not self.config.configured:
            raise RuntimeError("DEERE_CLIENT_ID and DEERE_CLIENT_SECRET must be set before token exchange.")

        # The client secret travels as a placeholder; ChidFlow injects it just in time (scoped to this tool).
        data: Dict[str, str] = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": self.config.redirect_uri,
            "client_id": self.config.client_id,
            "client_secret": "$CREDENTIAL{DEERE_CLIENT_SECRET}",
        }
        if verifier:
            data["code_verifier"] = verifier

        resp, guard_receipt, latency_ms = self._guarded_http(
            "deere_oauth_exchange",
            lambda *, data, headers: self.http.post(self.config.token_url, data=data, headers=headers, timeout=30),
            {"data": data, "headers": {"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"}},
        )
        self._record_audit_entry(
            method="POST",
            endpoint="/oauth2/token",
            org_id=org_key,
            status_code=resp.status_code,
            latency_ms=latency_ms,
            etag=None,
            cache_hit=False,
            correlation_id=resp.headers.get("X-DEERE-CORRELATION-ID", ""),
            rate_limit_remaining=resp.headers.get("X-RateLimit-Remaining", ""),
            receipt=guard_receipt,
        )
        resp.raise_for_status()
        tokens = resp.json()
        store_org_tokens(
            org_key=org_key,
            access_token=tokens.get("access_token", ""),
            refresh_token=tokens.get("refresh_token", ""),
            environment=self.config.environment,
        )
        if tokens.get("expires_in"):
            self.token_expires_at = time.time() + float(tokens["expires_in"])
        return {
            "status": "CONNECTED",
            "org_key": org_key,
            "token_type": tokens.get("token_type", "Bearer"),
            "expires_in": tokens.get("expires_in"),
            "scope": tokens.get("scope", self.config.scopes),
            "stored_in_vault": True,
        }

    def _record_audit_entry(
        self,
        *,
        method: str,
        endpoint: str,
        org_id: str,
        status_code: int,
        latency_ms: float,
        etag: Optional[str],
        cache_hit: bool,
        correlation_id: str,
        rate_limit_remaining: str,
        retry_count: int = 0,
        receipt: Optional[Any] = None,
        error_body: str = "",
    ) -> Dict[str, Any]:
        guarded = receipt is not None
        if receipt is None:  # fallback only; guarded calls pass the ChidFlow guard's own receipt
            receipt = mint_vaep_receipt(
                tool_name="deere_api_sync",
                arguments={
                    "ticket_id": self.config.ticket_id,
                    "method": method,
                    "endpoint": endpoint,
                    "org_id": org_id,
                    "status_code": status_code,
                    "cache_hit": cache_hit,
                },
            )
        entry = {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "ticket_id": self.config.ticket_id,
            "environment": self.config.environment,
            "org_id": org_id,
            "method": method,
            "endpoint": CREDENTIAL_VAULT.scrub_credentials(endpoint),
            "status_code": status_code,
            "latency_ms": latency_ms,
            "etag": etag,
            "cache_hit": cache_hit,
            "x_deere_correlation_id": correlation_id,
            "rate_limit_remaining": rate_limit_remaining,
            "retry_count": retry_count,
            "chidflow_guarded": guarded,
            **({"error_body": error_body} if error_body else {}),
            "vaep_tool_name": receipt.tool_name,
            "vaep_receipt_id": receipt.receipt_id,
            "vaep_public_key": receipt.public_key,
            "vaep_signature": receipt.signature,
        }
        with self.audit_log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
        return entry

    REFRESH_SKEW_SECONDS = 300

    def _refresh_vault_key(self) -> str:
        return vault_token_key("REFRESH", self.TOKEN_ORG_KEY, self.config.environment)

    def _access_vault_key(self) -> str:
        return vault_token_key("ACCESS", self.TOKEN_ORG_KEY, self.config.environment)

    def _check_environment_guard(self, method: str, url: str) -> None:
        """Keeps calls on the host of the selected environment; production writes need an explicit opt-in."""
        env = self.config.environment
        host = (urlparse(url).hostname or "").lower()
        if host != expected_api_host(env) and host != (urlparse(self.config.api_base_url).hostname or "").lower():
            raise PermissionError(f"Refusing Deere call to {host!r}: not the {env} API host.")
        if (
            env == "production"
            and method.upper() not in ("GET", "HEAD", "OPTIONS")
            and not production_writes_allowed()
        ):
            raise PermissionError(
                f"Deere PRODUCTION write blocked ({method.upper()} {urlparse(url).path}); set "
                "DEERE_ALLOW_PRODUCTION_WRITES=1 or pass --allow-production-writes to allow it."
            )

    def _can_refresh(self) -> bool:
        return bool(resolve_vault_secret(self._refresh_vault_key(), tool_name="deere_oauth_exchange"))

    def _maybe_refresh_for_expiry(self) -> None:
        if (
            self.token_expires_at is not None
            and time.time() >= self.token_expires_at - self.REFRESH_SKEW_SECONDS
            and self._can_refresh()
        ):
            self.refresh_access_token()

    def refresh_access_token(self) -> Dict[str, Any]:
        """Exchanges the stored refresh token for a new access token (ChidFlow-guarded, audited).

        The refresh token and client secret travel as $CREDENTIAL placeholders and are injected just in time
        by the guard. New tokens go back into the vault and are re-saved encrypted (DPAPI) via token_store.
        Never returns or logs token values.
        """
        refresh_key = self._refresh_vault_key()
        old_refresh = resolve_vault_secret(refresh_key, tool_name="deere_oauth_exchange")
        if not old_refresh:
            raise RuntimeError("No Deere refresh token in CredentialVault; sign in again.")
        data: Dict[str, str] = {
            "grant_type": "refresh_token",
            "refresh_token": f"$CREDENTIAL{{{refresh_key}}}",
            "redirect_uri": self.config.redirect_uri,
            "scope": self.config.scopes,
            "client_id": self.config.client_id,
            "client_secret": "$CREDENTIAL{DEERE_CLIENT_SECRET}",
        }
        resp, guard_receipt, latency_ms = self._guarded_http(
            "deere_oauth_exchange",
            lambda *, data, headers: self.http.post(self.config.token_url, data=data, headers=headers, timeout=30),
            {"data": data, "headers": {"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"}},
        )
        err_body = ""
        if isinstance(resp.status_code, int) and resp.status_code >= 400:
            err_body = CREDENTIAL_VAULT.scrub_credentials(str(getattr(resp, "text", ""))[:1500])
        self.last_error_body = err_body
        self._record_audit_entry(
            error_body=err_body,
            method="POST",
            endpoint="/oauth2/token (refresh_token)",
            org_id=self.TOKEN_ORG_KEY,
            status_code=resp.status_code,
            latency_ms=latency_ms,
            etag=None,
            cache_hit=False,
            correlation_id=resp.headers.get("X-DEERE-CORRELATION-ID", ""),
            rate_limit_remaining=resp.headers.get("X-RateLimit-Remaining", ""),
            receipt=guard_receipt,
        )
        resp.raise_for_status()
        tokens = resp.json()
        new_access = tokens.get("access_token", "")
        if not new_access:
            raise RuntimeError("Deere refresh response contained no access_token.")
        new_refresh = tokens.get("refresh_token") or old_refresh  # Deere may or may not rotate it
        store_org_tokens(
            org_key=self.TOKEN_ORG_KEY, access_token=new_access, refresh_token=new_refresh,
            environment=self.config.environment,
        )
        expires_in = tokens.get("expires_in")
        self.token_expires_at = (time.time() + float(expires_in)) if expires_in else None
        persisted = True
        try:  # re-save encrypted so the next process starts with the fresh pair
            from integrations.johndeere_caneos import token_store

            token_store.save_tokens(self.TOKEN_ORG_KEY, new_access, new_refresh, expires_in=expires_in)
        except Exception:  # keep the in-memory tokens usable even if the disk write fails
            persisted = False
        return {
            "status": "REFRESHED",
            "expires_in": expires_in,
            "refresh_token_rotated": new_refresh != old_refresh,
            "persisted_encrypted": persisted,
        }

    def request_json(
        self,
        method: str,
        path: str,
        *,
        org_id: str = "default",
        access_token: Optional[str] = None,
        json_body: Optional[Dict[str, Any]] = None,
        raw_body: Optional[bytes] = None,
        content_type: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Executes an authenticated Operations Center API call with ETag caching and VAEP audit logging.

        On HTTP 401 (or when the access token is about to expire) the stored refresh token is used once to get a
        new access token, then the call is retried a single time.
        """
        if self.read_only and method.upper() not in ("GET", "HEAD", "OPTIONS"):
            raise PermissionError(
                f"DeereOperationsClient is in read-only mode (Day-1 trust wedge); blocked {method.upper()} {path}"
            )
        if access_token:  # legacy callers: move the raw token into the vault, never into headers
            store_org_tokens(self.TOKEN_ORG_KEY, access_token, environment=self.config.environment)
        vault_key = self._access_vault_key()
        self._maybe_refresh_for_expiry()
        if not resolve_vault_secret(vault_key, tool_name="deere_api_sync"):
            raise RuntimeError(f"No Deere access token found in CredentialVault under '{vault_key}'.")

        url = path if path.startswith("http") else f"{self.config.api_base_url}{path}"
        self._check_environment_guard(method, url)
        headers = {
            "Authorization": f"Bearer $CREDENTIAL{{{vault_key}}}",
            "Accept": self.DEERE_ACCEPT,
            "Content-Type": content_type or self.DEERE_ACCEPT,
        }
        cache_key = f"{org_id}:{url}"
        if method.upper() == "GET" and cache_key in self._etag_cache and self._etag_cache[cache_key].get("etag"):
            headers["If-None-Match"] = self._etag_cache[cache_key]["etag"]

        call_args: Dict[str, Any] = {"method": method.upper(), "url": url, "headers": headers, "json_body": json_body}
        if raw_body is not None:  # binary payload stays in the closure; the guard sees only its digest and size
            call_args["body_sha256"] = hashlib.sha256(raw_body).hexdigest()
            call_args["body_bytes"] = len(raw_body)

        refreshed = False
        while True:
            resp, guard_receipt, latency_ms = self._guarded_http(
                "deere_api_sync",
                lambda *, method, url, headers, json_body, **_meta: self.http.request(
                    method, url, headers=headers, json=json_body, data=raw_body, timeout=60
                ),
                call_args,
            )

            cache_hit = resp.status_code == 304 and cache_key in self._etag_cache
            etag = resp.headers.get("ETag")
            error_body = ""
            if isinstance(resp.status_code, int) and resp.status_code >= 400:
                raw_txt = getattr(resp, "text", "")
                if isinstance(raw_txt, str):  # vault-scrubbed, truncated; kept for diagnosis
                    error_body = CREDENTIAL_VAULT.scrub_credentials(raw_txt[:1500])
            self.last_error_body = error_body
            entry = self._record_audit_entry(
                method=method.upper(),
                endpoint=path,
                org_id=org_id,
                status_code=resp.status_code,
                latency_ms=latency_ms,
                etag=etag,
                cache_hit=cache_hit,
                correlation_id=resp.headers.get("X-DEERE-CORRELATION-ID", ""),
                rate_limit_remaining=resp.headers.get("X-RateLimit-Remaining", ""),
                retry_count=1 if refreshed else 0,
                receipt=guard_receipt,
                error_body=error_body,
            )
            self.last_status_code = resp.status_code
            self.last_receipt_id = entry.get("vaep_receipt_id", "")
            if resp.status_code == 401 and not refreshed and self._can_refresh():
                refreshed = True
                self.refresh_access_token()  # raises if the refresh itself is rejected
                continue
            break

        if cache_hit:
            return self._etag_cache[cache_key]["body"]

        resp.raise_for_status()
        body = resp.json() if resp.content else {"location": resp.headers.get("Location", "")}
        if method.upper() == "GET" and etag:
            self._etag_cache[cache_key] = {"etag": etag, "body": body}
        return body

    def list_organizations(self, *, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        body = self.request_json("GET", "/organizations", org_id="default", access_token=access_token)
        return list(body.get("values", []))

    @staticmethod
    def id_from_response(res: Dict[str, Any]) -> str:
        """Extracts a resource id from a create response (`id` or the trailing segment of `location`)."""
        return str(res.get("id") or str(res.get("location", "")).rstrip("/").split("/")[-1] or "")

    def _list_all(self, path: str, org_id: str, max_pages: int = 20) -> List[Dict[str, Any]]:
        items: List[Dict[str, Any]] = []
        url: Optional[str] = path
        pages = 0
        while url and pages < max_pages:
            body = self.request_json("GET", url, org_id=org_id)
            items.extend(body.get("values", []))
            url = next((l.get("uri") for l in body.get("links", []) if l.get("rel") == "nextPage"), None)
            pages += 1
        return items

    def find_field_by_name(self, org_id: str, name: str) -> Optional[Dict[str, Any]]:
        for f in self._list_all(f"/organizations/{org_id}/fields", org_id):
            if f.get("name") == name and not f.get("archived"):
                return f
        return None

    def list_boundaries(self, org_id: str, field_id: str) -> List[Dict[str, Any]]:
        return self._list_all(f"/organizations/{org_id}/fields/{field_id}/boundaries", org_id)

    def list_map_layer_summaries(self, org_id: str, field_id: str, *, include_partial: bool = True) -> List[Dict[str, Any]]:
        suffix = "?includePartialSummaries=true" if include_partial else ""
        return self._list_all(f"/organizations/{org_id}/fields/{field_id}/mapLayerSummaries{suffix}", org_id)

    def list_map_layers(self, org_id: str, summary_id: str) -> List[Dict[str, Any]]:
        return self._list_all(f"/mapLayerSummaries/{summary_id}/mapLayers", org_id)

    def list_map_layer_file_resources(self, org_id: str, map_layer_id: str) -> List[Dict[str, Any]]:
        return self._list_all(f"/mapLayers/{map_layer_id}/fileResources", org_id)

    def list_field_operations(
        self, org_id: str, field_id: str, *, operation_type: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Lists Operations Center fieldOperations (e.g. Harvest) for a field."""
        suffix = f"?fieldOperationType={operation_type}" if operation_type else ""
        return self._list_all(f"/organizations/{org_id}/fields/{field_id}/fieldOperations{suffix}", org_id)

    def get_field_operation_measurements(self, org_id: str, operation_id: str) -> List[Dict[str, Any]]:
        """Lists measurementTypes (Harvest Monitor yield, fuel, SmartClean trash/loss) for an operation."""
        return self._list_all(f"/fieldOperations/{operation_id}/measurementTypes", org_id)

    def create_field(
        self,
        org_id: str,
        *,
        name: str,
        client_name: str,
        farm_name: str,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload = {
            "name": name,
            "farms": {"farms": [{"name": farm_name}]},
            "clients": {"clients": [{"name": client_name}]},
        }
        return self.request_json(
            "POST",
            f"/organizations/{org_id}/fields",
            org_id=org_id,
            access_token=access_token,
            json_body=payload,
        )

    def create_field_boundary(
        self,
        org_id: str,
        field_id: str,
        *,
        name: str,
        rings_lat_lon: List[List[float]],
        area_ha: float,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        points = [{"@type": "Point", "lat": float(lat), "lon": float(lon)} for lat, lon in rings_lat_lon]
        payload = {
            "name": name,
            "sourceType": "External",
            "active": True,
            "area": {"@type": "MeasurementAsDouble", "valueAsDouble": round(float(area_ha), 4), "unit": "ha"},
            "multipolygons": [
                {
                    "@type": "Polygon",
                    "rings": [{"@type": "Ring", "type": "exterior", "points": points}],
                }
            ],
        }
        return self.request_json(
            "POST",
            f"/organizations/{org_id}/fields/{field_id}/boundaries",
            org_id=org_id,
            access_token=access_token,
            json_body=payload,
        )

    def publish_map_layer_summary(
        self,
        org_id: str,
        field_id: str,
        *,
        title: str,
        layer_metadata: Dict[str, Any],
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        # Deere spec (developer.deere.com/dev-docs/map-layers): `links` (owningOrganization) and `title` are
        # required; `metadata` must be an array of {name, value} string pairs, not an object.
        metadata: List[Dict[str, str]] = []
        for key, value in layer_metadata.items():
            if key in ("title", "summary_text"):
                continue
            if isinstance(value, dict):
                for sub_key, sub_val in value.items():
                    metadata.append({"name": f"{key}.{sub_key}", "value": str(sub_val)})
            elif isinstance(value, (list, tuple)):
                metadata.append({"name": key, "value": json.dumps(value, separators=(",", ":"))})
            else:
                metadata.append({"name": key, "value": str(value)})
        payload = {
            "links": [
                {"rel": "owningOrganization", "uri": f"{self.config.api_base_url}/organizations/{org_id}"}
            ],
            "title": title,
            "text": layer_metadata.get("summary_text", ""),
            "metadata": metadata,
            "dateCreated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        return self.request_json(
            "POST",
            f"/organizations/{org_id}/fields/{field_id}/mapLayerSummaries",
            org_id=org_id,
            access_token=access_token,
            json_body=payload,
        )

    def _owning_org_link(self, org_id: str) -> List[Dict[str, str]]:
        return [{"rel": "owningOrganization", "uri": f"{self.config.api_base_url}/organizations/{org_id}"}]

    def create_map_layer(
        self,
        org_id: str,
        summary_id: str,
        *,
        title: str,
        text: str,
        metadata: List[Dict[str, str]],
        extent: Dict[str, float],
        legends: Dict[str, Any],
        sort_name: Optional[str] = None,
    ) -> Dict[str, Any]:
        """POST /mapLayerSummaries/{id}/mapLayers (Deere: title + extent required; returns Location)."""
        payload: Dict[str, Any] = {
            "links": self._owning_org_link(org_id),
            "title": title,
            "text": text,
            "metadata": metadata,
            "extent": extent,
            "legends": legends,
        }
        if sort_name:
            payload["sortName"] = sort_name
        return self.request_json(
            "POST", f"/mapLayerSummaries/{summary_id}/mapLayers", org_id=org_id, json_body=payload
        )

    def create_map_layer_file_resource(self, org_id: str, map_layer_id: str, *, filename: str) -> Dict[str, Any]:
        """POST /mapLayers/{id}/fileResources (reserves the slot; returns the file resource Location)."""
        payload = {
            "links": self._owning_org_link(org_id),
            "mimeType": "image/png",
            "metadata": [{"name": "filename", "value": filename}],
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        }
        return self.request_json(
            "POST", f"/mapLayers/{map_layer_id}/fileResources", org_id=org_id, json_body=payload
        )

    def upload_file_resource(
        self, org_id: str, file_id: str, data: bytes, *, content_type: str = "application/octet-stream"
    ) -> Dict[str, Any]:
        """PUT /fileResources/{id} with the raw PNG bytes (Deere: 204 No Content on success)."""
        return self.request_json(
            "PUT", f"/fileResources/{file_id}", org_id=org_id, raw_body=data, content_type=content_type
        )
