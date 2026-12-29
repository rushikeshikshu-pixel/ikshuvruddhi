import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  cnhRuntime,
  deereReady,
  cnhReady,
  deereRuntime,
  globalReady,
  isAllowedPartnershipUrl,
  isHandledPath,
  mockEnabled,
  parseProvider,
  partnershipLinks,
  partnershipReturnUrl,
  providerReady,
  runtimeFor,
} from "./config";
import { handleMillCallback, handleMillOrgReturn, handleMillRoutes } from "./millFlow";
import { expireUnusedInvites } from "./millStore";
import { handleStaffRequest } from "./staff";
import { decryptSecret, encryptSecret, pkcePair, randomToken } from "./crypto";
import {
  csrfOk,
  htmlResponse,
  jsonResponse,
  logEvent,
  parseCookies,
  redirectResponse,
  safePath,
  sessionCookie,
} from "./http";
import { handleMockProvider } from "./mock";
import { renderConnectPage, renderMessagePage } from "./pages";
import {
  exchangeAuthorizationCode,
  findDeereConnectionsUrl,
  readInventory,
  revokeRefreshToken,
} from "./providers";
import {
  consumeOAuthState,
  deleteConnection,
  deleteExpiredData,
  getConnection,
  insertOAuthState,
  listConnections,
  listExpiredConnections,
  loadOrCreateSession,
  loadSession,
  setPendingOrgConnection,
  upsertConnection,
} from "./store";
import type { AppEnv, FetchLike, ProviderId, SessionRecord } from "./types";

function withSessionCookie(response: Response, rawId: string, origin: string, setCookie: boolean): Response {
  if (!setCookie) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", sessionCookie(rawId, origin, Math.floor(SESSION_TTL_MS / 1000)));
  return new Response(response.body, { status: response.status, headers });
}

async function readForm(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await request.text());
}

async function pageModel(env: AppEnv, session: SessionRecord | null, extra: Record<string, unknown> = {}) {
  const connections =
    session && globalReady(env)
      ? await listConnections(env.DB, session.idHash, {
          deere: deereRuntime(env).environment,
          cnh: cnhRuntime(env).environment,
        })
      : [];
  return {
    deereReady: deereReady(env),
    cnhReady: cnhReady(env),
    deereConnected: connections.some((row) => row.provider === "deere"),
    cnhConnected: connections.some((row) => row.provider === "cnh"),
    ...extra,
  };
}

export async function cleanupExpired(env: AppEnv, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<void> {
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

export async function handleRequest(
  request: Request,
  env: AppEnv,
  fetchImpl: FetchLike = fetch,
  originFetch: FetchLike = fetch,
): Promise<Response> {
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
      cnh: cnhReady(env),
    });
  }

  const cookies = parseCookies(request.headers.get("Cookie"));

  if (path.startsWith("/connect/staff/")) {
    return handleStaffRequest(request, env, fetchImpl, path, now);
  }

  const millResponse = await handleMillRoutes(request, env, fetchImpl, path, cookies, now, origin, withSessionCookie);
  if (millResponse) return millResponse;

  if (path === "/connect" && request.method === "GET") {
    const session = await loadSession(env.DB, cookies[SESSION_COOKIE], now);
    const provider = parseProvider(url.searchParams.get("provider"));
    const notice = url.searchParams.get("notice") || undefined;
    const error = url.searchParams.get("error") || undefined;
    const partnership = url.searchParams.get("from") === "partnership";
    return htmlResponse(
        renderConnectPage(
          await pageModel(env, session, {
            notice: notice === "connected" ? "Account connected." : notice === "disconnected" ? "Disconnected." : undefined,
            error:
              error === "denied"
                ? "Sign-in was cancelled."
                : error === "state"
                  ? "This sign-in could not be verified. Start again from this page."
                  : error === "config"
                    ? "That connection is not available yet."
                    : error === "failed"
                      ? "The connection could not be completed."
                      : undefined,
            partnership,
            focusProvider: provider,
            returnLinks: partnership ? partnershipLinks(env) : undefined,
          }),
        ),
    );
  }

  if (path === "/connect/start" && request.method === "GET") {
    const { session, setCookie } = await loadOrCreateSession(env.DB, cookies[SESSION_COOKIE], now);
    const wrap = (response: Response) => withSessionCookie(response, session.rawId, origin, setCookie);
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return wrap(htmlResponse(renderMessagePage("Unknown provider", "Choose John Deere or CNH FieldOps."), 400));
    if (!providerReady(env, provider)) return wrap(redirectResponse("/connect?error=config"));
    if (mockEnabled(env) && !mockEnabled(env, request.url)) return wrap(redirectResponse("/connect?error=config"));
    const runtime = runtimeFor(env, provider);
    const pkce = runtime.usePkce ? await pkcePair() : { verifier: "", challenge: "" };
    const state = randomToken(24);
    let returnTo: string | null = "/connect";
    if (provider === "cnh" && url.searchParams.get("from") === "partnership") {
      returnTo = partnershipReturnUrl(env, url.searchParams.get("brand")) || "partnership";
    }
    await insertOAuthState(env.DB, {
      state,
      sessionIdHash: session.idHash,
      provider,
      environment: runtime.environment,
      codeVerifierEnc: pkce.verifier ? await encryptSecret(env.TOKEN_ENCRYPTION_KEY, pkce.verifier) : "",
      returnTo,
      now,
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
        400,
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
        const { unbindInviteSession } = await import("./millStore");
        await unbindInviteSession(env.DB, consumed.inviteId);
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
        now,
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
        const { unbindInviteSession } = await import("./millStore");
        await unbindInviteSession(env.DB, consumed.inviteId);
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
        connectionsUrl: inventory.connectionsUrl || null,
      });
    } catch {
      return jsonResponse({ error: "read_failed" }, 502);
    }
  }

  return htmlResponse(renderMessagePage("Not found", "This path is not part of the CaneOS connect service."), 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env as AppEnv);
    } catch (error) {
      logEvent("unhandled_error", { name: error instanceof Error ? error.name : "error" });
      return htmlResponse(renderMessagePage("Unavailable", "The connect service could not complete this request."), 500);
    }
  },
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await cleanupExpired(env as AppEnv);
  },
};
