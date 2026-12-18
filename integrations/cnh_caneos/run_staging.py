# -*- coding: utf-8 -*-
"""
Smoke test for CNH FieldOps (CaneOS, App ID 4935). Staging by default; --env production selects production.
Never prints secrets.

  python -m integrations.cnh_caneos.run_staging check     # env var presence (names only) + stored token metadata
  python -m integrations.cnh_caneos.run_staging auth-url  # prints the consent URL (contains client_id, no secret)
  python -m integrations.cnh_caneos.run_staging exchange --redirect-url "<callback url with ?code=...>"
  python -m integrations.cnh_caneos.run_staging read      # refresh + companies/overview/fields/boundaries
  python -m integrations.cnh_caneos.run_staging write --company <id> [--apply]   # dry run unless --apply
  python -m integrations.cnh_caneos.run_staging --env production <cmd> ...   # production (explicit only)
  python -m integrations.cnh_caneos.run_staging fleet --start 2026-12-08T00:00:00Z --end 2026-12-15T00:00:00Z [--company <id>]
        # read-only: fleet snapshot, per-VIN locations + cumulative hours/distance, operationsByVehicle;
        # writes machine tables to outputs/cnh_staging_app_4935/

Results (no secrets) go to outputs/cnh_staging_app_4935/staging_results.json
(production: outputs/cnh_production_app_4935/production_results.json).
Production 'write --apply' needs BOTH --company <id> and --allow-production-writes.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from integrations.cnh_caneos import token_store  # noqa: E402
from integrations.cnh_caneos.client import CNHFieldOpsClient  # noqa: E402
from integrations.cnh_caneos.config import env_presence, get_cnh_config, resolve_environment  # noqa: E402
from integrations.cnh_caneos.setup_export import build_isoxml_setup_zip, build_prescription_zip  # noqa: E402

OUT = ROOT / "outputs" / "cnh_staging_app_4935"
RESULTS = OUT / "staging_results.json"
EXPECTED_PLOTS = {29076, 23358, 17827}
ENV = "staging"
ALLOW_PRODUCTION_WRITES = False


def _config():
    return get_cnh_config(environment=ENV, allow_production_writes=True if ALLOW_PRODUCTION_WRITES else None)


def _select_environment(env: str, allow_writes: bool) -> None:
    """Applies --env / --allow-production-writes and points outputs at that environment's audit_dir."""
    global ENV, ALLOW_PRODUCTION_WRITES, OUT, RESULTS
    ENV = resolve_environment(env) if env else resolve_environment()
    ALLOW_PRODUCTION_WRITES = bool(allow_writes)
    OUT = ROOT / _config().audit_dir
    RESULTS = OUT / ("staging_results.json" if ENV == "staging" else f"{ENV}_results.json")


def _save(section: str, data: Any) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    cur = json.loads(RESULTS.read_text(encoding="utf-8")) if RESULTS.exists() else {}
    cur[section] = data
    RESULTS.write_text(json.dumps(cur, indent=2), encoding="utf-8")


def _items(body: Any, *keys: str) -> List[Dict[str, Any]]:
    if isinstance(body, list):
        return body
    if isinstance(body, dict):
        for k in keys + ("items", "values", "data"):
            if isinstance(body.get(k), list):
                return body[k]
    return []


def _id(obj: Dict[str, Any], *names: str) -> str:
    for n in names + ("id",):
        if obj.get(n):
            return str(obj[n])
    return ""


def _priority_number(v: Any) -> float:
    """'Priority 1: Prime Mature (Immediate Harvest)' -> 1.0; numeric values pass through."""
    import re

    m = re.search(r"\d+", str(v))
    if not m:
        raise ValueError(f"Unrecognised harvest priority: {v!r}")
    return float(m.group(0))


def gangamai_plots() -> List[Dict[str, Any]]:
    from integrations.johndeere_caneos.exporter import build_caneos_field_payloads

    items = build_caneos_field_payloads(max_plots=3, incremental=False)
    got = {int(i["plot_id"]) for i in items}
    if got != EXPECTED_PLOTS:
        sys.exit(f"Plot selection changed ({sorted(got)}); expected {sorted(EXPECTED_PLOTS)}.")
    out = []
    for it in items:
        row = {"plot_id": it["plot_id"], "field_name": it.get("field_name"), "boundary_rings_lat_lon": it["boundary_rings_lat_lon"]}
        for layer in it.get("map_layers", []):
            m = layer.get("metrics", {})
            if layer.get("layer_key") == "caneos_maturity_ccs" and "predicted_ccs_pct" in m:
                row["ccs"] = float(m["predicted_ccs_pct"])
            if layer.get("layer_key") == "caneos_harvest_priority" and "harvest_priority" in m:
                row["priority"] = _priority_number(m["harvest_priority"])
        out.append(row)
    return out


def cmd_check() -> None:
    pres = env_presence()
    print("env present:", json.dumps(pres))
    try:
        print("environment:", ENV)
        print("stored tokens:", json.dumps(token_store.load_tokens_into_memory(ENV)))
    except Exception as e:
        print("stored tokens: none (", type(e).__name__, ")")


def cmd_auth_url() -> None:
    c = CNHFieldOpsClient(config=_config())
    url, state = c.authorization_url()
    print(url)
    print("state:", state)


def cmd_exchange(redirect_url: str) -> None:
    code = parse_qs(urlparse(redirect_url).query).get("code", [""])[0] or redirect_url.strip()
    c = CNHFieldOpsClient(config=_config())
    out = c.exchange_authorization_code(code)
    print(json.dumps(out))
    host = _config().token_url
    _save("token_exchange", {"endpoint": f"POST {host} (authorization_code)", "status": out["http_status"], "environment": ENV})


def cmd_read() -> None:
    pres = env_presence()
    missing = [n for n in ("CNH_CLIENT_ID", "CNH_CLIENT_SECRET", "CNH_SUBSCRIPTION_KEY") if not pres.get(n)]
    if missing:
        sys.exit("Missing env vars: " + ", ".join(missing))
    meta = token_store.load_tokens_into_memory(ENV)
    c = CNHFieldOpsClient(config=_config())
    log: List[Dict[str, Any]] = []
    if meta.get("has_refresh_token"):
        try:
            r = c.refresh_access_token()
            log.append({"endpoint": "POST /oauth/token (refresh_token)", "status": r["http_status"]})
        except Exception as e:
            log.append({"endpoint": "POST /oauth/token (refresh_token)", "status": "error", "detail": str(e)[:200]})
    st, comps = c.list_companies()
    log.append({"endpoint": "GET /companies", "status": st})
    for comp in _items(comps, "companies"):
        cid = _id(comp, "companyId")
        st, ov = c.company_overview(cid)
        log.append({"endpoint": f"GET /companies/{cid}/overview", "status": st})
        st, growers = c.list_growers(cid)
        log.append({"endpoint": f"GET /companies/{cid}/growers", "status": st})
        for g in _items(growers, "growers"):
            gid = _id(g, "growerId")
            st, farms = c.list_farms(cid, gid)
            log.append({"endpoint": f"GET /companies/{cid}/growers/{gid}/farms", "status": st})
            for f in _items(farms, "farms"):
                fid = _id(f, "farmId")
                st, fields = c.list_fields(cid, fid)
                log.append({"endpoint": f"GET /companies/{cid}/farms/{fid}/fields", "status": st})
                for fl in _items(fields, "fields"):
                    flid = _id(fl, "fieldId")
                    st, b = c.list_boundaries(cid, flid)
                    log.append({"endpoint": f"GET /companies/{cid}/fields/{flid}/boundaries", "status": st,
                                "boundaries": len(_items(b, "boundaries"))})
                    for bd in _items(b, "boundaries")[:1]:
                        bid = _id(bd, "boundaryId")
                        st, _ = c.get_boundary(cid, bid)
                        log.append({"endpoint": f"GET /companies/{cid}/boundaries/{bid}", "status": st})
    for row in log:
        print(json.dumps(row))
    _save("reads", log)


def cmd_write(company: str, apply: bool) -> None:
    plots = gangamai_plots()
    setup = build_isoxml_setup_zip(plots)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "gangamai_setup_isoxml.zip").write_bytes(setup)
    rx = {}
    for key, attr in (("ccs", "CCS"), ("priority", "PRIORITY")):
        if all(key in p for p in plots):
            rx[key] = build_prescription_zip(plots, key, attr)
            (OUT / f"gangamai_{key}_rx.zip").write_bytes(rx[key])
    print("built:", "gangamai_setup_isoxml.zip", *rx.keys())
    if not apply:
        print(f"dry run; pass --apply to upload to {ENV.upper()}")
        return
    if ENV == "production":
        if not company:
            sys.exit("Production write --apply requires an explicit --company <id>; refusing.")
        if not ALLOW_PRODUCTION_WRITES:
            sys.exit("Production write --apply requires --allow-production-writes; refusing.")
    token_store.load_tokens_into_memory(ENV)
    c = CNHFieldOpsClient(config=_config())
    log = []
    resp = c.upload_setup_file(company, setup, "gangamai_setup_isoxml.zip", "ISOXML")
    log.append({"endpoint": f"POST /companies/{company}/files (ISOXML setup)", "status": resp.status_code})
    _save("writes", log)
    for row in log:
        print(json.dumps(row))


def _utc(s: str) -> str:
    from datetime import datetime, timezone

    d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    d = d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d.astimezone(timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%SZ")


def cmd_fleet(start: str, end: str, company: str = "", profile: str = "") -> None:
    from integrations.cnh_caneos import fleet_export as fx

    pres = env_presence()
    missing = [n for n in ("CNH_CLIENT_ID", "CNH_CLIENT_SECRET", "CNH_SUBSCRIPTION_KEY") if not pres.get(n)]
    if missing:
        sys.exit("Missing env vars: " + ", ".join(missing))
    if not start or not end:
        sys.exit("fleet needs --start and --end (UTC, e.g. 2026-12-08T00:00:00Z)")
    start, end = _utc(start), _utc(end)
    meta = token_store.load_tokens_into_memory(ENV)
    c = CNHFieldOpsClient(config=_config())
    log: List[Dict[str, Any]] = []
    if meta.get("has_refresh_token"):
        try:
            r = c.refresh_access_token()
            log.append({"endpoint": "POST /oauth/token (refresh_token)", "status": r["http_status"]})
        except Exception as e:
            log.append({"endpoint": "POST /oauth/token (refresh_token)", "status": "error", "detail": str(e)[:200]})

    equipment: List[Dict[str, Any]] = []
    st, roots = c.fleet_snapshot(profile or None)
    log.append({"endpoint": "GET /Fleet/{page}", "status": st, "pages": len(roots)})
    for root in roots:
        equipment.extend(fx.parse_fleet_snapshot(root))
    vins = sorted({e["vin"] for e in equipment if e.get("vin")})
    if not vins:
        st, body = c.list_equipment()
        log.append({"endpoint": "GET /equipment", "status": st})
        items = body.get("equipment") or [] if isinstance(body, dict) else []
        vins = sorted({str(i["vin"]) for i in items if isinstance(i, dict) and i.get("vin")})

    locations: List[Dict[str, Any]] = []
    series_by_vin: Dict[str, Dict[str, Any]] = {}
    for vin in vins:
        for name in ("Locations", "CumulativeOperatingHours", "CumulativeIdleHours",
                     "CumulativeNonproductiveIdleHours", "Distance"):
            st, roots = c.fleet_series(vin, name, start, end, profile or None)
            log.append({"endpoint": f"GET /Fleet/Equipment/{vin}/{name}/{{start}}/{{end}}/{{page}}",
                        "status": st, "pages": len(roots)})
            for root in roots:
                if name == "Locations":
                    locations.extend(fx.parse_locations(vin, root))
                else:
                    series_by_vin.setdefault(vin, {}).setdefault(name, []).extend(fx.parse_cumulative(root, name))

    operations: List[Dict[str, Any]] = []
    companies = [company] if company else []
    if not companies:
        st, comps = c.list_companies()
        log.append({"endpoint": "GET /companies", "status": st})
        companies = [_id(x, "companyId") for x in _items(comps, "companies")]
    for cid in [x for x in companies if x]:
        st, ops = c.operations_by_vehicle(cid, start, end)
        log.append({"endpoint": f"GET /companies/{cid}/operationsByVehicle", "status": st, "items": len(ops)})
        operations.extend(fx.operations_rows(cid, ops))

    summary = fx.export_machine_data(OUT, equipment=equipment, locations=locations,
                                     series_by_vin=series_by_vin, operations=operations)
    for row in log:
        print(json.dumps(row))
    print(json.dumps({"export": summary, "range": [start, end]}))
    _save("fleet", {"range": [start, end], "calls": log, "export": summary})


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["check", "auth-url", "exchange", "read", "write", "fleet"])
    ap.add_argument("--start", default="")
    ap.add_argument("--end", default="")
    ap.add_argument("--profile", default="")
    ap.add_argument("--redirect-url", default="")
    ap.add_argument("--company", default="")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--env", default="", choices=["", "staging", "production"],
                    help="CNH environment (default: CNH_ENVIRONMENT / CNH_ENV, else staging)")
    ap.add_argument("--allow-production-writes", action="store_true",
                    help="explicitly allow non-GET API calls in production")
    a = ap.parse_args()
    _select_environment(a.env, a.allow_production_writes)
    if a.cmd == "check":
        cmd_check()
    elif a.cmd == "auth-url":
        cmd_auth_url()
    elif a.cmd == "exchange":
        cmd_exchange(a.redirect_url)
    elif a.cmd == "read":
        cmd_read()
    elif a.cmd == "write":
        cmd_write(a.company, a.apply)
    elif a.cmd == "fleet":
        cmd_fleet(a.start, a.end, a.company, a.profile)


if __name__ == "__main__":
    main()
