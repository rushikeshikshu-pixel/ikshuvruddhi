# CaneOS mill ranking pilot

Offline staff job. It does not deploy, and it does not change `backend_main.py`
or the Render service.

The ranking is a **relative planning order** from crop age, optional variety
maturity group, and recent Sentinel-2 canopy signal. It does **not** predict
ATR, CCS, Pol, or sugar. Outputs are marked **PLANEJAMENTO APENAS — AINDA NÃO
VALIDADO**. Fields with missing inputs are flagged. Gaps are never filled with
invented values. Models trained on synthetic data are not used.

## Install

```bash
cd pilot
python3 -m pip install -r requirements.txt
```

## Rank

`--as-of` is required so a past season can be scored without later imagery.

```bash
python3 rank.py rank \
  --geojson examples/example_fields.geojson \
  --register examples/example_register.csv \
  --as-of 2026-08-15 \
  --out /tmp/caneos-pilot-example \
  --title "EXAMPLE DATA near Pradopolis SP — not mill fields"
```

To pull a live mill export instead of a file:

```bash
export STAFF_API_SECRET=...   # never commit this
python3 rank.py rank \
  --export-worker https://ikshuintelligence.com \
  --mill-id MILL_ID \
  --register mill_register.xlsx \
  --as-of 2026-08-15 \
  --out /tmp/mill-ranking
```

The mill register needs `field_id` or `name`, plus `last_cut` or `planting`,
`variety`, and optional `variety_group` (`precoce` / `medio` / `tardio`).

Satellite source: public Element 84 Earth Search Sentinel-2 L2A. Cloud, shadow,
and snow pixels are dropped with the scene-classification band. The job reads
only scenes dated on or before `--as-of`.

## Backtest

```bash
python3 rank.py backtest \
  --ranking /tmp/mill-ranking/ranking.json \
  --atr mill_atr.csv \
  --ages mill_register.csv \
  --as-of 2026-08-15
```

The command prints Spearman rank correlation for the combined ranking and for a
crop-age-only baseline. ATR is used only as a measured label, never as a
predicted output.

## Score

Among fields that have a component:

- older crop age raises priority
- `precoce` raises priority relative to `tardio`
- lower recent NDVI, a falling NDVI trend, and lower NDMI raise priority

Each present component is converted to a relative rank or group score, then
averaged with weights 0.45 / 0.20 / 0.35. Missing components are omitted and
the remaining weights are renormalized. If every component is missing, the
field is left unranked.
