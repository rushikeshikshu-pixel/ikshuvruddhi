import { MAX_PAGES, MAX_SUBREQUESTS, REFRESH_LOCK_MS, REFRESH_SKEW_MS, type ProviderRuntime } from "./config";
import { decryptSecret, encryptSecret, randomToken } from "./crypto";
import { logEvent } from "./http";
import {
  acquireMillRefreshLock,
  getMillConnectionById,
  markMillNeedsReconnect,
  millConnectionAsProviderRow,
  releaseMillRefreshLock,
  updateMillTokens,
} from "./millStore";
import { acquireRefreshLock, getConnection, releaseRefreshLock, updateTokens } from "./store";
import type {
  AppEnv,
  ConnectionRow,
  FetchLike,
  InventoryResult,
  NamedItem,
  ProviderId,
  RequestBudget,
  TokenSet,
} from "./types";

const OAUTH_SUFFIXES = ["/token", "/revoke", "/oauth/token", "/oauth/revoke", "/v1/token", "/v1/revoke"];

export class ProviderError extends Error {
  status: number;
  detail: string;
  variant: string;
  constructor(message: string, status = 502, detail = "", variant = "") {
    super(message);
    this.status = status;
    this.detail = detail;
    this.variant = variant;
  }
}

export function assertReadOnlyApiCall(method: string, url: string): void {
  const parsed = new URL(url);
  const upper = method.toUpperCase();
  if (upper === "POST" && OAUTH_SUFFIXES.some((suffix) => parsed.pathname.endsWith(suffix))) return;
  if (upper !== "GET") throw new ProviderError(`write_blocked:${upper}`, 405);
}

export async function providerFetch(
  fetchImpl: FetchLike,
  method: string,
  url: string,
  init: RequestInit = {},
  budget?: RequestBudget,
): Promise<Response> {
  assertReadOnlyApiCall(method, url);
  if (budget) {
    if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
    budget.remaining -= 1;
  }
  return fetchImpl(url, { ...init, method: method.toUpperCase() });
}

function tokenExpiry(expiresIn: unknown, now: number): number | null {
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return now + seconds * 1000;
}

export async function exchangeAuthorizationCode(
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  code: string,
  verifier: string,
  now: number,
): Promise<TokenSet> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: runtime.redirectUri,
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret,
  });
  if (runtime.usePkce) body.set("code_verifier", verifier);
  const response = await providerFetch(fetchImpl, "POST", runtime.tokenUrl, {
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    logEvent("token_exchange_failed", { provider: runtime.id, status: response.status });
    throw new ProviderError("token_exchange_failed", 502);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const accessToken = String(json.access_token || "");
  if (!accessToken) throw new ProviderError("token_exchange_failed", 502);
  return {
    accessToken,
    refreshToken: String(json.refresh_token || ""),
    expiresAt: tokenExpiry(json.expires_in, now),
    scope: String(json.scope || runtime.scopes),
  };
}

async function refreshTokens(
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  refreshToken: string,
  now: number,
): Promise<TokenSet> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret,
    redirect_uri: runtime.redirectUri,
  });
  if (runtime.id === "deere") body.set("scope", runtime.scopes);
  const response = await providerFetch(fetchImpl, "POST", runtime.tokenUrl, {
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    logEvent("token_refresh_failed", { provider: runtime.id, status: response.status });
    const rejected = response.status === 400 || response.status === 401 || response.status === 403;
    throw new ProviderError("token_refresh_failed", rejected ? 401 : 502);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const accessToken = String(json.access_token || "");
  if (!accessToken) throw new ProviderError("token_refresh_failed", 401);
  return {
    accessToken,
    refreshToken: String(json.refresh_token || refreshToken),
    expiresAt: tokenExpiry(json.expires_in, now),
    scope: String(json.scope || runtime.scopes),
  };
}

export async function revokeRefreshToken(fetchImpl: FetchLike, runtime: ProviderRuntime, refreshToken: string): Promise<void> {
  if (!refreshToken) return;
  const body = new URLSearchParams({
    token: refreshToken,
    token_type_hint: "refresh_token",
    client_id: runtime.clientId,
    client_secret: runtime.clientSecret,
  });
  try {
    await providerFetch(fetchImpl, "POST", runtime.revokeUrl, {
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    logEvent("token_revoke_failed", { provider: runtime.id });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getValidAccessToken(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  now: number,
): Promise<string> {
  const access = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, connection.access_token_enc);
  const expiresSoon = connection.token_expires_at !== null && now >= connection.token_expires_at - REFRESH_SKEW_MS;
  if (!expiresSoon) return access;
  return refreshConnection(env, fetchImpl, runtime, connection, now, false);
}

async function loadLatestConnection(env: AppEnv, connection: ConnectionRow): Promise<ConnectionRow | null> {
  if (connection.mill_id) {
    const mill = await getMillConnectionById(env.DB, connection.id);
    return mill ? millConnectionAsProviderRow(mill) : null;
  }
  return getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
}

export async function refreshConnection(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  now: number,
  force = false,
): Promise<string> {
  const owner = randomToken(8);
  const locked = connection.mill_id
    ? await acquireMillRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS)
    : await acquireRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS);
  if (!locked) {
    for (let i = 0; i < 20; i += 1) {
      await sleep(50);
      const latest = await loadLatestConnection(env, connection);
      if (!latest) throw new ProviderError("not_connected", 401);
      if (!latest.refresh_lock_until || latest.refresh_lock_until < Date.now()) {
        return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest.access_token_enc);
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
        Date.now(),
      );
    } else {
      await updateTokens(
        env.DB,
        current.id,
        current.session_id_hash,
        await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
        tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : current.refresh_token_enc,
        tokens.expiresAt,
        Date.now(),
      );
    }
    logEvent("token_refreshed", { provider: runtime.id, rotated: tokens.refreshToken !== refresh, forced: force });
    return tokens.accessToken;
  } finally {
    if (connection.mill_id) await releaseMillRefreshLock(env.DB, connection.id, owner);
    else await releaseRefreshLock(env.DB, connection.id, owner);
  }
}

function apiHeaders(runtime: ProviderRuntime, accessToken: string): HeadersInit {
  if (runtime.id === "deere") {
    return {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.deere.axiom.v3+json",
    };
  }
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Ocp-Apim-Subscription-Key": runtime.subscriptionKey || "",
  };
}

async function apiGetJson(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  url: string,
  budget: RequestBudget,
): Promise<unknown> {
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

function nextDeerePage(body: Record<string, unknown>, apiHost: string): string | null {
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && (link as { rel?: string }).rel === "nextPage") {
      const uri = String((link as { uri?: string }).uri || "");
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

async function deereCollect(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  startUrl: string,
  budget: RequestBudget,
): Promise<{ items: Record<string, unknown>[]; total: number | null; partial: boolean }> {
  const items: Record<string, unknown>[] = [];
  let url: string | null = startUrl;
  let pages = 0;
  let total: number | null = null;
  while (url && pages < MAX_PAGES && budget.remaining > 0) {
    const body = (await apiGetJson(env, fetchImpl, runtime, connection, url, budget)) as Record<string, unknown>;
    if (!Array.isArray(body.values)) throw new ProviderError("unrecognized_shape", 502);
    if (total === null && Number.isFinite(Number(body.total))) total = Number(body.total);
    for (const value of body.values) {
      if (value && typeof value === "object") items.push(value as Record<string, unknown>);
    }
    url = nextDeerePage(body, runtime.apiHost);
    pages += 1;
  }
  const partial = Boolean(url) || (total !== null && items.length < total);
  return { items, total, partial };
}

function orgNeedsConnection(org: Record<string, unknown>): string | null {
  const links = Array.isArray(org.links) ? org.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && (link as { rel?: string }).rel === "connections") {
      return String((link as { uri?: string }).uri || "");
    }
  }
  return null;
}

export function deereConnectionsRedirect(connectionsUri: string, redirectUri: string): string | null {
  try {
    const parsed = new URL(connectionsUri);
    if (parsed.protocol !== "https:" || parsed.hostname !== "connections.deere.com") return null;
    parsed.searchParams.set("redirect_uri", redirectUri);
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface DeereOrgAccess {
  id: string;
  name: string;
  granted: boolean;
  needsConnection: boolean;
  connectionsUrl: string | null;
}

export async function listDeereOrganizations(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<DeereOrgAccess[]> {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  const out: DeereOrgAccess[] = [];
  for (const org of orgs.items) {
    const item = named(org.id, org.name);
    if (!item) continue;
    const pendingUri = orgNeedsConnection(org);
    out.push({
      id: item.id,
      name: item.name,
      granted: !pendingUri,
      needsConnection: Boolean(pendingUri),
      connectionsUrl: pendingUri ? deereConnectionsRedirect(pendingUri, runtime.redirectUri) : null,
    });
  }
  return out;
}

export async function findDeereConnectionsUrl(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<string | null> {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  for (const org of orgs.items) {
    const uri = orgNeedsConnection(org);
    if (uri) return deereConnectionsRedirect(uri, runtime.redirectUri);
  }
  return null;
}

function named(id: unknown, name: unknown): NamedItem | null {
  const safeId = String(id || "").trim();
  if (!safeId) return null;
  return { id: safeId, name: String(name || safeId) };
}

export async function readDeereInventory(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<InventoryResult> {
  const budget = { remaining: MAX_SUBREQUESTS };
  const orgs = await deereCollect(env, fetchImpl, runtime, connection, `${runtime.apiBase}/organizations?itemLimit=100`, budget);
  const organizations: NamedItem[] = [];
  const fields: NamedItem[] = [];
  const notes: string[] = [];
  let fieldTotal = 0;
  let fieldPartial = orgs.partial;
  let connectionsUrl: string | null = null;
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
      budget,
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
    connectionsUrl,
  };
}

function requireArray(body: unknown, key: string): Record<string, unknown>[] {
  if (!body || typeof body !== "object" || !Array.isArray((body as Record<string, unknown>)[key])) {
    throw new ProviderError("unrecognized_shape", 502);
  }
  return ((body as Record<string, unknown>)[key] as unknown[]).filter(
    (item) => item && typeof item === "object",
  ) as Record<string, unknown>[];
}

function fieldsFromOverview(overview: unknown): NamedItem[] {
  if (!overview || typeof overview !== "object" || !Array.isArray((overview as { growers?: unknown }).growers)) {
    throw new ProviderError("unrecognized_shape", 502);
  }
  const fields: NamedItem[] = [];
  for (const grower of (overview as { growers: unknown[] }).growers) {
    if (!grower || typeof grower !== "object" || !Array.isArray((grower as { farms?: unknown }).farms)) {
      throw new ProviderError("unrecognized_shape", 502);
    }
    for (const farm of (grower as { farms: unknown[] }).farms) {
      if (!farm || typeof farm !== "object" || !Array.isArray((farm as { fields?: unknown }).fields)) {
        throw new ProviderError("unrecognized_shape", 502);
      }
      for (const field of (farm as { fields: unknown[] }).fields) {
        if (!field || typeof field !== "object") throw new ProviderError("unrecognized_shape", 502);
        const item = named((field as { id?: unknown }).id, (field as { name?: unknown }).name);
        if (item) fields.push(item);
      }
    }
  }
  return fields;
}

export async function readCnhInventory(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<InventoryResult> {
  const budget = { remaining: MAX_SUBREQUESTS };
  const companiesBody = await apiGetJson(env, fetchImpl, runtime, connection, `${runtime.apiBase}/companies`, budget);
  const companies = requireArray(companiesBody, "companies");
  const organizations: NamedItem[] = [];
  const fields: NamedItem[] = [];
  const notes: string[] = [];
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
      budget,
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
    notes,
  };
}

export async function readInventory(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<InventoryResult> {
  return runtime.id === "deere"
    ? readDeereInventory(env, fetchImpl, runtime, connection)
    : readCnhInventory(env, fetchImpl, runtime, connection);
}

export type { ProviderId };
