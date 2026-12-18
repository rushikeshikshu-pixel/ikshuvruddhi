import csv
import json
from unittest.mock import MagicMock

import pytest

from integrations.cnh_caneos import fleet_export as fx
from integrations.cnh_caneos.client import CNHFieldOpsClient
from integrations.cnh_caneos.config import CNHConfig, store_tokens

NS = 'xmlns="http://standards.iso.org/iso/15143/-3"'


def _xml_page(tag, items, nxt=False):
    links = '<Links><rel>self</rel><href>x</href></Links>' + ('<Links><rel>next</rel><href>y</href></Links>' if nxt else '')
    return f'<?xml version="1.0"?><{tag} {NS} snapshotTime="2026-12-15T00:00:00Z">{links}{items}</{tag}>'.encode()


def _resp(status, content=b"", body=None):
    r = MagicMock()
    r.status_code = status
    r.content = content if content else (json.dumps(body).encode() if body is not None else b"")
    r.text = r.content.decode(errors="ignore")
    r.headers = {}
    r.json.return_value = body if body is not None else {}
    return r


def _client(tmp_path, session):
    return CNHFieldOpsClient(config=CNHConfig(client_id="cid"), audit_dir=tmp_path, session=session)


FLEET = _xml_page("Fleet", '<Equipment><EquipmentHeader><OEMName>CASE IH</OEMName><Model>Puma</Model>'
                  '<EquipmentID>H1</EquipmentID><SerialNumber>VIN1</SerialNumber></EquipmentHeader>'
                  '<Location datetime="2026-12-14T10:00:00Z"><Latitude>19.3</Latitude><Longitude>74.9</Longitude></Location>'
                  '<CumulativeOperatingHours datetime="2026-12-14T10:00:00Z"><Hour>100.0</Hour></CumulativeOperatingHours>'
                  '</Equipment>')
LOC1 = _xml_page("LocationMessages", '<Location datetime="2026-12-13T23:30:00Z"><Latitude>19.30</Latitude><Longitude>74.90</Longitude><Altitude>500</Altitude></Location>', nxt=True)
LOC2 = _xml_page("LocationMessages", '<Location datetime="2026-12-14T01:00:00Z"><Latitude>19.31</Latitude><Longitude>74.91</Longitude></Location>')
OP1 = _xml_page("CumulativeOperatingHoursMessages", '<CumulativeOperatingHours datetime="2026-12-13T22:00:00Z"><Hour>100</Hour></CumulativeOperatingHours>'
                '<CumulativeOperatingHours datetime="2026-12-14T02:00:00Z"><Hour>103.5</Hour></CumulativeOperatingHours>'
                '<CumulativeOperatingHours datetime="2026-12-14T05:00:00Z"><Hour>104.0</Hour></CumulativeOperatingHours>')


def test_fleet_snapshot_and_series_paging(tmp_path, monkeypatch):
    monkeypatch.setenv("CNH_SUBSCRIPTION_KEY", "sub-secret")
    store_tokens("default", "tok-secret")
    s = MagicMock()
    s.request.side_effect = [_resp(200, FLEET), _resp(200, LOC1), _resp(200, LOC2)]
    c = _client(tmp_path, s)
    st, roots = c.fleet_snapshot()
    assert st == 200 and len(roots) == 1
    eq = fx.parse_fleet_snapshot(roots[0])
    assert eq[0]["vin"] == "VIN1" and eq[0]["operating_hours_cumulative"] == 100.0
    st, roots = c.fleet_series("VIN1", "Locations", "2026-12-13T00:00:00Z", "2026-12-15T00:00:00Z")
    assert st == 200 and len(roots) == 2
    urls = [a.args[1] for a in s.request.call_args_list]
    assert urls[0] == "https://stg.api-data.cnh.com/v1/Fleet/1"
    assert urls[1].endswith("/Fleet/Equipment/VIN1/Locations/2026-12-13T00:00:00Z/2026-12-15T00:00:00Z/1")
    assert urls[2].endswith("/Locations/2026-12-13T00:00:00Z/2026-12-15T00:00:00Z/2")
    assert s.request.call_args.kwargs["headers"]["Accept"] == "application/xml"
    rows = [r for root in roots for r in fx.parse_locations("VIN1", root)]
    assert [r["latitude"] for r in rows] == [19.30, 19.31] and rows[0]["altitude_m"] == 500.0
    log = c.audit_log_path.read_text()
    assert "tok-secret" not in log and "sub-secret" not in log


def test_fleet_tool_is_registered_read_only(tmp_path):
    from integrations.cnh_caneos import client as mod
    if not mod._BRIDGE:
        pytest.skip("ChidFlow bridge not available")
    _client(tmp_path, MagicMock())
    assert mod.POLICY_ENGINE.is_tool_registered("cnh_fleet_read")


def test_fleet_tool_refuses_writes(tmp_path):
    c = _client(tmp_path, MagicMock())
    with pytest.raises(PermissionError):
        c.request("POST", "/Fleet/1", tool="cnh_fleet_read")


def test_unknown_series_rejected(tmp_path):
    c = _client(tmp_path, MagicMock())
    with pytest.raises(ValueError):
        c.fleet_series("VIN1", "EngineCondition", "a", "b")


def test_operations_paging(tmp_path):
    s = MagicMock()
    s.request.side_effect = [
        _resp(200, body={"operationsByVehicles": [{"id": "o1", "vin": "VIN1"}], "pagination": {"totalPageCount": 2}}),
        _resp(200, body={"operationsByVehicles": [{"id": "o2", "vin": "VIN2", "fieldIds": ["f1"]}], "pagination": {"totalPageCount": 2}}),
    ]
    c = _client(tmp_path, s)
    st, items = c.operations_by_vehicle("C1", "2026-12-13T00:00:00Z", "2026-12-15T00:00:00Z")
    assert st == 200 and [i["id"] for i in items] == ["o1", "o2"]
    assert s.request.call_args.kwargs["params"]["pageNumber"] == 2
    rows = fx.operations_rows("C1", items)
    assert rows[1]["field_ids"] == "f1"


def test_export_tables(tmp_path):
    root = fx.parse_xml(OP1)
    series = {"VIN1": {"CumulativeOperatingHours": fx.parse_cumulative(root, "CumulativeOperatingHours")}}
    locs = fx.parse_locations("VIN1", fx.parse_xml(LOC1)) + fx.parse_locations("VIN1", fx.parse_xml(LOC2))
    summary = fx.export_machine_data(tmp_path, equipment=fx.parse_fleet_snapshot(fx.parse_xml(FLEET)),
                                     locations=locs, series_by_vin=series, operations=[])
    assert "cnh_machine_hours_daily.csv" in summary["files"]
    daily = list(csv.DictReader((tmp_path / "cnh_machine_hours_daily.csv").open()))
    by_day = {r["period_start_utc"]: r for r in daily}
    assert by_day["2026-12-14T00:00:00Z"]["operating_hours"] == "4.0"
    assert by_day["2026-12-14T00:00:00Z"]["location_samples"] == "1"
    hourly = list(csv.DictReader((tmp_path / "cnh_machine_hours_hourly.csv").open()))
    assert {r["period_start_utc"] for r in hourly} >= {"2026-12-14T02:00:00Z", "2026-12-14T05:00:00Z"}
    locs_csv = list(csv.DictReader((tmp_path / "cnh_machine_locations.csv").open()))
    assert len(locs_csv) == 2 and list(locs_csv[0].keys()) == fx.LOCATION_COLUMNS
