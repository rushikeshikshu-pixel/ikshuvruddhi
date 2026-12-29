import type { AppEnv, ProviderId } from "./types";

export const SESSION_COOKIE = "caneos_connect_sid";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STATE_TTL_MS = 10 * 60 * 1000;
export const REFRESH_SKEW_MS = 5 * 60 * 1000;
export const REFRESH_LOCK_MS = 20 * 1000;
export const MAX_PAGES = 8;
export const MAX_SUBREQUESTS = 40;
export const SHORT_LIST = 8;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MANAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const EXPORT_PAGE_BUDGET = 40;

export const DEERE_SCOPES = "org1 ag1 offline_access";

export const PARTNERSHIP_PORTALS: Record<string, { production: string; staging: string; label: string }> = {
  caseih: { production: "https://fieldops.caseih.com", staging: "https://mkt.fieldops.caseih.com", label: "Case IH FieldOps" },
  newholland: {
    production: "https://fieldops.newholland.com",
    staging: "https://mkt.fieldops.newholland.com",
    label: "New Holland FieldOps",
  },
  steyr: {
    production: "https://fieldops.steyr-traktoren.com",
    staging: "https://mkt.fieldops.steyr-traktoren.com",
    label: "Steyr FieldOps",
  },
};

export interface ProviderRuntime {
  id: ProviderId;
  environment: string;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  apiBase: string;
  apiHost: string;
  redirectUri: string;
  scopes: string;
  usePkce: boolean;
  audience?: string;
  connection?: string;
  subscriptionKey?: string;
}

export function globalReady(env: AppEnv): boolean {
  return Boolean(env.DB && env.TOKEN_ENCRYPTION_KEY?.trim() && env.PUBLIC_ORIGIN?.trim() && env.REDIRECT_URI?.trim());
}

export function deereReady(env: AppEnv): boolean {
  return globalReady(env) && Boolean(env.DEERE_CLIENT_ID?.trim() && env.DEERE_CLIENT_SECRET?.trim());
}

export function cnhReady(env: AppEnv): boolean {
  return (
    globalReady(env) &&
    Boolean(env.CNH_CLIENT_ID?.trim() && env.CNH_CLIENT_SECRET?.trim() && env.CNH_SUBSCRIPTION_KEY?.trim())
  );
}

export function providerReady(env: AppEnv, provider: ProviderId): boolean {
  return provider === "deere" ? deereReady(env) : cnhReady(env);
}

export function isLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export function mockEnabled(env: AppEnv, requestUrl?: string): boolean {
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

export function cnhUsesPkce(env: AppEnv): boolean {
  return (env.CNH_USE_PKCE || "").trim() === "1";
}

function mockOrigin(env: AppEnv): string {
  return env.PUBLIC_ORIGIN.replace(/\/$/, "");
}

export function deereRuntime(env: AppEnv): ProviderRuntime {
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
    usePkce: true,
  };
}

export function cnhRuntime(env: AppEnv): ProviderRuntime {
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
    subscriptionKey: env.CNH_SUBSCRIPTION_KEY,
  };
}

export function runtimeFor(env: AppEnv, provider: ProviderId): ProviderRuntime {
  return provider === "deere" ? deereRuntime(env) : cnhRuntime(env);
}

export function parseProvider(value: string | null): ProviderId | null {
  if (value === "deere" || value === "cnh") return value;
  return null;
}

export function partnershipReturnUrl(env: AppEnv, brand: string | null): string | null {
  if (!brand) return null;
  const entry = PARTNERSHIP_PORTALS[brand.toLowerCase()];
  if (!entry) return null;
  return env.CNH_ENVIRONMENT === "staging" ? entry.staging : entry.production;
}

export function partnershipLinks(env: AppEnv): { label: string; href: string }[] {
  const staging = env.CNH_ENVIRONMENT === "staging";
  return Object.values(PARTNERSHIP_PORTALS).map((entry) => ({
    label: entry.label,
    href: staging ? entry.staging : entry.production,
  }));
}

export function isAllowedPartnershipUrl(url: string): boolean {
  return Object.values(PARTNERSHIP_PORTALS).some((entry) => url === entry.production || url === entry.staging);
}

export function cookieSecure(origin: string): boolean {
  return origin.startsWith("https://");
}

export function staffApiEnabled(env: AppEnv): boolean {
  return Boolean(env.STAFF_API_SECRET && env.STAFF_API_SECRET.trim());
}

export function isHandledPath(path: string): boolean {
  return (
    path === "/connect" ||
    path === "/connect/health" ||
    path === "/connect/start" ||
    path === "/connect/check" ||
    path === "/connect/disconnect" ||
    path === "/connect/inventory" ||
    path === "/connect/mill" ||
    path === "/connect/mill/start" ||
    path === "/connect/mill/disconnect" ||
    path === "/connect/mill/manage" ||
    path === "/connect/mill/orgs" ||
    path.startsWith("/connect/staff/") ||
    path === "/callback" ||
    path.startsWith("/connect/mock/")
  );
}
