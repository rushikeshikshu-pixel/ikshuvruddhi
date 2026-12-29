import { MAX_PAGES, REFRESH_LOCK_MS, REFRESH_SKEW_MS, type ProviderRuntime } from "./config";
import { decryptSecret, encryptSecret, randomToken } from "./crypto";
import { logEvent } from "./http";
import {
  acquireRefreshLock,
  getConnection,
  releaseRefreshLock,
  updateTokens,
} from "./store";
import type { AppEnv, ConnectionRow, FetchLike, InventoryResult, NamedItem, ProviderId, TokenSet } from "./types";

const OAUTH_PATHS = new Set(["/oauth2/aus78tnlaysMraFhC1t7/v1/token", "/oauth2/aus78tnlaysMraFhC1t7/v1/revoke", "/oauth/token", "/oauth/revoke"]);

export class ProviderError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function assertReadOnlyApiCall(method: string, url: string): void {
  const parsed = new URL(url);
  const upper = method.toUpperCase();
  if (OAUTH_PATHS.has(parsed.pathname) && upper === "POST") return;
  if (upper !== "GET") {
    throw new ProviderError(`write_blocked:${upper}`, 405);
  }
}

export async function providerFetch(
  fetchImpl: FetchLike,
  method: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  assertReadOnlyApiCall(method, url);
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
    code_verifier: verifier,
  });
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
    throw new ProviderError("token_refresh_failed", 401);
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

export async function revokeRefreshToken(
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  refreshToken: string,
): Promise<void> {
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
  return refreshConnection(env, fetchImpl, runtime, connection, now);
}

export async function refreshConnection(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  now: number,
): Promise<string> {
  const owner = randomToken(8);
  const locked = await acquireRefreshLock(env.DB, connection.id, owner, now, now + REFRESH_LOCK_MS);
  if (!locked) {
    for (let i = 0; i < 20; i += 1) {
      await sleep(50);
      const latest = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
      if (!latest) throw new ProviderError("not_connected", 401);
      if (!latest.refresh_lock_until || latest.refresh_lock_until < Date.now()) {
        return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest.access_token_enc);
      }
    }
    const latest = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!latest) throw new ProviderError("not_connected", 401);
    return decryptSecret(env.TOKEN_ENCRYPTION_KEY, latest.access_token_enc);
  }

  try {
    const current = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!current) throw new ProviderError("not_connected", 401);
    if (current.token_expires_at !== null && Date.now() < current.token_expires_at - REFRESH_SKEW_MS) {
      return decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.access_token_enc);
    }
    const refresh = current.refresh_token_enc
      ? await decryptSecret(env.TOKEN_ENCRYPTION_KEY, current.refresh_token_enc)
      : "";
    if (!refresh) throw new ProviderError("refresh_unavailable", 401);
    const tokens = await refreshTokens(fetchImpl, runtime, refresh, Date.now());
    await updateTokens(
      env.DB,
      current.id,
      current.session_id_hash,
      await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.accessToken),
      tokens.refreshToken ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, tokens.refreshToken) : current.refresh_token_enc,
      tokens.expiresAt,
      Date.now(),
    );
    logEvent("token_refreshed", { provider: runtime.id, rotated: tokens.refreshToken !== refresh });
    return tokens.accessToken;
  } finally {
    await releaseRefreshLock(env.DB, connection.id, owner);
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
): Promise<unknown> {
  const parsed = new URL(url, runtime.apiBase);
  if (parsed.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  let access = await getValidAccessToken(env, fetchImpl, runtime, connection, Date.now());
  let response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers: apiHeaders(runtime, access) });
  if (response.status === 401) {
    const latest = await getConnection(env.DB, connection.session_id_hash, connection.provider, connection.environment);
    if (!latest) throw new ProviderError("not_connected", 401);
    access = await refreshConnection(env, fetchImpl, runtime, latest, Date.now());
    response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers: apiHeaders(runtime, access) });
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
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let url: string | null = startUrl;
  let pages = 0;
  while (url && pages < MAX_PAGES) {
    const body = (await apiGetJson(env, fetchImpl, runtime, connection, url)) as Record<string, unknown>;
    const values = Array.isArray(body.values) ? body.values : [];
    for (const value of values) {
      if (value && typeof value === "object") items.push(value as Record<string, unknown>);
    }
    url = nextDeerePage(body, runtime.apiHost);
    pages += 1;
  }
  return items;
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

export async function findDeereConnectionsUrl(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<string | null> {
  const orgs = await deereCollect(
    env,
    fetchImpl,
    runtime,
    connection,
    `${runtime.apiBase}/organizations?itemLimit=100`,
  );
  for (const org of orgs) {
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
  const orgs = await deereCollect(
    env,
    fetchImpl,
    runtime,
    connection,
    `${runtime.apiBase}/organizations?itemLimit=100`,
  );
  const organizations: NamedItem[] = [];
  const fields: NamedItem[] = [];
  const notes: string[] = [];
  for (const org of orgs) {
    const item = named(org.id, org.name);
    if (item) organizations.push(item);
    if (orgNeedsConnection(org)) {
      notes.push(`Organization ${item?.name || "unknown"} still needs Operations Center access.`);
      continue;
    }
    if (!item) continue;
    const orgFields = await deereCollect(
      env,
      fetchImpl,
      runtime,
      connection,
      `${runtime.apiBase}/organizations/${encodeURIComponent(item.id)}/fields?itemLimit=100`,
    );
    for (const field of orgFields) {
      const fieldItem = named(field.id, field.name);
      if (fieldItem) fields.push(fieldItem);
    }
  }
  return {
    provider: "deere",
    organizations,
    organizationCount: organizations.length,
    fields,
    fieldCount: fields.length,
    notes,
  };
}

function cnhItems(body: unknown, key: string): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.filter((item) => item && typeof item === "object") as Record<string, unknown>[];
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const list = record[key] ?? record.items ?? record.values ?? record.data;
    if (Array.isArray(list)) return list.filter((item) => item && typeof item === "object") as Record<string, unknown>[];
  }
  return [];
}

function cnhNextPage(body: unknown, currentPage: number): number | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const pagination = (record.pagination || record.page || record.metadata) as Record<string, unknown> | undefined;
  const totalPages = Number(pagination?.totalPageCount ?? record.totalPageCount);
  if (Number.isFinite(totalPages) && currentPage < totalPages) return currentPage + 1;
  const links = Array.isArray(record.links) ? record.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && String((link as { rel?: string }).rel).toLowerCase() === "next") {
      return currentPage + 1;
    }
  }
  return null;
}

async function cnhCollect(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  path: string,
  key: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let page = 1;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const url = new URL(`${runtime.apiBase}${path}`);
    url.searchParams.set("pageNumber", String(page));
    url.searchParams.set("pageSize", "100");
    const body = await apiGetJson(env, fetchImpl, runtime, connection, url.toString());
    const batch = cnhItems(body, key);
    items.push(...batch);
    const next = cnhNextPage(body, page);
    if (!next || batch.length === 0) break;
    page = next;
  }
  return items;
}

export async function readCnhInventory(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
): Promise<InventoryResult> {
  const companies = await cnhCollect(env, fetchImpl, runtime, connection, "/companies", "companies");
  const organizations: NamedItem[] = [];
  const fields: NamedItem[] = [];
  for (const company of companies) {
    const item = named(company.id ?? company.companyId, company.name ?? company.companyName);
    if (!item) continue;
    organizations.push(item);
    try {
      const overview = (await apiGetJson(
        env,
        fetchImpl,
        runtime,
        connection,
        `${runtime.apiBase}/companies/${encodeURIComponent(item.id)}/overview`,
      )) as Record<string, unknown>;
      const growers = Array.isArray(overview.growers) ? overview.growers : [];
      for (const grower of growers) {
        if (!grower || typeof grower !== "object") continue;
        const farms = Array.isArray((grower as { farms?: unknown }).farms) ? (grower as { farms: unknown[] }).farms : [];
        for (const farm of farms) {
          if (!farm || typeof farm !== "object") continue;
          const farmFields = Array.isArray((farm as { fields?: unknown }).fields)
            ? (farm as { fields: unknown[] }).fields
            : [];
          for (const field of farmFields) {
            if (!field || typeof field !== "object") continue;
            const fieldItem = named((field as { id?: unknown }).id, (field as { name?: unknown }).name);
            if (fieldItem) fields.push(fieldItem);
          }
        }
      }
    } catch {
      const growers = await cnhCollect(
        env,
        fetchImpl,
        runtime,
        connection,
        `/companies/${encodeURIComponent(item.id)}/growers`,
        "growers",
      );
      for (const grower of growers) {
        const growerId = String(grower.id || "");
        if (!growerId) continue;
        const farms = await cnhCollect(
          env,
          fetchImpl,
          runtime,
          connection,
          `/companies/${encodeURIComponent(item.id)}/growers/${encodeURIComponent(growerId)}/farms`,
          "farms",
        );
        for (const farm of farms) {
          const farmId = String(farm.id || "");
          if (!farmId) continue;
          const farmFields = await cnhCollect(
            env,
            fetchImpl,
            runtime,
            connection,
            `/companies/${encodeURIComponent(item.id)}/farms/${encodeURIComponent(farmId)}/fields`,
            "fields",
          );
          for (const field of farmFields) {
            const fieldItem = named(field.id, field.name);
            if (fieldItem) fields.push(fieldItem);
          }
        }
      }
    }
  }
  return {
    provider: "cnh",
    organizations,
    organizationCount: organizations.length,
    fields,
    fieldCount: fields.length,
    notes: [],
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

export function shortList(items: NamedItem[], limit: number): NamedItem[] {
  return items.slice(0, limit);
}

export type { ProviderId };
