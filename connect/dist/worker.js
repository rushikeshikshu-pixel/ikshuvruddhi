// src/config.ts
var SESSION_COOKIE = "caneos_connect_sid";
var SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var STATE_TTL_MS = 10 * 60 * 1e3;
var REFRESH_SKEW_MS = 5 * 60 * 1e3;
var REFRESH_LOCK_MS = 20 * 1e3;
var MAX_PAGES = 8;
var MAX_SUBREQUESTS = 40;
var DEERE_SCOPES = "org1 ag1 offline_access";
var PARTNERSHIP_PORTALS = {
  caseih: { production: "https://fieldops.caseih.com", staging: "https://mkt.fieldops.caseih.com", label: "Case IH FieldOps" },
  newholland: {
    production: "https://fieldops.newholland.com",
    staging: "https://mkt.fieldops.newholland.com",
    label: "New Holland FieldOps"
  },
  steyr: {
    production: "https://fieldops.steyr-traktoren.com",
    staging: "https://mkt.fieldops.steyr-traktoren.com",
    label: "Steyr FieldOps"
  }
};
function globalReady(env) {
  return Boolean(env.DB && env.TOKEN_ENCRYPTION_KEY?.trim() && env.PUBLIC_ORIGIN?.trim() && env.REDIRECT_URI?.trim());
}
function deereReady(env) {
  return globalReady(env) && Boolean(env.DEERE_CLIENT_ID?.trim() && env.DEERE_CLIENT_SECRET?.trim());
}
function cnhReady(env) {
  return globalReady(env) && Boolean(env.CNH_CLIENT_ID?.trim() && env.CNH_CLIENT_SECRET?.trim() && env.CNH_SUBSCRIPTION_KEY?.trim());
}
function providerReady(env, provider) {
  return provider === "deere" ? deereReady(env) : cnhReady(env);
}
function isLocalHost(hostname) {
  const host = hostname.trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
function mockEnabled(env, requestUrl) {
  if ((env.MOCK_PROVIDERS || "").trim() !== "1") return false;
  try {
    const publicHost = new URL(env.PUBLIC_ORIGIN).hostname;
    if (!isLocalHost(publicHost)) return false;
    if (requestUrl && !isLocalHost(new URL(requestUrl).hostname)) return false;
    return true;
  } catch {
    return false;
  }
}
function cnhUsesPkce(env) {
  return (env.CNH_USE_PKCE || "").trim() === "1";
}
function mockOrigin(env) {
  return env.PUBLIC_ORIGIN.replace(/\/$/, "");
}
function deereRuntime(env) {
  const environment = env.DEERE_ENVIRONMENT === "sandbox" ? "sandbox" : "production";
  const apiHost = environment === "sandbox" ? "sandboxapi.deere.com" : "partnerapi.deere.com";
  const mock = mockEnabled(env);
  const origin = mockOrigin(env);
  return {
    id: "deere",
    environment,
    clientId: env.DEERE_CLIENT_ID,
    clientSecret: env.DEERE_CLIENT_SECRET,
    authorizeUrl: mock ? `${origin}/connect/mock/deere/authorize` : "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/authorize",
    tokenUrl: mock ? `${origin}/connect/mock/deere/token` : "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/token",
    revokeUrl: mock ? `${origin}/connect/mock/deere/revoke` : "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/revoke",
    apiBase: mock ? `${origin}/connect/mock/deere/platform` : `https://${apiHost}/platform`,
    apiHost: mock ? new URL(origin).hostname : apiHost,
    redirectUri: env.REDIRECT_URI,
    scopes: DEERE_SCOPES,
    usePkce: true
  };
}
function cnhRuntime(env) {
  const environment = env.CNH_ENVIRONMENT === "staging" ? "staging" : "production";
  const identity = environment === "staging" ? "https://stg.identity.cnhind.com" : "https://identity.cnhind.com";
  const apiHost = environment === "staging" ? "stg.api-data.cnh.com" : "api-data.cnh.com";
  const defaultConnection = environment === "staging" ? "STG-ADFS-CONN" : "PROD-ADFS-CONN";
  const mock = mockEnabled(env);
  const origin = mockOrigin(env);
  return {
    id: "cnh",
    environment,
    clientId: env.CNH_CLIENT_ID,
    clientSecret: env.CNH_CLIENT_SECRET,
    authorizeUrl: mock ? `${origin}/connect/mock/cnh/authorize` : `${identity}/authorize`,
    tokenUrl: mock ? `${origin}/connect/mock/cnh/token` : `${identity}/oauth/token`,
    revokeUrl: mock ? `${origin}/connect/mock/cnh/revoke` : `${identity}/oauth/revoke`,
    apiBase: mock ? `${origin}/connect/mock/cnh/v1` : `https://${apiHost}/v1`,
    apiHost: mock ? new URL(origin).hostname : apiHost,
    redirectUri: env.REDIRECT_URI,
    scopes: "offline_access",
    usePkce: cnhUsesPkce(env),
    audience: environment === "staging" ? "https://sandbox.api-data.cnh.com/" : "https://api-data.cnh.com/",
    connection: env.CNH_CONNECTION?.trim() || defaultConnection,
    subscriptionKey: env.CNH_SUBSCRIPTION_KEY
  };
}
function runtimeFor(env, provider) {
  return provider === "deere" ? deereRuntime(env) : cnhRuntime(env);
}
function parseProvider(value) {
  if (value === "deere" || value === "cnh") return value;
  return null;
}
function partnershipReturnUrl(env, brand) {
  if (!brand) return null;
  const entry = PARTNERSHIP_PORTALS[brand.toLowerCase()];
  if (!entry) return null;
  return env.CNH_ENVIRONMENT === "staging" ? entry.staging : entry.production;
}
function partnershipLinks(env) {
  const staging = env.CNH_ENVIRONMENT === "staging";
  return Object.values(PARTNERSHIP_PORTALS).map((entry) => ({
    label: entry.label,
    href: staging ? entry.staging : entry.production
  }));
}
function isAllowedPartnershipUrl(url) {
  return Object.values(PARTNERSHIP_PORTALS).some((entry) => url === entry.production || url === entry.staging);
}
function cookieSecure(origin) {
  return origin.startsWith("https://");
}
function isHandledPath(path) {
  return path === "/connect" || path === "/connect/health" || path === "/connect/start" || path === "/connect/check" || path === "/connect/disconnect" || path === "/connect/inventory" || path === "/callback" || path.startsWith("/connect/mock/");
}

// src/crypto.ts
var encoder = new TextEncoder();
var decoder = new TextDecoder();
function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64UrlToBytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}
function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}
async function pkcePair() {
  const verifier = randomToken(32);
  const challenge = await sha256Base64Url(verifier);
  return { verifier, challenge };
}
function decodeKeyMaterial(secret) {
  const trimmed = secret.trim();
  if (!trimmed) throw new Error("missing_encryption_key");
  try {
    const raw = Uint8Array.from(atob(trimmed), (c) => c.charCodeAt(0));
    if (raw.byteLength === 32) return raw;
  } catch {
  }
  if (trimmed.length < 32) throw new Error("weak_encryption_key");
  return encoder.encode(trimmed);
}
async function importAesKey(secret) {
  const material = decodeKeyMaterial(secret);
  const hash = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encryptSecret(secret, plaintext) {
  if (!plaintext) return "";
  const key = await importAesKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(cipher))}`;
}
async function decryptSecret(secret, payload) {
  if (!payload) return "";
  const parts = payload.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") throw new Error("invalid_ciphertext");
  const key = await importAesKey(secret);
  const iv = base64UrlToBytes(parts[1]);
  const data = base64UrlToBytes(parts[2]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(plain);
}

// src/http.ts
function htmlResponse(body, status = 200, extraHeaders) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  return new Response(body, { status, headers });
}
function jsonResponse(data, status = 200, extraHeaders) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "same-origin");
  return new Response(JSON.stringify(data), { status, headers });
}
function redirectResponse(location, extraHeaders) {
  const headers = new Headers(extraHeaders);
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "same-origin");
  return new Response(null, { status: 303, headers });
}
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}
function sessionCookie(rawId, origin, maxAgeSec) {
  const parts = [
    `${SESSION_COOKIE}=${rawId}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`
  ];
  if (cookieSecure(origin)) parts.push("Secure");
  return parts.join("; ");
}
function escapeHtml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function logEvent(event, fields = {}) {
  console.log(JSON.stringify({ event, ...fields }));
}
function safePath(pathname) {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
  return pathname;
}
function csrfOk(request) {
  const requestOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin && origin !== "null") return origin === requestOrigin;
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}

// src/mock.ts
async function handleMockProvider(request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  if (path.endsWith("/authorize") && request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const state = url.searchParams.get("state") || "";
    let target;
    try {
      target = new URL(redirectUri);
    } catch {
      return htmlResponse("Invalid mock redirect.", 400);
    }
    if (target.origin !== url.origin || target.pathname !== "/callback") {
      return htmlResponse("Invalid mock redirect.", 400);
    }
    target.searchParams.set("code", "mock-code");
    target.searchParams.set("state", state);
    const href = target.toString().replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return htmlResponse(`<!DOCTYPE html><html><body>
      <h1>Mock provider consent</h1>
      <p>This local mock stands in for the real provider.</p>
      <p><a href="${href}">Approve read access</a></p>
    </body></html>`);
  }
  if ((path.endsWith("/token") || path.endsWith("/revoke")) && request.method === "POST") {
    if (path.endsWith("/revoke")) return jsonResponse({ revoked: true });
    return jsonResponse({
      access_token: "mock-access",
      refresh_token: "mock-refresh",
      expires_in: 3600,
      token_type: "Bearer"
    });
  }
  if (path.includes("/platform/organizations") && path.endsWith("/fields")) {
    return jsonResponse({
      total: 2,
      values: [
        { id: "f1", name: "North field" },
        { id: "f2", name: "South field" }
      ],
      links: []
    });
  }
  if (path.endsWith("/platform/organizations")) {
    return jsonResponse({
      total: 1,
      values: [{ id: "11", name: "Mill Org", links: [{ rel: "manage_connections", uri: "https://connections.deere.com/x" }] }],
      links: []
    });
  }
  if (path.endsWith("/v1/companies")) {
    return jsonResponse({ companies: [{ id: "ACC1", name: "Grower Co" }] });
  }
  if (path.includes("/v1/companies/") && path.endsWith("/overview")) {
    return jsonResponse({
      companyId: "ACC1",
      companyName: "Grower Co",
      growers: [{ id: "g1", name: "Grower", farms: [{ id: "farm1", name: "Farm", fields: [{ id: "fld1", name: "Plot 9" }] }] }]
    });
  }
  return jsonResponse({ error: "mock_not_found" }, 404);
}

// src/pages.ts
function listBlock(title, count, partial, items) {
  const rows = items.map((item) => `<li><span>${escapeHtml(item.name)}</span><code>${escapeHtml(item.id)}</code></li>`).join("");
  const label = partial ? `${count}+` : String(count);
  return `<section class="panel"><h3>${escapeHtml(title)} <strong>${escapeHtml(label)}</strong>${partial ? ` <span class="muted">partial</span>` : ""}</h3>${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted">None returned.</p>`}</section>`;
}
function renderConnectPage(model) {
  const notice = model.notice ? `<p class="ok">${escapeHtml(model.notice)}</p>` : "";
  const error = model.error ? `<p class="warn">${escapeHtml(model.error)}</p>` : "";
  const inventory = model.inventory ? `${listBlock(
    model.inventory.provider === "deere" ? "Organizations" : "Companies",
    model.inventory.organizationCount,
    model.inventory.organizationCountPartial,
    model.inventory.organizations.slice(0, 8)
  )}${listBlock("Fields", model.inventory.fieldCount, model.inventory.fieldCountPartial, model.inventory.fields.slice(0, 8))}
      ${model.inventory.notes.map((note) => `<p class="muted">${escapeHtml(note)}</p>`).join("")}
      ${model.inventory.connectionsUrl ? `<p><a class="btn" href="${escapeHtml(model.inventory.connectionsUrl)}">Finish John Deere organization access</a></p>` : ""}` : "";
  const returns = model.returnLinks && model.returnLinks.length ? `<section class="panel"><h3>Return to FieldOps</h3><p class="muted">CNH does not say which brand portal started this visit. Choose the portal you came from.</p><div class="actions">${model.returnLinks.map((link) => `<a class="btn secondary" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`).join("")}</div></section>` : "";
  const providerCard = (id, title, ready, connected, blurb) => {
    const start = `/connect/start?provider=${id}${id === "cnh" && model.partnership ? "&from=partnership" : ""}`;
    return `
    <article class="card${model.focusProvider === id ? " focus" : ""}">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(blurb)}</p>
      <p class="status">${connected ? "Connected in this browser" : ready ? "Not connected" : "This provider is not available yet"}</p>
      <div class="actions">
        ${ready ? `<a class="btn" href="${start}">${connected ? "Reconnect" : "Connect"}</a>` : ""}
        ${connected ? `<a class="btn secondary" href="/connect/check?provider=${id}">Read fields</a>
               <form method="post" action="/connect/disconnect">
                 <input type="hidden" name="provider" value="${id}">
                 <button class="btn danger" type="submit">Disconnect</button>
               </form>` : ""}
      </div>
    </article>`;
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CaneOS field connections</title>
  <style>
    :root { color-scheme: light; --ink:#1c2416; --muted:#5c6754; --line:#d7dece; --bg:#f4f1e8; --card:#fffdf8; --green:#2f6b3a; --green-ink:#fff; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); }
    main { max-width: 920px; margin: 0 auto; padding: 32px 20px 64px; }
    header { margin-bottom: 28px; }
    .brand { letter-spacing: .14em; font-size: 12px; color: var(--green); font-weight: 700; }
    h1 { margin: 8px 0; font-size: 32px; }
    p { line-height: 1.5; }
    .muted, .status { color: var(--muted); }
    .grid { display:grid; gap:16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
    .card, .panel { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 20px; }
    .card.focus { outline: 2px solid var(--green); }
    .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top: 16px; }
    .btn { appearance:none; border:0; background:var(--green); color:var(--green-ink); text-decoration:none; padding:10px 14px; border-radius: 999px; font-weight:600; cursor:pointer; }
    .btn.secondary { background:#e7efe4; color:var(--ink); }
    .btn.danger { background:#8a3b2a; }
    .ok { color: var(--green); }
    .warn { color: #8a3b2a; }
    .list { list-style:none; padding:0; margin:12px 0 0; }
    .list li { display:flex; justify-content:space-between; gap:12px; padding:8px 0; border-top:1px solid var(--line); }
    code { color: var(--muted); font-size: 12px; }
    footer { margin-top: 28px; color: var(--muted); font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="brand">CANEOS</div>
      <h1>Connect a farm account</h1>
      <p>A sugar mill can connect a John Deere Operations Center or CNH FieldOps account so CaneOS can read organization or company names and field names. Access is read-only.</p>
      ${notice}${error}
    </header>
    <div class="grid">
      ${providerCard("deere", "John Deere Operations Center", model.deereReady, model.deereConnected, "Sign in with John Deere and choose which organizations CaneOS may read.")}
      ${providerCard("cnh", "CNH FieldOps", model.cnhReady, model.cnhConnected, "Sign in with a FieldOps grower account. CaneOS reads companies and fields only.")}
    </div>
    ${inventory}
    ${returns}
    <footer>
      CaneOS stores connection tokens on the server for this browser session. Disconnect deletes those stored tokens. This page only reads organization, company, and field names.
    </footer>
  </main>
</body>
</html>`;
}
function renderMessagePage(title, message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: "Segoe UI", sans-serif; background:#f4f1e8; color:#1c2416; margin:0; }
    main { max-width: 640px; margin: 48px auto; padding: 0 20px; }
    a { color:#2f6b3a; }
  </style>
</head>
<body>
  <main>
    <p>CANEOS</p>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <p><a href="/connect">Back to connections</a></p>
  </main>
</body>
</html>`;
}

// src/store.ts
async function loadSession(db, rawCookie, now) {
  if (!rawCookie) return null;
  const idHash = await sha256Hex(rawCookie);
  const row = await db.prepare("SELECT id_hash, expires_at FROM sessions WHERE id_hash = ?").bind(idHash).first();
  if (row && row.expires_at > now) return { idHash, rawId: rawCookie };
  return null;
}
async function createSession(db, now) {
  const rawId = randomToken(32);
  const idHash = await sha256Hex(rawId);
  await db.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)").bind(idHash, now, now + SESSION_TTL_MS).run();
  return { idHash, rawId };
}
async function loadOrCreateSession(db, rawCookie, now) {
  const existing = await loadSession(db, rawCookie, now);
  if (existing) return { session: existing, setCookie: false };
  return { session: await createSession(db, now), setCookie: true };
}
async function insertOAuthState(db, input) {
  const stateHash = await sha256Hex(input.state);
  await db.prepare(
    `INSERT INTO oauth_states
        (state_hash, session_id_hash, provider, environment, code_verifier_enc, return_to, created_at, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`
  ).bind(
    stateHash,
    input.sessionIdHash,
    input.provider,
    input.environment,
    input.codeVerifierEnc,
    input.returnTo,
    input.now,
    input.now + STATE_TTL_MS
  ).run();
}
async function consumeOAuthState(db, state, sessionIdHash, now) {
  const stateHash = await sha256Hex(state);
  const row = await db.prepare(
    `SELECT provider, environment, code_verifier_enc, return_to, session_id_hash, expires_at, consumed_at
       FROM oauth_states WHERE state_hash = ?`
  ).bind(stateHash).first();
  if (!row) return null;
  if (row.consumed_at) return null;
  if (row.expires_at <= now) return null;
  if (row.session_id_hash !== sessionIdHash) return null;
  const result = await db.prepare("UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL").bind(now, stateHash).run();
  if (!result.meta.changes) return null;
  return {
    provider: row.provider,
    environment: row.environment,
    codeVerifierEnc: row.code_verifier_enc,
    returnTo: row.return_to
  };
}
async function getConnection(db, sessionIdHash, provider, environment) {
  return db.prepare(
    `SELECT id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner
       FROM connections WHERE session_id_hash = ? AND provider = ? AND environment = ?`
  ).bind(sessionIdHash, provider, environment).first();
}
async function listConnections(db, sessionIdHash, environmentByProvider) {
  const rows = await db.prepare(
    `SELECT id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner
       FROM connections WHERE session_id_hash = ?`
  ).bind(sessionIdHash).all();
  return (rows.results || []).filter((row) => row.environment === environmentByProvider[row.provider]);
}
async function upsertConnection(db, input) {
  const existing = await getConnection(db, input.sessionIdHash, input.provider, input.environment);
  if (existing) {
    await db.prepare(
      `UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?,
          pending_org_connection = ?, org_connect_started_at = ?, refresh_lock_until = NULL, refresh_lock_owner = NULL,
          updated_at = ? WHERE id = ? AND session_id_hash = ?`
    ).bind(
      input.accessTokenEnc,
      input.refreshTokenEnc,
      input.expiresAt,
      input.scope,
      input.pendingOrgConnection ? 1 : 0,
      input.pendingOrgConnection ? input.now : null,
      input.now,
      existing.id,
      input.sessionIdHash
    ).run();
    return;
  }
  await db.prepare(
    `INSERT INTO connections
        (id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at, scope,
         pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
  ).bind(
    randomToken(16),
    input.sessionIdHash,
    input.provider,
    input.environment,
    input.accessTokenEnc,
    input.refreshTokenEnc,
    input.expiresAt,
    input.scope,
    input.pendingOrgConnection ? 1 : 0,
    input.pendingOrgConnection ? input.now : null,
    input.now,
    input.now
  ).run();
}
async function updateTokens(db, connectionId, sessionIdHash, accessTokenEnc, refreshTokenEnc, expiresAt, now) {
  await db.prepare(
    `UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,
        refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ?
       WHERE id = ? AND session_id_hash = ?`
  ).bind(accessTokenEnc, refreshTokenEnc, expiresAt, now, connectionId, sessionIdHash).run();
}
async function setPendingOrgConnection(db, connectionId, sessionIdHash, pending, now) {
  await db.prepare(
    `UPDATE connections SET pending_org_connection = ?, org_connect_started_at = ?, updated_at = ?
       WHERE id = ? AND session_id_hash = ?`
  ).bind(pending ? 1 : 0, pending ? now : null, now, connectionId, sessionIdHash).run();
}
async function deleteConnection(db, sessionIdHash, provider, environment) {
  const existing = await getConnection(db, sessionIdHash, provider, environment);
  if (!existing) return null;
  await db.prepare("DELETE FROM connections WHERE id = ? AND session_id_hash = ?").bind(existing.id, sessionIdHash).run();
  return existing;
}
async function acquireRefreshLock(db, connectionId, owner, now, lockUntil) {
  const result = await db.prepare(
    `UPDATE connections SET refresh_lock_until = ?, refresh_lock_owner = ?
       WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`
  ).bind(lockUntil, owner, connectionId, now).run();
  return Boolean(result.meta.changes);
}
async function releaseRefreshLock(db, connectionId, owner) {
  await db.prepare(
    "UPDATE connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?"
  ).bind(connectionId, owner).run();
}
async function listExpiredConnections(db, now) {
  const rows = await db.prepare(
    `SELECT c.id, c.session_id_hash, c.provider, c.environment, c.access_token_enc, c.refresh_token_enc, c.token_expires_at,
              c.scope, c.pending_org_connection, c.org_connect_started_at, c.refresh_lock_until, c.refresh_lock_owner
       FROM connections c
       INNER JOIN sessions s ON s.id_hash = c.session_id_hash
       WHERE s.expires_at <= ?`
  ).bind(now).all();
  return rows.results || [];
}
async function deleteExpiredData(db, now) {
  await db.prepare("DELETE FROM oauth_states WHERE expires_at <= ? OR (consumed_at IS NOT NULL AND consumed_at <= ?)").bind(now, now - STATE_TTL_MS).run();
  await db.prepare(
    `DELETE FROM connections WHERE session_id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ?)`
  ).bind(now).run();
  const sessions = await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  const leftoverStates = await db.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE expires_at <= ?").bind(now).first();
  return { sessions: sessions.meta.changes || 0, states: leftoverStates?.n || 0 };
}

// src/providers.ts
var OAUTH_SUFFIXES = ["/token", "/revoke", "/oauth/token", "/oauth/revoke", "/v1/token", "/v1/revoke"];
var ProviderError = class extends Error {
  status;
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
};
function assertReadOnlyApiCall(method, url) {
  const parsed = new URL(url);
  const upper = method.toUpperCase();
  if (upper === "POST" && OAUTH_SUFFIXES.some((suffix) => parsed.pathname.endsWith(suffix))) return;
  if (upper !== "GET") throw new ProviderError(`write_blocked:${upper}`, 405);
}
async function providerFetch(fetchImpl, method, url, init = {}, budget) {
  assertReadOnlyApiCall(method, url);
  if (budget) {
    if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
    budget.remaining -= 1;
  }
  return fetchImpl(url, { ...init, method: method.toUpperCase() });
}
function tokenExpiry(expiresIn, now) {
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return now + seconds * 1e3;
}
async function exchangeAuthorizationCode(fetchImpl, runtime, code, verifier, now) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: runtime.redirectUri,
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret
  });
  if (runtime.usePkce) body.set("code_verifier", verifier);
  const response = await providerFetch(fetchImpl, "POST", runtime.tokenUrl, {
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  if (!response.ok) {
    logEvent("token_exchange_failed", { provider: runtime.id, status: response.status });
    throw new ProviderError("token_exchange_failed", 502);
  }
  const json = await response.json();
  const accessToken = String(json.access_token || "");
  if (!accessToken) throw new ProviderError("token_exchange_failed", 502);
  return {
    accessToken,
    refreshToken: String(json.refresh_token || ""),
    expiresAt: tokenExpiry(json.expires_in, now),
    scope: String(json.scope || runtime.scopes)
  };
}
async function refreshTokens(fetchImpl, runtime, refreshToken, now) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret,
    redirect_uri: runtime.redirectUri
  });
  if (runtime.id === "deere") body.set("scope", runtime.scopes);
  const response = await providerFetch(fetchImpl, "POST", runtime.tokenUrl, {
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  if (!response.ok) {
    logEvent("token_refresh_failed", { provider: runtime.id, status: response.status });
    throw new ProviderError("token_refresh_failed", 401);
  }
  const json = await response.json();
  const accessToken = String(json.access_token || "");
  if (!accessToken) throw new ProviderError("token_refresh_failed", 401);
  return {
    accessToken,
    refreshToken: String(json.refresh_token || refreshToken),
    expiresAt: tokenExpiry(json.expires_in, now),
    scope: String(json.scope || runtime.scopes)
  };
}
async function revokeRefreshToken(fetchImpl, runtime, refreshToken) {
  if (!refreshToken) return;
  const body = new URLSearchParams({
    token: refreshToken,
    token_type_hint: "refresh_token",
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret
  });
  try {
    await providerFetch(fetchImpl, "POST", runtime.revokeUrl, {
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
  } catch {
    logEvent("token_revoke_failed", { provider: runtime.id });
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function getValidAccessToken(env, fetchImpl, runtime, connection, now) {
  const access = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, connection.access_token_enc);
  const expiresSoon = connection.token_expires_at !== null && now >= connection.token_expires_at - REFRESH_SKEW_MS;
  if (!expiresSoon) return access;
  return refreshConnection(env, fetchImpl, runtime, connection, now, false);
}
async function refreshConnection(env, fetchImpl, runtime, connection, now, force = false) {
  const owner = randomToken(8);
  const locked = await acquireRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS);
  if (!locked) {
    for (let i = 0; i < 20; i += 1) {
      await sleep(50);
      const latest2 = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
      if (!latest2) throw new ProviderError("not_connected", 401);
      if (!latest2.refresh_lock_until || latest2.refresh_lock_until < Date.now()) {
        return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest2.access_token_enc);
      }
    }
    const latest = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!latest) throw new ProviderError("not_connected", 401);
    return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest.access_token_enc);
  }
  try {
    const current = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!current) throw new ProviderError("not_connected", 401);
    if (!force && current.token_expires_at !== null && Date.now() < current.token_expires_at - REFRESH_SKEW_MS) {
      return decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.access_token_enc);
    }
    const refresh = current.refresh_token_enc ? await decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.refresh_token_enc) : "";
    if (!refresh) throw new ProviderError("refresh_unavailable", 401);
    const tokens = await refreshTokens(fetchImpl, runtime, refresh, Date.now());
    await updateTokens(
      env.DB,
      current.id,
      current.session_id_hash,
      await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
      tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : current.refresh_token_enc,
      tokens.expiresAt,
      Date.now()
    );
    logEvent("token_refreshed", { provider: runtime.id, rotated: tokens.refreshToken !== refresh, forced: force });
    return tokens.accessToken;
  } finally {
    await releaseRefreshLock(env.DB, connection.id, owner);
  }
}
function apiHeaders(runtime, accessToken) {
  if (runtime.id === "deere") {
    return {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.deere.axiom.v3+json"
    };
  }
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Ocp-Apim-Subscription-Key": runtime.subscriptionKey || ""
  };
}
async function apiGetJson(env, fetchImpl, runtime, connection, url, budget) {
  const parsed = new URL(url, runtime.apiBase);
  if (parsed.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  let access = await getValidAccessToken(env, fetchImpl, runtime, connection, Date.now());
  let response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers: apiHeaders(runtime, access) }, budget);
  if (response.status === 401) {
    const latest = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!latest) throw new ProviderError("not_connected", 401);
    access = await refreshConnection(env, fetchImpl, runtime, latest, Date.now(), true);
    response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers: apiHeaders(runtime, access) }, budget);
  }
  if (!response.ok) {
    logEvent("provider_read_failed", { provider: runtime.id, status: response.status });
    throw new ProviderError("provider_read_failed", response.status);
  }
  return response.json();
}
function nextDeerePage(body, apiHost) {
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && link.rel === "nextPage") {
      const uri = String(link.uri || "");
      try {
        const parsed = new URL(uri);
        if (parsed.hostname === apiHost) return parsed.toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}
async function deereCollect(env, fetchImpl, runtime, connection, startUrl, budget) {
  const items = [];
  let url = startUrl;
  let pages = 0;
  let total = null;
  while (url && pages < MAX_PAGES && budget.remaining > 0) {
    const body = await apiGetJson(env, fetchImpl, runtime, connection, url, budget);
    if (!Array.isArray(body.values)) throw new ProviderError("unrecognized_shape", 502);
    if (total === null && Number.isFinite(Number(body.total))) total = Number(body.total);
    for (const value of body.values) {
      if (value && typeof value === "object") items.push(value);
    }
    url = nextDeerePage(body, runtime.apiHost);
    pages += 1;
  }
  const partial = Boolean(url) || total !== null && items.length < total;
  return { items, total, partial };
}
function orgNeedsConnection(org) {
  const links = Array.isArray(org.links) ? org.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && link.rel === "connections") {
      return String(link.uri || "");
    }
  }
  return null;
}
function deereConnectionsRedirect(connectionsUri, redirectUri) {
  try {
    const parsed = new URL(connectionsUri);
    if (parsed.protocol !== "https:" || parsed.hostname !== "connections.deere.com") return null;
    parsed.searchParams.set("redirect_uri", redirectUri);
    return parsed.toString();
  } catch {
    return null;
  }
}
async function findDeereConnectionsUrl(env, fetchImpl, runtime, connection) {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  for (const org of orgs.items) {
    const uri = orgNeedsConnection(org);
    if (uri) return deereConnectionsRedirect(uri, runtime.redirectUri);
  }
  return null;
}
function named(id, name) {
  const safeId = String(id || "").trim();
  if (!safeId) return null;
  return { id: safeId, name: String(name || safeId) };
}
async function readDeereInventory(env, fetchImpl, runtime, connection) {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  const organizations = [];
  const fields = [];
  const notes = [];
  let fieldTotal = 0;
  let fieldPartial = orgs.partial;
  let connectionsUrl = null;
  for (const org of orgs.items) {
    const item = named(org.id, org.name);
    if (item) organizations.push(item);
    const pendingUri = orgNeedsConnection(org);
    if (pendingUri) {
      notes.push(`Organization ${item?.name || "unknown"} still needs Operations Center access.`);
      if (!connectionsUrl) connectionsUrl = deereConnectionsRedirect(pendingUri, runtime.redirectUri);
      continue;
    }
    if (!item) continue;
    if (budget.remaining <= 0) {
      fieldPartial = true;
      notes.push("Field listing stopped to stay within the request limit.");
      break;
    }
    const orgFields = await deereCollect(
      env,
      fetchImpl,
      runtime,
      connection,
      `${runtime.apiBase}/organizations/${encodeURIComponent(item.id)}/fields?itemLimit=100`,
      budget
    );
    fieldTotal += orgFields.total ?? orgFields.items.length;
    if (orgFields.partial) fieldPartial = true;
    for (const field of orgFields.items) {
      const fieldItem = named(field.id, field.name);
      if (fieldItem) fields.push(fieldItem);
    }
  }
  if (orgs.partial) notes.push("Organization count is partial.");
  if (fieldPartial) notes.push("Field count is partial.");
  return {
    provider: "deere",
    organizations,
    organizationCount: orgs.total ?? organizations.length,
    organizationCountPartial: orgs.partial,
    fields,
    fieldCount: fieldPartial ? fields.length : fieldTotal || fields.length,
    fieldCountPartial: fieldPartial,
    notes,
    connectionsUrl
  };
}
function requireArray(body, key) {
  if (!body || typeof body !== "object" || !Array.isArray(body[key])) {
    throw new ProviderError("unrecognized_shape", 502);
  }
  return body[key].filter(
    (item) => item && typeof item === "object"
  );
}
function fieldsFromOverview(overview) {
  if (!overview || typeof overview !== "object" || !Array.isArray(overview.growers)) {
    throw new ProviderError("unrecognized_shape", 502);
  }
  const fields = [];
  for (const grower of overview.growers) {
    if (!grower || typeof grower !== "object" || !Array.isArray(grower.farms)) {
      throw new ProviderError("unrecognized_shape", 502);
    }
    for (const farm of grower.farms) {
      if (!farm || typeof farm !== "object" || !Array.isArray(farm.fields)) {
        throw new ProviderError("unrecognized_shape", 502);
      }
      for (const field of farm.fields) {
        if (!field || typeof field !== "object") throw new ProviderError("unrecognized_shape", 502);
        const item = named(field.id, field.name);
        if (item) fields.push(item);
      }
    }
  }
  return fields;
}
async function readCnhInventory(env, fetchImpl, runtime, connection) {
  const budget = { remaining: MAX_SUBREQUESTS };
  const companiesBody = await apiGetJson(env, fetchImpl, runtime, connection, `${runtime.apiBase}/companies`, budget);
  const companies = requireArray(companiesBody, "companies");
  const organizations = [];
  const fields = [];
  const notes = [];
  let partial = false;
  for (const company of companies) {
    const item = named(company.id, company.name);
    if (!item) throw new ProviderError("unrecognized_shape", 502);
    organizations.push(item);
    if (budget.remaining <= 0) {
      partial = true;
      notes.push("Field listing stopped to stay within the request limit.");
      break;
    }
    const overview = await apiGetJson(
      env,
      fetchImpl,
      runtime,
      connection,
      `${runtime.apiBase}/companies/${encodeURIComponent(item.id)}/overview`,
      budget
    );
    fields.push(...fieldsFromOverview(overview));
  }
  if (partial) notes.push("Field count is partial.");
  return {
    provider: "cnh",
    organizations,
    organizationCount: organizations.length,
    organizationCountPartial: false,
    fields,
    fieldCount: fields.length,
    fieldCountPartial: partial,
    notes
  };
}
async function readInventory(env, fetchImpl, runtime, connection) {
  return runtime.id === "deere" ? readDeereInventory(env, fetchImpl, runtime, connection) : readCnhInventory(env, fetchImpl, runtime, connection);
}

// src/index.ts
function withSessionCookie(response, rawId, origin, setCookie) {
  if (!setCookie) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", sessionCookie(rawId, origin, Math.floor(SESSION_TTL_MS / 1e3)));
  return new Response(response.body, { status: response.status, headers });
}
async function readForm(request) {
  return new URLSearchParams(await request.text());
}
async function pageModel(env, session, extra = {}) {
  const connections = session && globalReady(env) ? await listConnections(env.DB, session.idHash, {
    deere: deereRuntime(env).environment,
    cnh: cnhRuntime(env).environment
  }) : [];
  return {
    deereReady: deereReady(env),
    cnhReady: cnhReady(env),
    deereConnected: connections.some((row) => row.provider === "deere"),
    cnhConnected: connections.some((row) => row.provider === "cnh"),
    ...extra
  };
}
async function cleanupExpired(env, fetchImpl = fetch, now = Date.now()) {
  if (!env.DB) return;
  const expired = await listExpiredConnections(env.DB, now);
  for (const row of expired) {
    if (!row.refresh_token_enc || !env.TOKEN_ENCRYPTION_KEY) continue;
    try {
      const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, row.refresh_token_enc);
      await revokeRefreshToken(fetchImpl, runtimeFor(env, row.provider), refresh);
    } catch {
      logEvent("cleanup_revoke_skipped", { provider: row.provider });
    }
  }
  const result = await deleteExpiredData(env.DB, now);
  logEvent("cleanup_expired", { sessions: result.sessions, connections: expired.length });
}
async function handleRequest(request, env, fetchImpl = fetch, originFetch = fetch) {
  const url = new URL(request.url);
  const path = safePath(url.pathname);
  const now = Date.now();
  const origin = url.origin;
  if (!isHandledPath(path)) {
    if (request.headers.get("x-caneos-origin-pass") === "1") {
      return htmlResponse(renderMessagePage("Not found", "This path is not part of the CaneOS connect service."), 404);
    }
    try {
      const headers = new Headers(request.headers);
      headers.set("x-caneos-origin-pass", "1");
      return await originFetch(new Request(request, { headers }));
    } catch {
      return htmlResponse(renderMessagePage("Not found", "This path is not part of the CaneOS connect service."), 404);
    }
  }
  if (path.startsWith("/connect/mock/")) {
    if (!mockEnabled(env, request.url)) return htmlResponse(renderMessagePage("Not found", "Mock providers are disabled."), 404);
    return handleMockProvider(request);
  }
  if (path === "/connect/health") {
    return jsonResponse({
      ok: globalReady(env),
      deere: deereReady(env),
      cnh: cnhReady(env)
    });
  }
  const cookies = parseCookies(request.headers.get("Cookie"));
  if (path === "/connect" && request.method === "GET") {
    const session2 = await loadSession(env.DB, cookies[SESSION_COOKIE], now);
    const provider = parseProvider(url.searchParams.get("provider"));
    const notice = url.searchParams.get("notice") || void 0;
    const error = url.searchParams.get("error") || void 0;
    const partnership = url.searchParams.get("from") === "partnership";
    return htmlResponse(
      renderConnectPage(
        await pageModel(env, session2, {
          notice: notice === "connected" ? "Account connected." : notice === "disconnected" ? "Disconnected." : void 0,
          error: error === "denied" ? "Sign-in was cancelled." : error === "state" ? "This sign-in could not be verified. Start again from this page." : error === "config" ? "That connection is not available yet." : error === "failed" ? "The connection could not be completed." : void 0,
          partnership,
          focusProvider: provider,
          returnLinks: partnership ? partnershipLinks(env) : void 0
        })
      )
    );
  }
  if (path === "/connect/start" && request.method === "GET") {
    const { session: session2, setCookie } = await loadOrCreateSession(env.DB, cookies[SESSION_COOKIE], now);
    const wrap = (response) => withSessionCookie(response, session2.rawId, origin, setCookie);
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return wrap(htmlResponse(renderMessagePage("Unknown provider", "Choose John Deere or CNH FieldOps."), 400));
    if (!providerReady(env, provider)) return wrap(redirectResponse("/connect?error=config"));
    if (mockEnabled(env) && !mockEnabled(env, request.url)) return wrap(redirectResponse("/connect?error=config"));
    const runtime = runtimeFor(env, provider);
    const pkce = runtime.usePkce ? await pkcePair() : { verifier: "", challenge: "" };
    const state = randomToken(24);
    let returnTo = "/connect";
    if (provider === "cnh" && url.searchParams.get("from") === "partnership") {
      returnTo = partnershipReturnUrl(env, url.searchParams.get("brand")) || "partnership";
    }
    await insertOAuthState(env.DB, {
      state,
      sessionIdHash: session2.idHash,
      provider,
      environment: runtime.environment,
      codeVerifierEnc: pkce.verifier ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, pkce.verifier) : "",
      returnTo,
      now
    });
    const authorize = new URL(runtime.authorizeUrl);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", runtime.clientId);
    authorize.searchParams.set("redirect_uri", runtime.redirectUri);
    authorize.searchParams.set("scope", runtime.scopes);
    authorize.searchParams.set("state", state);
    if (runtime.usePkce) {
      authorize.searchParams.set("code_challenge", pkce.challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
    }
    if (provider === "cnh") {
      authorize.searchParams.set("audience", runtime.audience || "");
      authorize.searchParams.set("connection", runtime.connection || "");
    }
    logEvent("oauth_start", { provider, environment: runtime.environment, pkce: runtime.usePkce });
    return wrap(redirectResponse(authorize.toString()));
  }
  const session = await loadSession(env.DB, cookies[SESSION_COOKIE], now);
  if (path === "/callback" && request.method === "GET") {
    if (!session) return redirectResponse("/connect?error=state");
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (!code && !error) {
      const pending = await getConnection(env.DB, session.idHash, "deere", deereRuntime(env).environment);
      if (pending?.pending_org_connection) {
        await setPendingOrgConnection(env.DB, pending.id, session.idHash, false, now);
        logEvent("deere_org_connection_return", { provider: "deere" });
        try {
          const connectionsUrl = await findDeereConnectionsUrl(env, fetchImpl, deereRuntime(env), pending);
          if (connectionsUrl) {
            await setPendingOrgConnection(env.DB, pending.id, session.idHash, true, now);
            return redirectResponse("/connect/check?provider=deere");
          }
        } catch {
          logEvent("deere_org_connection_recheck_failed", { provider: "deere" });
        }
        return redirectResponse("/connect?notice=connected");
      }
      return htmlResponse(
        renderMessagePage("Nothing to complete", "This callback did not include a sign-in result. Start again from the connect page."),
        400
      );
    }
    if (!state) {
      logEvent("oauth_callback_missing_state", { has_code: Boolean(code), has_error: Boolean(error) });
      return redirectResponse("/connect?error=state");
    }
    const consumed = await consumeOAuthState(env.DB, state, session.idHash, now);
    if (!consumed) {
      logEvent("oauth_state_rejected", {});
      return redirectResponse("/connect?error=state");
    }
    if (error) {
      logEvent("oauth_denied", { provider: consumed.provider });
      return redirectResponse("/connect?error=denied");
    }
    if (!code) return redirectResponse("/connect?error=failed");
    if (!providerReady(env, consumed.provider)) return redirectResponse("/connect?error=config");
    const runtime = runtimeFor(env, consumed.provider);
    if (runtime.environment !== consumed.environment) return redirectResponse("/connect?error=failed");
    try {
      const verifier = consumed.codeVerifierEnc ? await decryptSecret(env.TOKEN_ENCRYPTION_KEY, consumed.codeVerifierEnc) : "";
      const tokens = await exchangeAuthorizationCode(fetchImpl, runtime, code, verifier, now);
      await upsertConnection(env.DB, {
        sessionIdHash: session.idHash,
        provider: consumed.provider,
        environment: runtime.environment,
        accessTokenEnc: await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
        refreshTokenEnc: tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : null,
        expiresAt: tokens.expiresAt,
        scope: tokens.scope,
        pendingOrgConnection: false,
        now
      });
      logEvent("oauth_connected", { provider: consumed.provider });
      if (consumed.provider === "deere") {
        const stored = await getConnection(env.DB, session.idHash, "deere", runtime.environment);
        if (stored) {
          const connectionsUrl = await findDeereConnectionsUrl(env, fetchImpl, runtime, stored);
          if (connectionsUrl) {
            await setPendingOrgConnection(env.DB, stored.id, session.idHash, true, now);
            return redirectResponse(connectionsUrl);
          }
        }
      }
      if (consumed.returnTo === "partnership") {
        return redirectResponse("/connect?notice=connected&from=partnership");
      }
      if (consumed.returnTo && consumed.returnTo !== "/connect" && isAllowedPartnershipUrl(consumed.returnTo)) {
        return redirectResponse(consumed.returnTo);
      }
      return redirectResponse("/connect?notice=connected");
    } catch {
      logEvent("oauth_callback_failed", { provider: consumed.provider });
      return redirectResponse("/connect?error=failed");
    }
  }
  if (path === "/connect/check" && request.method === "GET") {
    if (!session) return redirectResponse("/connect?error=failed");
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider || !providerReady(env, provider)) return redirectResponse("/connect?error=config");
    const runtime = runtimeFor(env, provider);
    const connection = await getConnection(env.DB, session.idHash, provider, runtime.environment);
    if (!connection) {
      return htmlResponse(renderConnectPage(await pageModel(env, session, { error: "Connect this provider first." })), 400);
    }
    try {
      const inventory = await readInventory(env, fetchImpl, runtime, connection);
      if (inventory.connectionsUrl && connection) {
        await setPendingOrgConnection(env.DB, connection.id, session.idHash, true, now);
      }
      return htmlResponse(renderConnectPage(await pageModel(env, session, { inventory })));
    } catch {
      return redirectResponse("/connect?error=failed");
    }
  }
  if (path === "/connect/disconnect" && request.method === "POST") {
    if (!csrfOk(request)) return htmlResponse(renderMessagePage("Blocked", "This disconnect request was rejected."), 403);
    if (!session) return redirectResponse("/connect?error=failed");
    const form = await readForm(request);
    const provider = parseProvider(form.get("provider"));
    if (!provider) return redirectResponse("/connect?error=failed");
    const runtime = runtimeFor(env, provider);
    const removed = await deleteConnection(env.DB, session.idHash, provider, runtime.environment);
    if (removed?.refresh_token_enc && env.TOKEN_ENCRYPTION_KEY) {
      try {
        const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, removed.refresh_token_enc);
        await revokeRefreshToken(fetchImpl, runtime, refresh);
      } catch {
        logEvent("disconnect_revoke_skipped", { provider });
      }
    }
    logEvent("disconnected", { provider });
    return redirectResponse("/connect?notice=disconnected");
  }
  if (path === "/connect/inventory" && request.method === "GET") {
    if (!session) return jsonResponse({ error: "not_connected" }, 404);
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return jsonResponse({ error: "unknown_provider" }, 400);
    if (!providerReady(env, provider)) return jsonResponse({ error: "unavailable" }, 503);
    const runtime = runtimeFor(env, provider);
    const connection = await getConnection(env.DB, session.idHash, provider, runtime.environment);
    if (!connection) return jsonResponse({ error: "not_connected" }, 404);
    try {
      const inventory = await readInventory(env, fetchImpl, runtime, connection);
      return jsonResponse({
        provider,
        organizationCount: inventory.organizationCount,
        organizationCountPartial: inventory.organizationCountPartial,
        fieldCount: inventory.fieldCount,
        fieldCountPartial: inventory.fieldCountPartial,
        organizations: inventory.organizations.slice(0, 8),
        fields: inventory.fields.slice(0, 8),
        notes: inventory.notes,
        connectionsUrl: inventory.connectionsUrl || null
      });
    } catch {
      return jsonResponse({ error: "read_failed" }, 502);
    }
  }
  return htmlResponse(renderMessagePage("Not found", "This path is not part of the CaneOS connect service."), 404);
}
var index_default = {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      logEvent("unhandled_error", { name: error instanceof Error ? error.name : "error" });
      return htmlResponse(renderMessagePage("Unavailable", "The connect service could not complete this request."), 500);
    }
  },
  async scheduled(_event, env) {
    await cleanupExpired(env);
  }
};
export {
  cleanupExpired,
  index_default as default,
  handleRequest
};
