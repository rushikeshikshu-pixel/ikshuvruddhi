import type { AppEnv, ProviderId } from "./types";

export const SESSION_COOKIE = "caneos_connect_sid";
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STATE_TTL_MS = 10 * 60 * 1000;
export const REFRESH_SKEW_MS = 5 * 60 * 1000;
export const REFRESH_LOCK_MS = 20 * 1000;
export const MAX_PAGES = 25;
export const SHORT_LIST = 8;

export const DEERE_SCOPES = "org1 ag1 offline_access";

export const PARTNERSHIP_PORTALS: Record<string, { production: string; staging: string }> = {
  caseih: { production: "https://fieldops.caseih.com", staging: "https://mkt.fieldops.caseih.com" },
  newholland: { production: "https://fieldops.newholland.com", staging: "https://mkt.fieldops.newholland.com" },
  steyr: { production: "https://fieldops.steyr-traktoren.com", staging: "https://mkt.fieldops.steyr-traktoren.com" },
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
  audience?: string;
  connection?: string;
  subscriptionKey?: string;
}

export function missingSecrets(env: AppEnv): string[] {
  const missing: string[] = [];
  if (!env.TOKEN_ENCRYPTION_KEY?.trim()) missing.push("TOKEN_ENCRYPTION_KEY");
  if (!env.DEERE_CLIENT_SECRET?.trim()) missing.push("DEERE_CLIENT_SECRET");
  if (!env.CNH_CLIENT_SECRET?.trim()) missing.push("CNH_CLIENT_SECRET");
  if (!env.CNH_SUBSCRIPTION_KEY?.trim()) missing.push("CNH_SUBSCRIPTION_KEY");
  if (!env.DEERE_CLIENT_ID?.trim()) missing.push("DEERE_CLIENT_ID");
  if (!env.CNH_CLIENT_ID?.trim()) missing.push("CNH_CLIENT_ID");
  if (!env.PUBLIC_ORIGIN?.trim()) missing.push("PUBLIC_ORIGIN");
  if (!env.REDIRECT_URI?.trim()) missing.push("REDIRECT_URI");
  if (!env.DB) missing.push("DB");
  return missing;
}

export function deereRuntime(env: AppEnv): ProviderRuntime {
  const environment = env.DEERE_ENVIRONMENT === "sandbox" ? "sandbox" : "production";
  const apiHost = environment === "sandbox" ? "sandboxapi.deere.com" : "partnerapi.deere.com";
  return {
    id: "deere",
    environment,
    clientId: env.DEERE_CLIENT_ID,
    clientSecret: env.DEERE_CLIENT_SECRET,
    authorizeUrl: "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/authorize",
    tokenUrl: "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/token",
    revokeUrl: "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/revoke",
    apiBase: `https://${apiHost}/platform`,
    apiHost,
    redirectUri: env.REDIRECT_URI,
    scopes: DEERE_SCOPES,
  };
}

export function cnhRuntime(env: AppEnv): ProviderRuntime {
  const environment = env.CNH_ENVIRONMENT === "staging" ? "staging" : "production";
  const identity = environment === "staging" ? "https://stg.identity.cnhind.com" : "https://identity.cnhind.com";
  const apiHost = environment === "staging" ? "stg.api-data.cnh.com" : "api-data.cnh.com";
  const defaultConnection = environment === "staging" ? "STG-ADFS-CONN" : "PROD-ADFS-CONN";
  return {
    id: "cnh",
    environment,
    clientId: env.CNH_CLIENT_ID,
    clientSecret: env.CNH_CLIENT_SECRET,
    authorizeUrl: `${identity}/authorize`,
    tokenUrl: `${identity}/oauth/token`,
    revokeUrl: `${identity}/oauth/revoke`,
    apiBase: `https://${apiHost}/v1`,
    apiHost,
    redirectUri: env.REDIRECT_URI,
    scopes: "offline_access",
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

export function isAllowedPartnershipUrl(url: string): boolean {
  return Object.values(PARTNERSHIP_PORTALS).some(
    (entry) => url === entry.production || url === entry.staging,
  );
}

export function cookieSecure(origin: string): boolean {
  return origin.startsWith("https://");
}
