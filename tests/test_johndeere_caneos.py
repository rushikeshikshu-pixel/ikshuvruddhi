# -*- coding: utf-8 -*-
"""Tests for CaneOS John Deere Operations Center Sandbox (Ticket 4703312) connector."""

import json
from pathlib import Path
from unittest.mock import MagicMock

from fastapi.testclient import TestClient

import backend_main
from chidflow.models import AuditReceipt
from chidflow.proof import ClearinghouseSigner
from integrations.johndeere_caneos.client import DeereOperationsClient
from integrations.johndeere_caneos.config import DeereConfig, resolve_vault_secret
from integrations.johndeere_caneos.exporter import (
    build_caneos_field_payloads,
    run_ticket_4703312_sync,
)
from ml.chidflow_bridge import AUTH_VERIFIER, CREDENTIAL_VAULT, ChidFlowPolicyDenied

client = TestClient(backend_main.app)


def test_pkce_oauth_and_vault_scrubbing(tmp_path):
    cfg = DeereConfig(
        client_id="deere-test-client-id",
        environment="sandbox",
        api_base_url="https://sandboxapi.deere.com/platform",
        authorize_url="https://signin.johndeere.com/oauth2/test/v1/authorize",
        token_url="https://signin.johndeere.com/oauth2/test/v1/token",
        redirect_uri="https://ikshuintelligence.com/api/deere/callback",
        scopes="ag1 ag2 ag3 offline_access",
    )
    CREDENTIAL_VAULT.register_secret(
        "DEERE_CLIENT_SECRET",
        "super-secret-deere-client-xyz",
        allowed_tools=["deere_oauth_exchange", "deere_api_sync"],
        allowed_callers=["authenticated_mill_operator", "caneos_deere_worker"],
    )

    mock_session = MagicMock()
    token_resp = MagicMock()
    token_resp.status_code = 200
    token_resp.headers = {"X-DEERE-CORRELATION-ID": "corr-oauth-1", "X-RateLimit-Remaining": "99"}
    token_resp.json.return_value = {
        "access_token": "deere-access-tok-123",
        "refresh_token": "deere-refresh-tok-456",
        "token_type": "Bearer",
        "expires_in": 43200,
    }
    mock_session.post.return_value = token_resp

    deere = DeereOperationsClient(config=cfg, audit_dir=tmp_path, session=mock_session)
    auth = deere.create_authorization_request(state="state-abc")
    assert "code_challenge=" in auth["authorize_url"]
    assert "code_challenge_method=S256" in auth["authorize_url"]

    res = deere.exchange_code_for_tokens("auth-code-999", state="state-abc", org_key="org1")
    assert res["status"] == "CONNECTED"
    assert resolve_vault_secret("DEERE_ACCESS_TOKEN_org1", tool_name="deere_api_sync") == "deere-access-tok-123"
    assert resolve_vault_secret("DEERE_REFRESH_TOKEN_org1", tool_name="deere_oauth_exchange") == "deere-refresh-tok-456"

    # ETag conditional caching test (200 then 304)
    get_200 = MagicMock()
    get_200.status_code = 200
    get_200.content = b'{"values":[{"id":"org1","name":"Gangamai Sandbox"}]}'
    get_200.headers = {"ETag": '"v1"', "X-DEERE-CORRELATION-ID": "corr-get-1"}
    get_200.json.return_value = {"values": [{"id": "org1", "name": "Gangamai Sandbox"}]}

    get_304 = MagicMock()
    get_304.status_code = 304
    get_304.content = b""
    get_304.headers = {"ETag": '"v1"', "X-DEERE-CORRELATION-ID": "corr-get-2"}

    mock_session.request.side_effect = [get_200, get_304]
    orgs_1 = deere.list_organizations(access_token="deere-access-tok-123")
    orgs_2 = deere.list_organizations(access_token="deere-access-tok-123")
    assert orgs_1 == orgs_2 == [{"id": "org1", "name": "Gangamai Sandbox"}]

    log_lines = deere.audit_log_path.read_text(encoding="utf-8").strip().splitlines()
    assert len(log_lines) == 3
    last_entry = json.loads(log_lines[-1])
    assert last_entry["cache_hit"] is True
    assert "super-secret-deere-client-xyz" not in json.dumps(log_lines)
    assert last_entry["vaep_public_key"].startswith("ed25519:")


def test_build_real_gangamai_3_map_layers_and_dry_run_bundle(tmp_path):
    payloads = build_caneos_field_payloads(max_plots=3)
    assert len(payloads) == 3
    for p in payloads:
        assert len(p["boundary_rings_lat_lon"]) >= 4
        assert len(p["map_layers"]) == 3
        keys = [layer["layer_key"] for layer in p["map_layers"]]
        assert keys == [
            "caneos_observed_canopy",
            "caneos_maturity_ccs",
            "caneos_harvest_priority",
        ]

    bundle = run_ticket_4703312_sync(org_id="gangamai-sandbox", max_plots=2, live=False, output_dir=tmp_path)
    assert bundle["ticket_id"] == "4703312"
    assert len(bundle["fields"]) == 2
    assert Path(bundle["fields"][0]["boundary_geojson"]).exists()
    assert (tmp_path / "ticket_4703312_readiness_bundle.json").exists()

    vaep = bundle["vaep_receipt"]
    receipt = AuditReceipt(**vaep)
    assert ClearinghouseSigner.verify_receipt_with_public_key(receipt) is True


def test_fastapi_deere_endpoints_and_guards(tmp_path, monkeypatch):
    # Never write staging files/bundles/sync state into the real outputs folder.
    import integrations.johndeere_caneos.exporter as exporter_mod

    monkeypatch.setattr(exporter_mod, "TICKET_4703312_DIR", tmp_path)
    r_status = client.get("/api/deere/status")
    assert r_status.status_code == 200
    assert r_status.json()["ticket_id"] == "4703312"

    # Unauthenticated sync must fail with 401
    r_unauth = client.post("/api/deere/sync_demo", json={"org_id": "sandbox-org", "max_plots": 2, "live": False})
    assert r_unauth.status_code == 401

    tok = AUTH_VERIFIER.issue_tenant_token("gangamai_mill")
    # Out-of-bounds max_plots (> 10) blocked by ChidFlowExecutionGuard
    r_oob = client.post(
        "/api/deere/sync_demo",
        headers={"Authorization": f"Bearer {tok}"},
        json={"org_id": "sandbox-org", "max_plots": 99, "live": False},
    )
    assert r_oob.status_code == 422

    # Untrusted caller taint blocked at Phi_t = 0
    r_taint = client.post(
        "/api/deere/sync_demo",
        headers={"Authorization": f"Bearer {tok}", "X-ChidFlow-Caller": "public_internet"},
        json={"org_id": "sandbox-org", "max_plots": 2, "live": False},
    )
    assert r_taint.status_code == 403

    # Valid authenticated dry-run succeeds and writes readiness bundle
    r_ok = client.post(
        "/api/deere/sync_demo",
        headers={"Authorization": f"Bearer {tok}"},
        json={"org_id": "sandbox-org", "max_plots": 2, "live": False},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["ticket_id"] == "4703312"
    assert len(r_ok.json()["fields"]) == 2

    # Status endpoint surfaces last VAEP receipt ID & incremental tracked plots
    r_status_after = client.get("/api/deere/status")
    assert r_status_after.status_code == 200
    status_json = r_status_after.json()
    assert status_json["last_vaep_receipt_id"]
    assert status_json["incremental_tracked_plots"] >= 2


def test_incremental_sync_skips_unchanged_and_syncs_changed(tmp_path):
    csv_path = tmp_path / "register.csv"
    csv_path.write_text(
        "Plot_ID,Farmer_Name,Village,Circle_Gut,Lat,Lon,Registered_Area_Ha,"
        "Remaining_Standing_Area_Ha,Remaining_Area_Fraction,optical_ndvi,optical_ndre,"
        "optical_lswi,s2_date_max,Pred_Delivered_CCS_pct,Mill_Delivered_Pol_pct,"
        "Factory_Delivered_Recovery_pct,Harvest_Maturity_Priority,Standing_Biomass_MT,"
        "Huff_Mill_Capture_Probability,prior_harvest_state\n"
        "101,Farmer A,Shevgaon,GANGAMAI,19.35,75.33,1.2,1.2,1.0,0.55,0.34,0.18,"
        "2026-11-24,10.5,15.2,9.5,Priority 1,90.0,0.6,STANDING_CANOPY\n"
        "102,Farmer B,Shevgaon,GANGAMAI,19.36,75.34,1.0,0.5,0.5,0.48,0.29,0.14,"
        "2026-11-24,10.1,14.8,9.1,Priority 2,45.0,0.5,PARTIAL_HARVEST\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "out"
    first = run_ticket_4703312_sync(
        org_id="sandbox-org",
        max_plots=3,
        live=False,
        incremental=True,
        output_dir=out_dir,
        register_csv=csv_path,
    )
    assert len(first["fields"]) == 2
    assert first["incremental_tracked_plots"] == 2

    # Second incremental run with identical register should skip both plots
    second = run_ticket_4703312_sync(
        org_id="sandbox-org",
        max_plots=3,
        live=False,
        incremental=True,
        output_dir=out_dir,
        register_csv=csv_path,
    )
    assert len(second["fields"]) == 0

    # Update plot 102 satellite pass & harvest state -> incremental run picks up only plot 102
    csv_path.write_text(
        "Plot_ID,Farmer_Name,Village,Circle_Gut,Lat,Lon,Registered_Area_Ha,"
        "Remaining_Standing_Area_Ha,Remaining_Area_Fraction,optical_ndvi,optical_ndre,"
        "optical_lswi,s2_date_max,Pred_Delivered_CCS_pct,Mill_Delivered_Pol_pct,"
        "Factory_Delivered_Recovery_pct,Harvest_Maturity_Priority,Standing_Biomass_MT,"
        "Huff_Mill_Capture_Probability,prior_harvest_state\n"
        "101,Farmer A,Shevgaon,GANGAMAI,19.35,75.33,1.2,1.2,1.0,0.55,0.34,0.18,"
        "2026-11-24,10.5,15.2,9.5,Priority 1,90.0,0.6,STANDING_CANOPY\n"
        "102,Farmer B,Shevgaon,GANGAMAI,19.36,75.34,1.0,0.0,0.0,0.22,0.15,0.05,"
        "2026-11-29,10.1,14.8,9.1,Priority 2,0.0,0.5,HARVESTED_BARE\n",
        encoding="utf-8",
    )
    third = run_ticket_4703312_sync(
        org_id="sandbox-org",
        max_plots=3,
        live=False,
        incremental=True,
        output_dir=out_dir,
        register_csv=csv_path,
    )
    assert [f["plot_id"] for f in third["fields"]] == [102]


def test_deere_export_enforces_chidflow_bounds_and_provenance(tmp_path):
    import pytest

    with pytest.raises(ChidFlowPolicyDenied):
        run_ticket_4703312_sync(
            org_id="sandbox-org",
            max_plots=99,
            live=False,
            output_dir=tmp_path,
        )

    bundle = run_ticket_4703312_sync(
        org_id="sandbox-org",
        max_plots=2,
        live=False,
        output_dir=tmp_path,
    )
    assert bundle["chidflow_security"]["phi_t"] == 0
    assert bundle["chidflow_security"]["policy_allowed"] is True
    receipt = AuditReceipt(**bundle["vaep_receipt"])
    assert ClearinghouseSigner.verify_receipt_with_public_key(receipt) is True


# --- Map layer images + upload flow (mocked HTTP) -------------------------------------------------------------
def test_map_layer_png_and_specs_use_real_plot_values():
    import io

    from PIL import Image

    from integrations.johndeere_caneos.map_layers import build_layer_spec, render_png

    ring = [[19.2490, 75.8755], [19.2490, 75.8768], [19.2499, 75.8768], [19.2499, 75.8755], [19.2490, 75.8755]]
    item = {"plot_id": 1, "boundary_rings_lat_lon": ring}
    layers = [
        {"layer_key": "caneos_observed_canopy", "title": "L1", "summary_text": "s", "metrics": {"optical_ndvi": 0.52}},
        {"layer_key": "caneos_maturity_ccs", "title": "L2", "summary_text": "s",
         "metrics": {"predicted_ccs_pct": 11.2, "ccs_uncertainty_margin": 0.62}},
        {"layer_key": "caneos_harvest_priority", "title": "L3", "summary_text": "s", "metrics": {"harvest_priority": "Priority 2"}},
    ]
    specs = [build_layer_spec(item, layer, i) for i, layer in enumerate(layers)]
    assert specs[0]["color_hex"] == "#f59e0b"  # NDVI 0.52 is in the 0.45-0.60 class
    assert sum(r["percent"] for r in specs[0]["legends"]["ranges"]) == 100.0
    assert specs[1]["legends"]["ranges"][0]["minimum"] == 10.58 and specs[1]["legends"]["ranges"][0]["maximum"] == 11.82
    assert specs[2]["legends"]["ranges"][0]["minimum"] == 2.0
    assert specs[0]["extent"] == {"minimumLatitude": 19.249, "maximumLatitude": 19.2499,
                                  "minimumLongitude": 75.8755, "maximumLongitude": 75.8768}
    png = render_png(ring, specs[0]["color_hex"])
    img = Image.open(io.BytesIO(png))
    assert img.format == "PNG" and img.mode == "RGBA" and max(img.size) == 512
    assert img.getpixel((img.size[0] // 2, img.size[1] // 2)) == (245, 158, 11, 255)


def test_upload_file_resource_sends_raw_bytes_guarded(tmp_path):

    from integrations.johndeere_caneos.client import DeereOperationsClient as _C
    from integrations.johndeere_caneos.config import DeereConfig as _Cfg, store_org_tokens as _store

    _store("default", "unit-test-access-token-zzz")
    session = MagicMock()
    resp = MagicMock()
    resp.status_code = 204
    resp.content = b""
    resp.headers = {}
    session.request.return_value = resp
    cfg = _Cfg(client_id="cid", environment="sandbox", api_base_url="https://sandboxapi.deere.com/platform",
               authorize_url="https://x/a", token_url="https://x/t", redirect_uri="http://localhost:9090/callback", scopes="ag3")
    deere = _C(config=cfg, audit_dir=tmp_path, session=session)
    png = b"\x89PNG\r\n\x1a\nfake-bytes"
    deere.upload_file_resource("10679060", "file-1", png)
    kwargs = session.request.call_args.kwargs
    assert session.request.call_args.args[:2] == ("PUT", "https://sandboxapi.deere.com/platform/fileResources/file-1")
    assert kwargs["data"] == png and kwargs["json"] is None
    assert kwargs["headers"]["Content-Type"] == "application/octet-stream"
    entry = json.loads(deere.audit_log_path.read_text(encoding="utf-8").splitlines()[-1])
    assert entry["method"] == "PUT" and entry["status_code"] == 204 and entry["chidflow_guarded"] is True


# --- Sandbox default / explicit production selection / token-store separation / production write rails ---------
import os as _os  # noqa: E402
import pytest  # noqa: E402

from integrations.johndeere_caneos import token_store as _ts  # noqa: E402
from integrations.johndeere_caneos import run_map_layers as _rml  # noqa: E402
from integrations.johndeere_caneos.config import get_deere_config as _get_cfg  # noqa: E402

_ENV_VARS = ("DEERE_ENVIRONMENT", "DEERE_ENV", "DEERE_API_BASE_URL", "DEERE_ALLOW_PRODUCTION_WRITES")


@pytest.fixture
def clean_env(monkeypatch):
    for k in _ENV_VARS:
        monkeypatch.delenv(k, raising=False)
    return monkeypatch


def test_sandbox_is_default(clean_env):
    cfg = _get_cfg()
    assert cfg.environment == "sandbox"
    assert cfg.api_base_url == "https://sandboxapi.deere.com/platform"


def test_explicit_production_switches_endpoints(clean_env):
    clean_env.setenv("DEERE_ENVIRONMENT", "production")
    cfg = _get_cfg()
    assert cfg.environment == "production"
    assert cfg.api_base_url == "https://partnerapi.deere.com/platform"
    clean_env.delenv("DEERE_ENVIRONMENT")
    clean_env.setenv("DEERE_ENV", "production")  # alias
    assert _get_cfg().api_base_url == "https://partnerapi.deere.com/platform"


def test_environment_and_api_host_must_match(clean_env):
    import pytest as _pytest

    clean_env.setenv("DEERE_API_BASE_URL", "https://partnerapi.deere.com/platform")  # sandbox default + prod URL
    with _pytest.raises(ValueError):
        _get_cfg()
    clean_env.setenv("DEERE_ENVIRONMENT", "staging")
    with _pytest.raises(ValueError):
        _get_cfg()


def _fake_crypt(monkeypatch, tmp_path):
    monkeypatch.setattr(_ts, "_crypt", lambda data, protect: data)
    monkeypatch.setattr(_ts, "TOKEN_DIR", tmp_path)
    monkeypatch.setattr(_ts, "TOKEN_FILE", tmp_path / "tokens.dpapi")
    monkeypatch.setattr(_ts, "PRODUCTION_TOKEN_FILE", tmp_path / "tokens.production.dpapi")
    monkeypatch.setattr(_ts, "LEGACY_PLAINTEXT_FILE", tmp_path / "tokens.json")


def test_sandbox_and_production_token_stores_are_separate(clean_env, tmp_path):
    _fake_crypt(clean_env, tmp_path)
    _ts.save_tokens("default", "sbx-access", "sbx-refresh")
    clean_env.setenv("DEERE_ENVIRONMENT", "production")
    with pytest.raises(RuntimeError):  # production never falls back to the sandbox token file
        _ts.load_tokens_into_vault()
    _ts.save_tokens("default", "prod-access", "prod-refresh")
    assert (tmp_path / "tokens.dpapi").exists() and (tmp_path / "tokens.production.dpapi").exists()
    assert _ts._read("sandbox")["access_token"] == "sbx-access"
    assert _ts._read("production")["access_token"] == "prod-access"
    meta = _ts.load_tokens_into_vault()
    assert meta["environment"] == "production"
    assert resolve_vault_secret("DEERE_PRODUCTION_ACCESS_TOKEN_default") == "prod-access"
    clean_env.delenv("DEERE_ENVIRONMENT")
    meta = _ts.load_tokens_into_vault()
    assert meta["environment"] == "sandbox"
    assert resolve_vault_secret("DEERE_ACCESS_TOKEN_default") == "sbx-access"


def _prod_client(tmp_path, environment):
    cfg = DeereConfig(
        client_id="cid", environment=environment,
        api_base_url=("https://partnerapi.deere.com/platform" if environment == "production"
                      else "https://sandboxapi.deere.com/platform"),
        authorize_url="https://x/a", token_url="https://x/t", redirect_uri="http://localhost:9090/callback", scopes="ag3",
    )
    session = MagicMock()
    return DeereOperationsClient(config=cfg, audit_dir=tmp_path, session=session), session


def test_production_writes_blocked_without_opt_in(clean_env, tmp_path):
    deere, session = _prod_client(tmp_path, "production")
    with pytest.raises(PermissionError):
        deere.request_json("POST", "/organizations/1/fields", org_id="1", json_body={})
    session.request.assert_not_called()


def test_production_writes_allowed_with_opt_in_and_sandbox_unaffected(clean_env, tmp_path):
    clean_env.setenv("DEERE_ALLOW_PRODUCTION_WRITES", "1")
    deere, session = _prod_client(tmp_path, "production")
    deere._check_environment_guard("POST", "https://partnerapi.deere.com/platform/organizations/1/fields")
    with pytest.raises(PermissionError):  # production client must not send tokens to the sandbox host
        deere._check_environment_guard("GET", "https://sandboxapi.deere.com/platform/organizations")
    sbx, _ = _prod_client(tmp_path, "sandbox")
    clean_env.delenv("DEERE_ALLOW_PRODUCTION_WRITES")
    sbx._check_environment_guard("POST", "https://sandboxapi.deere.com/platform/organizations/1/fields")


def test_exporter_production_live_requires_opt_in_and_org(clean_env, tmp_path):
    clean_env.setenv("DEERE_ENVIRONMENT", "production")
    with pytest.raises(PermissionError):
        run_ticket_4703312_sync(org_id="123", max_plots=1, live=True, output_dir=tmp_path)
    clean_env.setenv("DEERE_ALLOW_PRODUCTION_WRITES", "1")
    with pytest.raises(ValueError):
        run_ticket_4703312_sync(org_id="sandbox-org", max_plots=1, live=True, output_dir=tmp_path)
    bundle = run_ticket_4703312_sync(org_id="sandbox-org", max_plots=1, live=False, output_dir=tmp_path)
    assert bundle["mode"] == "DRY_RUN"


def test_map_layers_production_target_requires_org_and_uses_separate_state(clean_env, tmp_path, monkeypatch):
    monkeypatch.setattr(_rml, "STATE_DIR", tmp_path)
    with pytest.raises(SystemExit):
        _rml.configure_target("production", "")
    _rml.configure_target("production", "555")
    assert _rml.ORG_ID == "555"
    assert _rml.RESULTS.name == "maplayer_results.production.json"
    _rml.configure_target("sandbox", "")
    assert _rml.ORG_ID == _rml.SANDBOX_ORG_ID == "10679060"
    assert _rml.RESULTS.name == "maplayer_results.json"
