import { INVITE_TTL_MS, MANAGE_TTL_MS, deereRuntime, staffApiEnabled } from "./config";
import { decryptSecret, timingSafeEqual } from "./crypto";
import { jsonResponse, logEvent } from "./http";
import {
  createInvite,
  createMill,
  deleteMillConnection,
  getMill,
  getMillConnection,
  listMillOrgs,
  listMills,
} from "./millStore";
import { exportMillFieldsPage } from "./exportFields";
import { ProviderError, revokeRefreshToken } from "./providers";
import type { AppEnv, FetchLike } from "./types";

function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return (request.headers.get("X-CaneOS-Staff-Key") || "").trim();
}

export function staffAuthorized(request: Request, env: AppEnv): boolean {
  if (!staffApiEnabled(env)) return false;
  const expected = env.STAFF_API_SECRET!.trim();
  const provided = bearerToken(request);
  if (!provided) return false;
  if (provided.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(provided, expected);
}

function staffDenied(env: AppEnv): Response {
  if (!staffApiEnabled(env)) return jsonResponse({ error: "not_found" }, 404);
  return jsonResponse({ error: "unauthorized" }, 401);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

function publicOrigin(env: AppEnv): string {
  return env.PUBLIC_ORIGIN.replace(/\/$/, "");
}

async function millStatus(env: AppEnv, millId: string) {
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
    updatedAt: connection?.updated_at || mill.updated_at,
  };
}

async function revokeMill(env: AppEnv, fetchImpl: FetchLike, millId: string): Promise<boolean> {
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

export async function handleStaffRequest(
  request: Request,
  env: AppEnv,
  fetchImpl: FetchLike,
  path: string,
  now: number,
): Promise<Response> {
  if (!staffAuthorized(request, env)) return staffDenied(env);

  if (path === "/connect/staff/mills" && request.method === "GET") {
    const mills = await listMills(env.DB);
    const items = [];
    for (const mill of mills) items.push(await millStatus(env, mill.id));
    return jsonResponse({ mills: items });
  }

  if (path === "/connect/staff/mills" && request.method === "POST") {
    const body = await readJson(request);
    const name = String(body.name || "").trim();
    if (!name) return jsonResponse({ error: "name_required" }, 400);
    const mill = await createMill(env.DB, name, now);
    const ttlHours = Number(body.inviteTtlHours);
    const ttl = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : INVITE_TTL_MS;
    const { rawToken, invite } = await createInvite(env.DB, mill.id, "connect", now + ttl, now);
    logEvent("mill_created", { mill: mill.id });
    return jsonResponse({
      mill: await millStatus(env, mill.id),
      inviteUrl: `${publicOrigin(env)}/connect/mill?invite=${encodeURIComponent(rawToken)}&lang=pt`,
      inviteExpiresAt: invite.expires_at,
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
    const ttl = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : INVITE_TTL_MS;
    const { rawToken, invite } = await createInvite(env.DB, millId, "connect", now + ttl, now);
    return jsonResponse({
      inviteUrl: `${publicOrigin(env)}/connect/mill?invite=${encodeURIComponent(rawToken)}&lang=pt`,
      inviteExpiresAt: invite.expires_at,
    });
  }

  if (action === "manage-link" && request.method === "POST") {
    const { rawToken, invite } = await createInvite(env.DB, millId, "manage", now + MANAGE_TTL_MS, now);
    return jsonResponse({
      manageUrl: `${publicOrigin(env)}/connect/mill/manage?token=${encodeURIComponent(rawToken)}&lang=pt`,
      expiresAt: invite.expires_at,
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
          { error: error.message, detail: error.detail || undefined, variant: error.variant || undefined },
          error.status,
        );
      }
      return jsonResponse({ error: "export_failed" }, 502);
    }
  }

  return jsonResponse({ error: "not_found" }, 404);
}

export { revokeMill };
