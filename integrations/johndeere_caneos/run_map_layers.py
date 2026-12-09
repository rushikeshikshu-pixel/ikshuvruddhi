# -*- coding: utf-8 -*-
"""
Attach real PNG map layers to the existing Deere SANDBOX Map Layer Summaries (ticket 4703312). Resumable.
Usage (from repo root):
  python -m integrations.johndeere_caneos.run_map_layers plan                 # read-only GETs + local PNG render
  python -m integrations.johndeere_caneos.run_map_layers apply [--max-layers N] [--plot 29076]
  python -m integrations.johndeere_caneos.run_map_layers verify               # read-only GETs, non-partial check
Never prints tokens. Sandbox only. Progress (no secrets) is appended to %LOCALAPPDATA%\\caneos_deere\\maplayer_progress.md
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import requests  # noqa: E402

from integrations.johndeere_caneos import token_store  # noqa: E402
from integrations.johndeere_caneos.client import DeereOperationsClient  # noqa: E402
from integrations.johndeere_caneos.config import get_deere_config  # noqa: E402
from integrations.johndeere_caneos.exporter import build_caneos_field_payloads  # noqa: E402
from integrations.johndeere_caneos.map_layers import build_layer_spec, render_png  # noqa: E402

ORG_ID = "10679060"
EXPECTED_PLOTS = {29076, 23358, 17827}
STATE_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "caneos_deere"
PROGRESS = STATE_DIR / "maplayer_progress.md"
RESULTS = STATE_DIR / "maplayer_results.json"
PNG_DIR = STATE_DIR / "maplayer_png"


def note(msg: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with PROGRESS.open("a", encoding="utf-8") as fh:
        fh.write(f"- {datetime.now().strftime('%H:%M:%S')} local: {msg}\n")
    print(msg, flush=True)


def load_results() -> Dict[str, Any]:
    if RESULTS.exists():
        return json.loads(RESULTS.read_text(encoding="utf-8"))
    return {"layers": {}}


def save_results(res: Dict[str, Any]) -> None:
    RESULTS.write_text(json.dumps(res, indent=2), encoding="utf-8")


def make_client() -> DeereOperationsClient:
    cfg = get_deere_config()
    if cfg.environment != "sandbox" or "sandboxapi.deere.com" not in cfg.api_base_url:
        sys.exit("Refusing: not the Deere SANDBOX environment.")
    meta = token_store.load_tokens_into_vault()
    client = DeereOperationsClient(config=cfg)
    client.token_expires_at = meta.get("expires_at")
    return client


def plot_items() -> List[Dict[str, Any]]:
    items = build_caneos_field_payloads(max_plots=3, incremental=False)
    got = {int(i["plot_id"]) for i in items}
    if got != EXPECTED_PLOTS:
        sys.exit(f"Plot selection changed ({sorted(got)}); expected {sorted(EXPECTED_PLOTS)}. Stopping.")
    return items


def safe_list_files(client: DeereOperationsClient, ml_id: str) -> List[Dict[str, Any]]:
    """Deere answers 404 (not an empty list) for a map layer that has no file resource yet."""
    try:
        return client.list_map_layer_file_resources(ORG_ID, ml_id)
    except requests.HTTPError:
        if client.last_status_code == 404:
            return []
        raise


def known_map_layer_id(client: DeereOperationsClient, rec: Dict[str, Any], sid: str) -> str:
    """Resume helper: a layer without a file is not listed under its summary, so trust the progress record first."""
    ml_id = rec.get("map_layer_id", "")
    if ml_id:
        try:
            client.request_json("GET", f"/mapLayers/{ml_id}", org_id=ORG_ID)
            return str(ml_id)
        except requests.HTTPError:
            if client.last_status_code != 404:
                raise
    existing = client.list_map_layers(ORG_ID, sid)
    return str(existing[0]["id"]) if existing else ""


def err_text(exc: Exception, client: DeereOperationsClient) -> str:
    return f"{type(exc).__name__}: {str(exc)[:200]} | body={getattr(client, 'last_error_body', '')[:800]}"


def cmd_plan(client: DeereOperationsClient) -> None:
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    for item in plot_items():
        field = client.find_field_by_name(ORG_ID, item["field_name"])
        if not field:
            note(f"plan: field {item['field_name']} NOT FOUND")
            continue
        fid = str(field["id"])
        sums = {s["title"]: str(s["id"]) for s in client.list_map_layer_summaries(ORG_ID, fid, include_partial=True)}
        for idx, layer in enumerate(item["map_layers"]):
            sid = sums.get(layer["title"])
            spec = build_layer_spec(item, layer, idx)
            png = render_png(item["boundary_rings_lat_lon"], spec["color_hex"])
            (PNG_DIR / spec["filename"]).write_bytes(png)
            existing = client.list_map_layers(ORG_ID, sid) if sid else []
            files = [safe_list_files(client, str(m["id"])) for m in existing]
            note(
                f"plan: plot {item['plot_id']} field={fid} summary={sid} layers_existing={len(existing)} "
                f"files_existing={[len(f) for f in files]} png={spec['filename']} bytes={len(png)}"
            )


def cmd_apply(client: DeereOperationsClient, only_plot: int | None, max_layers: int) -> None:
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    results = load_results()
    done_now = 0
    for item in plot_items():
        if only_plot and int(item["plot_id"]) != only_plot:
            continue
        field = client.find_field_by_name(ORG_ID, item["field_name"])
        if not field:
            note(f"apply: field {item['field_name']} not found; skipping")
            continue
        fid = str(field["id"])
        sums = {s["title"]: str(s["id"]) for s in client.list_map_layer_summaries(ORG_ID, fid, include_partial=True)}
        for idx, layer in enumerate(item["map_layers"]):
            if done_now >= max_layers:
                note(f"apply: reached --max-layers {max_layers}; stopping")
                return
            sid = sums.get(layer["title"])
            if not sid:
                note(f"apply: plot {item['plot_id']} summary for '{layer['layer_key']}' missing; skipping")
                continue
            rkey = f"{item['plot_id']}:{layer['layer_key']}"
            rec = results["layers"].setdefault(rkey, {"plot_id": item["plot_id"], "summary_id": sid, "receipts": [], "statuses": {}})
            spec = build_layer_spec(item, layer, idx)
            png = render_png(item["boundary_rings_lat_lon"], spec["color_hex"])
            (PNG_DIR / spec["filename"]).write_bytes(png)
            try:
                # 1) map layer (skip if the summary already has one)
                ml_id = known_map_layer_id(client, rec, sid)
                if ml_id:
                    rec["map_layer_id"] = ml_id
                    note(f"apply: {rkey} summary {sid} already has map layer {ml_id}; reusing")
                else:
                    res = client.create_map_layer(
                        ORG_ID, sid, title=spec["title"], text=spec["text"], metadata=spec["metadata"],
                        extent=spec["extent"], legends=spec["legends"], sort_name=spec["sort_name"],
                    )
                    ml_id = client.id_from_response(res)
                    rec["map_layer_id"] = ml_id
                    rec["statuses"]["create_map_layer"] = client.last_status_code
                    rec["receipts"].append(client.last_receipt_id)
                    note(f"apply: {rkey} created map layer {ml_id} HTTP {client.last_status_code} receipt {client.last_receipt_id}")
                    save_results(results)
                # 2) file resource (skip if it already has one; Deere's file list is unreliable, so also trust the
                #    recorded upload status and the processed layer status)
                ml_body = client.request_json("GET", f"/mapLayers/{ml_id}", org_id=ORG_ID)
                if rec.get("statuses", {}).get("upload") in (200, 204) or ml_body.get("status") in ("VALID", "QUEUED"):
                    rec["layer_status"] = ml_body.get("status")
                    note(f"apply: {rkey} map layer {ml_id} already has its image (status {ml_body.get('status')}); skipping")
                    save_results(results)
                    continue
                files = safe_list_files(client, ml_id)
                if files:
                    rec["file_id"] = str(files[0]["id"])
                    note(f"apply: {rkey} map layer {ml_id} already has file resource {rec['file_id']}; skipping upload")
                    save_results(results)
                    continue
                res = client.create_map_layer_file_resource(ORG_ID, ml_id, filename=spec["filename"])
                file_id = client.id_from_response(res)
                rec["file_id"] = file_id
                rec["statuses"]["create_file_resource"] = client.last_status_code
                rec["receipts"].append(client.last_receipt_id)
                note(f"apply: {rkey} created file resource {file_id} HTTP {client.last_status_code} receipt {client.last_receipt_id}")
                save_results(results)
                # 3) upload bytes
                try:
                    client.upload_file_resource(ORG_ID, file_id, png)
                except requests.HTTPError as exc:
                    if client.last_status_code in (400, 415):
                        note(f"apply: {rkey} PUT octet-stream rejected ({client.last_status_code}); retrying once as image/png")
                        rec["receipts"].append(client.last_receipt_id)
                        client.upload_file_resource(ORG_ID, file_id, png, content_type="image/png")
                    else:
                        raise exc
                rec["statuses"]["upload"] = client.last_status_code
                rec["receipts"].append(client.last_receipt_id)
                note(f"apply: {rkey} uploaded PNG ({len(png)} bytes) to {file_id} HTTP {client.last_status_code} receipt {client.last_receipt_id}")
                save_results(results)
                done_now += 1
            except Exception as exc:  # stop on first error: nothing is retried blindly
                rec["error"] = err_text(exc, client)
                rec["receipts"].append(client.last_receipt_id)
                save_results(results)
                note(f"apply: ERROR {rkey}: {rec['error']}")
                sys.exit(2)
    note("apply: loop finished")


def cmd_verify(client: DeereOperationsClient) -> None:
    results = load_results()
    out = []
    for item in plot_items():
        field = client.find_field_by_name(ORG_ID, item["field_name"])
        fid = str(field["id"])
        full = client.list_map_layer_summaries(ORG_ID, fid, include_partial=True)
        nonpartial = client.list_map_layer_summaries(ORG_ID, fid, include_partial=False)
        np_ids = {str(s["id"]) for s in nonpartial}
        for s in full:
            sid = str(s["id"])
            layers = client.list_map_layers(ORG_ID, sid)
            info = {"plot_id": item["plot_id"], "summary_id": sid, "non_partial": sid in np_ids, "layers": []}
            for m in layers:
                files = safe_list_files(client, str(m["id"]))
                info["layers"].append({"map_layer_id": str(m["id"]), "status": m.get("status"), "file_ids": [str(f["id"]) for f in files]})
            out.append(info)
    results["verify"] = out
    save_results(results)
    n_np = sum(1 for o in out if o["non_partial"])
    note(f"verify: {n_np}/{len(out)} summaries listed WITHOUT includePartialSummaries")
    print(json.dumps(out, indent=2))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["plan", "apply", "verify"])
    ap.add_argument("--plot", type=int, default=0)
    ap.add_argument("--max-layers", type=int, default=9)
    a = ap.parse_args()
    client = make_client()
    if a.cmd == "plan":
        cmd_plan(client)
    elif a.cmd == "apply":
        cmd_apply(client, a.plot or None, a.max_layers)
    else:
        cmd_verify(client)


if __name__ == "__main__":
    main()
