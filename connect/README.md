# CaneOS connect Worker

Standalone Cloudflare Worker for sugar-mill OAuth connections to John Deere Operations Center and CNH FieldOps. It is independent of the Python backend, the Pages site, and ChidFlow.

The live site `ikshuintelligence.com` stays on the existing Pages project. After the owner approves deployment, attach this Worker only to:

- `ikshuintelligence.com/connect*`
- `ikshuintelligence.com/callback*`

Those patterns end in `*` because Cloudflare route matching includes the query string. Paths that match those prefixes but are not part of this Worker are passed through to the Pages origin.

Cloudflare documents that a Worker route can run in front of an existing proxied hostname, including a Pages custom domain, and that `fetch(request)` then reaches that origin. A catch-all route is not used here, so Pages certificate checks on other paths stay on Pages.

Do not deploy, attach routes, or create remote D1 databases until the owner approves.

## URLs

| Purpose | URL |
| --- | --- |
| Connect page | `https://ikshuintelligence.com/connect` |
| OAuth callback (already registered) | `https://ikshuintelligence.com/callback` |
| Recommended Deere Connection Link | `https://ikshuintelligence.com/connect?provider=deere` |
| Recommended CNH landing page | `https://ikshuintelligence.com/connect?provider=cnh&from=partnership` |

Keep the registered callback. The Worker determines the provider from server-side OAuth state.

`?provider=` focuses that provider on the connect page. It does not start OAuth by itself. The visitor still clicks Connect. CNH documents one landing page and does not say which brand portal started the visit, so the recommended landing URL is brand-neutral. After a partnership-started CNH connection, the Worker stays on `/connect` and offers Case IH, New Holland, and Steyr return links.

The currently registered Deere Connection Link and CNH landing page are `https://ikshuintelligence.com`. That apex path is served by Pages and currently has no connect UI. Update those provider settings to the `/connect` URLs after the Worker routes are attached.

## Local development

```bash
cd connect
npm install
cp .dev.vars.example .dev.vars
# fill TOKEN_ENCRYPTION_KEY with: openssl rand -base64 32
# fill the three provider secrets for any live OAuth test
npx wrangler d1 migrations apply cane-os-connect --local
npm test
npx wrangler dev --local --ip 127.0.0.1 --port 8787 \
  --var PUBLIC_ORIGIN:http://127.0.0.1:8787 \
  --var REDIRECT_URI:http://127.0.0.1:8787/callback \
  --var MOCK_PROVIDERS:1
```

Open `http://127.0.0.1:8787/connect`. Local Wrangler uses a local D1 database. Mock providers run only when `MOCK_PROVIDERS=1` and both the request host and `PUBLIC_ORIGIN` are localhost. A production host ignores `MOCK_PROVIDERS`.

## Secrets and vars

Secrets, never commit:

- `TOKEN_ENCRYPTION_KEY` — 32-byte key, base64
- `DEERE_CLIENT_SECRET`
- `CNH_CLIENT_SECRET`
- `CNH_SUBSCRIPTION_KEY`

Production plain variables:

| Name | Production value |
| --- | --- |
| `PUBLIC_ORIGIN` | `https://ikshuintelligence.com` |
| `REDIRECT_URI` | `https://ikshuintelligence.com/callback` |
| `DEERE_CLIENT_ID` | `0oay8nlb9bx5v7rpA5d7` |
| `DEERE_ENVIRONMENT` | `production` |
| `CNH_CLIENT_ID` | `trAYD2pctnANw3FBcM7r8rO5085L6ACT` |
| `CNH_ENVIRONMENT` | `production` |
| `CNH_CONNECTION` | `PROD-ADFS-CONN` |
| `CNH_USE_PKCE` | `0` |
| `MOCK_PROVIDERS` | `0` |

The encryption key, D1 binding, and public URLs are required globally. Deere and CNH are gated separately. Public pages do not show secret names.

## Identity and isolation

A session cookie is created when a visitor starts OAuth, not on every anonymous page view. Connections are stored against a hash of that session id. A visitor only sees connections created in that browser. There is no mill login in this Worker.

An hourly scheduled handler deletes expired sessions, best-effort revokes their refresh tokens, deletes those connections, and removes stale OAuth state.

A callback with a code and no `state` is never exchanged. The visitor is sent back to `/connect` to start again.

## Bundle

```bash
cd connect
npm run bundle
```

Upload `connect/dist/worker.js` as an ES module Worker.

## API deployment checklist (owner approval required)

Do these only after the owner approves. Do not change the Pages project, DNS CNAME, or Pages custom domain.

1. Create D1 database `cane-os-connect`.
2. Apply migrations in filename order. Today that is only `connect/migrations/0001_init.sql`. With the API, run the statements in that file, then record the migration if you also use Wrangler later:
   - `POST /accounts/{account_id}/d1/database/{database_id}/query`
   - SQL may contain multiple statements separated by semicolons.
3. Upload the Worker with `PUT /accounts/{account_id}/workers/scripts/cane-os-connect` as multipart form data:
   - metadata `main_module`: `worker.js`
   - module part `worker.js` from `connect/dist/worker.js`, content type `application/javascript+module`
   - `compatibility_date`: `2026-12-29`
   - `compatibility_flags`: none
   - bindings:
     - `{ "type": "d1", "name": "DB", "id": "<D1_DATABASE_ID>" }`
     - plain text bindings for every production variable in the table above
     - secret text bindings for the four secret names above
   - `observability.enabled`: `true`
   - `observability.redact_query_string`: `true`
   - `observability.logs.enabled`: `true`
   - `observability.logs.invocation_logs`: `false`
   - `observability.traces.enabled`: `false`
4. Add cron `17 * * * *`:
   - `PUT /accounts/{account_id}/workers/scripts/cane-os-connect/schedules`
5. Disable the workers.dev subdomain for production:
   - `POST /accounts/{account_id}/workers/scripts/cane-os-connect/subdomain` with `{ "enabled": false, "previews_enabled": false }`
   - Production traffic should arrive only through the zone routes.
6. After a workers.dev-free upload, smoke-check is not possible on the public hostname until routes exist. If the owner wants a pre-route smoke check, temporarily enable workers.dev, check `/connect` and `/connect/health`, then disable it again.
7. Add zone routes on zone `ikshuintelligence.com`:
   - `POST /zones/{zone_id}/workers/routes` with pattern `ikshuintelligence.com/connect*` and script `cane-os-connect`
   - `POST /zones/{zone_id}/workers/routes` with pattern `ikshuintelligence.com/callback*` and script `cane-os-connect`
   - Do not add `ikshuintelligence.com/*`
8. Smoke checks:
   - `https://ikshuintelligence.com/` still serves Pages
   - `https://ikshuintelligence.com/connect` serves this Worker and does not set a session cookie until Connect is clicked
   - `https://ikshuintelligence.com/connect?provider=deere` shows the connect page
   - `https://ikshuintelligence.com/callback?code=test&state=test` reaches the Worker and does not exchange the code
   - `https://ikshuintelligence.com/connection` still reaches Pages
9. Update the Deere Connection Link and CNH landing page to the recommended `/connect` URLs.

## Rollback

1. Delete the two Worker routes. `/connect` and `/callback` return to Pages, which currently 404s those paths.
2. If needed, upload the previous Worker version.
3. D1 data is not rolled back with Worker code.
4. Do not change the Pages project, DNS CNAME, or custom domain as part of rollback.

## Provider notes

- Deere docs say the organization-connection return goes to the supplied `redirect_uri`, which must match a registered callback. They do not document `code` or `state` on that return. The Worker treats a `/callback` with no `code` and no `error` as that return only when this session started the connections step, then re-checks organizations.
- CNH docs show `state` echoed on the callback. They do not document a partnership callback that arrives without our `state`. A stateless callback is rejected and never exchanged.
- CNH get-started does not document query parameters on the landing URL. A landing URL with query parameters is still safe for this Worker because the route pattern ends in `*`.
- Unauthenticated production authorize probes with the public client IDs and `https://ikshuintelligence.com/callback` were accepted: Deere returned its sign-in page, CNH redirected to its SSO login. A foreign redirect URI was rejected.
