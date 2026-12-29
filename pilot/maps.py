from __future__ import annotations

import json
import math
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Patch, Polygon as MplPolygon
from shapely.geometry import shape


COLORS = {"Alta": "#b42318", "Média": "#b54708", "Baixa": "#027a48", "Sem dados": "#667085"}


def _aspect(ax, lats: list[float]) -> None:
    if not lats:
        ax.set_aspect("equal", adjustable="datalim")
        return
    lat = sum(lats) / len(lats)
    ax.set_aspect(1.0 / max(0.2, math.cos(math.radians(lat))), adjustable="datalim")


def write_png(features: list[dict], ranked: list[dict], path: Path, title: str) -> None:
    fig, ax = plt.subplots(figsize=(9, 8))
    by_id = {row["field_id"]: row for row in ranked}
    lats: list[float] = []
    for feature in features:
        geom = shape(feature["geometry"])
        props = feature.get("properties") or {}
        field_id = str(props.get("fieldId") or feature.get("id") or "")
        ranked_row = by_id.get(field_id) or {}
        priority = ranked_row.get("priority") or "Sem dados"
        color = COLORS.get(priority, "#667085")
        polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]
        for poly in polys:
            xs, ys = poly.exterior.xy
            lats.extend(list(ys))
            ax.add_patch(MplPolygon(list(zip(xs, ys)), closed=True, facecolor=color, edgecolor="#1c2416", alpha=0.75, linewidth=0.8))
            for hole in poly.interiors:
                hx, hy = hole.xy
                ax.add_patch(MplPolygon(list(zip(hx, hy)), closed=True, facecolor="#f4f1e8", edgecolor="#1c2416", linewidth=0.5))
            cx, cy = poly.centroid.x, poly.centroid.y
            label = str(ranked_row.get("rank") or props.get("name") or field_id)
            ax.text(cx, cy, label, ha="center", va="center", fontsize=8, color="#1c2416")
    ax.autoscale()
    _aspect(ax, lats)
    ax.set_title(title)
    ax.set_xlabel("Longitude")
    ax.set_ylabel("Latitude")
    ax.legend(
        handles=[Patch(facecolor=color, edgecolor="#1c2416", label=label) for label, color in COLORS.items()],
        title="Prioridade",
        loc="best",
    )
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
    .legend span {{ display:inline-block; width:12px; height:12px; margin-right:6px; }}
  </style>
</head>
<body>
  <h1>{title}</h1>
  <p class="note">PLANEJAMENTO APENAS — AINDA NÃO VALIDADO. Sem previsão de ATR/CCS/açúcar.</p>
  <p class="legend">
    <span style="background:#b42318"></span>Alta
    <span style="background:#b54708"></span>Média
    <span style="background:#027a48"></span>Baixa
    <span style="background:#667085"></span>Sem dados
  </p>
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
    const lat0 = (minY + maxY) / 2;
    const kx = Math.cos(lat0 * Math.PI / 180);
    const spanX = Math.max(1e-9, (maxX - minX) * kx), spanY = Math.max(1e-9, maxY - minY);
    const scale = Math.min(820 / spanX, 620 / spanY);
    const sx = x => 450 + (x - (minX + maxX) / 2) * kx * scale;
    const sy = y => 350 - (y - (minY + maxY) / 2) * scale;
    const ranked = Object.fromEntries(data.ranked.map(r => [r.field_id, r]));
    for (const f of data.features) {{
      const id = (f.properties && (f.properties.fieldId || f.id)) || f.id;
      const row = ranked[id] || {{}};
      const priority = row.priority || 'Sem dados';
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
        const cx = poly[0].reduce((s, pt) => s + pt[0], 0) / poly[0].length;
        const cy = poly[0].reduce((s, pt) => s + pt[1], 0) / poly[0].length;
        const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', sx(cx));
        text.setAttribute('y', sy(cy));
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-size', '12');
        text.textContent = row.rank || (f.properties && f.properties.name) || id;
        svg.appendChild(text);
      }}
    }}
  </script>
</body>
</html>
"""
    path.write_text(html, encoding="utf-8")
