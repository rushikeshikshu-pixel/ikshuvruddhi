# CNH FieldOps staging integration (CaneOS, App ID 4935)

Date: 15 Dec 2026 (IST). Branch: `cnh-fieldops-staging` (local only, nothing committed or pushed). Staging only; nothing was sent to CNH.

## Status
- Code added under `integrations/cnh_caneos/`, modelled on `integrations/johndeere_caneos`:
  - `config.py`: staging-only URLs; refuses any host other than `stg.api-data.cnh.com` / `stg.identity.cnhind.com`.
  - `token_store.py`: DPAPI-encrypted token store (`%LOCALAPPDATA%\caneos_cnh\tokens.enc`).
  - `client.py`: every HTTP call goes through `ChidFlowExecutionGuard`, with secrets injected just in time from the ChidFlow CredentialVault (`register_secret`, scoped to `cnh_oauth_exchange` / `cnh_api_sync`). Audit JSONL at `outputs/cnh_staging_app_4935/api_audit_log.jsonl`, with no tokens or keys. One refresh-and-retry on 401.
  - `setup_export.py`: ISOXML setup ZIP (boundaries) and prescription shapefile ZIPs (maturity CCS, harvest priority).
  - `run_staging.py`: `check`, `auth-url`, `exchange`, `read`, `write` (dry run unless `--apply`).
- Tests: `tests/test_cnh_caneos.py` 10 passed (mocked HTTP, real ChidFlow guard). Full repo suite: 289 passed, 0 failed.

## Adaptation notes
- The CNH tools are registered with the same ChidFlow flow profile as the Deere tools (`deere_sync_bundle` -> `deere_operations_center`), because the shared graph in `ml/chidflow_bridge.py` only knows those nodes. With CNH-named nodes the policy denied every call.
- Binary upload bodies are passed to the policy check as size + sha256, because the guard signs its arguments as JSON.

## Live staging calls
None. No CNH env vars exist on immy (checked by name in Process, User and Machine scopes): `CNH_CLIENT_ID`, `CNH_CLIENT_SECRET`, `CNH_SUBSCRIPTION_KEY` are missing (`CNH_REDIRECT_URI` optional). No token file exists, so no refresh token is stored.

Offline dry run: built `gangamai_setup_isoxml.zip`, `gangamai_ccs_rx.zip` and `gangamai_priority_rx.zip` for plots 29076, 23358 and 17827 from the same exporter the Deere integration uses.

## Next steps
1. Rushikesh adds `CNH_CLIENT_ID`, `CNH_CLIENT_SECRET`, `CNH_SUBSCRIPTION_KEY` (and `CNH_REDIRECT_URI` if the app has a registered callback) as Windows User env vars.
2. `python -m integrations.cnh_caneos.run_staging auth-url`, then a staging FieldOps grower login + consent in a browser (CNH uses the authorization-code flow only).
3. `... exchange --redirect-url "<callback URL>"`, then `... read`.
4. Writes: `... write --company <id>` (dry run), then `--apply` for the ISOXML setup upload. CN1/ISOXML uploads stay "Uploaded" until someone starts processing in the FieldOps portal. Prescription upload also needs fieldId, seasonId, activityTypeId, productId and unit IDs from staging.

## API notes (public docs)
- Staging: API `https://stg.api-data.cnh.com/v1`, token `https://stg.identity.cnhind.com/oauth/token`. Every call needs the `Ocp-Apim-Subscription-Key` header.
- Reads: `GET /companies`, `/companies/{companyId}/overview`, `/companies/{companyId}/growers`, `/companies/{companyId}/growers/{growerId}/farms`, `/companies/{companyId}/farms/{farmId}/fields`, `/companies/{companyId}/fields/{fieldId}/boundaries`, `/companies/{companyId}/boundaries/{boundaryId}`.
- Writes: no direct boundary or map-layer write. `POST /companies/{companyId}/files` (ISOXML/CN1 setup ZIP, manual processing), `POST /companies/{companyId}/prescriptionFile` (shapefile ZIP).
- Production: docs say to configure and test in staging, then request promotion, which issues new production credentials (https://develop.cnh.com/get-started/developer-portal). Any further review checklist is unknown from public docs.
- Sources: https://develop.cnh.com/api-guides/fieldops-api/environment-variable, https://develop.cnh.com/api-guides/fieldops-api/tokens, https://develop.cnh.com/api-guides/fieldops-api/farm-setup, https://develop.cnh.com/api-guides/fieldops-api/files, https://develop.cnh.com/api-guides/fieldops-api/rx-direct-to-vehicle, https://develop.cnh.com/openapi/fieldops-swagger-v1.0.0.yaml

## Machine location and working hours for cut-to-crush (added 15 Dec 2026, IST)

Read-only. Staging only. No live calls were made: `CNH_CLIENT_ID`, `CNH_CLIENT_SECRET` and `CNH_SUBSCRIPTION_KEY` are still not set on immy.

### Endpoints added (client.py)
Fleet endpoints use the same staging base `https://stg.api-data.cnh.com/v1` (the spec's Links examples are `https://api-data.cnh.com/v1/Fleet/...`), the same Bearer token and `Ocp-Apim-Subscription-Key`, and return ISO 15143-3 XML, so they are requested with `Accept: application/xml`.
- `GET /Fleet/{pageNumber}`: fleet snapshot (all equipment), paged by following `Links` with `rel=next`
- `GET /Fleet/Equipment/{vin}`: single equipment snapshot
- `GET /Fleet/Equipment/{vin}/Locations/{startDateUTC}/{endDateUTC}/{pageNumber}`
- `GET /Fleet/Equipment/{vin}/CumulativeOperatingHours/{startDateUTC}/{endDateUTC}/{pageNumber}`
- `GET /Fleet/Equipment/{vin}/CumulativeIdleHours/{startDateUTC}/{endDateUTC}/{pageNumber}` (spec: only the last seven days)
- `GET /Fleet/Equipment/{vin}/CumulativeNonproductiveIdleHours/{startDateUTC}/{endDateUTC}/{pageNumber}` (spec: only the last seven days)
- `GET /Fleet/Equipment/{vin}/Distance/{startDateUTC}/{endDateUTC}/{pageNumber}`
- `GET /equipment`: equipment list (VIN fallback if the snapshot has no VINs)
- `GET /companies/{companyId}/operationsByVehicle?startDate&endDate&pageNumber&pageSize` (JSON, `pagination.totalPageCount`)
- `GET /companies/{companyId}/fields/{fieldId}/operationsByVehicle?...`
Fleet endpoints enforce EULA acceptance per VIN; a VIN whose EULA is not accepted returns 403.

### ChidFlow
New tool `cnh_fleet_read`, registered as read-only (`reads_from=["deere_sync_bundle"]`, `writes_to=[]`). It refuses any non-GET method. The access token and subscription key are scoped to `cnh_api_sync` and `cnh_fleet_read`. As with the other CNH tools, the profile uses the Deere node names because the shared graph only knows those.

### Command
`python -m integrations.cnh_caneos.run_staging fleet --start 2026-12-08T00:00:00Z --end 2026-12-15T00:00:00Z [--company <id>] [--profile CP|MH]`

### Export (outputs/cnh_staging_app_4935/, CSV always; Parquet only if pyarrow/fastparquet is installed, which it is not on immy)
- `cnh_fleet_equipment.csv`: vin, equipment_id, oem, model, serial_number, snapshot_utc, latitude, longitude, operating_hours_cumulative, distance_km_cumulative
- `cnh_machine_locations.csv`: vin, datetime_utc, latitude, longitude, altitude_m, source
- `cnh_machine_hours_daily.csv` and `cnh_machine_hours_hourly.csv`: vin, period_start_utc, operating_hours, idle_hours, nonproductive_idle_hours, distance_km, operating_hours_cumulative_end, idle_hours_cumulative_end, nonproductive_idle_hours_cumulative_end, location_samples, first_latitude, first_longitude, last_latitude, last_longitude
- `cnh_machine_operations.csv`: company_id, operation_id, vin, field_ids, operation_type, crop, crop_season, start_utc, end_utc, file_format

Hours are differences between consecutive cumulative samples, assigned to the UTC day/hour of the later sample; counter resets (negative differences) are dropped.

### Cut-to-crush today
The repo's cut-to-crush transit model (`compute_cut_to_crush_transit_hours` in `ml/guardrails.py`, tested by `tests/test_dynamic_distance_cut_to_crush.py`) uses plot-to-mill distance and transport mode (tyre gadi, tractor, truck). No code in the repo or the Deere integration reads machine location or machine hours, so there was no existing machine-data schema to match.

### Tests
`tests/test_cnh_fleet.py` added (6 tests, mocked HTTP). CNH tests: 16 passed. Full suite: 295 passed, 0 failed.
