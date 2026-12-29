"""Sentinel-2 L2A zonal indices from public Earth Search STAC. No credentials."""

from __future__ import annotations

import os
from datetime import date, datetime, timedelta
from typing import Any

import numpy as np
import requests
from pyproj import Transformer
from rasterio.features import geometry_mask
from rasterio.warp import transform_geom
from shapely.geometry import shape

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("GDAL_HTTP_TIMEOUT", "30")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif,.TIF,.tiff")

STAC_URL = "https://earth-search.aws.element84.com/v1/search"
COLLECTION = "sentinel-2-l2a"
SCL_VALID = {4, 5, 6, 7}
USER_AGENT = "CaneOS-Pilot/1.0 (+https://ikshuintelligence.com)"
MAX_CLUSTER_DEG = 0.18


def _search(bbox: list[float], start: date, end: date) -> list[dict[str, Any]]:
    body = {
        "collections": [COLLECTION],
        "bbox": bbox,
        "datetime": f"{start.isoformat()}T00:00:00Z/{end.isoformat()}T23:59:59Z",
        "limit": 50,
        "query": {"eo:cloud_cover": {"lt": 80}},
    }
    items: list[dict[str, Any]] = []
    url = STAC_URL
    while url:
        headers = {"User-Agent": USER_AGENT}
        response = (
            requests.post(url, json=body, timeout=60, headers=headers)
            if url == STAC_URL
            else requests.get(url, timeout=60, headers=headers)
        )
        response.raise_for_status()
        payload = response.json()
        items.extend(payload.get("features") or [])
        next_link = None
        for link in payload.get("links") or []:
            if link.get("rel") == "next":
                next_link = link.get("href")
        url = next_link
        body = None
        if len(items) >= 80:
            break
    items.sort(key=lambda item: item.get("properties", {}).get("datetime") or "")
    return items


def _asset_href(item: dict[str, Any], *keys: str) -> str | None:
    assets = item.get("assets") or {}
    for key in keys:
        asset = assets.get(key)
        if asset and asset.get("href"):
            return asset["href"]
    return None


def _align(data: np.ndarray, shape_: tuple[int, int]) -> np.ndarray:
    if data.shape == shape_:
        return data
    rows = np.linspace(0, data.shape[0] - 1, shape_[0]).astype(int)
    cols = np.linspace(0, data.shape[1] - 1, shape_[1]).astype(int)
    return data[rows][:, cols]


def _median(values: np.ndarray) -> float | None:
    finite = values[np.isfinite(values)]
    if finite.size < 4:
        return None
    return float(np.median(finite))


def _read_window(href: str, bbox_wgs84: tuple[float, float, float, float], pad: float = 0.0003):
    import rasterio
    from rasterio.windows import from_bounds as window_from_bounds

    minx, miny, maxx, maxy = bbox_wgs84
    with rasterio.open(href) as src:
        transformer = Transformer.from_crs("EPSG:4326", src.crs, always_xy=True)
        xs, ys = transformer.transform([minx - pad, maxx + pad], [miny - pad, maxy + pad])
        left, right = min(xs), max(xs)
        bottom, top = min(ys), max(ys)
        window = window_from_bounds(left, bottom, right, top, src.transform)
        data = src.read(1, window=window, boundless=True, fill_value=0)
        transform = src.window_transform(window)
        return data, transform, src.crs


def _pick_scenes(items: list[dict[str, Any]], as_of: date, limit: int = 12) -> list[dict[str, Any]]:
    eligible = []
    for item in items:
        observed = (item.get("properties") or {}).get("datetime") or ""
        if observed[:10] > as_of.isoformat():
            continue
        eligible.append(item)
    if len(eligible) <= limit:
        return eligible
    # Keep a spread of dates, preferring lower cloud cover inside each bucket.
    buckets: list[list[dict[str, Any]]] = [[] for _ in range(limit)]
    for i, item in enumerate(eligible):
        buckets[min(limit - 1, int(i * limit / len(eligible)))].append(item)
    picked = []
    for bucket in buckets:
        if not bucket:
            continue
        bucket.sort(key=lambda item: float((item.get("properties") or {}).get("eo:cloud_cover") or 100))
        picked.append(bucket[0])
    return picked


def _empty() -> dict[str, Any]:
    return {"ndvi": None, "ndre": None, "ndmi": None, "ndvi_trend": None, "obs": 0, "series": []}


def _baseline_offset(item: dict[str, Any]) -> float:
    props = item.get("properties") or {}
    if props.get("earthsearch:boa_offset_applied") is True:
        return 0.0
    raw = str(props.get("s2:processing_baseline") or "0")
    try:
        return 1000.0 if float(raw) >= 4.0 else 0.0
    except ValueError:
        return 0.0


def _clusters(geometries: dict[str, dict]) -> list[dict[str, dict]]:
    remaining = dict(geometries)
    clusters: list[dict[str, dict]] = []
    while remaining:
        field_id, geom = next(iter(remaining.items()))
        cluster = {field_id: geom}
        del remaining[field_id]
        changed = True
        while changed:
            changed = False
            bounds = [shape(g).bounds for g in cluster.values()]
            box = [min(b[0] for b in bounds), min(b[1] for b in bounds), max(b[2] for b in bounds), max(b[3] for b in bounds)]
            for other_id, other in list(remaining.items()):
                ob = shape(other).bounds
                merged = [min(box[0], ob[0]), min(box[1], ob[1]), max(box[2], ob[2]), max(box[3], ob[3])]
                if (merged[2] - merged[0]) <= MAX_CLUSTER_DEG and (merged[3] - merged[1]) <= MAX_CLUSTER_DEG:
                    cluster[other_id] = other
                    del remaining[other_id]
                    changed = True
        clusters.append(cluster)
    return clusters


def _scene_indices(item: dict[str, Any], geometries: dict[str, dict], bbox: tuple[float, float, float, float]) -> dict[str, dict[str, Any]]:
    observed = ((item.get("properties") or {}).get("datetime") or "")[:10]
    red_href = _asset_href(item, "red", "B04")
    nir_href = _asset_href(item, "nir", "B08")
    re_href = _asset_href(item, "rededge1", "B05")
    swir_href = _asset_href(item, "swir16", "B11")
    scl_href = _asset_href(item, "scl", "SCL")
    if not all([red_href, nir_href, scl_href]):
        return {}
    red, transform, crs = _read_window(red_href, bbox)
    nir = _align(_read_window(nir_href, bbox)[0], red.shape)
    scl = _align(_read_window(scl_href, bbox)[0], red.shape)
    rededge = _align(_read_window(re_href, bbox)[0], red.shape) if re_href else None
    swir = _align(_read_window(swir_href, bbox)[0], red.shape) if swir_href else None
    offset = _baseline_offset(item)
    red_f = (red.astype(np.float32) - offset) / 10000.0
    nir_f = (nir.astype(np.float32) - offset) / 10000.0
    out: dict[str, dict[str, Any]] = {}
    for field_id, geometry in geometries.items():
        projected = transform_geom("EPSG:4326", crs, geometry)
        mask = geometry_mask([projected], out_shape=red.shape, transform=transform, invert=True)
        valid = mask & np.isin(scl, list(SCL_VALID))
        if valid.sum() < 4:
            continue
        ndvi = np.full(red_f.shape, np.nan, dtype=np.float32)
        ndvi[valid] = (nir_f[valid] - red_f[valid]) / (nir_f[valid] + red_f[valid] + 1e-6)
        ndre = None
        ndmi = None
        if rededge is not None:
            re_f = (rededge.astype(np.float32) - offset) / 10000.0
            ndre_arr = np.full(red_f.shape, np.nan, dtype=np.float32)
            ndre_arr[valid] = (nir_f[valid] - re_f[valid]) / (nir_f[valid] + re_f[valid] + 1e-6)
            ndre = _median(ndre_arr)
        if swir is not None:
            sw_f = (swir.astype(np.float32) - offset) / 10000.0
            ndmi_arr = np.full(red_f.shape, np.nan, dtype=np.float32)
            ndmi_arr[valid] = (nir_f[valid] - sw_f[valid]) / (nir_f[valid] + sw_f[valid] + 1e-6)
            ndmi = _median(ndmi_arr)
        out[field_id] = {"date": observed, "ndvi": _median(ndvi), "ndre": ndre, "ndmi": ndmi}
    return out


def fields_indices(geometries: dict[str, dict], as_of: date, lookback_days: int = 90) -> dict[str, dict[str, Any]]:
    if not geometries:
        return {}
    series: dict[str, list[dict[str, Any]]] = {field_id: [] for field_id in geometries}
    start = as_of - timedelta(days=lookback_days)
    for cluster in _clusters(geometries):
        bounds = [shape(geom).bounds for geom in cluster.values()]
        bbox = (
            min(b[0] for b in bounds),
            min(b[1] for b in bounds),
            max(b[2] for b in bounds),
            max(b[3] for b in bounds),
        )
        items = _pick_scenes(_search(list(bbox), start, as_of), as_of)
        print(f"satellite as-of {as_of.isoformat()} cluster={len(cluster)} scenes={len(items)}", flush=True)
        for item in items:
            try:
                values = _scene_indices(item, cluster, bbox)
            except Exception as error:
                print(f"scene skip {item.get('id')}: {error}", flush=True)
                continue
            print(f"scene {((item.get('properties') or {}).get('datetime') or '')[:10]} {item.get('id')}", flush=True)
            for field_id, row in values.items():
                series[field_id].append(row)

    out: dict[str, dict[str, Any]] = {}
    for field_id, rows in series.items():
        usable = [row for row in rows if row["ndvi"] is not None]
        if not usable:
            out[field_id] = _empty()
            continue
        recent = usable[-3:]
        ndre_vals = [row["ndre"] for row in recent if row["ndre"] is not None]
        ndmi_vals = [row["ndmi"] for row in recent if row["ndmi"] is not None]
        trend = None
        if len(usable) >= 3:
            xs = np.array([datetime.fromisoformat(row["date"]).toordinal() for row in usable], dtype=float)
            ys = np.array([row["ndvi"] for row in usable], dtype=float)
            if np.std(xs) > 0:
                trend = float(np.polyfit(xs, ys, 1)[0])
        out[field_id] = {
            "ndvi": float(np.median([row["ndvi"] for row in recent])),
            "ndre": float(np.median(ndre_vals)) if ndre_vals else None,
            "ndmi": float(np.median(ndmi_vals)) if ndmi_vals else None,
            "ndvi_trend": trend,
            "obs": len(usable),
            "series": usable,
        }
    return out


def field_indices(geometry: dict, as_of: date, lookback_days: int = 90) -> dict[str, Any]:
    return fields_indices({"field": geometry}, as_of, lookback_days)["field"]
