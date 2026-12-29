"""Transparent relative harvest-priority ranking.

This is a planning score, not a sugar/CCS/ATR prediction. Missing inputs stay
missing: the job never fills gaps with invented values.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Iterable

VARIETY_GROUP_SCORE = {
    "precoce": 1.0,
    "early": 1.0,
    "medio": 0.55,
    "médio": 0.55,
    "medium": 0.55,
    "media": 0.55,
    "média": 0.55,
    "tardio": 0.15,
    "tardia": 0.15,
    "late": 0.15,
}

WEIGHTS = {
    "age": 0.45,
    "variety": 0.20,
    "satellite": 0.35,
}


def parse_date(value: object) -> date | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in {"nan", "none", "nat"}:
        return None
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%Y/%m/%d", "%d.%m.%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(text[:10], fmt).date()
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(text.replace("Z", "")).date()
    except ValueError:
        return None


def crop_age_days(as_of: date, last_cut: date | None, planting: date | None) -> int | None:
    start = last_cut or planting
    if start is None:
        return None
    age = (as_of - start).days
    if age < 0:
        return None
    return age


def variety_group_score(group: object) -> float | None:
    if group is None:
        return None
    key = str(group).strip().lower()
    if not key or key in {"nan", "none"}:
        return None
    return VARIETY_GROUP_SCORE.get(key)


def percentile_ranks(values: list[float | None], higher_is_priority: bool = True) -> list[float | None]:
    present = [(i, v) for i, v in enumerate(values) if v is not None]
    out: list[float | None] = [None] * len(values)
    if not present:
        return out
    ordered = sorted(present, key=lambda item: item[1], reverse=higher_is_priority)
    n = len(ordered)
    if n == 1:
        out[ordered[0][0]] = 1.0
        return out
    i = 0
    while i < n:
        j = i
        while j + 1 < n and ordered[j + 1][1] == ordered[i][1]:
            j += 1
        rank = 1.0 - ((i + j) / 2) / (n - 1)
        for k in range(i, j + 1):
            out[ordered[k][0]] = rank
        i = j + 1
    return out


def satellite_signal(ndvi: float | None, ndvi_trend: float | None, ndmi: float | None) -> float | None:
    parts: list[float] = []
    if ndvi is not None:
        parts.append(1.0 - max(0.0, min(1.0, ndvi)))
    if ndvi_trend is not None:
        parts.append(max(0.0, min(1.0, -ndvi_trend / 0.01)))
    if ndmi is not None:
        parts.append(1.0 - max(0.0, min(1.0, (ndmi + 0.2) / 0.8)))
    if not parts:
        return None
    return sum(parts) / len(parts)


@dataclass
class FieldInput:
    field_id: str
    name: str
    farm: str
    area_ha: float | None
    last_cut: date | None = None
    planting: date | None = None
    variety: str = ""
    variety_group: str = ""
    ndvi: float | None = None
    ndre: float | None = None
    ndmi: float | None = None
    ndvi_trend: float | None = None
    satellite_obs: int = 0
    gaps: list[str] = field(default_factory=list)


@dataclass
class RankedField:
    rank: int | None
    priority: str
    field_id: str
    name: str
    farm: str
    area_ha: float | None
    crop_age_days: int | None
    variety: str
    variety_group: str
    score: float | None
    age_component: float | None
    variety_component: float | None
    satellite_component: float | None
    ndvi: float | None
    ndre: float | None
    ndmi: float | None
    ndvi_trend: float | None
    gaps: list[str]


def rank_fields(fields: Iterable[FieldInput], as_of: date) -> list[RankedField]:
    rows = list(fields)
    ages = [crop_age_days(as_of, row.last_cut, row.planting) for row in rows]
    variety_scores = [variety_group_score(row.variety_group) for row in rows]
    sat_raw = [satellite_signal(row.ndvi, row.ndvi_trend, row.ndmi) for row in rows]
    age_pct = percentile_ranks([float(v) if v is not None else None for v in ages], True)
    sat_pct = percentile_ranks(sat_raw, True)

    ranked: list[RankedField] = []
    scored: list[tuple[int, float]] = []
    for i, row in enumerate(rows):
        gaps = list(row.gaps)
        if ages[i] is None:
            gaps.append("idade_cultura")
        if variety_scores[i] is None:
            gaps.append("grupo_variedade")
        if sat_raw[i] is None:
            gaps.append("satelite")
        harvested = row.ndvi is not None and row.ndvi < 0.35
        if harvested:
            gaps.append("possivel_colheita")
        components = []
        weights = []
        if age_pct[i] is not None:
            components.append(age_pct[i] * WEIGHTS["age"])
            weights.append(WEIGHTS["age"])
        if variety_scores[i] is not None:
            components.append(variety_scores[i] * WEIGHTS["variety"])
            weights.append(WEIGHTS["variety"])
        if sat_pct[i] is not None:
            components.append(sat_pct[i] * WEIGHTS["satellite"])
            weights.append(WEIGHTS["satellite"])
        score = sum(components) / sum(weights) if weights else None
        if score is None:
            gaps.append("sem_sinal_para_ranquear")
        item = RankedField(
            rank=None,
            priority="",
            field_id=row.field_id,
            name=row.name,
            farm=row.farm,
            area_ha=row.area_ha,
            crop_age_days=ages[i],
            variety=row.variety,
            variety_group=row.variety_group,
            score=score,
            age_component=age_pct[i],
            variety_component=variety_scores[i],
            satellite_component=sat_pct[i],
            ndvi=row.ndvi,
            ndre=row.ndre,
            ndmi=row.ndmi,
            ndvi_trend=row.ndvi_trend,
            gaps=sorted(set(gaps)),
        )
        ranked.append(item)
        if score is not None and not harvested:
            scored.append((i, score))
        elif harvested:
            ranked[-1].score = score

    scored.sort(key=lambda item: item[1], reverse=True)
    n = len(scored)
    for order, (idx, _score) in enumerate(scored, start=1):
        ranked[idx].rank = order
        if n == 1:
            ranked[idx].priority = "Média"
        elif order <= max(1, round(n / 3)):
            ranked[idx].priority = "Alta"
        elif order <= max(2, round(2 * n / 3)):
            ranked[idx].priority = "Média"
        else:
            ranked[idx].priority = "Baixa"
    for item in ranked:
        if item.rank is None:
            item.priority = "Sem dados" if "possivel_colheita" not in item.gaps else "Baixa"
    ranked.sort(key=lambda item: (item.rank is None, item.rank or 10**9, item.name))
    return ranked


def spearman(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    rx = percentile_ranks(xs, True)
    ry = percentile_ranks(ys, True)
    if any(v is None for v in rx + ry):
        return None
    n = len(xs)
    mean_x = sum(rx) / n  # type: ignore[arg-type]
    mean_y = sum(ry) / n  # type: ignore[arg-type]
    num = sum((a - mean_x) * (b - mean_y) for a, b in zip(rx, ry))  # type: ignore[operator]
    den_x = sum((a - mean_x) ** 2 for a in rx) ** 0.5  # type: ignore[operator]
    den_y = sum((b - mean_y) ** 2 for b in ry) ** 0.5  # type: ignore[operator]
    if den_x == 0 or den_y == 0:
        return None
    return num / (den_x * den_y)
