# John Deere Operations Center

SatCane can connect a John Deere account and push Gangamai plot boundaries plus a harvest-priority map layer into one Operations Center organization. The push defaults to a dry-run. A real write needs an explicit organization id and, on the HTTP route, a push token. Nothing in Deere is deleted.

The OAuth and payload shapes follow the public docs at [developer.deere.com](https://developer.deere.com): the authorization-code flow (well-known document `https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/.well-known/oauth-authorization-server`), [fields](https://developer.deere.com/dev-docs/fields), [boundaries](https://developer.deere.com/dev-docs/boundaries), [farms](https://developer.deere.com/dev-docs/farms), and [map layers](https://developer.deere.com/dev-docs/map-layers).

## Render environment

On the `ikshuvruddhi` web service, set:

| Variable | Purpose |
|---|---|
| `JD_CLIENT_ID` | Deere application id |
| `JD_CLIENT_SECRET` | Deere application secret |
| `JD_PUSH_TOKEN` | Shared secret required to actually write via HTTP |
| `JD_REDIRECT_URI` | `https://ikshuvruddhi.onrender.com/api/oem/jd/callback` |
| `JD_CONNECTIONS_REDIRECT_URI` | `https://ikshuvruddhi.onrender.com/api/oem/jd/connected` |
| `JD_API_BASE` | Platform host. Unset means sandbox `https://sandboxapi.deere.com/platform` |
| `JD_SCOPES` | `ag3 offline_access` |
| `JD_TOKEN_STORE` | Optional. Default `data/jd_oauth_tokens.sqlite` |

`render.yaml` already declares these. Client id, secret, push token, and API base are not given values in git.

Tokens are one sqlite row for one connected user. They are not logged and not returned by the API. Render's free instance disk is ephemeral, so a redeploy or restart drops the tokens and the user connects again. There is no multi-user store.

## Register the redirect URI

In the Deere developer application, register both of these redirect URIs exactly:

- `https://ikshuvruddhi.onrender.com/api/oem/jd/callback`
- `https://ikshuvruddhi.onrender.com/api/oem/jd/connected`

The first receives the authorization code. The second is where Deere should return the browser after the organization-connections screen. If the second URI is not registered, Deere keeps the user on connections.deere.com, which is the behavior their guide describes, and the connection can still be completed there.

Request scopes `ag3` and `offline_access` only. `ag3` is the documented scope for creating fields, boundaries, and map-layer file resources. `offline_access` is what returns a refresh token (access tokens last 12 hours; an unused refresh token lasts 365 days). Do not add `org2`. Add `files` only if a live license check says the separate Files API is required; the map-layer upload documented here is under `ag3`, not `POST /files`.

## Connect

Open:

`https://ikshuvruddhi.onrender.com/api/oem/jd/connect`

That route stores a random `state`, then redirects to John Deere. The callback at `/api/oem/jd/callback` rejects a missing or reused state before it exchanges the code. Tokens stay on the server.

Deere then requires a second consent step: pick which organizations this application may see. If `GET /organizations` still includes a `connections` link, the callback sends the browser to `https://connections.deere.com/...`. You can open that step again at `/api/oem/jd/connections`.

`GET /api/oem/jd/status` reports whether a token is stored, when it expires, and which organizations still need that consent. It does not include the token.

## Dry-run

No Deere credentials are required. This reads the Gangamai files and prints the JSON that a first-time push would send for the highest-ranked plot:

```bash
python ml/john_deere_oc.py --limit 1 --sample 1
```

The same call over HTTP, still with no write:

```bash
curl -s -X POST https://ikshuvruddhi.onrender.com/api/oem/jd/push \
  -H 'Content-Type: application/json' \
  -d '{"org_id":"YOUR_TEST_ORG","execute":false,"limit":1,"sample":1}'
```

`org_id` in a dry-run only fills the sample URLs. `{fieldId}`, `{mapLayerSummaryId}`, `{mapLayerId}`, and `{fileResourceId}` stay as placeholders because Deere assigns them. The `Authorization` header is described and not printed.

Rank 1 is the highest `predicted_ccs_pct`. Equal CCS breaks by plot number. The layer text is stamped `PLANNING ONLY — NOT VALID FOR PAYMENT`.

## Real push to a test organization

Use a test organization, a small `--limit`, and the sandbox or the production host that actually contains that org. Set `JD_API_BASE` before writing. The default host is sandbox, so a forgotten variable does not point at production.

CLI, from a shell on the host (this path does not use `JD_PUSH_TOKEN`):

```bash
python ml/john_deere_oc.py --execute --org-id YOUR_TEST_ORG --limit 5
```

HTTP, which refuses to write unless `execute` is true, `org_id` is set, and the header matches `JD_PUSH_TOKEN`:

```bash
curl -s -X POST https://ikshuvruddhi.onrender.com/api/oem/jd/push \
  -H 'Content-Type: application/json' \
  -H 'X-Ikshu-Push-Token: YOUR_PUSH_TOKEN' \
  -d '{"org_id":"YOUR_TEST_ORG","execute":true,"limit":5}'
```

For each selected plot the live push:

1. Reuses a field named `Gangamai {plotNo}`, or `POST /organizations/{orgId}/fields`.
2. Reuses a farm when `GET /organizations/{orgId}/farms` already has that village name; otherwise the field body carries the village name and Deere creates the farm.
3. `POST .../fields/{fieldId}/boundaries` only when the field has no boundary. An existing boundary is left as it is. `sourceType` is `External`.
4. Skips the map layer when a summary titled `Gangamai harvest priority` is already on that field. Otherwise it follows the documented sequence: create the summary, create the map layer, `POST /mapLayers/{id}/fileResources`, then `PUT /fileResources/{id}` with a one-polygon shapefile zip (`zone_color` set to an `R, G, B` code).

Running the command again does not create a second field, boundary, or layer for the same plot. If a run dies after the summary is created and before the file upload, the partial summary is left in place (this code never deletes). Remove that summary in Operations Center and run the plot again.

There are 25,378 joined plots. A demo should pass `--limit`. Writing all of them is a very large number of API calls.

## Which files

| File | Role |
|---|---|
| `web/downloads/gangamai_28847_plot_boundaries.geojson` | 28,847 polygon boundaries, property `plotNo` |
| `web/downloads/Gangamai_Unharvested_Plots_Pol_Brix_CCS_04Nov2026.csv` | `predicted_ccs_pct`, plus village and farmer, 26,471 rows |

The join is on plot number. 25,378 plots have both a boundary and a parsed predicted CCS. 3,469 boundaries have no predicted CCS row and are skipped. 1,093 predicted-CCS rows have no polygon in the GeoJSON and are skipped. Those CCS values are not invented, and the CSV polygon strings are not used in their place. The rank is computed only on the joined set.

`mill_master_plots` in `data/cloud_sync.db` also has a `ccs` column for all 28,847 plots, on a different scale from `predicted_ccs_pct`. This push does not use it.

## Not verified without credentials

- Which production host the approved app uses. Docs and the current partner SDK disagree between `https://api.deere.com/platform` and `https://partnerapi.deere.com/platform`. Sandbox `https://sandboxapi.deere.com/platform` is the host the guides actually call. Set `JD_API_BASE` to the one your test organization answers on.
- Whether legend `unitId` `"1"` (seen in a map-layers sample response) is accepted. The create example uses `seeds1ha-1`, which is a seeding-rate unit and would mislabel a CCS rank.
- Whether the shapefile converter reads any attribute besides `zone_color`. The rank and CCS are in the legend and in `ccs_rank` / `pred_ccs` on the DBF. Deere's guide only documents `zone_color` as the color column.
- The `Content-Type` of the binary `PUT /fileResources/{id}`. JSON calls send `application/vnd.deere.axiom.v3+json`. The file upload sends `application/zip` because the body is the shapefile, not JSON. The guide shows the PUT URL and a 204, not the binary media type.
- Whether `GET` list calls used for idempotency (fields, farms, boundaries, map layer summaries) are all on the approved license. Writes are limited to the approved create routes. If a list call returns 403, the push stops on that plot and does not delete anything.
- Organization id format beyond "no slashes". Examples in the docs are numeric strings.
