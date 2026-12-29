import { deereReady, deereRuntime, mockEnabled } from "./config";
import { decryptSecret, encryptSecret, pkcePair, randomToken } from "./crypto";
import { csrfOk, htmlResponse, logEvent, redirectResponse } from "./http";
import { millCopy, parseLang, parseLangParam, renderMillInvitePage, renderMillMessage } from "./millPages";
import {
  bindInviteSession,
  consumeInvite,
  deleteMillConnection,
  getInviteById,
  getInviteByToken,
  getMill,
  getMillConnection,
  getMillConnectionBySession,
  findMillIdByOrg,
  listMillOrgs,
  millConnectionAsProviderRow,
  replaceMillOrgs,
  setMillPendingOrgConnection,
  upsertMillConnection,
} from "./millStore";
import { findDeereConnectionsUrl, listDeereOrganizations } from "./providers";
import { insertOAuthState, loadOrCreateSession, loadSession } from "./store";
import type { AppEnv, FetchLike, SessionRecord } from "./types";

function inviteUsable(invite: { kind: string; used_at: number | null; expires_at: number }, now: number, kind: "connect" | "manage") {
  if (invite.kind !== kind) return false;
  if (invite.expires_at <= now) return false;
  if (kind === "connect" && invite.used_at) return false;
  return true;
}

async function millPage(
  env: AppEnv,
  millId: string,
  lang: ReturnType<typeof parseLang>,
  invite: string,
  extra: { error?: string; manageToken?: string; candidates?: { id: string; name: string; taken?: boolean }[] } = {},
) {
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
    candidates: extra.candidates,
  });
}

export async function grantedOrgCandidates(env: AppEnv, fetchImpl: FetchLike, millId: string) {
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

export async function handleMillCallback(
  env: AppEnv,
  fetchImpl: FetchLike,
  session: SessionRecord,
  millId: string,
  inviteId: string | null,
  tokens: { accessToken: string; refreshToken: string; expiresAt: number | null; scope: string },
  now: number,
): Promise<Response> {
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
    now,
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

export async function handleMillOrgReturn(
  env: AppEnv,
  fetchImpl: FetchLike,
  session: SessionRecord,
  now: number,
): Promise<Response | null> {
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

export async function disconnectMill(
  env: AppEnv,
  fetchImpl: FetchLike,
  millId: string,
): Promise<void> {
  const removed = await deleteMillConnection(env.DB, millId);
  if (removed?.refresh_token_enc && env.TOKEN_ENCRYPTION_KEY) {
    try {
      const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, removed.refresh_token_enc);
      const { revokeRefreshToken } = await import("./providers");
      await revokeRefreshToken(fetchImpl, deereRuntime(env), refresh);
    } catch {
      logEvent("mill_disconnect_revoke_skipped", { mill: millId });
    }
  }
  logEvent("mill_disconnected", { mill: millId });
}

export async function handleMillRoutes(
  request: Request,
  env: AppEnv,
  fetchImpl: FetchLike,
  path: string,
  cookies: Record<string, string>,
  now: number,
  origin: string,
  sessionCookieHeader: (response: Response, rawId: string, origin: string, setCookie: boolean) => Response,
): Promise<Response | null> {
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
      flow: "mill",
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
    let millId: string | null = null;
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

export { getInviteById };
