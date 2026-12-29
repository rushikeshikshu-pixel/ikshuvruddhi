import { EXPORT_PAGE_BUDGET, type ProviderRuntime } from "./config";
import { convertDeereBoundary, farmNameFromField } from "./boundaries";
import { millConnectionAsProviderRow, getMillConnection, listMillOrgs } from "./millStore";
import { ProviderError, getValidAccessToken, providerFetch, refreshConnection } from "./providers";
import type { AppEnv, ConnectionRow, FetchLike, RequestBudget } from "./types";

const PAGE_SIZE = 50;

export interface ExportCursor {
  orgIndex: number;
  pageOffset: number;
  fieldSkip: number;
}

export interface ExportPage {
  type: "FeatureCollection";
  features: Record<string, unknown>[];
  fieldsWithoutBoundary: { fieldId: string; name: string; farm: string; orgId: string; reason: string }[];
  nextCursor: string | null;
  millId: string;
  organizationIds: string[];
}

function encodeCursor(cursor: ExportCursor): string {
  const json = JSON.stringify(cursor);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeCursor(raw: string | null): ExportCursor | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as ExportCursor;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      orgIndex: Math.max(0, Number(parsed.orgIndex) || 0),
      pageOffset: Math.max(0, Number(parsed.pageOffset) || 0),
      fieldSkip: Math.max(0, Number(parsed.fieldSkip) || 0),
    };
  } catch {
    return null;
  }
}

export function orgScopedUrl(runtime: ProviderRuntime, orgId: string, pathAndQuery: string): string {
  const url = new URL(`${runtime.apiBase}/organizations/${encodeURIComponent(orgId)}${pathAndQuery}`);
  if (url.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  const prefix = `/platform/organizations/${encodeURIComponent(orgId)}/`;
  const mockPrefix = `/organizations/${encodeURIComponent(orgId)}/`;
  if (!url.pathname.includes(prefix) && !url.pathname.includes(mockPrefix) && !url.pathname.endsWith(`/organizations/${encodeURIComponent(orgId)}/fields`) && !url.pathname.includes(`/organizations/${orgId}/`)) {
    throw new ProviderError("cursor_org_mismatch", 400);
  }
  return url.toString();
}

function nextDeerePage(body: Record<string, unknown>, runtime: ProviderRuntime, orgId: string): string | null {
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && (link as { rel?: string }).rel === "nextPage") {
      const uri = String((link as { uri?: string }).uri || "");
      try {
        const parsed = new URL(uri);
        if (parsed.hostname !== runtime.apiHost) return null;
        if (!parsed.pathname.includes(`/organizations/${encodeURIComponent(orgId)}/`) && !parsed.pathname.includes(`/organizations/${orgId}/`)) {
          return null;
        }
        return parsed.toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function deereGet(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  url: string,
  budget: RequestBudget,
): Promise<Record<string, unknown>> {
  const parsed = new URL(url, runtime.apiBase);
  if (parsed.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  let access = await getValidAccessToken(env, fetchImpl, runtime, connection, Date.now());
  if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
  budget.remaining -= 1;
  let response = await providerFetch(fetchImpl, "GET", parsed.toString(), {
    headers: {
      Authorization: `Bearer ${access}`,
      Accept: "application/vnd.deere.axiom.v3+json",
      "Accept-UOM-System": "METRIC",
    },
  });
  if (response.status === 401) {
    access = await refreshConnection(env, fetchImpl, runtime, connection, Date.now(), true);
    if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
    budget.remaining -= 1;
    response = await providerFetch(fetchImpl, "GET", parsed.toString(), {
      headers: {
        Authorization: `Bearer ${access}`,
        Accept: "application/vnd.deere.axiom.v3+json",
        "Accept-UOM-System": "METRIC",
      },
    });
  }
  if (!response.ok) throw new ProviderError("provider_read_failed", response.status);
  return (await response.json()) as Record<string, unknown>;
}

function embeddedBoundary(field: Record<string, unknown>): unknown {
  if (field.activeBoundary && typeof field.activeBoundary === "object") return field.activeBoundary;
  const boundaries = field.boundaries;
  if (boundaries && typeof boundaries === "object" && Array.isArray((boundaries as { values?: unknown }).values)) {
    const values = (boundaries as { values: unknown[] }).values;
    return values.find((item) => item && typeof item === "object" && (item as { active?: unknown }).active !== false) || values[0] || null;
  }
  if (Array.isArray(boundaries)) {
    return boundaries.find((item) => item && typeof item === "object" && (item as { active?: unknown }).active !== false) || boundaries[0] || null;
  }
  return null;
}

function featureFor(
  field: { id: string; name: string; farm: string },
  orgId: string,
  boundary: unknown,
): { feature: Record<string, unknown> | null; missing: string | null } {
  const converted = convertDeereBoundary(boundary);
  if (!converted.geometry) return { feature: null, missing: converted.notes[0] || "no_boundary" };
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
        rings: converted.rings,
      },
    },
    missing: converted.areaHa === null && converted.geometry ? null : null,
  };
}

export async function exportMillFieldsPage(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  millId: string,
  cursorRaw: string | null,
): Promise<ExportPage> {
  const stored = await getMillConnection(env.DB, millId);
  if (!stored) throw new ProviderError("not_connected", 404);
  if (stored.status === "needs_reconnect") throw new ProviderError("needs_reconnect", 409);
  const orgs = await listMillOrgs(env.DB, millId);
  const orgIds = orgs.map((org) => org.org_id);
  if (orgIds.length === 0) throw new ProviderError("orgs_unconfirmed", 409);
  const connection = millConnectionAsProviderRow(stored);
  const budget: RequestBudget = { remaining: EXPORT_PAGE_BUDGET };
  const cursor = decodeCursor(cursorRaw) || { orgIndex: 0, pageOffset: 0, fieldSkip: 0 };
  if (cursor.orgIndex >= orgIds.length) {
    return { type: "FeatureCollection", features: [], fieldsWithoutBoundary: [], nextCursor: null, millId, organizationIds: orgIds };
  }

  const features: Record<string, unknown>[] = [];
  const fieldsWithoutBoundary: ExportPage["fieldsWithoutBoundary"] = [];
  let nextCursor: string | null = null;

  while (cursor.orgIndex < orgIds.length && budget.remaining > 1) {
    const orgId = orgIds[cursor.orgIndex];
    const listUrl = orgScopedUrl(
      runtime,
      orgId,
      `/fields?itemLimit=${PAGE_SIZE}&pageOffset=${cursor.pageOffset}&embed=farms,activeBoundary&recordFilter=AVAILABLE`,
    );
    const body = await deereGet(env, fetchImpl, runtime, connection, listUrl, budget);
    const values = Array.isArray(body.values) ? body.values : [];
    let index = cursor.fieldSkip;
    while (index < values.length) {
      if (budget.remaining <= 1 && index > cursor.fieldSkip) {
        nextCursor = encodeCursor({ orgIndex: cursor.orgIndex, pageOffset: cursor.pageOffset, fieldSkip: index });
        return { type: "FeatureCollection", features, fieldsWithoutBoundary, nextCursor, millId, organizationIds: orgIds };
      }
      const raw = values[index];
      index += 1;
      if (!raw || typeof raw !== "object") continue;
      const field = raw as Record<string, unknown>;
      const id = String(field.id || "").trim();
      if (!id) continue;
      const item = { id, name: String(field.name || id), farm: farmNameFromField(field) };
      let boundary = embeddedBoundary(field);
      if (!boundary && budget.remaining > 1) {
        try {
          const listed = await deereGet(
            env,
            fetchImpl,
            runtime,
            connection,
            orgScopedUrl(runtime, orgId, `/fields/${encodeURIComponent(id)}/boundaries?recordFilter=active&itemLimit=10`),
            budget,
          );
          const bvalues = Array.isArray(listed.values) ? listed.values : [];
          boundary = bvalues.find((value) => value && typeof value === "object" && (value as { active?: unknown }).active !== false) || bvalues[0] || null;
        } catch {
          boundary = null;
        }
      }
      if (!boundary) {
        fieldsWithoutBoundary.push({ ...item, fieldId: id, orgId, reason: "no_active_boundary" });
        continue;
      }
      const converted = featureFor(item, orgId, boundary);
      if (converted.feature) features.push(converted.feature);
      else fieldsWithoutBoundary.push({ fieldId: id, name: item.name, farm: item.farm, orgId, reason: converted.missing || "unusable_boundary" });
    }

    const nextPage = nextDeerePage(body, runtime, orgId);
    if (nextPage || values.length === PAGE_SIZE) {
      cursor.pageOffset += PAGE_SIZE;
      cursor.fieldSkip = 0;
      if (budget.remaining <= 1) {
        nextCursor = encodeCursor({ orgIndex: cursor.orgIndex, pageOffset: cursor.pageOffset, fieldSkip: 0 });
        break;
      }
      continue;
    }
    cursor.orgIndex += 1;
    cursor.pageOffset = 0;
    cursor.fieldSkip = 0;
    if (cursor.orgIndex < orgIds.length && budget.remaining <= 1) {
      nextCursor = encodeCursor({ orgIndex: cursor.orgIndex, pageOffset: 0, fieldSkip: 0 });
      break;
    }
  }

  if (!nextCursor && cursor.orgIndex < orgIds.length) {
    nextCursor = encodeCursor(cursor);
  }
  return {
    type: "FeatureCollection",
    features,
    fieldsWithoutBoundary,
    nextCursor,
    millId,
    organizationIds: orgIds,
  };
}
