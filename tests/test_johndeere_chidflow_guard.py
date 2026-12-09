# -*- coding: utf-8 -*-
"""Guarded-call checks: Deere HTTP goes through ChidFlowExecutionGuard with just-in-time credential injection."""
import json
from unittest.mock import MagicMock

import pytest
from chidflow.models import AuditReceipt
from chidflow.proof import ClearinghouseSigner

from integrations.johndeere_caneos.client import DeereOperationsClient
from integrations.johndeere_caneos.config import DeereConfig, store_org_tokens
from ml.chidflow_bridge import CREDENTIAL_VAULT, ChidFlowPolicyDenied


def _client(tmp_path, session):
    cfg = DeereConfig(
        client_id="cid", environment="sandbox", api_base_url="https://sandboxapi.deere.com/platform",
        authorize_url="https://x/authorize", token_url="https://x/token",
        redirect_uri="http://localhost:9090/callback", scopes="ag1",
    )
    return DeereOperationsClient(config=cfg, audit_dir=tmp_path, session=session)


def test_guarded_call_injects_token_and_uses_guard_receipt(tmp_path):
    store_org_tokens("default", "unit-test-access-token-zzz")
    session = MagicMock()
    resp = MagicMock()
    resp.status_code = 200
    resp.content = b"{}"
    resp.headers = {}
    resp.json.return_value = {"values": []}
    session.request.return_value = resp
    deere = _client(tmp_path, session)
    deere.list_organizations()

    sent = session.request.call_args.kwargs["headers"]["Authorization"]
    assert sent == "Bearer unit-test-access-token-zzz"  # injected just in time by the vault
    entry = json.loads(deere.audit_log_path.read_text(encoding="utf-8").splitlines()[-1])
    assert entry["chidflow_guarded"] is True and entry["vaep_tool_name"] == "deere_api_sync"
    assert "unit-test-access-token-zzz" not in json.dumps(entry)
    assert entry["vaep_public_key"].startswith("ed25519:") and entry["vaep_receipt_id"].startswith("rcpt_")


def test_out_of_scope_tool_cannot_get_token(tmp_path):
    store_org_tokens("default", "unit-test-access-token-zzz")
    with pytest.raises(PermissionError):
        CREDENTIAL_VAULT.inject_credentials(
            "$CREDENTIAL{DEERE_ACCESS_TOKEN_default}", tool_name="some_other_tool", caller_node="authenticated_mill_operator"
        )


# --- Guarded refresh-token flow (mocked HTTP, no network, no real token files) ---------------------------------
import time as _time  # noqa: E402

import requests  # noqa: E402

from integrations.johndeere_caneos import token_store  # noqa: E402


def _resp(status, body=None, headers=None):
    r = requests.Response()
    r.status_code = status
    r._content = json.dumps(body).encode("utf-8") if body is not None else b""
    r.headers.update(headers or {})
    return r


def _refresh_setup(tmp_path, monkeypatch, request_responses):
    CREDENTIAL_VAULT.register_secret(
        "DEERE_CLIENT_SECRET", "unit-test-client-secret-qqq",
        allowed_tools=["deere_oauth_exchange", "deere_api_sync"], allowed_callers=["authenticated_mill_operator"],
    )
    store_org_tokens("default", "old-access-token-aaa", "old-refresh-token-rrr")
    saved = {}
    monkeypatch.setattr(
        token_store, "save_tokens",
        lambda org, access, refresh="", expires_in=None: saved.update(org=org, access=access, refresh=refresh, expires_in=expires_in),
    )
    session = MagicMock()
    session.request.side_effect = request_responses
    session.post.return_value = _resp(
        200, {"access_token": "new-access-token-bbb", "refresh_token": "new-refresh-token-sss", "expires_in": 43200}
    )
    return _client(tmp_path, session), session, saved


def test_401_triggers_guarded_refresh_then_single_retry(tmp_path, monkeypatch):
    deere, session, saved = _refresh_setup(
        tmp_path, monkeypatch, [_resp(401, {"errors": []}), _resp(200, {"values": [{"id": "1"}]})]
    )
    orgs = deere.list_organizations()
    assert orgs == [{"id": "1"}]
    assert session.request.call_count == 2
    # first call used the old token, the retry used the refreshed one (both injected just in time)
    assert session.request.call_args_list[0].kwargs["headers"]["Authorization"] == "Bearer old-access-token-aaa"
    assert session.request.call_args_list[1].kwargs["headers"]["Authorization"] == "Bearer new-access-token-bbb"
    post_data = session.post.call_args.kwargs["data"]
    assert post_data["grant_type"] == "refresh_token"
    assert post_data["refresh_token"] == "old-refresh-token-rrr"  # placeholder resolved by the guard, not by us
    assert post_data["client_secret"] == "unit-test-client-secret-qqq"
    # re-saved encrypted via token_store (mocked) with the rotated refresh token
    assert saved["access"] == "new-access-token-bbb" and saved["refresh"] == "new-refresh-token-sss"
    assert saved["expires_in"] == 43200
    log = deere.audit_log_path.read_text(encoding="utf-8")
    for secret in ("old-access-token-aaa", "new-access-token-bbb", "old-refresh-token-rrr", "new-refresh-token-sss",
                   "unit-test-client-secret-qqq"):
        assert secret not in log
    entries = [json.loads(line) for line in log.splitlines()]
    assert [e["status_code"] for e in entries] == [401, 200, 200]  # 401, refresh POST, retried call
    assert all(e["chidflow_guarded"] for e in entries)
    assert entries[1]["endpoint"].startswith("/oauth2/token")


def test_refresh_runs_before_call_when_token_near_expiry(tmp_path, monkeypatch):
    deere, session, saved = _refresh_setup(tmp_path, monkeypatch, [_resp(200, {"values": []})])
    deere.token_expires_at = _time.time() + 30  # inside the 300 s skew
    deere.list_organizations()
    assert session.post.call_count == 1 and session.request.call_count == 1
    assert session.request.call_args.kwargs["headers"]["Authorization"] == "Bearer new-access-token-bbb"
    assert deere.token_expires_at > _time.time() + 40000


def test_persistent_401_after_refresh_is_not_retried_forever(tmp_path, monkeypatch):
    deere, session, _ = _refresh_setup(tmp_path, monkeypatch, [_resp(401, {}), _resp(401, {})])
    with pytest.raises(requests.HTTPError):
        deere.list_organizations()
    assert session.request.call_count == 2 and session.post.call_count == 1
