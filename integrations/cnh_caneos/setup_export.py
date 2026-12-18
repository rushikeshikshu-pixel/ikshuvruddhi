# -*- coding: utf-8 -*-
"""
integrations/cnh_caneos/setup_export.py
=======================================
Builds the ZIP payloads CNH FieldOps accepts for writes (no direct boundary or map-layer write endpoint exists):
  * ISOXML setup ZIP (TASKDATA.XML with PFD/PLN/LSG/PNT) -> POST /companies/{companyId}/files, fileType=ISOXML
  * prescription shapefile ZIP (.shp/.shx/.dbf/.prj/.cpg) -> POST /companies/{companyId}/prescriptionFile
Rings are sequences of (lat, lon), the same shape the Deere exporter returns in boundary_rings_lat_lon.
"""
from __future__ import annotations

import io
import struct
import zipfile
from typing import Any, Dict, List, Sequence, Tuple
from xml.sax.saxutils import quoteattr

Ring = Sequence[Sequence[float]]


def _closed(ring: Ring) -> List[Tuple[float, float]]:
    pts = [(float(p[0]), float(p[1])) for p in ring]
    if pts and pts[0] != pts[-1]:
        pts.append(pts[0])
    return pts


def build_isoxml_setup_zip(plots: Sequence[Dict[str, Any]], customer_name: str = "Gangamai", farm_name: str = "Gangamai") -> bytes:
    parts = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<ISO11783_TaskData VersionMajor="4" VersionMinor="0" ManagementSoftwareManufacturer="Ikshu Intelligence"'
             ' ManagementSoftwareVersion="CaneOS" DataTransferOrigin="1">',
             f'<CTR A="CTR1" B={quoteattr(customer_name)}/>',
             f'<FRM A="FRM1" B={quoteattr(farm_name)} I="CTR1"/>']
    for i, p in enumerate(plots, 1):
        rings = p["boundary_rings_lat_lon"]
        if rings and isinstance(rings[0][0], (int, float)):
            rings = [rings]
        name = str(p.get("field_name") or f"plot_{p.get('plot_id', i)}")
        parts.append(f'<PFD A="PFD{i}" C={quoteattr(name)} D="CTR1" E="FRM1">')
        parts.append(f'<PLN A="1" B={quoteattr(name)}>')
        for ring in rings:
            parts.append('<LSG A="1">')
            for lat, lon in _closed(ring):
                parts.append(f'<PNT A="2" C="{lat:.8f}" D="{lon:.8f}"/>')
            parts.append('</LSG>')
        parts.append('</PLN></PFD>')
    parts.append('</ISO11783_TaskData>')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("TASKDATA/TASKDATA.XML", "\n".join(parts))
    return buf.getvalue()


def _polygon_records(rings_lon_lat: List[List[Tuple[float, float]]]) -> bytes:
    out = io.BytesIO()
    for idx, ring in enumerate(rings_lon_lat, 1):
        xs = [x for x, _ in ring]
        ys = [y for _, y in ring]
        content = struct.pack("<i", 5) + struct.pack("<4d", min(xs), min(ys), max(xs), max(ys))
        content += struct.pack("<ii", 1, len(ring)) + struct.pack("<i", 0)
        for x, y in ring:
            content += struct.pack("<2d", x, y)
        out.write(struct.pack(">ii", idx, len(content) // 2) + content)
    return out.getvalue()


def _shp_file(records: bytes, rings: List[List[Tuple[float, float]]]) -> bytes:
    xs = [x for r in rings for x, _ in r]
    ys = [y for r in rings for _, y in r]
    file_len_words = (100 + len(records)) // 2
    header = struct.pack(">i", 9994) + b"\x00" * 20 + struct.pack(">i", file_len_words)
    header += struct.pack("<ii", 1000, 5) + struct.pack("<4d", min(xs), min(ys), max(xs), max(ys)) + struct.pack("<4d", 0, 0, 0, 0)
    return header + records


def _dbf(field: str, values: List[float]) -> bytes:
    field = field[:10]
    header_len = 32 + 32 + 1
    rec_len = 1 + 12
    out = io.BytesIO()
    out.write(struct.pack("<BBBBIHH", 3, 126, 12, 15, len(values), header_len, rec_len) + b"\x00" * 20)
    out.write(field.encode("ascii").ljust(11, b"\x00") + b"N" + b"\x00" * 4 + bytes([12, 3]) + b"\x00" * 14)
    out.write(b"\x0d")
    for v in values:
        out.write(b" " + f"{v:12.3f}".encode("ascii"))
    out.write(b"\x1a")
    return out.getvalue()


WGS84_PRJ = ('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],'
             'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]')


def build_prescription_zip(plots: Sequence[Dict[str, Any]], value_key: str, attribute: str = "RATE") -> bytes:
    """One polygon per plot carrying the plot's real value (no interpolation)."""
    rings: List[List[Tuple[float, float]]] = []
    values: List[float] = []
    for p in plots:
        r = p["boundary_rings_lat_lon"]
        if r and isinstance(r[0][0], (int, float)):
            r = [r]
        rings.append([(float(pt[1]), float(pt[0])) for pt in _closed(r[0])])
        values.append(float(p[value_key]))
    recs = _polygon_records(rings)
    shp = _shp_file(recs, rings)
    offsets = []
    pos = 50
    for ring in rings:
        offsets.append((pos, (4 + 32 + 4 + 4 + 4 + 16 * len(ring)) // 2))
        pos += 4 + (4 + 32 + 4 + 4 + 4 + 16 * len(ring)) // 2
    shx = _shp_file(b"".join(struct.pack(">ii", o, l) for o, l in offsets), rings)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("prescription.shp", shp)
        zf.writestr("prescription.shx", shx)
        zf.writestr("prescription.dbf", _dbf(attribute, values))
        zf.writestr("prescription.prj", WGS84_PRJ)
        zf.writestr("prescription.cpg", "UTF-8")
    return buf.getvalue()
