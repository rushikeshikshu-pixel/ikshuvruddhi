import io
import json
import struct
import zipfile
from unittest.mock import MagicMock

import pytest

from integrations.cnh_caneos import token_store
from integrations.cnh_caneos.client import CNHFieldOpsClient
from integrations.cnh_caneos.config import CNHConfig, NotStagingError, assert_staging_url, store_tokens
from integrations.cnh_caneos.setup_export import build_isoxml_setup_zip, build_prescription_zip

PLOTS = [
    {"plot_id": 29076, "field_name": "G1", "boundary_rings_lat_lon": [[19.30, 74.90], [19.30, 74.91], [19.31, 74.91], [19.31, 74.90]], "ccs": 12.4, "priority": 1},
    {"plot_id": 23358, "field_name": "G2", "boundary_rings_lat_lon": [[19.32, 74.90], [19.32, 74.91], [19.33, 74.91]], "ccs": 11.1, "priority": 2},
    {"plot_id": 17827, "field_name": "G3", "boundary_rings_lat_lon": [[19.34, 74.90], [19.34, 74.91], [19.35, 74.91]], "ccs": 13.0, "priority": 3},
]


def _resp(status=200, body=None):
    r = MagicMock()
    r.status_code = status
    r.content = json.dumps(body if body is not None else {}).encode()
    r.text = r.content.decode()
    r.headers = {}
    r.json.return_value = body if body is not None else {}
    return r


def _client(tmp_path, session):
    return CNHFieldOpsClient(config=CNHConfig(client_id="cid"), audit_dir=tmp_path, session=session)


def test_staging_only():
    assert_staging_url("https://stg.api-data.cnh.com/v1/companies")
    for bad in ("https://api-data.cnh.com/v1/companies", "https://identity.cnhind.com/oauth/token"):
        with pytest.raises(NotStagingError):
            assert_staging_url(bad)
    with pytest.raises(NotStagingError):
        CNHConfig(api_base_url="https://api-data.cnh.com/v1")


def test_reads_send_auth_headers_and_audit_has_no_secrets(tmp_path, monkeypatch):
    monkeypatch.setenv("CNH_SUBSCRIPTION_KEY", "sub-key-secret-xyz")
    store_tokens("default", "access-token-secret-abc", "refresh-secret-def")
    s = MagicMock()
    s.request.return_value = _resp(200, {"companies": []})
    c = _client(tmp_path, s)
    status, body = c.list_companies()
    assert status == 200
    kw = s.request.call_args.kwargs
    assert s.request.call_args.args[1] == "https://stg.api-data.cnh.com/v1/companies"
    assert kw["headers"]["Authorization"] == "Bearer access-token-secret-abc"
    assert kw["headers"]["Ocp-Apim-Subscription-Key"] == "sub-key-secret-xyz"
    log = c.audit_log_path.read_text()
    for secret in ("access-token-secret-abc", "sub-key-secret-xyz", "refresh-secret-def"):
        assert secret not in log
    assert json.loads(log.splitlines()[-1])["endpoint"] == "/companies"


def test_farm_setup_paths(tmp_path):
    s = MagicMock()
    s.request.return_value = _resp(200, {})
    c = _client(tmp_path, s)
    c.company_overview("C")
    c.list_growers("C")
    c.list_farms("C", "G")
    c.list_fields("C", "F")
    c.list_boundaries("C", "FLD")
    c.get_boundary("C", "B")
    paths = [a.args[1].replace("https://stg.api-data.cnh.com/v1", "") for a in s.request.call_args_list]
    assert paths == ["/companies/C/overview", "/companies/C/growers", "/companies/C/growers/G/farms",
                     "/companies/C/farms/F/fields", "/companies/C/fields/FLD/boundaries", "/companies/C/boundaries/B"]


def test_refresh_grant(tmp_path, monkeypatch):
    monkeypatch.setenv("CNH_CLIENT_SECRET", "client-secret-qqq")
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path / "store")
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "store" / "tokens.enc")
    store_tokens("default", "old", "refresh-secret-def")
    s = MagicMock()
    s.post.return_value = _resp(200, {"access_token": "new-access", "refresh_token": "new-refresh", "expires_in": 3600})
    c = _client(tmp_path, s)
    out = c.refresh_access_token()
    assert out["status"] == "OK"
    data = s.post.call_args.kwargs["data"]
    assert data["grant_type"] == "refresh_token" and data["refresh_token"] == "refresh-secret-def"
    assert data["client_secret"] == "client-secret-qqq"
    assert s.post.call_args.args[0] == "https://stg.identity.cnhind.com/oauth/token"
    assert "client-secret-qqq" not in c.audit_log_path.read_text()
    assert "new-refresh" not in c.audit_log_path.read_text()


def test_401_triggers_refresh_once(tmp_path, monkeypatch):
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path / "store")
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "store" / "tokens.enc")
    store_tokens("default", "old", "refresh-secret-def")
    s = MagicMock()
    s.request.side_effect = [_resp(401, {}), _resp(200, {"ok": 1})]
    s.post.return_value = _resp(200, {"access_token": "new-access", "expires_in": 3600})
    c = _client(tmp_path, s)
    assert c.list_companies()[0] == 200
    assert s.request.call_count == 2 and s.post.call_count == 1


def test_authorization_url_is_staging():
    c = CNHFieldOpsClient.__new__(CNHFieldOpsClient)
    c.config = CNHConfig(client_id="cid", redirect_uri="http://localhost:3000/")
    url, state = c.authorization_url()
    assert url.startswith("https://stg.identity.cnhind.com/authorize?")
    assert "audience=https%3A%2F%2Fsandbox.api-data.cnh.com%2F" in url and "connection=STG-ADFS-CONN" in url


def test_token_store_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path)
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "tokens.enc")
    token_store.save_tokens("default", "a-secret", "r-secret")
    raw = (tmp_path / "tokens.enc").read_bytes()
    assert b"a-secret" not in raw and b"r-secret" not in raw
    meta = token_store.load_tokens_into_memory()
    assert meta["has_refresh_token"] is True and "a-secret" not in json.dumps(meta)


def test_isoxml_setup_zip():
    z = zipfile.ZipFile(io.BytesIO(build_isoxml_setup_zip(PLOTS)))
    xml = z.read("TASKDATA/TASKDATA.XML").decode()
    assert xml.count("<PFD ") == 3 and xml.count("<PNT ") == 4 + 5 + 4
    assert 'C="19.30000000" D="74.90000000"' in xml


def test_prescription_shapefile_zip():
    z = zipfile.ZipFile(io.BytesIO(build_prescription_zip(PLOTS, "priority", "PRIORITY")))
    assert set(z.namelist()) == {"prescription.shp", "prescription.shx", "prescription.dbf", "prescription.prj", "prescription.cpg"}
    shp = z.read("prescription.shp")
    assert struct.unpack(">i", shp[:4])[0] == 9994 and struct.unpack("<i", shp[32:36])[0] == 5
    assert len(shp) // 2 == struct.unpack(">i", shp[24:28])[0]
    dbf = z.read("prescription.dbf")
    assert struct.unpack("<I", dbf[4:8])[0] == 3 and dbf[32:40].rstrip(b"\x00") == b"PRIORITY"


def test_writes_use_multipart(tmp_path):
    s = MagicMock()
    s.request.return_value = _resp(201, {"fileId": "x"})
    c = _client(tmp_path, s)
    c.upload_setup_file("C", build_isoxml_setup_zip(PLOTS), "gangamai.zip")
    assert s.request.call_args.args[1].endswith("/companies/C/files")
    assert s.request.call_args.kwargs["data"] == {"fileType": "ISOXML"}
    c.upload_prescription("C", b"zip", "rx.zip", {"fieldId": "F"})
    assert s.request.call_args.args[1].endswith("/companies/C/prescriptionFile")


# ---------------------------------------------------------------- production switch prep
from pathlib import Path

from integrations.cnh_caneos import config as cnh_config
from integrations.cnh_caneos.config import assert_environment_url, get_cnh_config


@pytest.fixture(autouse=True)
def _clean_cnh_env(monkeypatch):
    for name in ("CNH_ENVIRONMENT", "CNH_ENV", "CNH_ALLOW_PRODUCTION_WRITES", "CNH_CONNECTION"):
        monkeypatch.delenv(name, raising=False)


def _prod_config(**kw):
    return CNHConfig(client_id="cid", environment="production", **kw)


def test_default_environment_is_staging():
    assert get_cnh_config().environment == "staging"
    assert CNHConfig().environment == "staging"
    cfg = get_cnh_config()
    assert cfg.api_base_url == "https://stg.api-data.cnh.com/v1"
    assert cfg.allow_production_writes is False


def test_cnh_env_alias_selects_production(monkeypatch):
    monkeypatch.setenv("CNH_ENV", "production")
    assert get_cnh_config().environment == "production"
    assert get_cnh_config(environment="staging").environment == "staging"  # explicit --env wins


def test_production_environment_selects_official_values(monkeypatch):
    monkeypatch.setenv("CNH_ENVIRONMENT", "production")
    cfg = get_cnh_config()
    assert cfg.environment == "production"
    assert cfg.api_base_url == "https://api-data.cnh.com/v1"
    assert cfg.authorize_url == "https://identity.cnhind.com/authorize"
    assert cfg.token_url == "https://identity.cnhind.com/oauth/token"
    assert cfg.revoke_url == "https://identity.cnhind.com/oauth/revoke"
    assert cfg.audience == "https://api-data.cnh.com/"
    assert cfg.connection == "PROD-ADFS-CONN"
    assert cnh_config.ENVIRONMENTS["production"]["connections"] == {"AG": "PROD-ADFS-CONN", "CE": "CNHI-OPENID-CON-PROD"}
    assert Path(cfg.audit_dir) == Path("outputs") / "cnh_production_app_4935"
    url, _ = CNHFieldOpsClient.__new__(CNHFieldOpsClient).authorization_url.__func__(
        type("C", (), {"config": cfg})())
    assert url.startswith("https://identity.cnhind.com/authorize?") and "connection=PROD-ADFS-CONN" in url


def test_unknown_environment_rejected(monkeypatch):
    with pytest.raises(ValueError):
        CNHConfig(environment="prod")
    monkeypatch.setenv("CNH_ENVIRONMENT", "sandbox")
    with pytest.raises(ValueError):
        get_cnh_config()
    with pytest.raises(ValueError):
        get_cnh_config(environment="live")


def test_host_guard_is_per_environment():
    assert_environment_url("https://stg.api-data.cnh.com/v1/companies", "staging")
    assert_environment_url("https://api-data.cnh.com/v1/companies", "production")
    assert_environment_url("https://identity.cnhind.com/oauth/token", "production")
    for bad in ("https://api-data.cnh.com/v1/companies", "https://identity.cnhind.com/oauth/token"):
        with pytest.raises(NotStagingError):
            assert_environment_url(bad, "staging")
    for bad in ("https://stg.api-data.cnh.com/v1/companies", "https://stg.identity.cnhind.com/oauth/token"):
        with pytest.raises(NotStagingError):
            assert_environment_url(bad, "production")
    with pytest.raises(NotStagingError):
        CNHConfig(environment="production", api_base_url="https://stg.api-data.cnh.com/v1")


def test_host_guard_blocks_cross_environment_requests(tmp_path):
    s = MagicMock()
    s.request.return_value = _resp(200, {})
    prod = CNHFieldOpsClient(config=_prod_config(), audit_dir=tmp_path / "p", session=s)
    with pytest.raises(NotStagingError):
        prod.request("GET", "https://stg.api-data.cnh.com/v1/companies")
    stg = _client(tmp_path / "s", s)
    with pytest.raises(NotStagingError):
        stg.request("GET", "https://api-data.cnh.com/v1/companies")
    assert s.request.call_count == 0


def test_production_token_store_is_separate_and_rejects_cross_environment(tmp_path, monkeypatch):
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path)
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "tokens.enc")
    token_store.save_tokens("default", "stg-access", "stg-refresh")
    token_store.save_tokens("default", "prod-access", "prod-refresh", environment="production")
    assert (tmp_path / "tokens.enc").exists()
    assert (tmp_path / "tokens.production.dpapi").exists()
    assert token_store.token_file("production").name == "tokens.production.dpapi"
    assert token_store.read_tokens("staging")["access_token"] == "stg-access"
    assert token_store.read_tokens("production")["access_token"] == "prod-access"
    # Misplaced file: production content copied over the staging file must not load as staging.
    (tmp_path / "tokens.enc").write_bytes((tmp_path / "tokens.production.dpapi").read_bytes())
    assert token_store.read_tokens("staging") is None
    with pytest.raises(RuntimeError):
        token_store.load_tokens_into_memory("staging")
    meta = token_store.load_tokens_into_memory("production")
    assert meta["environment"] == "production" and "prod-access" not in json.dumps(meta)
    assert cnh_config.get_token("default", environment="production") == "prod-access"
    assert cnh_config.get_token("default", environment="staging") != "prod-access"


def test_vault_keys_scoped_by_environment():
    assert cnh_config.vault_token_key("access_token", "default", "staging") == "CNH_ACCESS_TOKEN_default"
    assert cnh_config.vault_token_key("refresh_token", "default", "staging") == "CNH_REFRESH_TOKEN_default"
    assert cnh_config.vault_token_key("access_token", "default", "production") == "CNH_PRODUCTION_ACCESS_TOKEN_default"
    assert cnh_config.vault_app_secret_key("CNH_CLIENT_SECRET", "production") == "CNH_PRODUCTION_CLIENT_SECRET"
    store_tokens("default", "s-acc", "s-ref")
    store_tokens("default", "p-acc", "p-ref", environment="production")
    assert cnh_config.get_token("default") == "s-acc"
    assert cnh_config.get_token("default", environment="production") == "p-acc"


def test_production_writes_blocked_unless_allowed(tmp_path, monkeypatch):
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path / "store")
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "store" / "tokens.enc")
    s = MagicMock()
    s.request.return_value = _resp(200, {"companies": []})
    c = CNHFieldOpsClient(config=_prod_config(), audit_dir=tmp_path, session=s)
    assert c.list_companies()[0] == 200
    assert s.request.call_args.args[1] == "https://api-data.cnh.com/v1/companies"
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        with pytest.raises(PermissionError):
            c.request(method, "/companies/C/files")
    with pytest.raises(PermissionError):
        c.upload_setup_file("C", b"zip", "setup.zip")
    assert s.request.call_count == 1
    assert json.loads(c.audit_log_path.read_text().splitlines()[-1])["environment"] == "production"
    allowed = CNHFieldOpsClient(config=_prod_config(allow_production_writes=True), audit_dir=tmp_path, session=s)
    allowed.upload_setup_file("C", b"zip", "setup.zip")
    assert s.request.call_count == 2 and s.request.call_args.args[0] == "POST"
    assert s.request.call_args.kwargs["files"]["file"][1] == b"zip"


def test_production_oauth_exchange_and_refresh_still_work(tmp_path, monkeypatch):
    monkeypatch.setattr(token_store, "TOKEN_DIR", tmp_path / "store")
    monkeypatch.setattr(token_store, "TOKEN_FILE", tmp_path / "store" / "tokens.enc")
    monkeypatch.setenv("CNH_CLIENT_SECRET", "client-secret-qqq")
    s = MagicMock()
    s.post.return_value = _resp(200, {"access_token": "p-access", "refresh_token": "p-refresh", "expires_in": 3600})
    c = CNHFieldOpsClient(config=_prod_config(), audit_dir=tmp_path, session=s)
    assert c.exchange_authorization_code("code")["status"] == "OK"
    assert s.post.call_args.args[0] == "https://identity.cnhind.com/oauth/token"
    assert s.post.call_args.kwargs["data"]["client_secret"] == "client-secret-qqq"
    assert c.refresh_access_token()["status"] == "OK"
    assert s.post.call_args.kwargs["data"]["refresh_token"] == "p-refresh"
    assert (tmp_path / "store" / "tokens.production.dpapi").exists()
    assert not (tmp_path / "store" / "tokens.enc").exists()
    assert "p-refresh" not in c.audit_log_path.read_text()


def test_allow_production_writes_env_var(monkeypatch):
    monkeypatch.setenv("CNH_ENVIRONMENT", "production")
    assert get_cnh_config().allow_production_writes is False
    monkeypatch.setenv("CNH_ALLOW_PRODUCTION_WRITES", "yes")
    assert get_cnh_config().allow_production_writes is True
