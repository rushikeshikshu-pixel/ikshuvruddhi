# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/fleet_export.py
=======================================
Turns CNH FieldOps ISO 15143-3 Fleet telemetry (XML) into cut-to-crush-friendly tables:
  * cnh_machine_locations.(csv|parquet)     one row per VIN per location sample
  * cnh_machine_hours_daily.(csv|parquet)   one row per VIN per UTC day
  * cnh_machine_hours_hourly.(csv|parquet)  one row per VIN per UTC hour
  * cnh_machine_operations.(csv|parquet)   one row per operationsByVehicle record
  * cnh_fleet_equipment.(csv|parquet)      one row per VIN from the fleet snapshot

Cumulative counters (operating / idle / non-productive idle hours, distance) are differenced between
consecutive samples; each increment is assigned to the UTC day/hour of the later sample. Negative
increments (counter resets) are dropped. The repo has no existing machine-data schema (the cut-to-crush
transit model uses plot distance and transport mode only), so these column names are new.
Parquet is written only when pyarrow or fastparquet is installed; CSV is always written.
"""
from __future__ import annotations

import csv
import importlib.util
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

LOCATION_COLUMNS = ["vin", "datetime_utc", "latitude", "longitude", "altitude_m", "source"]
HOURS_COLUMNS = [
    "vin", "period_start_utc", "operating_hours", "idle_hours", "nonproductive_idle_hours", "distance_km",
    "operating_hours_cumulative_end", "idle_hours_cumulative_end", "nonproductive_idle_hours_cumulative_end",
    "location_samples", "first_latitude", "first_longitude", "last_latitude", "last_longitude",
]
OPERATION_COLUMNS = ["company_id", "operation_id", "vin", "field_ids", "operation_type", "crop", "crop_season",
                     "start_utc", "end_utc", "file_format"]
EQUIPMENT_COLUMNS = ["vin", "equipment_id", "oem", "model", "serial_number", "snapshot_utc",
                     "latitude", "longitude", "operating_hours_cumulative", "distance_km_cumulative"]

SERIES = {
    "CumulativeOperatingHours": ("operating_hours", "Hour"),
    "CumulativeIdleHours": ("idle_hours", "Hour"),
    "CumulativeNonproductiveIdleHours": ("nonproductive_idle_hours", "Hour"),
    "Distance": ("distance_km", "Odometer"),
}


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _children(el: ET.Element, name: str) -> List[ET.Element]:
    return [c for c in el.iter() if _local(c.tag) == name]


def _text(el: Optional[ET.Element]) -> str:
    return (el.text or "").strip() if el is not None else ""


def _child_text(el: ET.Element, name: str) -> str:
    for c in el:
        if _local(c.tag) == name:
            return _text(c)
    return ""


def _num(v: Any) -> Optional[float]:
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def parse_utc(s: str) -> Optional[datetime]:
    if not s:
        return None
    s = s.strip().replace("Z", "+00:00")
    try:
        d = datetime.fromisoformat(s)
    except ValueError:
        return None
    return d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d.astimezone(timezone.utc)


def iso_utc(d: Optional[datetime]) -> str:
    return d.strftime("%Y-%m-%dT%H:%M:%SZ") if d else ""


def parse_xml(body: bytes) -> ET.Element:
    return ET.fromstring(body)


def has_next_link(root: ET.Element) -> bool:
    for link in _children(root, "Links") + _children(root, "Link"):
        for el in ([link] if _local(link.tag) == "Link" else list(link)):
            rel = el.get("rel") or (_text(el) if _local(el.tag) == "rel" else _child_text(el, "rel"))
            if rel == "next":
                return True
    return False


def parse_locations(vin: str, root: ET.Element) -> List[Dict[str, Any]]:
    rows = []
    for loc in [e for e in root.iter() if _local(e.tag) == "Location"]:
        dt = parse_utc(loc.get("datetime") or _child_text(loc, "datetime"))
        rows.append({
            "vin": vin, "datetime_utc": iso_utc(dt), "_dt": dt,
            "latitude": _num(_child_text(loc, "Latitude") or _child_text(loc, "latitude")),
            "longitude": _num(_child_text(loc, "Longitude") or _child_text(loc, "longitude")),
            "altitude_m": _num(_child_text(loc, "Altitude") or _child_text(loc, "altitude")),
            "source": "cnh_fieldops_locations",
        })
    return rows


def parse_cumulative(root: ET.Element, series: str) -> List[Tuple[datetime, float]]:
    _, value_tag = SERIES[series]
    out = []
    for el in [e for e in root.iter() if _local(e.tag) == series]:
        dt = parse_utc(el.get("datetime") or _child_text(el, "datetime"))
        val = _num(_child_text(el, value_tag))
        if dt is not None and val is not None:
            out.append((dt, val))
    return sorted(out)


def increments(samples: List[Tuple[datetime, float]]) -> List[Tuple[datetime, float]]:
    incs = []
    for (_, prev), (dt, cur) in zip(samples, samples[1:]):
        d = cur - prev
        if d >= 0:
            incs.append((dt, d))
    return incs


def parse_fleet_snapshot(root: ET.Element) -> List[Dict[str, Any]]:
    snap = root.get("snapshotTime", "")
    rows = []
    for eq in [e for e in root if _local(e.tag) == "Equipment"]:
        header = next((c for c in eq if _local(c.tag) == "EquipmentHeader"), None)
        loc = next((c for c in eq if _local(c.tag) == "Location"), None)
        hrs = next((c for c in eq if _local(c.tag) == "CumulativeOperatingHours"), None)
        dist = next((c for c in eq if _local(c.tag) == "Distance"), None)
        vin = ""
        if header is not None:
            vin = _child_text(header, "SerialNumber") or _child_text(header, "PIN") or _child_text(header, "EquipmentID")
        rows.append({
            "vin": vin,
            "equipment_id": _child_text(header, "EquipmentID") if header is not None else "",
            "oem": _child_text(header, "OEMName") if header is not None else "",
            "model": _child_text(header, "Model") if header is not None else "",
            "serial_number": _child_text(header, "SerialNumber") if header is not None else "",
            "snapshot_utc": snap,
            "latitude": _num(_child_text(loc, "Latitude") or _child_text(loc, "latitude")) if loc is not None else None,
            "longitude": _num(_child_text(loc, "Longitude") or _child_text(loc, "longitude")) if loc is not None else None,
            "operating_hours_cumulative": _num(_child_text(hrs, "Hour")) if hrs is not None else None,
            "distance_km_cumulative": _num(_child_text(dist, "Odometer")) if dist is not None else None,
        })
    return rows


def _date_text(v: Any) -> str:
    if isinstance(v, dict):
        for k in ("dateTime", "datetime", "value", "startTime", "endTime"):
            if v.get(k):
                return str(v[k])
        return ""
    return str(v) if v else ""


def operations_rows(company_id: str, items: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    rows = []
    for it in items:
        rows.append({
            "company_id": company_id,
            "operation_id": it.get("id", ""),
            "vin": it.get("vin", "") or "",
            "field_ids": ";".join(str(f) for f in (it.get("fieldIds") or [])),
            "operation_type": it.get("operationType", "") or "",
            "crop": it.get("crop", "") or "",
            "crop_season": it.get("cropSeason", "") or "",
            "start_utc": _date_text(it.get("startDate")),
            "end_utc": _date_text(it.get("endDate")),
            "file_format": it.get("fileFormat", "") or "",
        })
    return rows


def _bucket(dt: datetime, unit: str) -> datetime:
    if unit == "day":
        return dt.replace(hour=0, minute=0, second=0, microsecond=0)
    return dt.replace(minute=0, second=0, microsecond=0)


def hours_table(vin: str, series: Dict[str, List[Tuple[datetime, float]]], locations: List[Dict[str, Any]],
                unit: str = "day") -> List[Dict[str, Any]]:
    buckets: Dict[datetime, Dict[str, Any]] = {}

    def row(b: datetime) -> Dict[str, Any]:
        return buckets.setdefault(b, {"vin": vin, "_b": b, **{c: None for c in HOURS_COLUMNS[2:]}, "location_samples": 0})

    for name, samples in series.items():
        col = SERIES[name][0]
        for dt, inc in increments(samples):
            r = row(_bucket(dt, unit))
            r[col] = round((r[col] or 0.0) + inc, 4)
        for dt, val in samples:
            r = row(_bucket(dt, unit))
            r[f"{col}_cumulative_end"] = val
    for loc in sorted((l for l in locations if l.get("_dt")), key=lambda l: l["_dt"]):
        r = row(_bucket(loc["_dt"], unit))
        r["location_samples"] += 1
        if r["first_latitude"] is None:
            r["first_latitude"], r["first_longitude"] = loc["latitude"], loc["longitude"]
        r["last_latitude"], r["last_longitude"] = loc["latitude"], loc["longitude"]
    out = []
    for b in sorted(buckets):
        r = dict(buckets[b])
        r.pop("_b")
        r["period_start_utc"] = iso_utc(b)
        out.append(r)
    return out


def parquet_available() -> bool:
    return bool(importlib.util.find_spec("pyarrow") or importlib.util.find_spec("fastparquet"))


def write_table(out_dir: Path, name: str, columns: List[str], rows: List[Dict[str, Any]]) -> List[str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    csv_path = out_dir / f"{name}.csv"
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=columns, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({c: ("" if r.get(c) is None else r.get(c)) for c in columns})
    written.append(csv_path.name)
    if parquet_available():
        import pandas as pd

        pq = out_dir / f"{name}.parquet"
        pd.DataFrame([{c: r.get(c) for c in columns} for r in rows], columns=columns).to_parquet(pq, index=False)
        written.append(pq.name)
    return written


def export_machine_data(out_dir: Path, *, equipment: List[Dict[str, Any]], locations: List[Dict[str, Any]],
                        series_by_vin: Dict[str, Dict[str, List[Tuple[datetime, float]]]],
                        operations: List[Dict[str, Any]]) -> Dict[str, Any]:
    out_dir = Path(out_dir)
    locs_by_vin: Dict[str, List[Dict[str, Any]]] = {}
    for l in locations:
        locs_by_vin.setdefault(l["vin"], []).append(l)
    vins = sorted(set(locs_by_vin) | set(series_by_vin))
    daily, hourly = [], []
    for vin in vins:
        daily += hours_table(vin, series_by_vin.get(vin, {}), locs_by_vin.get(vin, []), "day")
        hourly += hours_table(vin, series_by_vin.get(vin, {}), locs_by_vin.get(vin, []), "hour")
    files = []
    files += write_table(out_dir, "cnh_machine_locations", LOCATION_COLUMNS,
                         sorted(locations, key=lambda l: (l["vin"], l["datetime_utc"])))
    files += write_table(out_dir, "cnh_machine_hours_daily", HOURS_COLUMNS, daily)
    files += write_table(out_dir, "cnh_machine_hours_hourly", HOURS_COLUMNS, hourly)
    files += write_table(out_dir, "cnh_machine_operations", OPERATION_COLUMNS, operations)
    files += write_table(out_dir, "cnh_fleet_equipment", EQUIPMENT_COLUMNS, equipment)
    return {"files": files, "vins": len(vins), "location_rows": len(locations), "daily_rows": len(daily),
            "hourly_rows": len(hourly), "operation_rows": len(operations), "equipment_rows": len(equipment),
            "parquet": parquet_available()}
