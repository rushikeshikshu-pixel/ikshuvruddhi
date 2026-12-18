# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/client.py
=================================
ChidFlow-guarded CNH FieldOps STAGING / PRODUCTION client, mirroring johndeere_caneos/client.py.

Every outbound HTTP call goes through ChidFlowExecutionGuard (policy check, just-in-time
$CREDENTIAL{...} injection, signed receipt) and is appended to an audit JSONL that never
contains tokens, the client secret or the subscription key. Each call must target the host of the
selected environment (staging by default); production writes need an explicit opt-in.
"""
from __future__ import annotations

import json
import os
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlencode

import requests

from integrations.cnh_caneos import config as cnh_config
from integrations.cnh_caneos.config import CNHConfig, assert_environment_url, get_cnh_config

try:  # ChidFlow bridge used by the Deere integration
    from ml.chidflow_bridge import CREDENTIAL_VAULT, EXECUTION_GUARD, POLICY_ENGINE  # type: ignore

    _BRIDGE = True
except Exception:  # pragma: no cover - bridge missing
    CREDENTIAL_VAULT = EXECUTION_GUARD = POLICY_ENGINE = None
    _BRIDGE = False

TOOL_OAUTH = "cnh_oauth_exchange"
TOOL_API = "cnh_api_sync"
TOOL_FLEET = "cnh_fleet_read"  # read-only: ISO 15143-3 Fleet telemetry + operationsByVehicle
FLEET_SERIES = ("Locations", "CumulativeOperatingHours", "CumulativeIdleHours",
                "CumulativeNonproductiveIdleHours", "Distance")
MAX_PAGES = 200
_SECRET_HEADER_NAMES = {"authorization", "ocp-apim-subscription-key"}


def _register_tools() -> None:
    if not _BRIDGE:
        return
    for tool in (TOOL_OAUTH, TOOL_API):
        try:
            if not POLICY_ENGINE.is_tool_registered(tool):
                # Same flow profile as the Deere tools: the shared graph in ml/chidflow_bridge only knows these nodes.
                POLICY_ENGINE.register_tool(tool, reads_from=["deere_sync_bundle"], writes_to=["deere_operations_center"])
        except Exception:
            pass
    try:
        # Read-only telemetry source: reads from the CaneOS bundle node, writes nowhere.
        if not POLICY_ENGINE.is_tool_registered(TOOL_FLEET):
            POLICY_ENGINE.register_tool(TOOL_FLEET, reads_from=["deere_sync_bundle"], writes_to=[])
    except Exception:
        pass


def _vault_put(name: str, value: str) -> bool:
    """Registers a secret in the ChidFlow CredentialVault, scoped to the CNH tools (Deere pattern)."""
    if not _BRIDGE or not value:
        return False
    if name.endswith("CLIENT_SECRET") or cnh_config.is_refresh_vault_key(name):
        tools = ["cnh_oauth_exchange"]
    elif name.endswith("SUBSCRIPTION_KEY"):
        tools = ["cnh_api_sync", "cnh_fleet_read"]
    else:
        tools = ["cnh_api_sync", "cnh_fleet_read"]
    CREDENTIAL_VAULT.register_secret(name, value, allowed_tools=tools, allowed_callers=["authenticated_mill_operator"])
    return True


class CNHFieldOpsClient:
    TOKEN_ORG_KEY = "default"
    CALLER_NODE = "authenticated_mill_operator"

    def __init__(self, config: Optional[CNHConfig] = None, audit_dir: Optional[Path] = None, session: Any = None):
        self.config = config or get_cnh_config()
        self.http = session or requests.Session()
        self.audit_dir = Path(audit_dir) if audit_dir else Path(self.config.audit_dir)
        self.audit_dir.mkdir(parents=True, exist_ok=True)
        self.audit_log_path = self.audit_dir / "api_audit_log.jsonl"
        self.last_status_code: Optional[int] = None
        self.last_receipt_id: str = ""
        self.token_expires_at: Optional[float] = None
        self.calls: List[Dict[str, Any]] = []  # [{method, endpoint, status}] for reports
        _register_tools()

    # ------------------------------------------------------- environment keys
    @property
    def environment(self) -> str:
        return self.config.environment

    @property
    def _access_key(self) -> str:
        return cnh_config.vault_token_key("access_token", self.TOKEN_ORG_KEY, self.environment)

    @property
    def _refresh_key(self) -> str:
        return cnh_config.vault_token_key("refresh_token", self.TOKEN_ORG_KEY, self.environment)

    @property
    def _client_secret_key(self) -> str:
        return cnh_config.vault_app_secret_key("CNH_CLIENT_SECRET", self.environment)

    @property
    def _subscription_key(self) -> str:
        return cnh_config.vault_app_secret_key("CNH_SUBSCRIPTION_KEY", self.environment)

    def _access_token(self) -> Optional[str]:
        return cnh_config.get_token(self.TOKEN_ORG_KEY, "access_token", environment=self.environment)

    def _refresh_token(self) -> Optional[str]:
        return cnh_config.get_token(self.TOKEN_ORG_KEY, "refresh_token", environment=self.environment)

    def _check_environment_guard(self, method: str, url: str) -> None:
        """Keeps API calls on the host of the selected environment; production writes need an explicit opt-in."""
        assert_environment_url(url, self.environment)
        if (self.environment == "production" and method.upper() not in ("GET", "HEAD")
                and not self.config.allow_production_writes):
            raise PermissionError(
                f"CNH PRODUCTION write blocked ({method.upper()} {url}); set CNH_ALLOW_PRODUCTION_WRITES=1 "
                "or pass --allow-production-writes to allow it.")

    # ------------------------------------------------------------------ guard
    def _guarded_http(self, tool_name: str, call, arguments: Dict[str, Any]):
        assert_environment_url(arguments.get("url", self.config.api_base_url), self.environment)
        timing: Dict[str, float] = {}

        def _timed(**kwargs: Any) -> Dict[str, Any]:
            t0 = time.perf_counter()
            resp = call(**kwargs)
            timing["ms"] = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"response": resp}

        if _BRIDGE:
            # The guard signs its arguments as JSON, so binary upload parts are replaced by name/size/sha256
            # in the policy input; the real bytes still go to the HTTP call through the closure.
            result = EXECUTION_GUARD.call(tool_name, _timed, _policy_view(arguments), caller_node=self.CALLER_NODE)
            receipt = result.receipt
            return result.value["response"], receipt, timing.get("ms", 0.0), True
        # Bridge unavailable: resolve placeholders locally so behaviour is testable, mark unguarded.
        resolved = _resolve_locally(arguments, self.environment)
        out = _timed(**resolved)
        return out["response"], None, timing.get("ms", 0.0), False

    def _record_audit(self, *, method: str, endpoint: str, status_code: Optional[int], latency_ms: float,
                      receipt: Any, guarded: bool, error: str = "") -> None:
        rid = ""
        pub = ""
        if receipt is not None:
            rid = str(getattr(receipt, "receipt_id", "") or (receipt.get("receipt_id", "") if isinstance(receipt, dict) else ""))
            pub = str(getattr(receipt, "public_key", "") or (receipt.get("public_key", "") if isinstance(receipt, dict) else ""))
        self.last_receipt_id = rid
        entry = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "environment": self.config.environment,
            "method": method.upper(),
            "endpoint": endpoint,
            "status_code": status_code,
            "latency_ms": latency_ms,
            "chidflow_guarded": guarded,
            "vaep_tool_name": getattr(receipt, "tool_name", "") or (TOOL_API if not endpoint.startswith("/oauth") else TOOL_OAUTH),
            "vaep_receipt_id": rid,
            "vaep_public_key": pub,
        }
        if error:
            entry["error"] = error[:300]
        with self.audit_log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
        self.calls.append({"method": method.upper(), "endpoint": endpoint, "status": status_code})

    # ------------------------------------------------------------------ oauth
    def authorization_url(self, state: Optional[str] = None) -> Tuple[str, str]:
        """Builds the consent URL (for the selected environment) a FieldOps (grower) user must open in a browser."""
        state = state or secrets.token_urlsafe(16)
        q = {
            "response_type": "code",
            "scope": self.config.scope,
            "state": state,
            "client_id": self.config.client_id,
            "redirect_uri": self.config.redirect_uri,
            "audience": self.config.audience,
            "connection": self.config.connection,
        }
        return f"{self.config.authorize_url}?{urlencode(q)}", state

    def _token_request(self, data: Dict[str, str], label: str) -> Dict[str, Any]:
        _vault_put(self._client_secret_key, os.environ.get("CNH_CLIENT_SECRET", ""))
        data = dict(data, client_id=self.config.client_id, client_secret=f"$CREDENTIAL{{{self._client_secret_key}}}")
        resp, receipt, ms, guarded = self._guarded_http(
            TOOL_OAUTH,
            lambda *, url, data, headers: self.http.post(url, data=data, headers=headers, timeout=30),
            {"url": self.config.token_url, "data": data,
             "headers": {"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"}},
        )
        self._record_audit(method="POST", endpoint=f"/oauth/token ({label})", status_code=resp.status_code,
                           latency_ms=ms, receipt=receipt, guarded=guarded)
        if resp.status_code != 200:
            raise RuntimeError(f"CNH token request ({label}) failed with HTTP {resp.status_code}.")
        tok = resp.json()
        access = tok.get("access_token", "")
        if not access:
            raise RuntimeError("CNH token response contained no access_token.")
        refresh = tok.get("refresh_token", "")
        cnh_config.store_tokens(self.TOKEN_ORG_KEY, access, refresh, environment=self.environment)
        _vault_put(self._access_key, access)
        if refresh:
            _vault_put(self._refresh_key, refresh)
        if tok.get("expires_in"):
            self.token_expires_at = time.time() + float(tok["expires_in"])
        try:
            from integrations.cnh_caneos import token_store

            token_store.save_tokens(self.TOKEN_ORG_KEY, access, refresh or (self._refresh_token() or ""),
                                    expires_at=self.token_expires_at, environment=self.environment)
        except Exception:
            pass
        return {"status": "OK", "http_status": resp.status_code, "expires_in": tok.get("expires_in"),
                "has_refresh_token": bool(refresh or self._refresh_token())}

    def exchange_authorization_code(self, code: str) -> Dict[str, Any]:
        return self._token_request(
            {"grant_type": "authorization_code", "code": code, "redirect_uri": self.config.redirect_uri}, "authorization_code")

    def refresh_access_token(self) -> Dict[str, Any]:
        refresh = self._refresh_token()
        if refresh:
            _vault_put(self._refresh_key, refresh)
        return self._token_request(
            {"grant_type": "refresh_token", "refresh_token": f"$CREDENTIAL{{{self._refresh_key}}}",
             "redirect_uri": self.config.redirect_uri}, "refresh_token")

    # ------------------------------------------------------------------ api
    def request(self, method: str, path: str, *, params: Optional[Dict[str, Any]] = None, json_body: Any = None,
                files: Any = None, data: Any = None, _retried: bool = False, accept: str = "application/json",
                tool: str = TOOL_API) -> Any:
        url = path if path.startswith("http") else f"{self.config.api_base_url}{path}"
        self._check_environment_guard(method, url)
        access = self._access_token()
        if access:
            _vault_put(self._access_key, access)
        _vault_put(self._subscription_key, os.environ.get("CNH_SUBSCRIPTION_KEY", ""))
        headers = {
            "Authorization": f"Bearer $CREDENTIAL{{{self._access_key}}}",
            "Ocp-Apim-Subscription-Key": f"$CREDENTIAL{{{self._subscription_key}}}",
            "Accept": accept,
        }
        if tool == TOOL_FLEET and method.upper() != "GET":
            raise PermissionError("cnh_fleet_read is read-only.")
        real_files = files
        resp, receipt, ms, guarded = self._guarded_http(
            tool,
            lambda *, method, url, headers, params, json_body, files, data: self.http.request(
                method, url, headers=headers, params=params, json=json_body, files=real_files, data=data, timeout=60),
            {"method": method.upper(), "url": url, "headers": headers, "params": params,
             "json_body": json_body, "files": files, "data": data},
        )
        self.last_status_code = resp.status_code
        err = ""
        if resp.status_code >= 400:
            try:
                err = resp.text or ""
            except Exception:
                err = ""
        self._record_audit(method=method, endpoint=path, status_code=resp.status_code, latency_ms=ms,
                           receipt=receipt, guarded=guarded, error=err)
        if resp.status_code == 401 and not _retried and self._refresh_token():
            self.refresh_access_token()
            return self.request(method, path, params=params, json_body=json_body, files=files, data=data,
                                _retried=True, accept=accept, tool=tool)
        return resp

    def get_json(self, path: str, **kw: Any) -> Tuple[int, Any]:
        resp = self.request("GET", path, **kw)
        try:
            body = resp.json() if resp.content else None
        except Exception:
            body = None
        return resp.status_code, body

    # Farm setup (read-only)
    def list_companies(self):
        return self.get_json("/companies")

    def company_overview(self, company_id: str):
        return self.get_json(f"/companies/{company_id}/overview")

    def user_profile(self):
        return self.get_json("/UserProfile")

    def list_growers(self, company_id: str):
        return self.get_json(f"/companies/{company_id}/growers")

    def list_farms(self, company_id: str, grower_id: str):
        return self.get_json(f"/companies/{company_id}/growers/{grower_id}/farms")

    def list_fields(self, company_id: str, farm_id: str):
        return self.get_json(f"/companies/{company_id}/farms/{farm_id}/fields")

    def list_boundaries(self, company_id: str, field_id: str):
        return self.get_json(f"/companies/{company_id}/fields/{field_id}/boundaries")

    def get_boundary(self, company_id: str, boundary_id: str):
        return self.get_json(f"/companies/{company_id}/boundaries/{boundary_id}")

    def list_files(self, company_id: str, **params: Any):
        return self.get_json(f"/companies/{company_id}/files", params=params or None)

    # ------------------------------------------------------- fleet telemetry (read-only, ISO 15143-3, XML)
    def _fleet_get(self, path: str, params: Optional[Dict[str, Any]] = None):
        return self.request("GET", path, params=params, accept="application/xml", tool=TOOL_FLEET)

    def _paged_xml(self, path_for_page, params: Optional[Dict[str, Any]] = None) -> Tuple[int, List[Any]]:
        """Follows ISO 15143-3 pageNumber paging until a page has no rel=next link (or is empty)."""
        from integrations.cnh_caneos import fleet_export as fx

        roots, page, status = [], 1, 0
        while page <= MAX_PAGES:
            resp = self._fleet_get(path_for_page(page), params)
            status = resp.status_code
            if status != 200 or not resp.content:
                break
            root = fx.parse_xml(resp.content)
            roots.append(root)
            if not fx.has_next_link(root):
                break
            page += 1
        return status, roots

    def fleet_snapshot(self, profile: Optional[str] = None) -> Tuple[int, List[Any]]:
        params = {"profile": profile} if profile else None
        return self._paged_xml(lambda p: f"/Fleet/{p}", params)

    def equipment_snapshot(self, vin: str, profile: Optional[str] = None) -> Tuple[int, List[Any]]:
        params = {"profile": profile} if profile else None
        resp = self._fleet_get(f"/Fleet/Equipment/{vin}", params)
        from integrations.cnh_caneos import fleet_export as fx

        return resp.status_code, ([fx.parse_xml(resp.content)] if resp.status_code == 200 and resp.content else [])

    def fleet_series(self, vin: str, series: str, start_utc: str, end_utc: str,
                     profile: Optional[str] = None) -> Tuple[int, List[Any]]:
        if series not in FLEET_SERIES:
            raise ValueError(f"Unknown Fleet series {series!r}")
        params = {"profile": profile} if profile else None
        return self._paged_xml(
            lambda p: f"/Fleet/Equipment/{vin}/{series}/{start_utc}/{end_utc}/{p}", params)

    def list_equipment(self):
        return self.get_json("/equipment")

    def _paged_json(self, path: str, params: Dict[str, Any]) -> Tuple[int, List[Dict[str, Any]]]:
        items: List[Dict[str, Any]] = []
        page, status = 1, 0
        while page <= MAX_PAGES:
            q = dict(params, pageNumber=page)
            resp = self.request("GET", path, params=q, tool=TOOL_FLEET)
            status = resp.status_code
            if status != 200:
                break
            try:
                body = resp.json() if resp.content else {}
            except Exception:
                body = {}
            batch = body.get("operationsByVehicles") or [] if isinstance(body, dict) else []
            items.extend(batch)
            pg = body.get("pagination") if isinstance(body, dict) else None
            total_pages = (pg or {}).get("totalPageCount") if isinstance(pg, dict) else None
            if not batch or (total_pages is not None and page >= int(total_pages)) or (total_pages is None and len(batch) == 0):
                break
            page += 1
        return status, items

    def operations_by_vehicle(self, company_id: str, start_utc: str, end_utc: str, page_size: int = 100):
        return self._paged_json(f"/companies/{company_id}/operationsByVehicle",
                                {"startDate": start_utc, "endDate": end_utc, "pageSize": page_size})

    def field_operations_by_vehicle(self, company_id: str, field_id: str, start_utc: str, end_utc: str,
                                    page_size: int = 100):
        return self._paged_json(f"/companies/{company_id}/fields/{field_id}/operationsByVehicle",
                                {"startDate": start_utc, "endDate": end_utc, "pageSize": page_size})

    # Writes (staging; production only with allow_production_writes). Boundaries can only be written by uploading a setup ZIP (ISOXML/CN1), processed manually in FieldOps.
    def upload_setup_file(self, company_id: str, zip_bytes: bytes, filename: str, file_type: str = "ISOXML"):
        if file_type not in {"ISOXML", "CN1"}:
            raise ValueError("Setup upload supports ISOXML or CN1.")
        return self.request("POST", f"/companies/{company_id}/files",
                            files={"file": (filename, zip_bytes, "application/zip")}, data={"fileType": file_type})

    def upload_prescription(self, company_id: str, zip_bytes: bytes, filename: str, meta: Dict[str, str]):
        return self.request("POST", f"/companies/{company_id}/prescriptionFile",
                            files={"file": (filename, zip_bytes, "application/zip")}, data=dict(meta))


def _policy_view(v: Any) -> Any:
    import hashlib

    if isinstance(v, (bytes, bytearray)):
        return {"bytes": len(v), "sha256": hashlib.sha256(bytes(v)).hexdigest()}
    if isinstance(v, dict):
        return {k: _policy_view(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_policy_view(x) for x in v]
    return v


def _resolve_locally(arguments: Dict[str, Any], environment: str = "staging") -> Dict[str, Any]:
    import re

    table = {
        cnh_config.vault_app_secret_key("CNH_CLIENT_SECRET", environment): os.environ.get("CNH_CLIENT_SECRET", ""),
        cnh_config.vault_app_secret_key("CNH_SUBSCRIPTION_KEY", environment): os.environ.get("CNH_SUBSCRIPTION_KEY", ""),
        cnh_config.vault_token_key("access_token", "default", environment):
            cnh_config.get_token("default", "access_token", environment=environment) or "",
        cnh_config.vault_token_key("refresh_token", "default", environment):
            cnh_config.get_token("default", "refresh_token", environment=environment) or "",
    }

    def sub(v: Any) -> Any:
        if isinstance(v, str):
            return re.sub(r"\$CREDENTIAL\{([^}]+)\}", lambda m: table.get(m.group(1), ""), v)
        if isinstance(v, dict):
            return {k: sub(x) for k, x in v.items()}
        return v

    return {k: sub(v) for k, v in arguments.items()}
