# CaneOS connect Worker

Standalone Cloudflare Worker for sugar-mill OAuth connections to John Deere Operations Center and CNH FieldOps. It is independent of the Python backend, the Pages site, and ChidFlow.

The live site `ikshuintelligence.com` stays on the existing Pages project. After the owner approves deployment, attach this Worker only to:

- `ikshuintelligence.com/connect*`
- `ikshuintelligence.com/callback*`

Those patterns end in `*` because Cloudflare route matching includes the query string. Paths that match those prefixes but are not part of this Worker are passed through to the Pages origin.

Do not deploy, attach routes, or create remote D1 databases until the owner approves.

## URLs

| Purpose | URL |
| --- | --- |
| Connect page | `https://ikshuintelligence.com/connect` |
| OAuth callback (already registered) | `https://ikshuintelligence.com/callback` |
| Recommended Deere Connection Link | `https://ikshuintelligence.com/connect?provider=deere` |
| Recommended CNH landing page | `https://ikshuintelligence.com/connect?provider=cnh&from=partnership` |

Keep the registered callback. The Worker determines the provider from server-side OAuth state.

`?provider=deere` and `?provider=cnh` start that provider's sign-in. CNH documents one landing page and does not say which brand portal started the visit, so the recommended landing URL is brand-neutral. After a partnership-started CNH connection, the Worker stays on `/connect` and offers Case IH, New Holland, and Steyr return links.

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

Open `http://127.0.0.1:8787/connect`. Local Wrangler uses a local D1 database. `MOCK_PROVIDERS=1` is for local testing only. Unit tests mock both providers and do not call Deere or CNH.

To run the hourly cleanup locally:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/handler/scheduled"
```

## Secrets and vars

Secrets (Wrangler secrets, never commit):

- `TOKEN_ENCRYPTION_KEY` — 32-byte key, base64
- `DEERE_CLIENT_SECRET`
- `CNH_CLIENT_SECRET`
- `CNH_SUBSCRIPTION_KEY`

Vars:

- `PUBLIC_ORIGIN`
- `REDIRECT_URI`
- `DEERE_CLIENT_ID`
- `DEERE_ENVIRONMENT` (`production` or `sandbox`)
- `CNH_CLIENT_ID`
- `CNH_ENVIRONMENT` (`production` or `staging`)
- `CNH_CONNECTION`
- `CNH_USE_PKCE` (`0` by default; CNH docs and the earlier live staging flow do not use PKCE)
- `MOCK_PROVIDERS` (`0` except local testing)

The encryption key, D1 binding, and public URLs are required globally. Deere and CNH are gated separately, so one missing provider secret does not disable the other. Public pages do not show secret names.

Sandbox/staging uses the `sandbox` Wrangler environment, a separate Worker name, and a separate D1 database. Its client IDs are left blank until the owner supplies sandbox/staging values. Do not reuse the production CNH client ID there, and do not point the sandbox Worker at the production database.

## Identity and isolation

Each browser gets an HttpOnly session cookie. Connections are stored against a hash of that session id. A visitor only sees connections created in that browser. Clearing cookies, using another browser, or waiting for the 7-day session expiry loses access to those stored tokens. There is no mill login in this Worker.

An hourly scheduled handler deletes expired sessions, best-effort revokes their refresh tokens, deletes those connections, and removes stale OAuth state.

Tokens are encrypted with AES-GCM using `TOKEN_ENCRYPTION_KEY`. Access tokens refresh before expiry. A 401 forces one refresh even if the stored expiry is still in the future. Concurrent refreshes take a D1 lock. If the provider returns a new refresh token, the old one is replaced.

Disconnect deletes the stored tokens for that provider in the current session.

Provider API calls are GET-only. Token and revoke calls are the only POSTs. The read check stays under 40 outbound requests, uses Deere `total` when present, and marks counts as partial when capped.

CNH reads use the documented `/companies` and `/companies/{id}/overview` shapes and send no undocumented query parameters. An unrecognized shape is an error.

Invocation logs are disabled and query strings are redacted so callback codes are not written to Workers logs or traces.

## Bundle

```bash
cd connect
npm run bundle
```

Upload `connect/dist/worker.js` as an ES module Worker. Bind D1 as `DB` and set the secrets and vars above. Add the hourly cron `17 * * * *`.

## Deployment runbook (owner approval required)

1. Create D1 databases:
   - `cane-os-connect` for production
   - `cane-os-connect-sandbox` for sandbox/staging
2. Put the real database IDs into `connect/wrangler.jsonc`. The committed IDs are placeholders.
3. Apply migrations remotely only after approval:
   - `npx wrangler d1 migrations apply cane-os-connect --remote`
   - `npx wrangler d1 migrations apply cane-os-connect-sandbox --remote --env sandbox`
4. Create Worker `cane-os-connect` (and optionally `cane-os-connect-sandbox`).
5. Set production secrets:
   - `wrangler secret put TOKEN_ENCRYPTION_KEY`
   - `wrangler secret put DEERE_CLIENT_SECRET`
   - `wrangler secret put CNH_CLIENT_SECRET`
   - `wrangler secret put CNH_SUBSCRIPTION_KEY`
6. Confirm production vars: `PUBLIC_ORIGIN=https://ikshuintelligence.com`, `REDIRECT_URI=https://ikshuintelligence.com/callback`, `DEERE_ENVIRONMENT=production`, `CNH_ENVIRONMENT=production`, `CNH_USE_PKCE=0`, `MOCK_PROVIDERS=0`.
7. Deploy the Worker with no routes first and check `https://cane-os-connect.<subdomain>.workers.dev/connect`.
8. After owner approval, add zone routes on `ikshuintelligence.com`:
   - `ikshuintelligence.com/connect*`
   - `ikshuintelligence.com/callback*`
   Leave `/` and every other path on Pages. Do not add `ikshuintelligence.com/*`.
9. Confirm:
   - `https://ikshuintelligence.com/` still serves Pages
   - `https://ikshuintelligence.com/connect` serves this Worker
   - `https://ikshuintelligence.com/callback?code=test&state=test` reaches the Worker
   - a prefixed path that is not part of this Worker, such as `/connection`, still reaches Pages
10. Update the Deere Connection Link and CNH landing page to the recommended `/connect` URLs.

## Rollback

1. Delete the two Worker routes. Traffic for `/connect` and `/callback` returns to Pages, which currently 404s those paths.
2. If needed, roll the Worker back to the previous version in the Cloudflare dashboard.
3. D1 data is not rolled back with Worker code. Disconnect or delete rows if tokens must be removed.
4. Do not change the Pages project, DNS CNAME, or custom domain as part of rollback.

## Provider notes

- Deere authorize/token endpoints and PKCE S256 come from the current well-known document. After token exchange, if `GET /organizations` returns a `connections` link, the Worker redirects to `connections.deere.com` with `redirect_uri=https://ikshuintelligence.com/callback`. The return to `/callback` has no OAuth `code`; the Worker treats that as the organization-connection return only when this session started that step. The read check also offers a link to finish organization access when some organizations still need it.
- CNH authorize uses the documented parameters and does not send PKCE unless `CNH_USE_PKCE=1`. Official docs show `code` and `state` on the callback. A callback with a code and no state is rejected.
- CNH production callback registration currently lists only `https://ikshuintelligence.com/callback`.
- CNH get-started says the user lands on the third-party website and later returns to the Partnership page. It does not document brand or other query parameters on the landing URL.
