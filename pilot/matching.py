from __future__ import annotations

from ranking import parse_date


def _norm(value: object) -> str:
    return " ".join(str(value or "").strip().lower().split())


def match_register(fields: list[dict], register_rows: list[dict]) -> tuple[list[dict], list[str]]:
    by_id = {_norm(row.get("field_id") or row.get("id") or row.get("talhao_id")): row for row in register_rows}
    by_name = {_norm(row.get("name") or row.get("field") or row.get("talhao") or row.get("nome")): row for row in register_rows}
    used = set()
    mismatches: list[str] = []
    matched = []
    for field in fields:
        row = None
        key_id = _norm(field.get("field_id") or field.get("id"))
        key_name = _norm(field.get("name"))
        if key_id and key_id in by_id and key_id:
            row = by_id[key_id]
        elif key_name and key_name in by_name and key_name:
            row = by_name[key_name]
        if row is None:
            mismatches.append(f"sem_cadastro:{field.get('field_id') or field.get('name')}")
            matched.append({**field, "register": None})
            continue
        used.add(id(row))
        matched.append({**field, "register": row})
    for row in register_rows:
        if id(row) not in used:
            mismatches.append(f"cadastro_sem_talhao:{row.get('field_id') or row.get('name') or row.get('talhao')}")
    return matched, mismatches


def parse_decimal(value: object) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in {"nan", "none"}:
        return None
    if "," in text and "." in text:
        text = text.replace(".", "").replace(",", ".")
    elif "," in text:
        text = text.replace(",", ".")
    try:
        return float(text)
    except ValueError:
        return None


def register_dates(row: dict | None) -> tuple:
    if not row:
        return None, None, "", ""
    last_cut = parse_date(
        row.get("last_cut") or row.get("ultimo_corte") or row.get("data_corte") or row.get("Último corte") or row.get("ultimo corte")
    )
    planting = parse_date(row.get("planting") or row.get("plantio") or row.get("data_plantio") or row.get("Data plantio"))
    variety = str(row.get("variety") or row.get("variedade") or row.get("Variedade") or "").strip()
    group = str(row.get("variety_group") or row.get("grupo") or row.get("maturacao") or row.get("maturação") or "").strip()
    return last_cut, planting, variety, group
