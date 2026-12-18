# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/exporter.py
=========================================
Builds & publishes CaneOS Gangamai demo field boundaries + 3 tiered Map Layers
(Observed Canopy NDVI/LSWI, Modelled CCS Maturity ±0.62%, Harvest Priority &
Remaining Standing Acreage) for John Deere Operations Center Ticket 4703312.
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import pandas as pd

from integrations.johndeere_caneos.client import DeereOperationsClient
from integrations.johndeere_caneos.config import ROOT_DIR, TICKET_4703312_DIR
from ml.chidflow_bridge import (
    ChidFlowPolicyDenied,
    POLICY_ENGINE,
    ParameterRule,
    ToolCallRequest,
    mint_vaep_receipt,
)

DEFAULT_REGISTER_CSV = (
    ROOT_DIR / "data" / "output" / "all_unharvested_plots_07Dec2026_latest_satellite_register.csv"
)
DEFAULT_PREDICTIONS_CSV = (
    ROOT_DIR / "data" / "output" / "Gangamai_Standing_Plots_Real54_AntiOverfit_07Dec2026.csv"
)


def _parse_polygon_lat_lon(raw_poly: Any, lat_fallback: float, lon_fallback: float) -> List[List[float]]:
    if isinstance(raw_poly, str) and "#" in raw_poly:
        pts: List[List[float]] = []
        for token in raw_poly.split("#"):
            parts = token.strip().split(",")
            if len(parts) == 2:
                try:
                    pts.append([float(parts[0]), float(parts[1])])
                except ValueError:
                    continue
        if len(pts) >= 3:
            if pts[0] != pts[-1]:
                pts.append(pts[0])
            return pts
    # Fallback square (~100m x 100m) centered on Lat/Lon
    d = 0.0005
    return [
        [lat_fallback - d, lon_fallback - d],
        [lat_fallback - d, lon_fallback + d],
        [lat_fallback + d, lon_fallback + d],
        [lat_fallback + d, lon_fallback - d],
        [lat_fallback - d, lon_fallback - d],
    ]


def _load_sync_state(state_path: Path) -> Dict[str, Any]:
    if not state_path.exists():
        return {"last_sync_utc": None, "last_satellite_pass": None, "plots": {}}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("plots"), dict):
            return data
    except Exception:
        pass
    return {"last_sync_utc": None, "last_satellite_pass": None, "plots": {}}


def _save_sync_state(state_path: Path, state: Dict[str, Any]) -> None:
    state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")


def _filter_incremental_candidates(
    df: pd.DataFrame,
    synced_plots: Dict[str, Any],
) -> pd.DataFrame:
    """Returns plots that are new or changed (harvest state / satellite pass) since last sync."""
    if not synced_plots or len(df) == 0:
        return df

    changed_indices: List[int] = []
    for idx, row in df.iterrows():
        pid = str(int(row["Plot_ID"]))
        prev = synced_plots.get(pid)
        if not prev:
            changed_indices.append(idx)
            continue
        cur_state = str(row.get("prior_harvest_state", ""))
        cur_s2 = str(row.get("s2_date_max", ""))
        if prev.get("prior_harvest_state") != cur_state or prev.get("s2_date_max") != cur_s2:
            changed_indices.append(idx)

    return df.loc[changed_indices].copy()


def select_representative_gangamai_plots(
    df: pd.DataFrame,
    max_plots: int = 3,
    *,
    synced_plots: Optional[Dict[str, Any]] = None,
    incremental: bool = False,
) -> pd.DataFrame:
    """Selects up to `max_plots` high-signal Gangamai plots (Priority 1, Partial, Priority 2)."""
    if incremental:
        df = _filter_incremental_candidates(df, synced_plots or {})
    selected_idx: List[int] = []
    if len(df) == 0:
        return df.head(0)

    p1 = df[df["Harvest_Maturity_Priority"].astype(str).str.contains("Priority 1", na=False)]
    partial = df[df["prior_harvest_state"].astype(str).str.startswith("PARTIAL_HARVEST", na=False)]
    p2 = df[df["Harvest_Maturity_Priority"].astype(str).str.contains("Priority 2", na=False)]

    for bucket in (p1, partial, p2, df):
        for idx in bucket.index:
            if idx not in selected_idx:
                selected_idx.append(idx)
                break
        if len(selected_idx) >= max_plots:
            break

    while len(selected_idx) < min(max_plots, len(df)):
        for idx in df.index:
            if idx not in selected_idx:
                selected_idx.append(idx)
                if len(selected_idx) >= max_plots:
                    break

    return df.loc[selected_idx].copy()


def build_caneos_field_payloads(
    register_csv: Optional[Path] = None,
    max_plots: int = 3,
    *,
    synced_plots: Optional[Dict[str, Any]] = None,
    incremental: bool = False,
) -> List[Dict[str, Any]]:
    """Constructs Deere Field + Boundary + 3 Map Layer payloads from latest 06Dec2026 Gangamai plots."""
    csv_path = Path(register_csv) if register_csv else DEFAULT_REGISTER_CSV
    if not csv_path.exists():
        raise FileNotFoundError(f"Standing register not found: {csv_path}")

    df = pd.read_csv(csv_path, low_memory=False)
    if register_csv is None and DEFAULT_PREDICTIONS_CSV.exists():
        pred_cols = [
            "Plot_ID",
            "Pred_Delivered_CCS_pct",
            "Mill_Delivered_Pol_pct",
            "Factory_Delivered_Recovery_pct",
            "Harvest_Maturity_Priority",
            "Standing_Biomass_MT",
            "Remaining_Standing_Area_Ha",
        ]
        df_pred = pd.read_csv(
            DEFAULT_PREDICTIONS_CSV,
            usecols=lambda c: c in pred_cols,
            low_memory=False,
        ).drop_duplicates(subset=["Plot_ID"])
        df = df.drop(columns=[c for c in pred_cols if c != "Plot_ID" and c in df.columns]).merge(
            df_pred,
            on="Plot_ID",
            how="left",
        )
    sample = select_representative_gangamai_plots(
        df,
        max_plots=max_plots,
        synced_plots=synced_plots,
        incremental=incremental,
    )
    payloads: List[Dict[str, Any]] = []

    for _, row in sample.iterrows():
        plot_id = int(row["Plot_ID"])
        farmer = str(row.get("Farmer_Name", f"Grower {plot_id}")).strip()
        village = str(row.get("Village", "Shevgaon")).strip()
        circle = str(row.get("Circle_Gut", "GANGAMAI")).strip()
        lat = float(row.get("Lat", 19.35))
        lon = float(row.get("Lon", 75.33))
        area_ha = float(row.get("Registered_Area_Ha", 1.0))
        rem_ha = float(row.get("Remaining_Standing_Area_Ha", area_ha))
        rem_frac = float(row.get("Remaining_Area_Fraction", 1.0))
        ndvi = round(float(row.get("optical_ndvi", 0.55)), 4)
        ndre = round(float(row.get("optical_ndre", 0.34)), 4)
        lswi = round(float(row.get("optical_lswi", 0.18)), 4)
        s2_date = str(row.get("s2_date_max", "2026-11-24"))
        ccs = round(float(row.get("Pred_Delivered_CCS_pct", 10.5)), 2)
        pol = round(float(row.get("Mill_Delivered_Pol_pct", 15.2)), 2)
        rec = round(float(row.get("Factory_Delivered_Recovery_pct", 9.5)), 2)
        priority = str(row.get("Harvest_Maturity_Priority", "Priority 2"))
        tons = round(float(row.get("Standing_Biomass_MT", 90.0)), 1)
        capture_prob = round(float(row.get("Huff_Mill_Capture_Probability", 0.5)), 3)
        ring = _parse_polygon_lat_lon(row.get("Plot Area Lat Long"), lat, lon)

        geojson_feature = {
            "type": "Feature",
            "properties": {
                "plot_id": plot_id,
                "circle": circle,
                "village": village,
                "ndvi": ndvi,
                "ccs_pct": ccs,
                "ccs_uncertainty": 0.62,
                "priority": priority,
                "remaining_standing_ha": rem_ha,
            },
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[pt[1], pt[0]] for pt in ring]],
            },
        }

        map_layers = [
            {
                "layer_key": "caneos_observed_canopy",
                "title": f"CaneOS Layer 1: Observed Sentinel-2 NDVI/LSWI ({s2_date})",
                "provenance_tier": "M/D (Measured Satellite)",
                "summary_text": f"NDVI {ndvi:.3f} | NDRE {ndre:.3f} | LSWI {lswi:.3f} | Acquired {s2_date}",
                "metrics": {
                    "optical_ndvi": ndvi,
                    "optical_ndre": ndre,
                    "optical_lswi": lswi,
                    "s2_date_max": s2_date,
                },
                "legend": [
                    {"label": "Bare / Harvested", "range": "< 0.45", "color": "#dc2626"},
                    {"label": "Ripening Cane", "range": "0.45 - 0.60", "color": "#f59e0b"},
                    {"label": "Dense Standing Cane", "range": ">= 0.60", "color": "#16a34a"},
                ],
            },
            {
                "layer_key": "caneos_maturity_ccs",
                "title": "CaneOS Layer 2: Modelled Sucrose Maturity (CCS % +/- 0.62%)",
                "provenance_tier": "X (Modelled Sequencing Estimate - Not For Payment)",
                "summary_text": f"Predicted CCS {ccs:.2f}% (+/-0.62%) | Pol {pol:.2f}% | Recovery {rec:.2f}%",
                "metrics": {
                    "predicted_ccs_pct": ccs,
                    "ccs_uncertainty_margin": 0.62,
                    "predicted_pol_pct": pol,
                    "estimated_recovery_pct": rec,
                },
            },
            {
                "layer_key": "caneos_harvest_priority",
                "title": "CaneOS Layer 3: Harvest Priority & Standing Acreage",
                "provenance_tier": "D/X (Operational Dispatch)",
                "summary_text": (
                    f"{priority} | Standing {rem_ha:.2f}/{area_ha:.2f} Ha ({rem_frac*100:.0f}%) "
                    f"| Biomass {tons:.1f} MT | Capture {capture_prob*100:.0f}%"
                ),
                "metrics": {
                    "harvest_priority": priority,
                    "registered_area_ha": area_ha,
                    "remaining_standing_area_ha": rem_ha,
                    "remaining_area_fraction": rem_frac,
                    "standing_biomass_mt": tons,
                    "huff_capture_probability": capture_prob,
                    "topping_rule": "6th-node equilibrium (>=75% purity)",
                },
            },
        ]

        payloads.append(
            {
                "plot_id": plot_id,
                "field_name": f"Gangamai_{circle}_{plot_id}",
                "farm_name": f"{village} ({circle})",
                "client_name": "Gangamai Sugar Mills Ltd",
                "grower_name": farmer,
                "registered_area_ha": area_ha,
                "remaining_standing_area_ha": rem_ha,
                "prior_harvest_state": str(row.get("prior_harvest_state", "")),
                "s2_date_max": s2_date,
                "boundary_rings_lat_lon": ring,
                "geojson": geojson_feature,
                "map_layers": map_layers,
            }
        )

    return payloads


def get_deere_sync_telemetry(output_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Summarizes latest Ticket 4703312 bundle, VAEP receipt, audit log, and incremental sync state."""
    out_dir = Path(output_dir) if output_dir else TICKET_4703312_DIR
    bundle_path = out_dir / "ticket_4703312_readiness_bundle.json"
    audit_path = out_dir / "api_audit_log.jsonl"
    state_path = out_dir / "sync_state.json"

    telemetry: Dict[str, Any] = {
        "last_vaep_receipt_id": None,
        "last_vaep_timestamp": None,
        "last_sync_mode": None,
        "last_sync_plots_count": 0,
        "last_bundle_generated_at": None,
        "audit_log_entries": 0,
        "last_audit_timestamp": None,
        "incremental_tracked_plots": 0,
        "last_satellite_pass": None,
        "sync_state_path": str(state_path),
    }

    if bundle_path.exists():
        try:
            bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
            vaep = bundle.get("vaep_receipt") or {}
            telemetry["last_vaep_receipt_id"] = vaep.get("receipt_id")
            telemetry["last_vaep_timestamp"] = vaep.get("timestamp")
            telemetry["last_sync_mode"] = bundle.get("mode")
            telemetry["last_sync_plots_count"] = len(bundle.get("fields") or [])
            telemetry["last_bundle_generated_at"] = bundle.get("generated_at_utc")
        except Exception:
            pass

    if audit_path.exists():
        try:
            lines = [ln for ln in audit_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
            telemetry["audit_log_entries"] = len(lines)
            if lines:
                last_entry = json.loads(lines[-1])
                telemetry["last_audit_timestamp"] = last_entry.get("timestamp_utc")
                if last_entry.get("vaep_receipt_id"):
                    telemetry["last_vaep_receipt_id"] = last_entry.get("vaep_receipt_id")
        except Exception:
            pass

    state = _load_sync_state(state_path)
    telemetry["incremental_tracked_plots"] = len(state.get("plots") or {})
    telemetry["last_satellite_pass"] = state.get("last_satellite_pass")
    return telemetry


def _read_upstream_real54_vaep_id() -> Optional[str]:
    summary_path = ROOT_DIR / "outputs" / "sentinel_refresh_2026-12-07" / "real_54param_summary_07Dec2026.json"
    if not summary_path.exists():
        summary_path = ROOT_DIR / "outputs" / "sentinel_refresh_2026-12-06" / "real_54param_summary_06Dec2026.json"
    if not summary_path.exists():
        return None
    try:
        data = json.loads(summary_path.read_text(encoding="utf-8"))
        return (data.get("vaep_receipt") or {}).get("receipt_id")
    except Exception:
        return None


def run_ticket_4703312_sync(
    *,
    org_id: str = "sandbox-org",
    max_plots: int = 3,
    live: bool = False,
    incremental: bool = False,
    access_token: Optional[str] = None,
    output_dir: Optional[Path] = None,
    register_csv: Optional[Path] = None,
    skip_existing: bool = True,
) -> Dict[str, Any]:
    """
    Executes or dry-runs the John Deere Operations Center Sandbox sync for Ticket 4703312.
    Writes GeoJSONs, Map Layer payloads, incremental sync state, and Ed25519-signed API readiness bundle.
    """
    POLICY_ENGINE.register_tool(
        "deere_ticket_4703312_export",
        reads_from=["real54_prediction_bundle", "deere_sync_bundle"],
        writes_to=["deere_operations_center"],
    )
    POLICY_ENGINE.register_parameter_bounds(
        "deere_ticket_4703312_export",
        {
            "max_plots": ParameterRule(min_value=1, max_value=10),
        },
    )
    verdict = POLICY_ENGINE.evaluate(
        ToolCallRequest(
            rpc_id=f"deere-4703312-{org_id}",
            tool_name="deere_ticket_4703312_export",
            arguments={"max_plots": int(max_plots), "live": bool(live), "org_id": org_id},
            caller_node="deere_sync_bundle",
        )
    )
    if not verdict.allowed:
        raise ChidFlowPolicyDenied(verdict)

    out_dir = Path(output_dir) if output_dir else TICKET_4703312_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    state_path = out_dir / "sync_state.json"
    sync_state = _load_sync_state(state_path)

    payloads = build_caneos_field_payloads(
        register_csv=register_csv,
        max_plots=max_plots,
        synced_plots=sync_state.get("plots"),
        incremental=incremental,
    )
    client = DeereOperationsClient(audit_dir=out_dir)
    if live and client.config.environment == "production":
        from integrations.johndeere_caneos.config import production_writes_allowed

        if not production_writes_allowed():
            raise PermissionError(
                "Deere PRODUCTION live sync writes to a real customer org; set DEERE_ALLOW_PRODUCTION_WRITES=1 "
                "or pass --allow-production-writes."
            )
        if not org_id or org_id == "sandbox-org":
            raise ValueError("Deere PRODUCTION live sync needs an explicit --org-id (not the 'sandbox-org' placeholder).")

    synced_fields: List[Dict[str, Any]] = []
    now_utc = datetime.now(timezone.utc).isoformat()
    latest_s2_pass = sync_state.get("last_satellite_pass")

    for item in payloads:
        geojson_path = out_dir / f"field_{item['plot_id']}_boundary.geojson"
        geojson_path.write_text(json.dumps(item["geojson"], indent=2), encoding="utf-8")

        boundary_id = ""
        layer_results: List[Dict[str, Any]] = []
        reused = {"field": False, "boundary": False}
        if live:
            # Resume support: match an existing field by name and only create what is missing.
            existing = client.find_field_by_name(org_id, item["field_name"]) if skip_existing else None
            if existing:
                field_id = str(existing["id"])
                reused["field"] = True
            else:
                f_res = client.create_field(
                    org_id,
                    name=item["field_name"],
                    client_name=item["client_name"],
                    farm_name=item["farm_name"],
                    access_token=access_token,
                )
                field_id = client.id_from_response(f_res) or str(item["plot_id"])
            boundaries = client.list_boundaries(org_id, field_id) if reused["field"] else []
            if boundaries:
                boundary_id = str(boundaries[0].get("id", ""))
                reused["boundary"] = True
            else:
                b_res = client.create_field_boundary(
                    org_id,
                    field_id,
                    name=f"{item['field_name']}_Boundary",
                    rings_lat_lon=item["boundary_rings_lat_lon"],
                    area_ha=item["registered_area_ha"],
                    access_token=access_token,
                )
                boundary_id = client.id_from_response(b_res)
            have = (
                {s.get("title"): s.get("id") for s in client.list_map_layer_summaries(org_id, field_id)}
                if reused["field"]
                else {}
            )
            for layer in item["map_layers"]:
                if layer["title"] in have:
                    layer_results.append({"title": layer["title"], "id": str(have[layer["title"]]), "created": False})
                    continue
                l_res = client.publish_map_layer_summary(
                    org_id,
                    field_id,
                    title=layer["title"],
                    layer_metadata=layer,
                    access_token=access_token,
                )
                layer_results.append({"title": layer["title"], "id": client.id_from_response(l_res), "created": True})
            sync_mode = "LIVE_DEERE_API"
        else:
            field_id = f"dryrun_{item['plot_id']}"
            sync_mode = "DRY_RUN_STAGED"

        sync_state["plots"][str(item["plot_id"])] = {
            "prior_harvest_state": item.get("prior_harvest_state", ""),
            "s2_date_max": item.get("s2_date_max", ""),
            "remaining_standing_area_ha": item.get("remaining_standing_area_ha"),
            "last_synced_utc": now_utc,
            "last_sync_mode": sync_mode,
        }
        if item.get("s2_date_max") and (not latest_s2_pass or str(item["s2_date_max"]) > str(latest_s2_pass)):
            latest_s2_pass = str(item["s2_date_max"])

        synced_fields.append(
            {
                "plot_id": item["plot_id"],
                "deere_field_id": field_id,
                "deere_boundary_id": boundary_id,
                "map_layer_summaries": layer_results,
                "reused_existing": reused,
                "field_name": item["field_name"],
                "sync_mode": sync_mode,
                "boundary_geojson": str(geojson_path),
                "layers_prepared": [layer["layer_key"] for layer in item["map_layers"]],
            }
        )

    sync_state["last_sync_utc"] = now_utc
    sync_state["last_satellite_pass"] = latest_s2_pass
    _save_sync_state(state_path, sync_state)

    upstream_real54_vaep_id = _read_upstream_real54_vaep_id()
    vaep_receipt = mint_vaep_receipt(
        tool_name="deere_ticket_4703312_bundle",
        arguments={
            "ticket_id": "4703312",
            "org_id": org_id,
            "mode": "LIVE" if live else "DRY_RUN",
            "incremental": incremental,
            "field_count": len(synced_fields),
            "plot_ids": [f["plot_id"] for f in synced_fields],
            "upstream_real54_vaep_receipt_id": upstream_real54_vaep_id,
        },
    )

    bundle = {
        "ticket_id": "4703312",
        "application": "CaneOS",
        "website": "https://ikshuintelligence.com",
        "generated_at_utc": now_utc,
        "environment": client.config.environment,
        "deere_configured": client.config.configured,
        "org_id": org_id,
        "mode": "LIVE" if live else "DRY_RUN",
        "incremental": incremental,
        "incremental_tracked_plots": len(sync_state["plots"]),
        "chidflow_security": {
            "phi_t": 0,
            "policy_allowed": bool(verdict.allowed),
            "caller_node": "deere_sync_bundle",
            "target_sink": "deere_operations_center",
            "upstream_real54_vaep_receipt_id": upstream_real54_vaep_id,
        },
        "fields": synced_fields,
        "payloads_preview": payloads,
        "audit_log_path": str(client.audit_log_path),
        "sync_state_path": str(state_path),
        "vaep_receipt": {
            "receipt_id": vaep_receipt.receipt_id,
            "sequence_no": vaep_receipt.sequence_no,
            "timestamp": vaep_receipt.timestamp,
            "tool_name": vaep_receipt.tool_name,
            "args_hash": vaep_receipt.args_hash,
            "graph_state_hash": vaep_receipt.graph_state_hash,
            "signature": vaep_receipt.signature,
            "public_key": vaep_receipt.public_key,
        },
    }
    bundle_path = out_dir / "ticket_4703312_readiness_bundle.json"
    bundle_path.write_text(json.dumps(bundle, indent=2), encoding="utf-8")
    return bundle


def main() -> None:
    parser = argparse.ArgumentParser(description="CaneOS John Deere Operations Center Sandbox Sync")
    parser.add_argument("--org-id", default="sandbox-org")
    parser.add_argument("--plots", type=int, default=3)
    parser.add_argument("--live", action="store_true", help="Push live to Deere Sandbox/Prod API")
    parser.add_argument("--incremental", action="store_true", help="Sync only new or changed plots since last run")
    parser.add_argument("--env", choices=["sandbox", "production"], default="", help="Default: sandbox")
    parser.add_argument("--allow-production-writes", action="store_true")
    args = parser.parse_args()
    import os

    if args.env:
        os.environ["DEERE_ENVIRONMENT"] = args.env
    if args.allow_production_writes:
        os.environ["DEERE_ALLOW_PRODUCTION_WRITES"] = "1"
    result = run_ticket_4703312_sync(
        org_id=args.org_id,
        max_plots=args.plots,
        live=args.live,
        incremental=args.incremental,
    )
    print(json.dumps({k: v for k, v in result.items() if k != "payloads_preview"}, indent=2))


if __name__ == "__main__":
    main()
