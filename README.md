# IkshuVruddhi — Gangamai Sugar Mill Harvest Console

Harvest sequencing and cane-quality planning for Gangamai Sahakari Sakhar
Karkhana (Shevgaon / Ahilyanagar, Maharashtra).

The console reads the mill's existing harvest register, works out which plots
are losing the most sucrose to standing, and sequences them against daily
crushing capacity. **Every value it shows carries a tag saying where it came
from** — see [CAPABILITIES.md](CAPABILITIES.md) for what is and is not claimed.

---

## Source tags

| Tag | Meaning |
|---|---|
| `M` Measured | Read directly from the uploaded register |
| `D` Derived | Arithmetic or geometry on measured inputs — no model error |
| `X` Modelled | Variety maturity-curve estimate, carries a stated margin |
| `?` Unverified | No input existed; planning placeholder, not valid for payment |

A plot's **record confidence** is the weighted mix of these across the fields
that drive money — boundary, area, planting date and CCS. Below 65% the
harvest docket prints *PLANNING ONLY — NOT VALID FOR PAYMENT*.

---

## Running it

```bash
python -m http.server 8123 --directory web
```

Then open <http://localhost:8123> and upload the season register CSV.

## Publishing ikshuintelligence.com

The public website bundle is `cloudflare_public/`. Edit those files in this
repository from Antigravity, then commit and push the intended site changes to
`main`. The GitHub Actions workflow deploys that folder to Cloudflare Pages;
ChatGPT site-editor access is not needed for updates.

Before the first deploy, add these values in the GitHub repository settings:

- Actions secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. The token
  needs Cloudflare Pages Edit permission for the account.
- Repository variable `CLOUDFLARE_PAGES_PROJECT_NAME`, set to the existing
  Cloudflare Pages project name for ikshuintelligence.com.

The separate mill access-key screen in the website is unchanged. This publishing
workflow does not remove the site's console access control.

Column names are matched loosely (exact, then normalised, then prefix), so the
factory's own headers work unchanged — including the unbalanced
`Area (Hectare` header in the sample file. Hectares are detected from the
header and converted at 2.4711 ac/ha.

Recognised columns: `Plot No` / `Gut`, `Farmer`, `Village`, `Variety Name`,
`Cane Type`, `Plantation Date`, `Area (Hectare)`, `Lat 1` / `Long 1`,
`Plot Area Lat Long`, plus optional `Contact`, lab `CCS` / `Pol` / `Brix`,
`NDWI` / `LSWI` / `CWSI`, and `Yield`.

---

## What it does

- **Harvest queue** — plots ranked by sucrose lost to standing, sortable on any
  column, filterable by readiness, record state and circle. The weighbridge
  cutting queue (`/api/harvest/cutting_queue`) defaults to a **relative**
  season rank (CCS percentile, config `config/harvest.json` or
  `IKSHU_CCS_PERCENTILE`) so a drought year still cuts the ripest cane first.
  `eligibility_mode=absolute` keeps the fixed CCS cutoff (`min_ccs`,
  `IKSHU_MIN_CCS`, default 11.2). The response and the cutting slip name the
  mode, the threshold, the source tag, and print *PLANNING ONLY — NOT VALID
  FOR PAYMENT* when the rank or the mill point is not a payment figure.
- **Distance to mill** — great-circle kilometres from the plot coordinate to
  the mill point in `config/harvest.json` (`IKSHU_MILL_LAT` / `IKSHU_MILL_LON`).
  That figure feeds the existing cut-to-crush transit estimate. The checked-in
  point is unverified gate GPS; road distance is not connected yet.
- **Harvest program** — plots packed against daily crush capacity (MT/day) over
  a chosen horizon, with per-day tonnage, tonnage-weighted CCS and an explicit
  flag when one field pushes a day over capacity. Exports as a dispatch CSV.
- **Planning date** — set any date; crop ages, harvest windows and queue order
  all recompute against it.
- **Area reconciliation** — geodesic area from the walked boundary, compared
  against the registered hectarage, flagged past 12% divergence.
- **Data quality panel** — the source mix across every field, plus a
  field-verification worklist export sized for staffing.
- **Plot detail** — sucrose trajectory anchored to the real planting date, and
  a line-by-line account of which column each number came from.
- **Harvest docket** — printable, with source tags and a payment-validity stamp.

---

## Project layout

```
web/          Console — index.html, app.js, styles.css (no build step)
ml/           Python training and prediction scripts
models/       Pre-trained .pkl binaries
data/         Sample registers and prediction outputs
backend_main.py   FastAPI service
```

---

## John Deere Operations Center

A dry-run-first push of Gangamai plot boundaries and predicted-CCS harvest rank into a test organization. OAuth callback is `/api/oem/jd/callback`. Setup, the Render env vars, and the write command are in [docs/john_deere.md](docs/john_deere.md).

```bash
python ml/john_deere_oc.py --limit 1 --sample 1
```

## Not connected in this build

No satellite, SAR, weather or laboratory feed is wired in. Soil moisture and
the within-field zone overlay are placeholders and are labelled as such
throughout the UI and on the printed docket. Cane weight and CCS for payment
come from the factory weighbridge and laboratory only.


---

## Mill Register Reconciliation & Operational Integrity

- **Active Register Scale**: 320 registered plots totaling 279.23 registered hectares under Adsali Season Code `2627` (crushed during 2025–26 / 2026–27 harvest campaign).
- **Date Auditing**: In the mill's initial cadastral register, plantation and harvesting dates were recorded with identical values (`Plantation Date == Harvesting Date`). The engine treats these as registration dates with harvest dates managed through the active sequencing schedule.
- **Boundary Collisions**: Plots 39/40 and Plots 54/55 share identical GPS polygon strings in the source data. The dashboard identifies boundary collisions and renders `⚠️ DUPLICATE BOUNDARY` badges across the queue and decision cockpit, alerting agricultural officers to verify parcel boundaries before issuing harvesting dockets.
- **Scientific Validation**: Machine learning predictions are anchored by `ml/train_ccs_model.py` using genuine mill laboratory weighbridge data with GroupKFold cross-validation. Historical scripts that generated self-referential synthetic targets are deprecated and excluded from operational harvest decision paths.
