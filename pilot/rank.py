#!/usr/bin/env python3
"""CaneOS mill harvest-priority pilot. Planning only, not validated."""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from datetime import date
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))

from matching import match_register, register_dates
from maps import write_html, write_png
from ranking import FieldInput, parse_date, rank_fields, spearman
from satellite import fields_indices

DISCLAIMER = "PLANEJAMENTO APENAS — AINDA NÃO VALIDADO. Sem previsão de ATR, CCS ou açúcar."
USER_AGENT = "CaneOS-Pilot/1.0 (+https://ikshuintelligence.com)"
GAP_PT = {
    "cadastro": "sem cadastro da usina",
    "idade_cultura": "idade da cultura ausente",
    "grupo_variedade": "grupo de maturação ausente",
    "satelite": "sem leitura de satélite",
    "satelite_nao_consultado": "satélite não consultado",
    "sem_sinal_para_ranquear": "sem sinal para ranquear",
    "possivel_colheita": "possível talhão já colhido ou solo exposto",
}


def xlsx_safe(value: object) -> object:
    if isinstance(value, str) and value[:1] in {"=", "+", "-", "@"}:
        return "'" + value
    return value


def load_geojson(path: Path) -> list[dict]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("type") == "FeatureCollection":
        return list(payload.get("features") or [])
    raise SystemExit("GeoJSON must be a FeatureCollection")


def load_register(path: Path) -> list[dict]:
    if path.suffix.lower() in {".xlsx", ".xls"}:
        frame = pd.read_excel(path)
        return frame.fillna("").to_dict(orient="records")
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def fetch_export(worker: str, mill_id: str, secret: str) -> dict:
    import requests

    features = []
    missing = []
    cursor = None
    while True:
        params = {"cursor": cursor} if cursor else {}
        response = requests.get(
            f"{worker.rstrip('/')}/connect/staff/mills/{mill_id}/fields",
            headers={"Authorization": f"Bearer {secret}", "User-Agent": USER_AGENT},
            params=params,
            timeout=60,
        )
        response.raise_for_status()
        page = response.json()
        features.extend(page.get("features") or [])
        missing.extend(page.get("fieldsWithoutBoundary") or [])
        cursor = page.get("nextCursor")
        if not cursor:
            break
    return {"type": "FeatureCollection", "features": features, "fieldsWithoutBoundary": missing}


def cmd_rank(args: argparse.Namespace) -> int:
    as_of = parse_date(args.as_of)
    if as_of is None:
        raise SystemExit("--as-of YYYY-MM-DD is required")
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    if args.export_worker:
        secret = args.staff_secret or os.environ.get("STAFF_API_SECRET") or ""
        if not secret:
            raise SystemExit("STAFF_API_SECRET is required to pull the Worker export")
        collection = fetch_export(args.export_worker, args.mill_id, secret)
        geojson_path = out / "fields_export.geojson"
        geojson_path.write_text(json.dumps(collection), encoding="utf-8")
    else:
        collection = json.loads(Path(args.geojson).read_text(encoding="utf-8"))
        geojson_path = Path(args.geojson)

    features = collection.get("features") or []
    missing_boundary = collection.get("fieldsWithoutBoundary") or []
    register = load_register(Path(args.register))
    field_rows = []
    for feature in features:
        props = feature.get("properties") or {}
        field_rows.append(
            {
                "field_id": str(props.get("fieldId") or feature.get("id") or ""),
                "name": str(props.get("name") or ""),
                "farm": str(props.get("farm") or ""),
                "area_ha": props.get("areaHa"),
                "geometry": feature.get("geometry"),
            }
        )
    matched, mismatches = match_register(field_rows, register)
    sat_by_id = {}
    if not args.skip_satellite:
        geometries = {row["field_id"]: row["geometry"] for row in matched if row.get("geometry") and row.get("field_id")}
        sat_by_id = fields_indices(geometries, as_of)

    inputs: list[FieldInput] = []
    for row in matched:
        last_cut, planting, variety, group = register_dates(row.get("register"))
        gaps = []
        if row.get("register") is None:
            gaps.append("cadastro")
        sat = sat_by_id.get(row["field_id"]) or {"ndvi": None, "ndre": None, "ndmi": None, "ndvi_trend": None, "obs": 0}
        if args.skip_satellite:
            gaps.append("satelite_nao_consultado")
        elif sat["obs"] == 0:
            gaps.append("satelite")
        inputs.append(
            FieldInput(
                field_id=row["field_id"],
                name=row["name"],
                farm=row["farm"],
                area_ha=row.get("area_ha"),
                last_cut=last_cut,
                planting=planting,
                variety=variety,
                variety_group=group,
                ndvi=sat.get("ndvi"),
                ndre=sat.get("ndre"),
                ndmi=sat.get("ndmi"),
                ndvi_trend=sat.get("ndvi_trend"),
                satellite_obs=int(sat.get("obs") or 0),
                gaps=gaps,
            )
        )

    ranked = rank_fields(inputs, as_of)
    records = []
    for item in ranked:
        records.append(
            {
                "Rank": item.rank,
                "Prioridade": item.priority,
                "Talhão": item.name,
                "ID do talhão": item.field_id,
                "Fazenda": item.farm,
                "Área (ha)": item.area_ha,
                "Idade da cultura (dias)": item.crop_age_days,
                "Variedade": item.variety,
                "Grupo de maturação": item.variety_group,
                "NDVI": item.ndvi,
                "NDRE": item.ndre,
                "NDMI": item.ndmi,
                "Tendência NDVI": item.ndvi_trend,
                "Lacunas de dados": ", ".join(GAP_PT.get(gap, gap) for gap in item.gaps),
                "Aviso": DISCLAIMER,
            }
        )
    records = [{key: xlsx_safe(value) for key, value in row.items()} for row in records]
    frame = pd.DataFrame(records)
    xlsx = out / "ranking_prioridade_colheita.xlsx"
    with pd.ExcelWriter(xlsx, engine="openpyxl") as writer:
        frame.to_excel(writer, index=False, sheet_name="Ranking")
        pd.DataFrame(
            {
                "item": ["aviso", "as_of", "fonte_satelite", "mismatches", "talhoes_sem_limite"],
                "valor": [
                    DISCLAIMER,
                    as_of.isoformat(),
                    "Sentinel-2 L2A Earth Search, mascarado por SCL, somente cenas até a data de corte",
                    "; ".join(mismatches),
                    json.dumps(missing_boundary, ensure_ascii=False),
                ],
            }
        ).to_excel(writer, index=False, sheet_name="Notas")
    ranked_json = [
        {
            "rank": item.rank,
            "priority": item.priority,
            "field_id": item.field_id,
            "name": item.name,
            "farm": item.farm,
            "score": item.score,
            "gaps": item.gaps,
        }
        for item in ranked
    ]
    (out / "ranking.json").write_text(json.dumps(ranked_json, ensure_ascii=False, indent=2), encoding="utf-8")
    title = args.title or "CaneOS ranking de prioridade de colheita"
    write_png(features, ranked_json, out / "ranking_mapa.png", title)
    write_html(features, ranked_json, out / "ranking_mapa.html", title)
    (out / "mismatches.txt").write_text("\n".join(mismatches) or "nenhum", encoding="utf-8")
    print(DISCLAIMER)
    print(f"wrote {xlsx}")
    if mismatches:
        print("mismatches:")
        for item in mismatches:
            print(" ", item)
    return 0


def cmd_backtest(args: argparse.Namespace) -> int:
    ranking = json.loads(Path(args.ranking).read_text(encoding="utf-8"))
    atr_rows = load_register(Path(args.atr))
    atr_by_id = {}
    atr_by_name = {}
    for row in atr_rows:
        from matching import parse_decimal

        atr = parse_decimal(row.get("atr") or row.get("ATR") or row.get("atr_kg_t"))
        if atr is None:
            continue
        if row.get("field_id") or row.get("id"):
            atr_by_id[str(row.get("field_id") or row.get("id")).strip().lower()] = atr
        name = str(row.get("name") or row.get("talhao") or "").strip().lower()
        if name:
            atr_by_name[name] = atr
    scores = []
    ages = []
    atrs = []
    for item in ranking:
        atr = atr_by_id.get(str(item.get("field_id") or "").lower()) or atr_by_name.get(str(item.get("name") or "").lower())
        if atr is None or item.get("score") is None:
            continue
        scores.append(float(item["score"]))
        atrs.append(atr)
        # crop age is not in ranking.json; optional column via ranking xlsx is skipped
    # reload ages from ranking json if present
    result = {
        "n": len(atrs),
        "spearman_ranking": spearman(scores, atrs),
        "n_age": 0,
        "spearman_crop_age_baseline": None,
        "note": DISCLAIMER,
    }
    if args.ages:
        age_rows = load_register(Path(args.ages))
        age_scores = []
        age_atrs = []
        as_of = parse_date(args.as_of) if args.as_of else None
        from ranking import crop_age_days

        for row in age_rows:
            atr = atr_by_id.get(str(row.get("field_id") or "").lower()) or atr_by_name.get(str(row.get("name") or "").lower())
            last_cut, planting, _, _ = register_dates(row)
            age = crop_age_days(as_of, last_cut, planting) if as_of else None
            if atr is None or age is None:
                continue
            age_scores.append(float(age))
            age_atrs.append(atr)
        result["n_age"] = len(age_atrs)
        result["spearman_crop_age_baseline"] = spearman(age_scores, age_atrs)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CaneOS mill ranking pilot")
    sub = parser.add_subparsers(dest="cmd", required=True)
    rank = sub.add_parser("rank")
    rank.add_argument("--geojson")
    rank.add_argument("--register", required=True)
    rank.add_argument("--as-of", required=True)
    rank.add_argument("--out", required=True)
    rank.add_argument("--export-worker")
    rank.add_argument("--mill-id")
    rank.add_argument("--staff-secret")
    rank.add_argument("--skip-satellite", action="store_true")
    rank.add_argument("--title")
    rank.set_defaults(func=cmd_rank)
    backtest = sub.add_parser("backtest")
    backtest.add_argument("--ranking", required=True)
    backtest.add_argument("--atr", required=True)
    backtest.add_argument("--ages")
    backtest.add_argument("--as-of")
    backtest.set_defaults(func=cmd_backtest)
    args = parser.parse_args(argv)
    if args.cmd == "rank" and not args.geojson and not args.export_worker:
        raise SystemExit("provide --geojson or --export-worker")
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
