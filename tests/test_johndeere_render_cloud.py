# -*- coding: utf-8 -*-
"""Cloud/Render readiness for the CaneOS John Deere connector: encrypted cross-platform token store,
random single-use OAuth state with /callback validation, and a cloud-safe audit log directory.
No network calls to Deere or Supabase are made."""
import json
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from integrations.johndeere_caneos import routes as routes_mod
from integrations.johndeere_caneos import token_store as ts
from integrations.johndeere_caneos.client import DeereOperationsClient
from integrations.johndeere_caneos.config import DeereConfig, resolve_audit_log_dir, resolve_vault_secret
from ml.chidflow_bridge import CREDENTIAL_VAULT

_CLOUD_VARS = (
    "DEERE_ENVIRONMENT", "DEERE_ENV", "DEERE_API_BASE_URL", "DEERE_TOKEN_ENC_KEY", "DEERE_TOKEN_STORE_DIR",
    "DEERE_AUDIT_LOG_DIR", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY",
)


@pytest.fixture
def cloud_env(monkeypatch, tmp_path):
    for k in _CLOUD_VARS:
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("DEERE_TOKEN_ENC_KEY", "unit-test-passphrase-not-a-secret")
    monkeypatch.setenv("DEERE_TOKEN_STORE_DIR", str(tmp_path / "store"))
    return monkeypatch


def _register_client_secret():
    CREDENTIAL_VAULT.register_secret(
        "DEERE_CLIENT_SECRET", "unit-test-client-secret-qqq",
        allowed_tools=["deere_oauth_exchange", "deere_api_sync"], allowed_callers=["authenticated_mill_operator"],
    )


def _cfg(environment="sandbox"):
    return DeereConfig(
        client_id="cid", environment=environment,
        api_base_url=("https://partnerapi.deere.com/platform" if environment == "production"
                      else "https://sandboxapi.deere.com/platform"),
        authorize_url="https://x/a", token_url="https://x/t",
        redirect_uri="https://ikshuvruddhi.onrender.com/api/deere/callback", scopes="ag1 org1 offline_access",
    )


# --- encrypted token store ---------------------------------------------------------------------------------
def test_cloud_file_backend_round_trip_is_encrypted_and_keyed(cloud_env):
    assert ts.backend() == "file"
    ts.save_tokens("default", "sbx-access-aaa", "sbx-refresh-bbb", expires_in=3600)
    path = ts.cloud_token_file("sandbox", "default")
    assert path.exists()
    blob = path.read_bytes()
    assert b"sbx-access-aaa" not in blob and b"sbx-refresh-bbb" not in blob
    meta = ts.load_tokens_into_vault()
    assert meta["backend"] == "file" and meta["environment"] == "sandbox"
    assert resolve_vault_secret("DEERE_ACCESS_TOKEN_default", tool_name="deere_api_sync") == "sbx-access-aaa"


def test_cloud_store_rejects_cross_environment_tokens(cloud_env):
    ts.save_tokens("default", "sbx-access-aaa", "sbx-refresh-bbb")
    cloud_env.setenv("DEERE_ENVIRONMENT", "production")
    with pytest.raises(RuntimeError):  # production never sees the sandbox record
        ts.load_tokens_into_vault()
    ts.save_tokens("default", "prod-access-ccc", "prod-refresh-ddd")
    assert ts.cloud_token_file("production", "default").exists()
    assert ts.load_tokens_into_vault()["environment"] == "production"
    # A sandbox record copied into the production slot is refused by the embedded environment tag.
    ts.cloud_token_file("production", "default").write_bytes(ts.cloud_token_file("sandbox", "default").read_bytes())
    with pytest.raises(RuntimeError, match="refusing"):
        ts.load_tokens_into_vault()
    cloud_env.delenv("DEERE_ENVIRONMENT")
    assert ts.load_tokens_into_vault()["environment"] == "sandbox"
    assert resolve_vault_secret("DEERE_ACCESS_TOKEN_default", tool_name="deere_api_sync") == "sbx-access-aaa"


def test_cloud_store_wrong_key_fails_closed(cloud_env):
    ts.save_tokens("default", "sbx-access-aaa")
    cloud_env.setenv("DEERE_TOKEN_ENC_KEY", "a-different-passphrase")
    with pytest.raises(RuntimeError, match="decryption failed"):
        ts.load_tokens_into_vault()


def test_supabase_backend_round_trip_and_env_isolation(cloud_env, monkeypatch):
    cloud_env.setenv("SUPABASE_URL", "https://example.supabase.co")
    cloud_env.setenv("SUPABASE_SERVICE_ROLE_KEY", "unit-test-service-role")
    assert ts.backend() == "supabase"
    table = {}

    def fake_request(method, *, params=None, body=None, prefer=""):
        if method == "POST":
            table[(body["environment"], body["org_key"])] = body["ciphertext"]
            assert "unit-test-service-role" not in json.dumps(body)
            return None
        env = params["environment"][3:]
        org = params["org_key"][3:]
        ct = table.get((env, org))
        return [{"ciphertext": ct}] if ct else []

    monkeypatch.setattr(ts, "_supabase_request", fake_request)
    ts.save_tokens("default", "prod-access-ccc", "prod-refresh-ddd")
    assert b"prod-access-ccc" not in table[("sandbox", "default")].encode()
    assert ts.load_tokens_into_vault()["backend"] == "supabase"
    cloud_env.setenv("DEERE_ENVIRONMENT", "production")
    with pytest.raises(RuntimeError):
        ts.load_tokens_into_vault()


def test_windows_without_enc_key_keeps_dpapi(monkeypatch, tmp_path):
    for k in _CLOUD_VARS:
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(ts, "_is_windows", lambda: True)
    assert ts.backend() == "dpapi"
    monkeypatch.setattr(ts, "_is_windows", lambda: False)
    assert ts.backend() == "none"


# --- OAuth state -------------------------------------------------------------------------------------------
def test_state_is_random_and_recorded():
    deere = DeereOperationsClient(config=_cfg(), audit_dir=Path(ts.cloud_dir()))
    a = deere.create_authorization_request()
    b = deere.create_authorization_request()
    assert a["state"] != b["state"]
    assert not a["state"].startswith("caneos_") and len(a["state"]) >= 40
    rec = deere._pkce_pending[a["state"]]
    assert rec["verifier"] == a["code_verifier"] and rec["environment"] == "sandbox" and rec["created_at"] <= time.time()


@pytest.fixture
def api(cloud_env, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    _register_client_secret()
    cloud_env.setenv("DEERE_CLIENT_ID", "cid")
    cloud_env.setenv("DEERE_CLIENT_SECRET", "unit-test-client-secret-qqq")
    session = MagicMock()
    resp = MagicMock()
    resp.status_code = 200
    resp.headers = {}
    resp.json.return_value = {"access_token": "cb-access-eee", "refresh_token": "cb-refresh-fff",
                              "token_type": "Bearer", "expires_in": 43200}
    session.post.return_value = resp
    client = DeereOperationsClient(config=_cfg(), audit_dir=tmp_path, session=session)
    monkeypatch.setattr(routes_mod, "_client", client)
    monkeypatch.setattr(routes_mod, "_tokens_loaded_for", "sandbox")
    return TestClient(routes_mod.create_app()), client, session


def _new_state(client):
    return client.create_authorization_request()["state"]


def test_callback_rejects_missing_unknown_expired_and_replayed_state(api):
    tc, client, session = api
    assert tc.get("/api/deere/callback", params={"code": "c"}).status_code == 400
    assert tc.get("/api/deere/callback", params={"code": "c", "state": "never-issued"}).status_code == 400
    expired = _new_state(client)
    client._pkce_pending[expired]["created_at"] -= client.STATE_TTL_SECONDS + 1
    r = tc.get("/api/deere/callback", params={"code": "c", "state": expired})
    assert r.status_code == 400 and "expired" in r.json()["detail"]
    session.post.assert_not_called()

    good = _new_state(client)
    r = tc.get("/api/deere/callback", params={"code": "auth-code", "state": good})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "CONNECTED" and body["persisted_encrypted"] is True
    assert "cb-access-eee" not in r.text and "cb-refresh-fff" not in r.text
    sent = session.post.call_args.kwargs["data"]
    assert sent["code_verifier"]
    # tokens persisted encrypted, and survive a "restart" (fresh vault load)
    blob = ts.cloud_token_file("sandbox", "default").read_bytes()
    assert b"cb-access-eee" not in blob
    assert ts.load_tokens_into_vault()["org_key"] == "default"
    assert resolve_vault_secret("DEERE_ACCESS_TOKEN_default", tool_name="deere_api_sync") == "cb-access-eee"
    # single use: replay rejected
    assert tc.get("/api/deere/callback", params={"code": "auth-code", "state": good}).status_code == 400


def test_callback_rejects_state_from_other_environment(api):
    tc, client, session = api
    st = _new_state(client)
    client._pkce_pending[st]["environment"] = "production"
    assert tc.get("/api/deere/callback", params={"code": "c", "state": st}).status_code == 400
    session.post.assert_not_called()


# --- audit log dir -----------------------------------------------------------------------------------------
def test_audit_log_dir_env_override_and_fallback(monkeypatch, tmp_path):
    from integrations.johndeere_caneos import config as config_mod

    monkeypatch.setenv("DEERE_AUDIT_LOG_DIR", str(tmp_path / "custom"))
    assert resolve_audit_log_dir() == tmp_path / "custom"

    blocker = tmp_path / "not_a_dir"
    blocker.write_text("x")
    monkeypatch.setattr(config_mod, "TICKET_4703312_DIR", blocker / "outputs")  # cannot be created
    monkeypatch.setattr(config_mod, "CLOUD_FALLBACK_DIR", tmp_path / "fallback")
    monkeypatch.delenv("DEERE_AUDIT_LOG_DIR")
    assert resolve_audit_log_dir() == tmp_path / "fallback"
    monkeypatch.setenv("DEERE_AUDIT_LOG_DIR", str(blocker / "override"))  # unwritable override also falls back
    assert resolve_audit_log_dir() == tmp_path / "fallback"
    monkeypatch.delenv("DEERE_AUDIT_LOG_DIR")
    deere = DeereOperationsClient(config=_cfg())
    assert deere.audit_log_path.parent == tmp_path / "fallback"
