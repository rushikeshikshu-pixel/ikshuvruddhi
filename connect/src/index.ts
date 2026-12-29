import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  deereRuntime,
  cnhRuntime,
  isAllowedPartnershipUrl,
  missingSecrets,
  parseProvider,
  partnershipReturnUrl,
  runtimeFor,
} from "./config";
import { decryptSecret, encryptSecret, pkcePair, randomToken } from "./crypto";
import {
  htmlResponse,
  jsonResponse,
  logEvent,
  parseCookies,
  redirectResponse,
  safePath,
  sessionCookie,
} from "./http";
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
  getConnection,
  insertOAuthState,
  listConnections,
  loadOrCreateSession,
  setPendingOrgConnection,
  upsertConnection,
} from "./store";
import type { AppEnv, FetchLike, ProviderId } from "./types";

function withSessionCookie(response: Response, rawId: string, origin: string, setCookie: boolean): Response {
  if (!setCookie) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", sessionCookie(rawId, origin, Math.floor(SESSION_TTL_MS / 1000)));
  return new Response(response.body, { status: response.status, headers });
}

function originOf(request: Request, env: AppEnv): string {
  const url = new URL(request.url);
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/$/, "");
  return url.origin;
}

async function readForm(request: Request): Promise<URLSearchParams> {
  const text = await request.text();
  return new URLSearchParams(text);
}

function csrfOk(request: Request, env: AppEnv): boolean {
  const origin = request.headers.get("Origin");
  const expected = originOf(request, env);
  if (origin) return origin === expected || origin === new URL(request.url).origin;
  const site = request.headers.get("Sec-Fetch-Site");
  return site === "same-origin" || site === "none" || site === null;
}

export async function handleRequest(request: Request, env: AppEnv, fetchImpl: FetchLike = fetch): Promise<Response> {
  const url = new URL(request.url);
  const path = safePath(url.pathname);
  const now = Date.now();
  const origin = new URL(request.url).origin;

  if (path === "/connect/health") {
    const missing = missingSecrets(env);
    return jsonResponse({ ok: missing.length === 0, missing: missing.length ? missing : undefined });
  }

  const cookies = parseCookies(request.headers.get("Cookie"));
  const { session, setCookie } = await loadOrCreateSession(env.DB, cookies[SESSION_COOKIE], now);
  const wrap = (response: Response) => withSessionCookie(response, session.rawId, origin, setCookie);

  const missing = missingSecrets(env);
  const configured = missing.length === 0;
  const deereEnv = deereRuntime(env).environment;
  const cnhEnv = cnhRuntime(env).environment;

  if (path === "/connect" && request.method === "GET") {
    const connections = configured
      ? await listConnections(env.DB, session.idHash, { deere: deereEnv, cnh: cnhEnv })
      : [];
    const notice = url.searchParams.get("notice") || undefined;
    const error = url.searchParams.get("error") || undefined;
    const brand = url.searchParams.get("brand");
    return wrap(
      htmlResponse(
        renderConnectPage({
          configured,
          missing,
          deereConnected: connections.some((row) => row.provider === "deere"),
          cnhConnected: connections.some((row) => row.provider === "cnh"),
          notice: notice === "connected" ? "Account connected." : notice === "disconnected" ? "Disconnected." : undefined,
          error:
            error === "denied"
              ? "Sign-in was cancelled."
              : error === "state"
                ? "This sign-in could not be verified. Start again from this page."
                : error === "config"
                  ? "Connections are unavailable until required secrets are configured."
                  : error === "failed"
                    ? "The connection could not be completed."
                    : undefined,
          partnershipBrand: brand,
        }),
      ),
    );
  }

  if (path === "/connect/start" && request.method === "GET") {
    if (!configured) return wrap(redirectResponse("/connect?error=config"));
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return wrap(htmlResponse(renderMessagePage("Unknown provider", "Choose John Deere or CNH FieldOps."), 400));
    const runtime = runtimeFor(env, provider);
    const { verifier, challenge } = await pkcePair();
    const state = randomToken(24);
    let returnTo: string | null = "/connect";
    if (provider === "cnh" && url.searchParams.get("from") === "partnership") {
      returnTo = partnershipReturnUrl(env, url.searchParams.get("brand")) || "/connect";
    }
    await insertOAuthState(env.DB, {
      state,
      sessionIdHash: session.idHash,
      provider,
      environment: runtime.environment,
      codeVerifierEnc: await encryptSecret(env.TOKEN_ENCRYPTION_KEY, verifier),
      returnTo,
      now,
    });
    const authorize = new URL(runtime.authorizeUrl);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", runtime.clientId);
    authorize.searchParams.set("redirect_uri", runtime.redirectUri);
    authorize.searchParams.set("scope", runtime.scopes);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    if (provider === "cnh") {
      authorize.searchParams.set("audience", runtime.audience || "");
      authorize.searchParams.set("connection", runtime.connection || "");
    }
    logEvent("oauth_start", { provider, environment: runtime.environment });
    return wrap(redirectResponse(authorize.toString()));
  }

  if (path === "/callback" && request.method === "GET") {
    if (!configured) return wrap(htmlResponse(renderMessagePage("Unavailable", "Connections are not configured."), 503));
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";

    if (!code && !error) {
      const pending = await getConnection(env.DB, session.idHash, "deere", deereEnv);
      if (pending?.pending_org_connection) {
        await setPendingOrgConnection(env.DB, pending.id, session.idHash, false, now);
        logEvent("deere_org_connection_return", { provider: "deere" });
        return wrap(redirectResponse("/connect?notice=connected"));
      }
      return wrap(
        htmlResponse(
          renderMessagePage("Nothing to complete", "This callback did not include a sign-in result. Start again from the connect page."),
          400,
        ),
      );
    }

    if (!state) {
      logEvent("oauth_callback_missing_state", { has_code: Boolean(code), has_error: Boolean(error) });
      return wrap(redirectResponse("/connect?error=state"));
    }

    const consumed = await consumeOAuthState(env.DB, state, session.idHash, now);
    if (!consumed) {
      logEvent("oauth_state_rejected", {});
      return wrap(redirectResponse("/connect?error=state"));
    }

    if (error) {
      logEvent("oauth_denied", { provider: consumed.provider, error: error.slice(0, 40) });
      return wrap(redirectResponse("/connect?error=denied"));
    }
    if (!code) return wrap(redirectResponse("/connect?error=failed"));

    const runtime = runtimeFor(env, consumed.provider);
    if (runtime.environment !== consumed.environment) return wrap(redirectResponse("/connect?error=failed"));

    try {
      const verifier = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, consumed.codeVerifierEnc);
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
        now,
      });
      logEvent("oauth_connected", { provider: consumed.provider });

      if (consumed.provider === "deere") {
        const stored = await getConnection(env.DB, session.idHash, "deere", runtime.environment);
        if (stored) {
          const connectionsUrl = await findDeereConnectionsUrl(env, fetchImpl, runtime, stored);
          if (connectionsUrl) {
            await setPendingOrgConnection(env.DB, stored.id, session.idHash, true, now);
            return wrap(redirectResponse(connectionsUrl));
          }
        }
      }

      if (consumed.returnTo && consumed.returnTo !== "/connect" && isAllowedPartnershipUrl(consumed.returnTo)) {
        return wrap(redirectResponse(consumed.returnTo));
      }
      return wrap(redirectResponse("/connect?notice=connected"));
    } catch {
      logEvent("oauth_callback_failed", { provider: consumed.provider });
      return wrap(redirectResponse("/connect?error=failed"));
    }
  }

  if (path === "/connect/check" && request.method === "GET") {
    if (!configured) return wrap(redirectResponse("/connect?error=config"));
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return wrap(redirectResponse("/connect?error=failed"));
    const runtime = runtimeFor(env, provider);
    const connection = await getConnection(env.DB, session.idHash, provider, runtime.environment);
    const connections = await listConnections(env.DB, session.idHash, { deere: deereEnv, cnh: cnhEnv });
    if (!connection) {
      return wrap(
        htmlResponse(
          renderConnectPage({
            configured,
            missing,
            deereConnected: connections.some((row) => row.provider === "deere"),
            cnhConnected: connections.some((row) => row.provider === "cnh"),
            error: "Connect this provider first.",
          }),
          400,
        ),
      );
    }
    try {
      const inventory = await readInventory(env, fetchImpl, runtime, connection);
      return wrap(
        htmlResponse(
          renderConnectPage({
            configured,
            missing,
            deereConnected: connections.some((row) => row.provider === "deere"),
            cnhConnected: connections.some((row) => row.provider === "cnh"),
            inventory,
          }),
        ),
      );
    } catch {
      return wrap(redirectResponse("/connect?error=failed"));
    }
  }

  if (path === "/connect/disconnect" && request.method === "POST") {
    if (!csrfOk(request, env)) return wrap(htmlResponse(renderMessagePage("Blocked", "This disconnect request was rejected."), 403));
    if (!configured) return wrap(redirectResponse("/connect?error=config"));
    const form = await readForm(request);
    const provider = parseProvider(form.get("provider"));
    if (!provider) return wrap(redirectResponse("/connect?error=failed"));
    const runtime = runtimeFor(env, provider);
    const removed = await deleteConnection(env.DB, session.idHash, provider, runtime.environment);
    if (removed?.refresh_token_enc) {
      try {
        const refresh = await decryptSecret(env.TOKEN_ENCRYPTION_KEY, removed.refresh_token_enc);
        await revokeRefreshToken(fetchImpl, runtime, refresh);
      } catch {
        logEvent("disconnect_revoke_skipped", { provider });
      }
    }
    logEvent("disconnected", { provider });
    return wrap(redirectResponse("/connect?notice=disconnected"));
  }

  if (path === "/connect/inventory" && request.method === "GET") {
    if (!configured) return wrap(jsonResponse({ error: "unconfigured" }, 503));
    const provider = parseProvider(url.searchParams.get("provider"));
    if (!provider) return wrap(jsonResponse({ error: "unknown_provider" }, 400));
    const runtime = runtimeFor(env, provider);
    const connection = await getConnection(env.DB, session.idHash, provider, runtime.environment);
    if (!connection) return wrap(jsonResponse({ error: "not_connected" }, 404));
    try {
      const inventory = await readInventory(env, fetchImpl, runtime, connection);
      return wrap(
        jsonResponse({
          provider,
          organizationCount: inventory.organizationCount,
          fieldCount: inventory.fieldCount,
          organizations: inventory.organizations.slice(0, 8),
          fields: inventory.fields.slice(0, 8),
          notes: inventory.notes,
        }),
      );
    } catch {
      return wrap(jsonResponse({ error: "read_failed" }, 502));
    }
  }

  return wrap(htmlResponse(renderMessagePage("Not found", "This path is not part of the CaneOS connect service."), 404));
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
};
