import { EXPORT_PAGE_BUDGET, type ProviderRuntime } from "./config";
import { convertDeereBoundary, farmNameFromField } from "./boundaries";
import { millConnectionAsProviderRow, getMillConnection, listMillOrgs } from "./millStore";
import { ProviderError, getValidAccessToken, providerFetch, refreshConnection } from "./providers";
import { logEvent } from "./http";
import type { AppEnv, ConnectionRow, FetchLike, RequestBudget } from "./types";

const PAGE_SIZE = 100;
const FIELD_VARIANTS = ["embed_active", "paged", "plain"] as const;
type FieldsVariant = (typeof FIELD_VARIANTS)[number];

export interface ExportCursor {
  orgIndex: number;
  pageOffset: number;
  fieldSkip: number;
  variant: FieldsVariant | "";
  nextUrl: string;
}

export interface ExportPage {
  type: "FeatureCollection";
  features: Record<string, unknown>[];
  fieldsWithoutBoundary: { fieldId: string; name: string; farm: string; orgId: string; reason: string }[];
  nextCursor: string | null;
  millId: string;
  organizationIds: string[];
  fieldsVariant: string;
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
    const variant = FIELD_VARIANTS.includes(parsed.variant as FieldsVariant) ? (parsed.variant as FieldsVariant) : "";
    return {
      orgIndex: Math.max(0, Number(parsed.orgIndex) || 0),
      pageOffset: Math.max(0, Number(parsed.pageOffset) || 0),
      fieldSkip: Math.max(0, Number(parsed.fieldSkip) || 0),
      variant,
      nextUrl: typeof parsed.nextUrl === "string" ? parsed.nextUrl : "",
    };
  } catch {
    return null;
  }
}

function emptyCursor(): ExportCursor {
  return { orgIndex: 0, pageOffset: 0, fieldSkip: 0, variant: "", nextUrl: "" };
}

export function orgScopedUrl(runtime: ProviderRuntime, orgId: string, pathAndQuery: string): string {
  const url = new URL(`${runtime.apiBase}/organizations/${encodeURIComponent(orgId)}${pathAndQuery}`);
  if (url.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  if (!url.pathname.includes(`/organizations/${encodeURIComponent(orgId)}/`) && !url.pathname.includes(`/organizations/${orgId}/`)) {
    throw new ProviderError("cursor_org_mismatch", 400);
  }
  return url.toString();
}

function orgPathOk(uri: string, runtime: ProviderRuntime, orgId: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.hostname !== runtime.apiHost) return false;
    return parsed.pathname.includes(`/organizations/${encodeURIComponent(orgId)}/`) || parsed.pathname.includes(`/organizations/${orgId}/`);
  } catch {
    return false;
  }
}

function nextDeerePage(body: Record<string, unknown>, runtime: ProviderRuntime, orgId: string): string | null {
  const links = Array.isArray(body.links) ? body.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && (link as { rel?: string }).rel === "nextPage") {
      const uri = String((link as { uri?: string }).uri || "");
      if (orgPathOk(uri, runtime, orgId)) return uri;
    }
  }
  return null;
}

function sanitizeDetail(status: number, body: string): string {
  const clipped = body.replace(/\s+/g, " ").trim().slice(0, 180);
  const redacted = clipped
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/access_token[=:][^&\s"]+/gi, "access_token=[redacted]")
    .replace(/refresh_token[=:][^&\s"]+/gi, "refresh_token=[redacted]");
  return `${status}:${redacted || "empty"}`;
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function deereGet(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  url: string,
  budget: RequestBudget,
  variant: string,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; detail: string }> {
  const parsed = new URL(url, runtime.apiBase);
  if (parsed.hostname !== runtime.apiHost) throw new ProviderError("blocked_host", 400);
  let access = await getValidAccessToken(env, fetchImpl, runtime, connection, Date.now());
  if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
  budget.remaining -= 1;
  const headers = {
    Authorization: `Bearer ${access}`,
    Accept: "application/vnd.deere.axiom.v3+json",
  };
  let response = await providerFetch(fetchImpl, "GET", parsed.toString(), { headers });
  if (response.status === 401) {
    access = await refreshConnection(env, fetchImpl, runtime, connection, Date.now(), true);
    if (budget.remaining <= 0) throw new ProviderError("subrequest_budget", 503);
    budget.remaining -= 1;
    response = await providerFetch(fetchImpl, "GET", parsed.toString(), {
      headers: { Authorization: `Bearer ${access}`, Accept: "application/vnd.deere.axiom.v3+json" },
    });
  }
  if (!response.ok) {
    const detail = sanitizeDetail(response.status, await readErrorBody(response));
    logEvent("deere_export_read_failed", { status: response.status, variant, detail });
    return { ok: false, status: response.status, detail };
  }
  return { ok: true, body: (await response.json()) as Record<string, unknown> };
}

function fieldsListUrl(runtime: ProviderRuntime, orgId: string, cursor: ExportCursor, variant: FieldsVariant): string {
  if (variant === "plain" && cursor.nextUrl && orgPathOk(cursor.nextUrl, runtime, orgId)) return cursor.nextUrl;
  if (variant === "embed_active") {
    return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}&pageOffset=${cursor.pageOffset}&embed=activeBoundary`);
  }
  if (variant === "paged" || cursor.pageOffset > 0) {
    return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}&pageOffset=${cursor.pageOffset}`);
  }
  return orgScopedUrl(runtime, orgId, `/fields?itemLimit=${PAGE_SIZE}`);
}

async function fetchFieldsPage(
  env: AppEnv,
  fetchImpl: FetchLike,
  runtime: ProviderRuntime,
  connection: ConnectionRow,
  orgId: string,
  cursor: ExportCursor,
  budget: RequestBudget,
): Promise<{ body: Record<string, unknown>; variant: FieldsVariant }> {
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

function linkRels(field: Record<string, unknown>): Set<string> {
  const rels = new Set<string>();
  const links = Array.isArray(field.links) ? field.links : [];
  for (const link of links) {
    if (link && typeof link === "object" && (link as { rel?: string }).rel) rels.add(String((link as { rel?: string }).rel));
  }
  return rels;
}

function embeddedBoundary(field: Record<string, unknown>): { present: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(field, "activeBoundary")) {
    return { present: true, value: field.activeBoundary };
  }
  return { present: false, value: null };
}

function activeBoundaryFromList(values: unknown[]): unknown | null {
  for (const value of values) {
    if (value && typeof value === "object" && (value as { active?: unknown }).active === true) return value;
  }
  return null;
}

function featureFor(
  field: { id: string; name: string; farm: string },
  orgId: string,
  boundary: unknown,
): { feature: Record<string, unknown> | null; missing: string | null } {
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
  if (orgIds.length === 0) throw new ProviderError("orgs_unconfirmed", 409);
  const connection = millConnectionAsProviderRow(stored);
  const budget: RequestBudget = { remaining: EXPORT_PAGE_BUDGET };
  const cursor = decodeCursor(cursorRaw) || emptyCursor();
  if (cursor.orgIndex >= orgIds.length) {
    return {
      type: "FeatureCollection",
      features: [],
      fieldsWithoutBoundary: [],
      nextCursor: null,
      millId,
      organizationIds: orgIds,
      fieldsVariant: cursor.variant || "",
    };
  }

  const features: Record<string, unknown>[] = [];
  const fieldsWithoutBoundary: ExportPage["fieldsWithoutBoundary"] = [];
  let nextCursor: string | null = null;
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
      const field = raw as Record<string, unknown>;
      const id = String(field.id || "").trim();
      if (!id) continue;
      const item = { id, name: String(field.name || id), farm: farmNameFromField(field) };
      const embedded = embeddedBoundary(field);
      const rels = linkRels(field);
      let boundary: unknown | null = null;
      const needsFetch = !(embedded.present && embedded.value && typeof embedded.value === "object")
        && !(listed.variant === "embed_active" && embedded.present && !embedded.value)
        && !(listed.variant === "embed_active" && !rels.has("boundaries") && !rels.has("activeBoundary") && !embedded.present);
      if (needsFetch && budget.remaining <= 1) {
        nextCursor = encodeCursor({ ...cursor, fieldSkip: index - 1 });
        return {
          type: "FeatureCollection",
          features,
          fieldsWithoutBoundary,
          nextCursor,
          millId,
          organizationIds: orgIds,
          fieldsVariant,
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
          "field_boundaries",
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

    const nextPage = nextDeerePage(listed.body, runtime, orgId);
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
    fieldsVariant,
  };
}
