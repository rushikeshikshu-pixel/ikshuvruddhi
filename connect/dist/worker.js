var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/config.ts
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
function staffApiEnabled(env) {
  return Boolean(env.STAFF_API_SECRET && env.STAFF_API_SECRET.trim());
}
function isHandledPath(path) {
  return path === "/connect" || path === "/connect/health" || path === "/connect/start" || path === "/connect/check" || path === "/connect/disconnect" || path === "/connect/inventory" || path === "/connect/mill" || path === "/connect/mill/start" || path === "/connect/mill/disconnect" || path === "/connect/mill/manage" || path === "/connect/mill/orgs" || path.startsWith("/connect/staff/") || path === "/callback" || path.startsWith("/connect/mock/");
}
var SESSION_COOKIE, SESSION_TTL_MS, STATE_TTL_MS, REFRESH_SKEW_MS, REFRESH_LOCK_MS, MAX_PAGES, MAX_SUBREQUESTS, INVITE_TTL_MS, MANAGE_TTL_MS, EXPORT_PAGE_BUDGET, DEERE_SCOPES, PARTNERSHIP_PORTALS;
var init_config = __esm({
  "src/config.ts"() {
    "use strict";
    SESSION_COOKIE = "caneos_connect_sid";
    SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
    STATE_TTL_MS = 10 * 60 * 1e3;
    REFRESH_SKEW_MS = 5 * 60 * 1e3;
    REFRESH_LOCK_MS = 20 * 1e3;
    MAX_PAGES = 8;
    MAX_SUBREQUESTS = 40;
    INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
    MANAGE_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
    EXPORT_PAGE_BUDGET = 40;
    DEERE_SCOPES = "org1 ag1 offline_access";
    PARTNERSHIP_PORTALS = {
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
  }
});

// src/crypto.ts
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
function timingSafeEqual(a, b) {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}
var encoder, decoder;
var init_crypto = __esm({
  "src/crypto.ts"() {
    "use strict";
    encoder = new TextEncoder();
    decoder = new TextDecoder();
  }
});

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
var init_http = __esm({
  "src/http.ts"() {
    "use strict";
    init_config();
  }
});

// src/millStore.ts
var millStore_exports = {};
__export(millStore_exports, {
  acquireMillRefreshLock: () => acquireMillRefreshLock,
  bindInviteSession: () => bindInviteSession,
  consumeInvite: () => consumeInvite,
  createInvite: () => createInvite,
  createMill: () => createMill,
  deleteMillConnection: () => deleteMillConnection,
  expireUnusedInvites: () => expireUnusedInvites,
  findMillIdByOrg: () => findMillIdByOrg,
  getInviteById: () => getInviteById,
  getInviteByToken: () => getInviteByToken,
  getMill: () => getMill,
  getMillConnection: () => getMillConnection,
  getMillConnectionById: () => getMillConnectionById,
  getMillConnectionBySession: () => getMillConnectionBySession,
  listMillOrgs: () => listMillOrgs,
  listMills: () => listMills,
  markMillNeedsReconnect: () => markMillNeedsReconnect,
  millConnectionAsProviderRow: () => millConnectionAsProviderRow,
  releaseMillRefreshLock: () => releaseMillRefreshLock,
  replaceMillOrgs: () => replaceMillOrgs,
  setMillPendingOrgConnection: () => setMillPendingOrgConnection,
  unbindInviteSession: () => unbindInviteSession,
  updateMillTokens: () => updateMillTokens,
  upsertMillConnection: () => upsertMillConnection
});
function millConnectionAsProviderRow(row) {
  return {
    id: row.id,
    session_id_hash: row.connecting_session_hash || "",
    provider: row.provider,
    environment: row.environment,
    access_token_enc: row.access_token_enc,
    refresh_token_enc: row.refresh_token_enc,
    token_expires_at: row.token_expires_at,
    scope: row.scope,
    pending_org_connection: row.pending_org_connection,
    org_connect_started_at: row.org_connect_started_at,
    refresh_lock_until: row.refresh_lock_until,
    refresh_lock_owner: row.refresh_lock_owner,
    mill_id: row.mill_id,
    status: row.status
  };
}
async function createMill(db, name, now) {
  const id = randomToken(12);
  await db.prepare("INSERT INTO mills (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").bind(id, name, now, now).run();
  return { id, name, created_at: now, updated_at: now };
}
async function getMill(db, millId) {
  return db.prepare("SELECT id, name, created_at, updated_at FROM mills WHERE id = ?").bind(millId).first();
}
async function listMills(db) {
  const rows = await db.prepare("SELECT id, name, created_at, updated_at FROM mills ORDER BY created_at ASC").all();
  return rows.results || [];
}
async function createInvite(db, millId, kind, expiresAt, now) {
  const rawToken = randomToken(24);
  const tokenHash = await sha256Hex(rawToken);
  const invite = {
    id: randomToken(12),
    mill_id: millId,
    token_hash: tokenHash,
    kind,
    expires_at: expiresAt,
    used_at: null,
    started_session_hash: null,
    created_at: now
  };
  await db.prepare(
    `INSERT INTO mill_invites (id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`
  ).bind(invite.id, millId, tokenHash, kind, expiresAt, now).run();
  return { invite, rawToken };
}
async function getInviteByToken(db, rawToken) {
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  return db.prepare(
    `SELECT id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at
       FROM mill_invites WHERE token_hash = ?`
  ).bind(tokenHash).first();
}
async function getInviteById(db, inviteId) {
  return db.prepare(
    `SELECT id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at
       FROM mill_invites WHERE id = ?`
  ).bind(inviteId).first();
}
async function bindInviteSession(db, inviteId, sessionHash, now) {
  const result = await db.prepare(
    `UPDATE mill_invites SET started_session_hash = ?
       WHERE id = ? AND used_at IS NULL AND expires_at > ? AND (started_session_hash IS NULL OR started_session_hash = ?)`
  ).bind(sessionHash, inviteId, now, sessionHash).run();
  return Boolean(result.meta.changes);
}
async function unbindInviteSession(db, inviteId) {
  await db.prepare("UPDATE mill_invites SET started_session_hash = NULL WHERE id = ? AND used_at IS NULL").bind(inviteId).run();
}
async function consumeInvite(db, inviteId, now) {
  const result = await db.prepare("UPDATE mill_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?").bind(now, inviteId, now).run();
  return Boolean(result.meta.changes);
}
async function getMillConnection(db, millId) {
  return db.prepare(`${MILL_CONNECTION_SELECT} WHERE mill_id = ?`).bind(millId).first();
}
async function getMillConnectionById(db, connectionId) {
  return db.prepare(`${MILL_CONNECTION_SELECT} WHERE id = ?`).bind(connectionId).first();
}
async function getMillConnectionBySession(db, sessionHash, environment) {
  return db.prepare(`${MILL_CONNECTION_SELECT} WHERE connecting_session_hash = ? AND environment = ?`).bind(sessionHash, environment).first();
}
async function upsertMillConnection(db, input) {
  const existing = await getMillConnection(db, input.millId);
  if (existing) {
    await db.prepare(
      `UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?,
          pending_org_connection = ?, org_connect_started_at = ?, refresh_lock_until = NULL, refresh_lock_owner = NULL,
          status = 'connected', connecting_session_hash = ?, updated_at = ?
         WHERE id = ? AND mill_id = ?`
    ).bind(
      input.accessTokenEnc,
      input.refreshTokenEnc,
      input.expiresAt,
      input.scope,
      input.pendingOrgConnection ? 1 : 0,
      input.pendingOrgConnection ? input.now : null,
      input.connectingSessionHash,
      input.now,
      existing.id,
      input.millId
    ).run();
    const updated = await getMillConnection(db, input.millId);
    if (!updated) throw new Error("mill_connection_missing");
    return updated;
  }
  const id = randomToken(16);
  await db.prepare(
    `INSERT INTO mill_connections
        (id, mill_id, provider, environment, access_token_enc, refresh_token_enc, token_expires_at, scope,
         pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner, status,
         connecting_session_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'connected', ?, ?, ?)`
  ).bind(
    id,
    input.millId,
    input.provider,
    input.environment,
    input.accessTokenEnc,
    input.refreshTokenEnc,
    input.expiresAt,
    input.scope,
    input.pendingOrgConnection ? 1 : 0,
    input.pendingOrgConnection ? input.now : null,
    input.connectingSessionHash,
    input.now,
    input.now
  ).run();
  const created = await getMillConnection(db, input.millId);
  if (!created) throw new Error("mill_connection_missing");
  return created;
}
async function updateMillTokens(db, connectionId, millId, accessTokenEnc, refreshTokenEnc, expiresAt, now) {
  await db.prepare(
    `UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,
        refresh_lock_until = NULL, refresh_lock_owner = NULL, status = 'connected', updated_at = ?
       WHERE id = ? AND mill_id = ?`
  ).bind(accessTokenEnc, refreshTokenEnc, expiresAt, now, connectionId, millId).run();
}
async function markMillNeedsReconnect(db, connectionId, millId, now) {
  await db.prepare(
    `UPDATE mill_connections SET status = 'needs_reconnect', refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ?
       WHERE id = ? AND mill_id = ?`
  ).bind(now, connectionId, millId).run();
}
async function setMillPendingOrgConnection(db, connectionId, millId, pending, now) {
  await db.prepare(
    `UPDATE mill_connections SET pending_org_connection = ?, org_connect_started_at = ?, updated_at = ?
       WHERE id = ? AND mill_id = ?`
  ).bind(pending ? 1 : 0, pending ? now : null, now, connectionId, millId).run();
}
async function replaceMillOrgs(db, millId, orgs) {
  await db.prepare("DELETE FROM mill_orgs WHERE mill_id = ?").bind(millId).run();
  for (const org of orgs) {
    await db.prepare("INSERT INTO mill_orgs (mill_id, org_id, org_name) VALUES (?, ?, ?)").bind(millId, org.id, org.name).run();
  }
}
async function findMillIdByOrg(db, orgId) {
  const row = await db.prepare("SELECT mill_id FROM mill_orgs WHERE org_id = ?").bind(orgId).first();
  return row?.mill_id || null;
}
async function listMillOrgs(db, millId) {
  const rows = await db.prepare("SELECT mill_id, org_id, org_name FROM mill_orgs WHERE mill_id = ? ORDER BY org_name ASC").bind(millId).all();
  return rows.results || [];
}
async function deleteMillConnection(db, millId) {
  const existing = await getMillConnection(db, millId);
  if (!existing) return null;
  await db.prepare("DELETE FROM mill_orgs WHERE mill_id = ?").bind(millId).run();
  await db.prepare("DELETE FROM mill_connections WHERE mill_id = ?").bind(millId).run();
  await db.prepare("UPDATE mills SET updated_at = ? WHERE id = ?").bind(Date.now(), millId).run();
  return existing;
}
async function acquireMillRefreshLock(db, connectionId, owner, now, lockUntil) {
  const result = await db.prepare(
    `UPDATE mill_connections SET refresh_lock_until = ?, refresh_lock_owner = ?
       WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`
  ).bind(lockUntil, owner, connectionId, now).run();
  return Boolean(result.meta.changes);
}
async function releaseMillRefreshLock(db, connectionId, owner) {
  await db.prepare(
    "UPDATE mill_connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?"
  ).bind(connectionId, owner).run();
}
async function expireUnusedInvites(db, now) {
  await db.prepare("DELETE FROM mill_invites WHERE expires_at <= ? AND used_at IS NULL AND kind = 'connect'").bind(now).run();
}
var MILL_CONNECTION_SELECT;
var init_millStore = __esm({
  "src/millStore.ts"() {
    "use strict";
    init_crypto();
    MILL_CONNECTION_SELECT = `SELECT id, mill_id, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner,
              status, connecting_session_hash, created_at, updated_at
       FROM mill_connections`;
  }
});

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
        (state_hash, session_id_hash, provider, environment, code_verifier_enc, return_to, created_at, expires_at, consumed_at, mill_id, invite_id, flow)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
  ).bind(
    stateHash,
    input.sessionIdHash,
    input.provider,
    input.environment,
    input.codeVerifierEnc,
    input.returnTo,
    input.now,
    input.now + STATE_TTL_MS,
    input.millId || null,
    input.inviteId || null,
    input.flow || null
  ).run();
}
async function consumeOAuthState(db, state, sessionIdHash, now) {
  const stateHash = await sha256Hex(state);
  const row = await db.prepare(
    `SELECT provider, environment, code_verifier_enc, return_to, session_id_hash, expires_at, consumed_at, mill_id, invite_id, flow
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
    returnTo: row.return_to,
    millId: row.mill_id || null,
    inviteId: row.invite_id || null,
    flow: row.flow || null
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
var init_store = __esm({
  "src/store.ts"() {
    "use strict";
    init_config();
    init_crypto();
  }
});

// src/providers.ts
var providers_exports = {};
__export(providers_exports, {
  ProviderError: () => ProviderError,
  assertReadOnlyApiCall: () => assertReadOnlyApiCall,
  deereConnectionsRedirect: () => deereConnectionsRedirect,
  exchangeAuthorizationCode: () => exchangeAuthorizationCode,
  findDeereConnectionsUrl: () => findDeereConnectionsUrl,
  getValidAccessToken: () => getValidAccessToken,
  listDeereOrganizations: () => listDeereOrganizations,
  providerFetch: () => providerFetch,
  readCnhInventory: () => readCnhInventory,
  readDeereInventory: () => readDeereInventory,
  readInventory: () => readInventory,
  refreshConnection: () => refreshConnection,
  revokeRefreshToken: () => revokeRefreshToken
});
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
    const rejected = response.status === 400 || response.status === 401 || response.status === 403;
    throw new ProviderError("token_refresh_failed", rejected ? 401 : 502);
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
async function loadLatestConnection(env, connection) {
  if (connection.mill_id) {
    const mill = await getMillConnectionById(env.DB, connection.id);
    return mill ? millConnectionAsProviderRow(mill) : null;
  }
  return getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
}
async function refreshConnection(env, fetchImpl, runtime, connection, now, force = false) {
  const owner = randomToken(8);
  const locked = connection.mill_id ? await acquireMillRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS) : await acquireRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS);
  if (!locked) {
    for (let i = 0; i < 20; i += 1) {
      await sleep(50);
      const latest2 = await loadLatestConnection(env, connection);
      if (!latest2) throw new ProviderError("not_connected", 401);
      if (!latest2.refresh_lock_until || latest2.refresh_lock_until < Date.now()) {
        return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest2.access_token_enc);
      }
    }
    const latest = await loadLatestConnection(env, connection);
    if (!latest) throw new ProviderError("not_connected", 401);
    return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest.access_token_enc);
  }
  try {
    const current = await loadLatestConnection(env, connection);
    if (!current) throw new ProviderError("not_connected", 401);
    if (!force && current.token_expires_at !== null && Date.now() < current.token_expires_at - REFRESH_SKEW_MS) {
      return decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.access_token_enc);
    }
    const refresh = current.refresh_token_enc ? await decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.refresh_token_enc) : "";
    if (!refresh) {
      if (current.mill_id) await markMillNeedsReconnect(env.DB, current.id, current.mill_id, Date.now());
      throw new ProviderError("refresh_unavailable", 401);
    }
    let tokens;
    try {
      tokens = await refreshTokens(fetchImpl, runtime, refresh, Date.now());
    } catch (error) {
      const rejected = error instanceof ProviderError && error.status === 401;
      if (current.mill_id && rejected) await markMillNeedsReconnect(env.DB, current.id, current.mill_id, Date.now());
      throw error;
    }
    if (current.mill_id) {
      await updateMillTokens(
        env.DB,
        current.id,
        current.mill_id,
        await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
        tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : current.refresh_token_enc,
        tokens.expiresAt,
        Date.now()
      );
    } else {
      await updateTokens(
        env.DB,
        current.id,
        current.session_id_hash,
        await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
        tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : current.refresh_token_enc,
        tokens.expiresAt,
        Date.now()
      );
    }
    logEvent("token_refreshed", { provider: runtime.id, rotated: tokens.refreshToken !== refresh, forced: force });
    return tokens.accessToken;
  } finally {
    if (connection.mill_id) await releaseMillRefreshLock(env.DB, connection.id, owner);
    else await releaseRefreshLock(env.DB, connection.id, owner);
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
    const latest = await loadLatestConnection(env, connection);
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
async function listDeereOrganizations(env, fetchImpl, runtime, connection) {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  const out = [];
  for (const org of orgs.items) {
    const item = named(org.id, org.name);
    if (!item) continue;
    const pendingUri = orgNeedsConnection(org);
    out.push({
      id: item.id,
      name: item.name,
      granted: !pendingUri,
      needsConnection: Boolean(pendingUri),
      connectionsUrl: pendingUri ? deereConnectionsRedirect(pendingUri, runtime.redirectUri) : null
    });
  }
  return out;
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
var OAUTH_SUFFIXES, ProviderError;
var init_providers = __esm({
  "src/providers.ts"() {
    "use strict";
    init_config();
    init_crypto();
    init_http();
    init_millStore();
    init_store();
    OAUTH_SUFFIXES = ["/token", "/revoke", "/oauth/token", "/oauth/revoke", "/v1/token", "/v1/revoke"];
    ProviderError = class extends Error {
      status;
      detail;
      variant;
      constructor(message, status = 502, detail = "", variant = "") {
        super(message);
        this.status = status;
        this.detail = detail;
        this.variant = variant;
      }
    };
  }
});

// src/index.ts
init_config();

// src/millFlow.ts
init_config();
init_crypto();
init_http();

// src/millPages.ts
init_http();
function parseLang(value) {
  return value === "en" ? "en" : "pt";
}
function parseLangParam(params) {
  const values = params.getAll("lang");
  return parseLang(values.length ? values[values.length - 1] : null);
}
var COPY = {
  pt: {
    title: "Conectar a usina ao CaneOS",
    durable: "O CaneOS mant\xE9m acesso de leitura ao Operations Center desta usina at\xE9 a conex\xE3o ser desconectada. A sess\xE3o do navegador n\xE3o encerra esse acesso.",
    readonly: "O acesso \xE9 somente leitura: organiza\xE7\xF5es, fazendas, talh\xF5es e limites. N\xE3o h\xE1 escrita e n\xE3o h\xE1 dados de colheita ou opera\xE7\xE3o.",
    connect: "Conectar John Deere",
    disconnect: "Desconectar agora",
    english: "English",
    portuguese: "Portugu\xEAs",
    expired: "Este convite expirou ou j\xE1 foi usado. Pe\xE7a um novo link \xE0 equipe CaneOS.",
    missing: "Este link de convite \xE9 inv\xE1lido.",
    connected: "A usina est\xE1 conectada. A equipe CaneOS pode ler os talh\xF5es at\xE9 a desconex\xE3o.",
    disconnected: "A conex\xE3o foi removida. Os tokens foram apagados.",
    manageTitle: "Gerenciar conex\xE3o da usina",
    manageLead: "Use esta p\xE1gina para encerrar o acesso de leitura do CaneOS.",
    orgs: "Organiza\xE7\xF5es autorizadas",
    none: "Nenhuma organiza\xE7\xE3o vinculada ainda.",
    pending: "A John Deere ainda pede a conex\xE3o da organiza\xE7\xE3o. Conclua essa etapa para liberar os talh\xF5es.",
    reconnect: "A conex\xE3o precisa ser renovada. Pe\xE7a um novo convite \xE0 equipe CaneOS.",
    confirm: "Confirmar organiza\xE7\xF5es desta usina",
    confirmLead: "Escolha quais organiza\xE7\xF5es autorizadas esta usina compartilha com o CaneOS. Uma organiza\xE7\xE3o n\xE3o pode ficar ligada a duas usinas.",
    lang: "Idioma"
  },
  en: {
    title: "Connect the mill to CaneOS",
    durable: "CaneOS keeps read access to this mill's Operations Center until the connection is disconnected. Ending the browser session does not end that access.",
    readonly: "Access is read-only: organizations, farms, fields, and boundaries. There are no writes and no harvest or operations data.",
    connect: "Connect John Deere",
    disconnect: "Disconnect now",
    english: "English",
    portuguese: "Portugu\xEAs",
    expired: "This invite has expired or was already used. Ask CaneOS staff for a new link.",
    missing: "This invite link is invalid.",
    connected: "The mill is connected. CaneOS staff can read fields until the connection is disconnected.",
    disconnected: "The connection was removed. Stored tokens were deleted.",
    manageTitle: "Manage the mill connection",
    manageLead: "Use this page to end CaneOS read access.",
    orgs: "Granted organizations",
    none: "No organizations are bound yet.",
    pending: "John Deere still needs the organization connection step. Finish that step to release fields.",
    reconnect: "This connection needs to be renewed. Ask CaneOS staff for a new invite.",
    confirm: "Confirm organizations for this mill",
    confirmLead: "Choose which granted organizations this mill shares with CaneOS. One organization cannot be bound to two mills.",
    lang: "Language"
  }
};
function layout(lang, title, body) {
  const t = COPY[lang];
  return `<!DOCTYPE html>
<html lang="${lang === "pt" ? "pt-BR" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; --ink:#1c2416; --muted:#5c6754; --line:#d7dece; --bg:#f4f1e8; --card:#fffdf8; --green:#2f6b3a; }
    body { margin:0; font-family:"Segoe UI",sans-serif; background:var(--bg); color:var(--ink); }
    main { max-width:720px; margin:0 auto; padding:32px 20px 64px; }
    .brand { letter-spacing:.14em; font-size:12px; color:var(--green); font-weight:700; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:20px; }
    .warn { color:#8a3b2a; }
    .ok { color:var(--green); }
    .btn { appearance:none; border:0; background:var(--green); color:#fff; text-decoration:none; padding:10px 14px; border-radius:999px; font-weight:600; cursor:pointer; }
    .btn.danger { background:#8a3b2a; }
    .muted { color:var(--muted); }
    a { color:var(--green); }
  </style>
</head>
<body>
  <main>
    <div class="brand">CANEOS</div>
    ${body}
    <p class="muted">${escapeHtml(t.lang)}:
      <a href="?${lang === "pt" ? "" : ""}">${escapeHtml(t.portuguese)}</a>
    </p>
  </main>
</body>
</html>`;
}
function millCopy(lang) {
  return COPY[lang];
}
function renderMillInvitePage(input) {
  const t = COPY[input.lang];
  const other = input.lang === "pt" ? "en" : "pt";
  const switchHref = input.manageToken ? `/connect/mill/manage?token=${encodeURIComponent(input.manageToken)}&lang=${other}` : `/connect/mill?invite=${encodeURIComponent(input.invite)}&lang=${other}`;
  const orgs = (input.orgs || []).map((org) => `<li>${escapeHtml(org.name)} <code>${escapeHtml(org.id)}</code></li>`).join("");
  const body = `
    <h1>${escapeHtml(input.manageToken ? t.manageTitle : t.title)}</h1>
    <p>${escapeHtml(input.millName)}</p>
    <section class="card">
      <p><strong>${escapeHtml(t.durable)}</strong></p>
      <p>${escapeHtml(t.readonly)}</p>
      ${input.error ? `<p class="warn">${escapeHtml(input.error)}</p>` : ""}
      ${input.connected ? `<p class="ok">${escapeHtml(t.connected)}</p>` : ""}
      ${input.pending ? `<p class="warn">${escapeHtml(t.pending)}</p>` : ""}
      ${input.needsReconnect ? `<p class="warn">${escapeHtml(t.reconnect)}</p>` : ""}
      <p>${escapeHtml(t.orgs)}</p>
      ${orgs ? `<ul>${orgs}</ul>` : `<p class="muted">${escapeHtml(t.none)}</p>`}
      ${input.candidates && input.candidates.length ? `<form method="post" action="/connect/mill/orgs">
               <p>${escapeHtml(t.confirmLead)}</p>
               ${input.candidates.map(
    (org) => `<label><input type="checkbox" name="org" value="${escapeHtml(org.id)}" ${org.taken ? "disabled" : "checked"}> ${escapeHtml(org.name)} <code>${escapeHtml(org.id)}</code></label><br>`
  ).join("")}
               <input type="hidden" name="lang" value="${escapeHtml(input.lang)}">
               <p><button class="btn" type="submit">${escapeHtml(t.confirm)}</button></p>
             </form>` : ""}
      <p>
        ${input.connected || input.manageToken ? `<form method="post" action="/connect/mill/disconnect">
                 <input type="hidden" name="invite" value="${escapeHtml(input.invite)}">
                 <input type="hidden" name="manage" value="${escapeHtml(input.manageToken || "")}">
                 <input type="hidden" name="lang" value="${escapeHtml(input.lang)}">
                 <button class="btn danger" type="submit">${escapeHtml(t.disconnect)}</button>
               </form>` : `<a class="btn" href="/connect/mill/start?invite=${encodeURIComponent(input.invite)}&lang=${input.lang}">${escapeHtml(t.connect)}</a>`}
      </p>
      <p class="muted"><a href="${escapeHtml(switchHref)}">${escapeHtml(input.lang === "pt" ? t.english : t.portuguese)}</a></p>
    </section>`;
  return layout(input.lang, input.manageToken ? t.manageTitle : t.title, body);
}
function renderMillMessage(lang, title, message) {
  return layout(lang, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

// src/millFlow.ts
init_millStore();
init_providers();
init_store();
function inviteUsable(invite, now, kind) {
  if (invite.kind !== kind) return false;
  if (invite.expires_at <= now) return false;
  if (kind === "connect" && invite.used_at) return false;
  return true;
}
async function millPage(env, millId, lang, invite, extra = {}) {
  const mill = await getMill(env.DB, millId);
  const connection = await getMillConnection(env.DB, millId);
  const orgs = await listMillOrgs(env.DB, millId);
  return renderMillInvitePage({
    lang,
    millName: mill?.name || millId,
    invite,
    manageToken: extra.manageToken,
    error: extra.error,
    connected: Boolean(connection) && connection?.status === "connected",
    pending: Boolean(connection?.pending_org_connection),
    needsReconnect: connection?.status === "needs_reconnect",
    orgs: orgs.map((org) => ({ id: org.org_id, name: org.org_name })),
    candidates: extra.candidates
  });
}
async function grantedOrgCandidates(env, fetchImpl, millId) {
  const stored = await getMillConnection(env.DB, millId);
  if (!stored) return [];
  const orgs = await listDeereOrganizations(env, fetchImpl, deereRuntime(env), millConnectionAsProviderRow(stored));
  const candidates = [];
  for (const org of orgs.filter((item) => item.granted)) {
    const owner = await findMillIdByOrg(env.DB, org.id);
    candidates.push({ id: org.id, name: org.name, taken: Boolean(owner && owner !== millId) });
  }
  return candidates;
}
async function handleMillCallback(env, fetchImpl, session, millId, inviteId, tokens, now) {
  const mill = await getMill(env.DB, millId);
  if (!mill) return redirectResponse("/connect/mill?error=missing");
  if (inviteId) {
    const consumed = await consumeInvite(env.DB, inviteId, now);
    if (!consumed) return htmlResponse(renderMillMessage("pt", millCopy("pt").title, millCopy("pt").expired), 410);
  }
  await upsertMillConnection(env.DB, {
    millId,
    provider: "deere",
    environment: deereRuntime(env).environment,
    accessTokenEnc: await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
    refreshTokenEnc: tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : null,
    expiresAt: tokens.expiresAt,
    scope: tokens.scope,
    pendingOrgConnection: false,
    connectingSessionHash: session.idHash,
    now
  });
  const stored = await getMillConnection(env.DB, millId);
  if (stored) {
    const connectionsUrl = await findDeereConnectionsUrl(env, fetchImpl, deereRuntime(env), millConnectionAsProviderRow(stored));
    if (connectionsUrl) {
      await setMillPendingOrgConnection(env.DB, stored.id, millId, true, now);
      return redirectResponse(connectionsUrl);
    }
  }
  const candidates = await grantedOrgCandidates(env, fetchImpl, millId);
  logEvent("mill_connected", { mill: millId });
  return htmlResponse(await millPage(env, millId, "pt", "", { candidates }));
}
async function handleMillOrgReturn(env, fetchImpl, session, now) {
  const pending = await getMillConnectionBySession(env.DB, session.idHash, deereRuntime(env).environment);
  if (!pending?.pending_org_connection) return null;
  await setMillPendingOrgConnection(env.DB, pending.id, pending.mill_id, false, now);
  try {
    const connectionsUrl = await findDeereConnectionsUrl(env, fetchImpl, deereRuntime(env), millConnectionAsProviderRow(pending));
    if (connectionsUrl) {
      await setMillPendingOrgConnection(env.DB, pending.id, pending.mill_id, true, now);
      return redirectResponse(connectionsUrl);
    }
  } catch {
    logEvent("mill_org_recheck_failed", { mill: pending.mill_id });
  }
  const candidates = await grantedOrgCandidates(env, fetchImpl, pending.mill_id);
  logEvent("mill_org_pending_confirm", { mill: pending.mill_id });
  return htmlResponse(await millPage(env, pending.mill_id, "pt", "", { candidates }));
}
async function disconnectMill(env, fetchImpl, millId) {
  const removed = await deleteMillConnection(env.DB, millId);
  if (removed?.refresh_token_enc && env.TOKEN_ENCRYPTION_KEY) {
    try {
      const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, removed.refresh_token_enc);
      const { revokeRefreshToken: revokeRefreshToken2 } = await Promise.resolve().then(() => (init_providers(), providers_exports));
      await revokeRefreshToken2(fetchImpl, deereRuntime(env), refresh);
    } catch {
      logEvent("mill_disconnect_revoke_skipped", { mill: millId });
    }
  }
  logEvent("mill_disconnected", { mill: millId });
}
async function handleMillRoutes(request, env, fetchImpl, path, cookies, now, origin, sessionCookieHeader) {
  const url = new URL(request.url);
  const lang = parseLangParam(url.searchParams);
  const t = millCopy(lang);
  if (path === "/connect/mill" && request.method === "GET") {
    const raw = url.searchParams.get("invite") || "";
    const invite = await getInviteByToken(env.DB, raw);
    if (!invite) return htmlResponse(renderMillMessage(lang, t.title, t.missing), 404);
    if (!inviteUsable(invite, now, "connect") && !invite.used_at) {
      return htmlResponse(renderMillMessage(lang, t.title, t.expired), 410);
    }
    if (invite.used_at) {
      const connection = await getMillConnection(env.DB, invite.mill_id);
      if (!connection) return htmlResponse(renderMillMessage(lang, t.title, t.expired), 410);
    }
    return htmlResponse(await millPage(env, invite.mill_id, lang, raw));
  }
  if (path === "/connect/mill/manage" && request.method === "GET") {
    const raw = url.searchParams.get("token") || "";
    const invite = await getInviteByToken(env.DB, raw);
    if (!invite || !inviteUsable(invite, now, "manage")) {
      return htmlResponse(renderMillMessage(lang, t.manageTitle, t.expired), 410);
    }
    return htmlResponse(await millPage(env, invite.mill_id, lang, "", { manageToken: raw }));
  }
  if (path === "/connect/mill/start" && request.method === "GET") {
    const raw = url.searchParams.get("invite") || "";
    const invite = await getInviteByToken(env.DB, raw);
    if (!invite || !inviteUsable(invite, now, "connect")) {
      return htmlResponse(renderMillMessage(lang, t.title, invite ? t.expired : t.missing), invite ? 410 : 404);
    }
    if (!deereReady(env)) return htmlResponse(renderMillMessage(lang, t.title, t.missing), 503);
    if (mockEnabled(env) && !mockEnabled(env, request.url)) return redirectResponse("/connect?error=config");
    const { session, setCookie } = await loadOrCreateSession(env.DB, cookies.caneos_connect_sid, now);
    const bound = await bindInviteSession(env.DB, invite.id, session.idHash, now);
    if (!bound) return htmlResponse(renderMillMessage(lang, t.title, t.expired), 409);
    const runtime = deereRuntime(env);
    const pkce = await pkcePair();
    const state = randomToken(24);
    await insertOAuthState(env.DB, {
      state,
      sessionIdHash: session.idHash,
      provider: "deere",
      environment: runtime.environment,
      codeVerifierEnc: await encryptSecret(env.TOKEN_ENCRYPTION_KEY, pkce.verifier),
      returnTo: `/connect/mill?invite=${encodeURIComponent(raw)}&lang=${lang}`,
      now,
      millId: invite.mill_id,
      inviteId: invite.id,
      flow: "mill"
    });
    const authorize = new URL(runtime.authorizeUrl);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", runtime.clientId);
    authorize.searchParams.set("redirect_uri", runtime.redirectUri);
    authorize.searchParams.set("scope", runtime.scopes);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", pkce.challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    logEvent("mill_oauth_start", { mill: invite.mill_id });
    return sessionCookieHeader(redirectResponse(authorize.toString()), session.rawId, origin, setCookie);
  }
  if (path === "/connect/mill/orgs" && request.method === "POST") {
    if (!csrfOk(request)) return htmlResponse(renderMillMessage(lang, t.title, "Blocked"), 403);
    const session = await loadSession(env.DB, cookies.caneos_connect_sid, now);
    if (!session) return htmlResponse(renderMillMessage(lang, t.title, t.expired), 403);
    const connection = await getMillConnectionBySession(env.DB, session.idHash, deereRuntime(env).environment);
    if (!connection) return htmlResponse(renderMillMessage(lang, t.title, t.expired), 403);
    const form = new URLSearchParams(await request.text());
    const selected = form.getAll("org").map((value) => value.trim()).filter(Boolean);
    const candidates = await grantedOrgCandidates(env, fetchImpl, connection.mill_id);
    const allowed = new Map(candidates.filter((org) => !org.taken).map((org) => [org.id, org.name]));
    const bound = [];
    for (const orgId of selected) {
      const name = allowed.get(orgId);
      if (!name) continue;
      const owner = await findMillIdByOrg(env.DB, orgId);
      if (owner && owner !== connection.mill_id) continue;
      bound.push({ id: orgId, name });
    }
    await replaceMillOrgs(env.DB, connection.mill_id, bound);
    logEvent("mill_orgs_confirmed", { mill: connection.mill_id, count: bound.length });
    return htmlResponse(await millPage(env, connection.mill_id, parseLang(form.get("lang")), ""));
  }
  if (path === "/connect/mill/disconnect" && request.method === "POST") {
    if (!csrfOk(request)) return htmlResponse(renderMillMessage(lang, t.manageTitle, "Blocked"), 403);
    const form = new URLSearchParams(await request.text());
    const pageLang = parseLang(form.get("lang"));
    const copy = millCopy(pageLang);
    const manage = form.get("manage") || "";
    const inviteRaw = form.get("invite") || "";
    let millId = null;
    const session = await loadSession(env.DB, cookies.caneos_connect_sid, now);
    if (manage) {
      const invite = await getInviteByToken(env.DB, manage);
      if (invite && inviteUsable(invite, now, "manage")) millId = invite.mill_id;
    } else if (inviteRaw) {
      const invite = await getInviteByToken(env.DB, inviteRaw);
      if (invite && session) {
        const connection = await getMillConnection(env.DB, invite.mill_id);
        if (connection?.connecting_session_hash === session.idHash) millId = invite.mill_id;
      }
    } else if (session) {
      const connection = await getMillConnectionBySession(env.DB, session.idHash, deereRuntime(env).environment);
      if (connection) millId = connection.mill_id;
    }
    if (!millId) return htmlResponse(renderMillMessage(pageLang, copy.manageTitle, copy.expired), 403);
    await disconnectMill(env, fetchImpl, millId);
    return htmlResponse(renderMillMessage(pageLang, copy.manageTitle, copy.disconnected));
  }
  return null;
}

// src/index.ts
init_millStore();

// src/staff.ts
init_config();
init_crypto();
init_http();
init_millStore();

// src/exportFields.ts
init_config();

// src/boundaries.ts
function asRecord(value) {
  return value && typeof value === "object" ? value : null;
}
function closeRing(points) {
  if (points.length === 0) return points;
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return points;
  return [...points, [first[0], first[1]]];
}
function ringPoints(ring) {
  const raw = Array.isArray(ring.points) ? ring.points : [];
  const coords = [];
  for (const point of raw) {
    const item = asRecord(point);
    if (!item) continue;
    const lat = Number(item.lat);
    const lon = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    coords.push([lon, lat]);
  }
  return closeRing(coords);
}
function areaToHectares(area) {
  const item = asRecord(area);
  if (!item) return null;
  const value = Number(item.valueAsDouble ?? item.value);
  if (!Number.isFinite(value)) return null;
  const unit = String(item.unit || "").trim().toLowerCase();
  if (!unit) return null;
  if (unit === "ha" || unit === "[ha]" || unit === "hectare" || unit === "hectares") return value;
  if (unit === "ac" || unit === "acre" || unit === "acres" || unit === "[acr_us]" || unit === "acr") return value * 0.40468564224;
  if (unit === "m2" || unit === "sqm" || unit === "m^2" || unit === "[m2]") return value / 1e4;
  return null;
}
function convertDeereBoundary(boundary) {
  const notes = [];
  const ringsMeta = [];
  const body = asRecord(boundary);
  if (!body) return { geometry: null, areaHa: null, rings: [], notes: ["boundary_missing"] };
  const polygons = Array.isArray(body.multipolygons) ? body.multipolygons : Array.isArray(body.multipolygon) ? body.multipolygon : [];
  const coordinates = [];
  for (const polygon of polygons) {
    const poly = asRecord(polygon);
    if (!poly) continue;
    const rings = Array.isArray(poly.rings) ? poly.rings : [];
    const exteriors = [];
    const interiors = [];
    for (const ring of rings) {
      const item = asRecord(ring);
      if (!item) continue;
      const type = String(item.type || "exterior").toLowerCase();
      const passable = item.passable === void 0 ? true : Boolean(item.passable);
      const points = ringPoints(item);
      ringsMeta.push({ type, passable, pointCount: points.length });
      if (points.length < 4) {
        notes.push("ring_too_short");
        continue;
      }
      if (type === "interior") interiors.push(points);
      else exteriors.push(points);
    }
    if (exteriors.length === 0) {
      notes.push("polygon_missing_exterior");
      continue;
    }
    for (let i = 0; i < exteriors.length; i += 1) {
      const polyCoords = [exteriors[i]];
      if (i === 0) polyCoords.push(...interiors);
      else if (interiors.length) notes.push("interior_attached_to_first_exterior");
      coordinates.push(polyCoords);
    }
  }
  if (coordinates.length === 0) notes.push("no_usable_rings");
  return {
    geometry: coordinates.length ? { type: "MultiPolygon", coordinates } : null,
    areaHa: areaToHectares(body.area),
    rings: ringsMeta,
    notes
  };
}
function farmNameFromField(field) {
  const body = asRecord(field);
  if (!body) return "";
  const farms = asRecord(body.farms);
  const list = farms && Array.isArray(farms.farms) ? farms.farms : Array.isArray(body.farms) ? body.farms : [];
  for (const farm of list) {
    const item = asRecord(farm);
    const name = item ? String(item.name || "").trim() : "";
    if (name) return name;
  }
  return String(body.farmName || "").trim();
}

// src/exportFields.ts
init_millStore();
init_providers();
init_http();
var PAGE_SIZE = 100;
var FIELD_VARIANTS = ["embed_active", "paged", "plain"];
function encodeCursor(cursor) {
  const json = JSON.stringify(cursor);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object") return null;
    const variant = FIELD_VARIANTS.includes(parsed.variant) ? parsed.variant : "";
    return {
      orgIndex: Math.max(0, Number(parsed.orgIndex) || 0),
      pageOffset: Math.max(0, Number(parsed.pageOffset) || 0),
      fieldSkip: Math.max(0, Number(parsed.fieldSkip) || 0),
      variant,
      nextUrl: typeof parsed.nextUrl === "string" ? parsed.nextUrl : ""
    };
  } catch {
    return null;
  }
}
function emptyCursor() {
  return { orgIndex: 0, pageOffset: 0, fieldSkip: 0, variant: "", nextUrl: "" };
}
function orgScopedUrl(runtime, orgId, pathAndQuery) {
  const url = new URL(`${runtime.apiBase}/organizations/${encodeURIComponent(orgId)}${pathAndQuery}`);
  if (url.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  if (!url.pathname.includes(`/organizations/${encodeURIComponent(orgId)}/`) && !url.pathname.includes(`/organizations/${orgId}/`)) {
    throw new ProviderError("cursor_org_mismatch", 400);
  }
  return url.toString();
}
function orgPathOk(uri, runtime, orgId) {
  try {
    const parsed = new URL(uri);
    if (parsed.hostname !== runtime.apiHost) return false;
    return parsed.pathname.includes(`/organizations/${encodeURIComponent(orgId)}/`) || parsed.pathname.includes(`/organizations/${orgId}/`);
  } catch {
    return false;
  }
}
function nextDeerePage2(body, runtime, orgId) {
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && link.rel === "nextPage") {
      const uri = String(link.uri || "");
      if (orgPathOk(uri, runtime, orgId)) return uri;
    }
  }
  return null;
}
function sanitizeDetail(status, body) {
  const clipped = body.replace(/\s+/g, " ").trim().slice(0, 180);
  const redacted = clipped.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]").replace(/access_token[=:][^&\s"]+/gi, "access_token=[redacted]").replace(/refresh_token[=:][^&\s"]+/gi, "refresh_token=[redacted]");
  return `${status}:${redacted || "empty"}`;
}
async function readErrorBody(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
async function deereGet(env, fetchImpl, runtime, connection, url, budget, variant) {
  const parsed = new URL(url, runtime.apiBase);
  if (parsed.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  let access = await getValidAccessToken(env, fetchImpl, runtime, connection, Date.now());
  if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
  budget.remaining -= 1;
  const headers = {
    Authorization: `Bearer ${access}`,
    Accept: "application/vnd.deere.axiom.v3+json"
  };
  let response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers });
  if (response.status === 401) {
    access = await refreshConnection(env, fetchImpl, runtime, connection, Date.now(), true);
    if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
    budget.remaining -= 1;
    response = await providerFetch(fetchImpl, "GET", parsed.toString(), {
      headers: { Authorization: `Bearer ${access}`, Accept: "application/vnd.deere.axiom.v3+json" }
    });
  }
  if (!response.ok) {
    const detail = sanitizeDetail(response.status, await readErrorBody(response));
    logEvent("deere_export_read_failed", { status: response.status, variant, detail });
    return { ok: false, status: response.status, detail };
  }
  return { ok: true, body: await response.json() };
}
function fieldsListUrl(runtime, orgId, cursor, variant) {
  if (variant === "plain" && cursor.nextUrl && orgPathOk(cursor.nextUrl, runtime, orgId)) return cursor.nextUrl;
  if (variant === "embed_active") {
    return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}&pageOffset=${cursor.pageOffset}&embed=activeBoundary`);
  }
  if (variant === "paged" || cursor.pageOffset > 0) {
    return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}&pageOffset=${cursor.pageOffset}`);
  }
  return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}`);
}
async function fetchFieldsPage(env, fetchImpl, runtime, connection, orgId, cursor, budget) {
  const order = cursor.variant ? [cursor.variant] : [...FIELD_VARIANTS];
  let lastDetail = "";
  let lastStatus = 400;
  for (const variant of order) {
    const url = fieldsListUrl(runtime, orgId, cursor, variant);
    const result = await deereGet(env, fetchImpl, runtime, connection, url, budget, variant);
    if (result.ok) {
      logEvent("deere_export_fields_variant", { variant, pageOffset: cursor.pageOffset });
      return { body: result.body, variant };
    }
    lastDetail = result.detail;
    lastStatus = result.status;
    if (result.status !== 400 || cursor.variant) break;
  }
  throw new ProviderError("provider_read_failed", lastStatus === 400 ? 400 : lastStatus, lastDetail, cursor.variant || "plain");
}
function linkRels(field) {
  const rels = /* @__PURE__ */ new Set();
  const links = Array.isArray(field.links) ? field.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && link.rel) rels.add(String(link.rel));
  }
  return rels;
}
function embeddedBoundary(field) {
  if (Object.prototype.hasOwnProperty.call(field, "activeBoundary")) {
    return { present: true, value: field.activeBoundary };
  }
  return { present: false, value: null };
}
function activeBoundaryFromList(values) {
  for (const value of values) {
    if (value && typeof value === "object" && value.active === true) return value;
  }
  return null;
}
function featureFor(field, orgId, boundary) {
  const converted = convertDeereBoundary(boundary);
  if (!converted.geometry) return { feature: null, missing: converted.notes[0] || "unusable_boundary" };
  return {
    feature: {
      type: "Feature",
      id: field.id,
      geometry: converted.geometry,
      properties: {
        fieldId: field.id,
        name: field.name,
        farm: field.farm,
        areaHa: converted.areaHa,
        orgId,
        rings: converted.rings
      }
    },
    missing: null
  };
}
async function exportMillFieldsPage(env, fetchImpl, runtime, millId, cursorRaw) {
  const stored = await getMillConnection(env.DB, millId);
  if (!stored) throw new ProviderError("not_connected", 404);
  if (stored.status === "needs_reconnect") throw new ProviderError("needs_reconnect", 409);
  const orgs = await listMillOrgs(env.DB, millId);
  const orgIds = orgs.map((org) => org.org_id);
  if (orgIds.length === 0) throw new ProviderError("orgs_unconfirmed", 409);
  const connection = millConnectionAsProviderRow(stored);
  const budget = { remaining: EXPORT_PAGE_BUDGET };
  const cursor = decodeCursor(cursorRaw) || emptyCursor();
  if (cursor.orgIndex >= orgIds.length) {
    return {
      type: "FeatureCollection",
      features: [],
      fieldsWithoutBoundary: [],
      nextCursor: null,
      millId,
      organizationIds: orgIds,
      fieldsVariant: cursor.variant || ""
    };
  }
  const features = [];
  const fieldsWithoutBoundary = [];
  let nextCursor = null;
  let fieldsVariant = cursor.variant || "";
  while (cursor.orgIndex < orgIds.length && budget.remaining > 1) {
    const orgId = orgIds[cursor.orgIndex];
    const listed = await fetchFieldsPage(env, fetchImpl, runtime, connection, orgId, cursor, budget);
    cursor.variant = listed.variant;
    fieldsVariant = listed.variant;
    const values = Array.isArray(listed.body.values) ? listed.body.values : [];
    let index = cursor.fieldSkip;
    while (index < values.length) {
      const raw = values[index];
      index += 1;
      if (!raw || typeof raw !== "object") continue;
      const field = raw;
      const id = String(field.id || "").trim();
      if (!id) continue;
      const item = { id, name: String(field.name || id), farm: farmNameFromField(field) };
      const embedded = embeddedBoundary(field);
      const rels = linkRels(field);
      let boundary = null;
      const needsFetch = !(embedded.present && embedded.value && typeof embedded.value === "object") && !(listed.variant === "embed_active" && embedded.present && !embedded.value) && !(listed.variant === "embed_active" && !rels.has("boundaries") && !rels.has("activeBoundary") && !embedded.present);
      if (needsFetch && budget.remaining <= 1) {
        nextCursor = encodeCursor({ ...cursor, fieldSkip: index - 1 });
        return {
          type: "FeatureCollection",
          features,
          fieldsWithoutBoundary,
          nextCursor,
          millId,
          organizationIds: orgIds,
          fieldsVariant
        };
      }
      if (embedded.present && embedded.value && typeof embedded.value === "object") {
        boundary = embedded.value;
      } else if (listed.variant === "embed_active" && embedded.present && !embedded.value) {
        fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: "no_active_boundary" });
        continue;
      } else if (listed.variant === "embed_active" && !rels.has("boundaries") && !rels.has("activeBoundary") && !embedded.present) {
        fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: "no_active_boundary" });
        continue;
      } else {
        const result = await deereGet(
          env,
          fetchImpl,
          runtime,
          connection,
          orgScopedUrl(runtime, orgId, `/fields/${encodeURIComponent(id)}/boundaries`),
          budget,
          "field_boundaries"
        );
        if (!result.ok) {
          fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: "boundary_read_failed" });
          continue;
        }
        const bvalues = Array.isArray(result.body.values) ? result.body.values : [];
        boundary = activeBoundaryFromList(bvalues);
        if (!boundary) {
          fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: "no_active_boundary" });
          continue;
        }
      }
      const converted = featureFor(item, orgId, boundary);
      if (converted.feature) features.push(converted.feature);
      else fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: converted.missing || "unusable_boundary" });
    }
    const nextPage = nextDeerePage2(listed.body, runtime, orgId);
    if (nextPage || values.length === PAGE_SIZE) {
      cursor.pageOffset += PAGE_SIZE;
      cursor.fieldSkip = 0;
      cursor.nextUrl = listed.variant === "plain" && nextPage ? nextPage : "";
      if (budget.remaining <= 1) {
        nextCursor = encodeCursor(cursor);
        break;
      }
      continue;
    }
    cursor.orgIndex += 1;
    cursor.pageOffset = 0;
    cursor.fieldSkip = 0;
    cursor.nextUrl = "";
    if (cursor.orgIndex < orgIds.length && budget.remaining <= 1) {
      nextCursor = encodeCursor(cursor);
      break;
    }
  }
  if (!nextCursor && cursor.orgIndex < orgIds.length) nextCursor = encodeCursor(cursor);
  return {
    type: "FeatureCollection",
    features,
    fieldsWithoutBoundary,
    nextCursor,
    millId,
    organizationIds: orgIds,
    fieldsVariant
  };
}

// src/staff.ts
init_providers();
function bearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return (request.headers.get("X-CaneOS-Staff-Key") || "").trim();
}
function staffAuthorized(request, env) {
  if (!staffApiEnabled(env)) return false;
  const expected = env.STAFF_API_SECRET.trim();
  const provided = bearerToken(request);
  if (!provided) return false;
  if (provided.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(provided, expected);
}
function staffDenied(env) {
  if (!staffApiEnabled(env)) return jsonResponse({ error: "not_found" }, 404);
  return jsonResponse({ error: "unauthorized" }, 401);
}
async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}
function publicOrigin(env) {
  return env.PUBLIC_ORIGIN.replace(/\/$/, "");
}
async function millStatus(env, millId) {
  const mill = await getMill(env.DB, millId);
  if (!mill) return null;
  const connection = await getMillConnection(env.DB, millId);
  const orgs = await listMillOrgs(env.DB, millId);
  return {
    id: mill.id,
    name: mill.name,
    createdAt: mill.created_at,
    connected: Boolean(connection),
    status: connection?.status || "disconnected",
    needsReconnect: connection?.status === "needs_reconnect",
    pendingOrgConnection: Boolean(connection?.pending_org_connection),
    organizations: orgs.map((org) => ({ id: org.org_id, name: org.org_name })),
    connectedAt: connection?.created_at || null,
    updatedAt: connection?.updated_at || mill.updated_at
  };
}
async function revokeMill(env, fetchImpl, millId) {
  const removed = await deleteMillConnection(env.DB, millId);
  if (!removed) return false;
  if (removed.refresh_token_enc && env.TOKEN_ENCRYPTION_KEY) {
    try {
      const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, removed.refresh_token_enc);
      await revokeRefreshToken(fetchImpl, deereRuntime(env), refresh);
    } catch {
      logEvent("mill_revoke_skipped", { mill: millId });
    }
  }
  logEvent("mill_revoked", { mill: millId });
  return true;
}
async function handleStaffRequest(request, env, fetchImpl, path, now) {
  if (!staffAuthorized(request, env)) return staffDenied(env);
  if (path === "/connect/staff/mills" && request.method === "GET") {
    const mills = await listMills(env.DB);
    const items = [];
    for (const mill2 of mills) items.push(await millStatus(env, mill2.id));
    return jsonResponse({ mills: items });
  }
  if (path === "/connect/staff/mills" && request.method === "POST") {
    const body = await readJson(request);
    const name = String(body.name || "").trim();
    if (!name) return jsonResponse({ error: "name_required" }, 400);
    const mill2 = await createMill(env.DB, name, now);
    const ttlHours = Number(body.inviteTtlHours);
    const ttl = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1e3 : INVITE_TTL_MS;
    const { rawToken, invite } = await createInvite(env.DB, mill2.id, "connect", now + ttl, now);
    logEvent("mill_created", { mill: mill2.id });
    return jsonResponse({
      mill: await millStatus(env, mill2.id),
      inviteUrl: `${publicOrigin(env)}/connect/mill?invite=${encodeURIComponent(rawToken)}&lang=pt`,
      inviteExpiresAt: invite.expires_at
    });
  }
  const millMatch = path.match(/^\/connect\/staff\/mills\/([^/]+)(?:\/(invite|invites|manage-link|revoke|fields|status))?$/);
  if (!millMatch) return jsonResponse({ error: "not_found" }, 404);
  const millId = decodeURIComponent(millMatch[1]);
  const action = millMatch[2] || "status";
  const mill = await getMill(env.DB, millId);
  if (!mill) return jsonResponse({ error: "mill_not_found" }, 404);
  if ((action === "status" || path === `/connect/staff/mills/${millId}`) && request.method === "GET") {
    return jsonResponse({ mill: await millStatus(env, millId) });
  }
  if ((action === "invite" || action === "invites") && request.method === "POST") {
    const body = await readJson(request);
    const ttlHours = Number(body.inviteTtlHours);
    const ttl = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1e3 : INVITE_TTL_MS;
    const { rawToken, invite } = await createInvite(env.DB, millId, "connect", now + ttl, now);
    return jsonResponse({
      inviteUrl: `${publicOrigin(env)}/connect/mill?invite=${encodeURIComponent(rawToken)}&lang=pt`,
      inviteExpiresAt: invite.expires_at
    });
  }
  if (action === "manage-link" && request.method === "POST") {
    const { rawToken, invite } = await createInvite(env.DB, millId, "manage", now + MANAGE_TTL_MS, now);
    return jsonResponse({
      manageUrl: `${publicOrigin(env)}/connect/mill/manage?token=${encodeURIComponent(rawToken)}&lang=pt`,
      expiresAt: invite.expires_at
    });
  }
  if (action === "revoke" && request.method === "POST") {
    await revokeMill(env, fetchImpl, millId);
    return jsonResponse({ mill: await millStatus(env, millId), revoked: true });
  }
  if (action === "fields" && request.method === "GET") {
    const url = new URL(request.url);
    try {
      const page = await exportMillFieldsPage(env, fetchImpl, deereRuntime(env), millId, url.searchParams.get("cursor"));
      const payload = JSON.stringify(page);
      if (payload.includes("access_token") || payload.includes("refresh_token")) {
        return jsonResponse({ error: "export_blocked" }, 500);
      }
      return jsonResponse(page);
    } catch (error) {
      if (error instanceof ProviderError) {
        return jsonResponse(
          { error: error.message, detail: error.detail || void 0, variant: error.variant || void 0 },
          error.status
        );
      }
      return jsonResponse({ error: "export_failed" }, 502);
    }
  }
  return jsonResponse({ error: "not_found" }, 404);
}

// src/index.ts
init_crypto();
init_http();

// src/mock.ts
init_http();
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
  if (path.includes("/platform/organizations") && path.endsWith("/boundaries") && !path.includes("/fields/")) {
    return jsonResponse({
      total: 1,
      values: [
        {
          id: "b1",
          name: "North field",
          active: true,
          area: { valueAsDouble: 12.5, unit: "ha" },
          multipolygons: [
            {
              rings: [
                {
                  type: "exterior",
                  passable: false,
                  points: [
                    { lat: -21.321, lon: -48.065 },
                    { lat: -21.321, lon: -48.064 },
                    { lat: -21.322, lon: -48.064 },
                    { lat: -21.322, lon: -48.065 },
                    { lat: -21.321, lon: -48.065 }
                  ]
                },
                {
                  type: "interior",
                  passable: true,
                  points: [
                    { lat: -21.3213, lon: -48.0647 },
                    { lat: -21.3213, lon: -48.0645 },
                    { lat: -21.3215, lon: -48.0645 },
                    { lat: -21.3215, lon: -48.0647 },
                    { lat: -21.3213, lon: -48.0647 }
                  ]
                }
              ]
            }
          ],
          links: [{ rel: "field", uri: "https://partnerapi.deere.com/platform/organizations/11/fields/f1" }]
        }
      ],
      links: []
    });
  }
  if (path.includes("/platform/organizations") && path.includes("/fields/") && path.endsWith("/boundaries")) {
    if ([...url.searchParams.keys()].length) return jsonResponse({ code: "bad_query", message: "unexpected boundary query" }, 400);
    if (path.includes("/fields/f1/")) {
      return jsonResponse({
        total: 1,
        values: [
          {
            id: "b1",
            active: true,
            area: { valueAsDouble: 12.5, unit: "ha" },
            multipolygons: [
              {
                rings: [
                  {
                    type: "exterior",
                    passable: false,
                    points: [
                      { lat: -21.321, lon: -48.065 },
                      { lat: -21.321, lon: -48.064 },
                      { lat: -21.322, lon: -48.064 },
                      { lat: -21.322, lon: -48.065 },
                      { lat: -21.321, lon: -48.065 }
                    ]
                  }
                ]
              }
            ]
          }
        ],
        links: []
      });
    }
    return jsonResponse({ total: 0, values: [], links: [] });
  }
  if (path.includes("/platform/organizations") && path.endsWith("/fields")) {
    if (request.headers.get("Accept-UOM-System")) return jsonResponse({ code: "bad_uom" }, 400);
    for (const key of url.searchParams.keys()) {
      if (!["itemLimit", "pageOffset", "embed"].includes(key)) return jsonResponse({ code: "bad_query", message: key }, 400);
    }
    const embed = url.searchParams.get("embed") || "";
    if (embed && embed !== "activeBoundary") return jsonResponse({ code: "bad_embed" }, 400);
    const northBoundary = embed === "activeBoundary" ? {
      id: "b1",
      active: true,
      area: { valueAsDouble: 12.5, unit: "ha" },
      multipolygons: [
        {
          rings: [
            {
              type: "exterior",
              passable: false,
              points: [
                { lat: -21.321, lon: -48.065 },
                { lat: -21.321, lon: -48.064 },
                { lat: -21.322, lon: -48.064 },
                { lat: -21.322, lon: -48.065 },
                { lat: -21.321, lon: -48.065 }
              ]
            }
          ]
        }
      ]
    } : void 0;
    return jsonResponse({
      total: 2,
      values: [
        { id: "f1", name: "North field", farms: { farms: [{ id: "farm1", name: "Fazenda Norte" }] }, activeBoundary: northBoundary },
        {
          id: "f2",
          name: "Talh\xE3o S\xE3o Jo\xE3o",
          farms: { farms: [{ id: "farm2", name: "Fazenda Sul" }] },
          links: [{ rel: "boundaries", uri: "https://partnerapi.deere.com/platform/organizations/11/fields/f2/boundaries" }]
        }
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
init_http();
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

// src/index.ts
init_providers();
init_store();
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
  await expireUnusedInvites(env.DB, now);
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
  if (path.startsWith("/connect/staff/")) {
    return handleStaffRequest(request, env, fetchImpl, path, now);
  }
  const millResponse = await handleMillRoutes(request, env, fetchImpl, path, cookies, now, origin, withSessionCookie);
  if (millResponse) return millResponse;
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
      const millReturn = await handleMillOrgReturn(env, fetchImpl, session, now);
      if (millReturn) return millReturn;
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
      if (consumed.flow === "mill" && consumed.inviteId) {
        const { unbindInviteSession: unbindInviteSession2 } = await Promise.resolve().then(() => (init_millStore(), millStore_exports));
        await unbindInviteSession2(env.DB, consumed.inviteId);
      }
      if (consumed.flow === "mill" && consumed.returnTo) return redirectResponse(consumed.returnTo);
      return redirectResponse("/connect?error=denied");
    }
    if (!code) return redirectResponse("/connect?error=failed");
    if (!providerReady(env, consumed.provider)) return redirectResponse("/connect?error=config");
    const runtime = runtimeFor(env, consumed.provider);
    if (runtime.environment !== consumed.environment) return redirectResponse("/connect?error=failed");
    try {
      const verifier = consumed.codeVerifierEnc ? await decryptSecret(env.TOKEN_ENCRYPTION_KEY, consumed.codeVerifierEnc) : "";
      const tokens = await exchangeAuthorizationCode(fetchImpl, runtime, code, verifier, now);
      if (consumed.flow === "mill" && consumed.millId) {
        return handleMillCallback(env, fetchImpl, session, consumed.millId, consumed.inviteId, tokens, now);
      }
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
      if (consumed.flow === "mill" && consumed.inviteId) {
        const { unbindInviteSession: unbindInviteSession2 } = await Promise.resolve().then(() => (init_millStore(), millStore_exports));
        await unbindInviteSession2(env.DB, consumed.inviteId);
      }
      if (consumed.flow === "mill" && consumed.returnTo) return redirectResponse(consumed.returnTo);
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
