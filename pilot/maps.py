from __future__ import annotations

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Polygon as MplPolygon
from shapely.geometry import shape


COLORS = {"Alta": "#b42318", "Média": "#b54708", "Baixa": "#027a48", "Sem dados": "#667085"}


def write_png(features: list[dict], ranked: list[dict], path: Path, title: str) -> None:
    fig, ax = plt.subplots(figsize=(8, 8))
    by_id = {row["field_id"]: row for row in ranked}
    for feature in features:
        geom = shape(feature["geometry"])
        props = feature.get("properties") or {}
        field_id = str(props.get("fieldId") or feature.get("id") or "")
        priority = (by_id.get(field_id) or {}).get("priority") or "Sem dados"
        color = COLORS.get(priority, "#667085")
        polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]
        for poly in polys:
            xs, ys = poly.exterior.xy
            ax.add_patch(MplPolygon(list(zip(xs, ys)), closed=True, facecolor=color, edgecolor="#1c2416", alpha=0.75, linewidth=0.8))
            for hole in poly.interiors:
                hx, hy = hole.xy
                ax.add_patch(MplPolygon(list(zip(hx, hy)), closed=True, facecolor="#f4f1e8", edgecolor="#1c2416", linewidth=0.5))
    ax.autoscale()
    ax.set_aspect("equal", adjustable="datalim")
    ax.set_title(title)
    ax.set_xlabel("Longitude")
    ax.set_ylabel("Latitude")
    fig.tight_layout()
    fig.savefig(path, dpi=140)
    plt.close(fig)


def write_html(features: list[dict], ranked: list[dict], path: Path, title: str) -> None:
    payload = {"features": features, "ranked": ranked, "title": title, "colors": COLORS}
    html = f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <title>{title}</title>
  <style>
    body {{ font-family: Segoe UI, sans-serif; margin: 16px; background: #f4f1e8; color: #1c2416; }}
    svg {{ width: 100%; max-width: 900px; background: #fffdf8; border: 1px solid #d7dece; }}
    .note {{ color: #8a3b2a; font-weight: 600; }}
  </style>
</head>
<body>
  <h1>{title}</h1>
  <p class="note">PLANEJAMENTO APENAS — AINDA NÃO VALIDADO. Sem previsão de ATR/CCS/açúcar.</p>
  <svg id="map" viewBox="0 0 900 700"></svg>
  <script>
    const data = {json.dumps(payload)};
    const svg = document.getElementById('map');
    const coords = [];
    for (const f of data.features) {{
      const polys = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [f.geometry.coordinates];
      for (const poly of polys) for (const ring of poly) for (const pt of ring) coords.push(pt);
    }}
    const xs = coords.map(c => c[0]), ys = coords.map(c => c[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const sx = x => 40 + (x - minX) / Math.max(1e-9, maxX - minX) * 820;
    const sy = y => 660 - (y - minY) / Math.max(1e-9, maxY - minY) * 620;
    const ranked = Object.fromEntries(data.ranked.map(r => [r.field_id, r]));
    for (const f of data.features) {{
      const id = (f.properties && (f.properties.fieldId || f.id)) || f.id;
      const priority = (ranked[id] && ranked[id].priority) || 'Sem dados';
      const color = data.colors[priority] || '#667085';
      const polys = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : [f.geometry.coordinates];
      for (const poly of polys) {{
        const d = poly.map(ring => ring.map((pt,i) => (i?'L':'M') + sx(pt[0]) + ' ' + sy(pt[1])).join(' ') + ' Z').join(' ');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', color);
        path.setAttribute('fill-opacity', '0.75');
        path.setAttribute('stroke', '#1c2416');
        path.setAttribute('fill-rule', 'evenodd');
        svg.appendChild(path);
      }}
    }}
  </script>
</body>
</html>
"""
    path.write_text(html, encoding="utf-8")
