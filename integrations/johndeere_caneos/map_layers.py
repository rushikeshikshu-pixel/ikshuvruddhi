# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos/map_layers.py
===========================================
Builds Deere Map Layer images + request bodies from the same per-plot SatCane values the exporter already
publishes in each Map Layer Summary. The repo has no per-pixel maturity surface for these three plots, so every
image is the plot boundary polygon filled with the plot's real value colour (transparent outside the boundary).
Nothing is interpolated or invented; legend bands that are not data-driven are not fabricated.
"""
from __future__ import annotations

import io
import re
from typing import Any, Dict, List, Sequence, Tuple

from PIL import Image, ImageDraw

MAX_SIDE_PX = 512
OBSERVED_UNIT_ID = "NDVI"
CCS_UNIT_ID = "percent"
PRIORITY_UNIT_ID = "priority"
CCS_UNCERTAINTY = 0.62

# NDVI classes are the ones the exporter already advertises in its Layer 1 legend.
NDVI_CLASSES: List[Tuple[str, float, float, str]] = [
    ("Bare / Harvested (< 0.45)", -1.0, 0.45, "#dc2626"),
    ("Ripening Cane (0.45 - 0.60)", 0.45, 0.60, "#f59e0b"),
    ("Dense Standing Cane (>= 0.60)", 0.60, 1.0, "#16a34a"),
]
PRIORITY_COLORS = {1: "#dc2626", 2: "#f59e0b", 3: "#16a34a"}
CCS_COLOR = "#2563eb"
OTHER_COLOR = "#6b7280"


def hex_to_rgb(hex_color: str) -> Tuple[int, int, int]:
    h = hex_color.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def plot_extent(ring_lat_lon: Sequence[Sequence[float]]) -> Dict[str, float]:
    lats = [float(p[0]) for p in ring_lat_lon]
    lons = [float(p[1]) for p in ring_lat_lon]
    return {
        "minimumLatitude": min(lats),
        "maximumLatitude": max(lats),
        "minimumLongitude": min(lons),
        "maximumLongitude": max(lons),
    }


def render_png(ring_lat_lon: Sequence[Sequence[float]], hex_color: str, max_side: int = MAX_SIDE_PX) -> bytes:
    """RGBA PNG covering the plot extent; boundary polygon filled with one colour, transparent elsewhere."""
    import math

    ext = plot_extent(ring_lat_lon)
    lat_span = max(ext["maximumLatitude"] - ext["minimumLatitude"], 1e-9)
    lon_span = max(ext["maximumLongitude"] - ext["minimumLongitude"], 1e-9)
    mid_lat = (ext["maximumLatitude"] + ext["minimumLatitude"]) / 2.0
    width_m = lon_span * math.cos(math.radians(mid_lat))
    height_m = lat_span
    if width_m >= height_m:
        w, h = max_side, max(2, int(round(max_side * height_m / width_m)))
    else:
        w, h = max(2, int(round(max_side * width_m / height_m))), max_side
    pts = [
        ((float(lon) - ext["minimumLongitude"]) / lon_span * (w - 1), (ext["maximumLatitude"] - float(lat)) / lat_span * (h - 1))
        for lat, lon in ring_lat_lon
    ]
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(img).polygon(pts, fill=hex_to_rgb(hex_color) + (255,))
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def _kv(name: str, value: Any) -> Dict[str, str]:
    return {"name": name, "value": str(value)}


def build_layer_spec(item: Dict[str, Any], layer: Dict[str, Any], index: int) -> Dict[str, Any]:
    """Returns {title,text,metadata,extent,legends,sort_name,color_hex,filename} for one Map Layer."""
    key = layer["layer_key"]
    metrics = layer.get("metrics", {})
    plot_id = item["plot_id"]
    if key == "caneos_observed_canopy":
        ndvi = float(metrics["optical_ndvi"])
        ranges, color = [], OTHER_COLOR
        for label, lo, hi, hx in NDVI_CLASSES:
            inside = lo <= ndvi < hi or (hi >= 1.0 and ndvi >= lo)
            if inside:
                color = hx
            ranges.append({"label": label, "minimum": lo, "maximum": hi, "hexColor": hx, "percent": 100.0 if inside else 0.0})
        legends = {"unitId": OBSERVED_UNIT_ID, "ranges": ranges}
    elif key == "caneos_maturity_ccs":
        ccs = float(metrics["predicted_ccs_pct"])
        unc = float(metrics.get("ccs_uncertainty_margin", CCS_UNCERTAINTY))
        color = CCS_COLOR
        legends = {
            "unitId": CCS_UNIT_ID,
            "ranges": [
                {
                    "label": f"Predicted CCS {ccs:.2f}% (+/-{unc:.2f})",
                    "minimum": round(ccs - unc, 2),
                    "maximum": round(ccs + unc, 2),
                    "hexColor": CCS_COLOR,
                    "percent": 100.0,
                }
            ],
        }
    elif key == "caneos_harvest_priority":
        priority = str(metrics["harvest_priority"])
        m = re.search(r"(\d+)", priority)
        n = int(m.group(1)) if m else 0
        color = PRIORITY_COLORS.get(n, OTHER_COLOR)
        legends = {
            "unitId": PRIORITY_UNIT_ID,
            "ranges": [{"label": priority, "minimum": float(n), "maximum": float(n + 1), "hexColor": color, "percent": 100.0}],
        }
    else:
        raise ValueError(f"Unknown layer_key {key!r}")

    metadata = [_kv("provenance_tier", layer.get("provenance_tier", "")), _kv("plot_id", plot_id), _kv("ticket_id", "4703312")]
    for k, v in metrics.items():
        metadata.append(_kv(k, v))
    metadata.append(
        _kv(
            "image_basis",
            "Plot boundary filled with the plot-level value; no per-pixel surface. Sandbox test data, not for payment.",
        )
    )
    text = layer.get("summary_text", "") + " | Plot-level value drawn inside the plot boundary (no per-pixel data)."
    return {
        "title": layer["title"],
        "text": text,
        "metadata": metadata,
        "extent": plot_extent(item["boundary_rings_lat_lon"]),
        "legends": legends,
        "sort_name": f"{index + 1:02d}",
        "color_hex": color,
        "filename": f"caneos_{plot_id}_{key}.png",
    }
