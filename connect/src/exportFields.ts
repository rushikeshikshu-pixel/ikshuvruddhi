import { EXPORT_PAGE_BUDGET, type ProviderRuntime } from "./config";
import { convertDeereBoundary, farmNameFromField, fieldIdFromBoundary } from "./boundaries";
import { millConnectionAsProviderRow, getMillConnection, listMillOrgs } from "./millStore";
import { ProviderError, getValidAccessToken, providerFetch, refreshConnection } from "./providers";
import { decryptSecret } from "./crypto";
import type { AppEnv, ConnectionRow, FetchLike, RequestBudget } from "./types";

export interface ExportCursor {
  orgIndex: number;
  fieldUrl: string | null;
  boundaryUrl: string | null;
  fieldsDone: boolean;
  boundariesDone: boolean;
  pendingFields: Record<string, { id: string; name: string; farm: string }>;
  pendingBoundaries: Record<string, unknown>;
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
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeCursor(raw: string | null): ExportCursor | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const parsed = JSON.parse(atob(padded)) as ExportCursor;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      orgIndex: Number(parsed.orgIndex) || 0,
      fieldUrl: parsed.fieldUrl || null,
      boundaryUrl: parsed.boundaryUrl || null,
      fieldsDone: Boolean(parsed.fieldsDone),
      boundariesDone: Boolean(parsed.boundariesDone),
      pendingFields: parsed.pendingFields || {},
      pendingBoundaries: parsed.pendingBoundaries || {},
    };
  } catch {
    return null;
  }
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

function emptyCursor(orgs: string[], runtime: ProviderRuntime): ExportCursor {
  const orgId = orgs[0];
  return {
    orgIndex: 0,
    fieldUrl: orgId
      ? `${runtime.apiBase}/organizations/${encodeURIComponent(orgId)}/fields?itemLimit=100&embed=farms&recordFilter=AVAILABLE`
      : null,
    boundaryUrl: orgId
      ? `${runtime.apiBase}/organizations/${encodeURIComponent(orgId)}/boundaries?itemLimit=100&recordFilter=active`
      : null,
    fieldsDone: !orgId,
    boundariesDone: !orgId,
    pendingFields: {},
    pendingBoundaries: {},
  };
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
    missing: null,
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
  const connection = millConnectionAsProviderRow(stored);
  await decryptSecret(env.TOKEN_ENCRYPTION_KEY, stored.access_token_enc);

  const budget: RequestBudget = { remaining: EXPORT_PAGE_BUDGET };
  let cursor = decodeCursor(cursorRaw) || emptyCursor(orgIds, runtime);
  const features: Record<string, unknown>[] = [];
  const fieldsWithoutBoundary: ExportPage["fieldsWithoutBoundary"] = [];

  while (cursor.orgIndex < orgIds.length && budget.remaining > 1) {
    const orgId = orgIds[cursor.orgIndex];
    if (!cursor.fieldsDone && cursor.fieldUrl && budget.remaining > 1) {
      const body = await deereGet(env, fetchImpl, runtime, connection, cursor.fieldUrl, budget);
      const values = Array.isArray(body.values) ? body.values : [];
      for (const value of values) {
        if (!value || typeof value !== "object") continue;
        const field = value as Record<string, unknown>;
        const id = String(field.id || "").trim();
        if (!id) continue;
        cursor.pendingFields[id] = {
          id,
          name: String(field.name || id),
          farm: farmNameFromField(field),
        };
      }
      cursor.fieldUrl = nextDeerePage(body, runtime.apiHost);
      if (!cursor.fieldUrl) cursor.fieldsDone = true;
    }

    if (!cursor.boundariesDone && cursor.boundaryUrl && budget.remaining > 1) {
      const body = await deereGet(env, fetchImpl, runtime, connection, cursor.boundaryUrl, budget);
      const values = Array.isArray(body.values) ? body.values : [];
      for (const value of values) {
        const fieldId = fieldIdFromBoundary(value);
        if (!fieldId) continue;
        const active = (value as { active?: unknown }).active;
        if (active === false) continue;
        cursor.pendingBoundaries[fieldId] = value;
      }
      cursor.boundaryUrl = nextDeerePage(body, runtime.apiHost);
      if (!cursor.boundaryUrl) cursor.boundariesDone = true;
    }

    if (cursor.fieldsDone && cursor.boundariesDone) {
      for (const field of Object.values(cursor.pendingFields)) {
        const boundary = cursor.pendingBoundaries[field.id];
        if (!boundary) {
          fieldsWithoutBoundary.push({
            fieldId: field.id,
            name: field.name,
            farm: field.farm,
            orgId,
            reason: "no_active_boundary",
          });
          continue;
        }
        const converted = featureFor(field, orgId, boundary);
        if (converted.feature) features.push(converted.feature);
        else {
          fieldsWithoutBoundary.push({
            fieldId: field.id,
            name: field.name,
            farm: field.farm,
            orgId,
            reason: converted.missing || "unusable_boundary",
          });
        }
      }
      cursor.orgIndex += 1;
      const nextOrg = orgIds[cursor.orgIndex];
      cursor.pendingFields = {};
      cursor.pendingBoundaries = {};
      cursor.fieldsDone = !nextOrg;
      cursor.boundariesDone = !nextOrg;
      cursor.fieldUrl = nextOrg
        ? `${runtime.apiBase}/organizations/${encodeURIComponent(nextOrg)}/fields?itemLimit=100&embed=farms&recordFilter=AVAILABLE`
        : null;
      cursor.boundaryUrl = nextOrg
        ? `${runtime.apiBase}/organizations/${encodeURIComponent(nextOrg)}/boundaries?itemLimit=100&recordFilter=active`
        : null;
    } else if (budget.remaining <= 1) {
      break;
    }
  }

  const done = cursor.orgIndex >= orgIds.length;
  return {
    type: "FeatureCollection",
    features,
    fieldsWithoutBoundary,
    nextCursor: done ? null : encodeCursor(cursor),
    millId,
    organizationIds: orgIds,
  };
}
