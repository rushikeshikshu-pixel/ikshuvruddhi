from datetime import date
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from matching import match_register, parse_decimal
from ranking import FieldInput, crop_age_days, parse_date, rank_fields, spearman


def test_crop_age_uses_last_cut_then_planting():
    as_of = date(2026, 8, 1)
    assert crop_age_days(as_of, date(2025, 8, 1), date(2024, 1, 1)) == 365
    assert crop_age_days(as_of, None, date(2026, 2, 1)) == 181
    assert crop_age_days(as_of, None, None) is None
    assert crop_age_days(as_of, date(2026, 9, 1), None) is None


def test_ranking_does_not_invent_missing_values():
    as_of = date(2026, 8, 1)
    fields = [
        FieldInput("a", "A", "F", 10, last_cut=date(2025, 4, 1), variety_group="precoce", ndvi=0.4, ndvi_trend=-0.002, ndmi=0.1),
        FieldInput("b", "B", "F", 10, last_cut=date(2025, 8, 1), variety_group="tardio", ndvi=0.7, ndvi_trend=0.001, ndmi=0.3),
        FieldInput("c", "C", "F", 10),
    ]
    ranked = rank_fields(fields, as_of)
    by_id = {row.field_id: row for row in ranked}
    assert by_id["a"].rank == 1
    assert by_id["a"].priority == "Alta"
    assert by_id["c"].rank is None
    assert by_id["c"].score is None
    assert "idade_cultura" in by_id["c"].gaps
    assert "satelite" in by_id["c"].gaps
    assert by_id["c"].ndvi is None


def test_match_reports_mismatches():
    fields = [{"field_id": "ex-1", "name": "Exemplo Norte"}, {"field_id": "ex-9", "name": "Outro"}]
    register = [{"field_id": "ex-1", "name": "Exemplo Norte"}, {"field_id": "ex-missing", "name": "Sem poligono"}]
    matched, mismatches = match_register(fields, register)
    assert matched[0]["register"]["field_id"] == "ex-1"
    assert matched[1]["register"] is None
    assert any(item.startswith("sem_cadastro:ex-9") for item in mismatches)
    assert any(item.startswith("cadastro_sem_talhao:ex-missing") for item in mismatches)


def test_spearman_perfect_and_baseline_shape():
    assert spearman([1, 2, 3, 4], [10, 20, 30, 40]) == 1
    assert spearman([1, 2], [1, 2]) is None


def test_brazilian_dates_and_decimal_commas():
    assert parse_date("12/04/2025") == date(2025, 4, 12)
    assert parse_decimal("12,5") == 12.5
    assert parse_decimal("1.234,5") == 1234.5


def test_harvested_bare_field_is_not_top_priority():
    as_of = date(2026, 8, 1)
    fields = [
        FieldInput("cut", "Cut", "F", 10, last_cut=date(2025, 1, 1), variety_group="precoce", ndvi=0.22, ndvi_trend=-0.01, ndmi=-0.1),
        FieldInput("standing", "Standing", "F", 10, last_cut=date(2025, 6, 1), variety_group="medio", ndvi=0.62, ndvi_trend=-0.001, ndmi=0.2),
    ]
    ranked = rank_fields(fields, as_of)
    by_id = {row.field_id: row for row in ranked}
    assert by_id["standing"].rank == 1
    assert by_id["cut"].rank is None
    assert "possivel_colheita" in by_id["cut"].gaps
