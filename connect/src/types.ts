export type ProviderId = "deere" | "cnh";

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AppEnv {
  DB: D1Database;
  PUBLIC_ORIGIN: string;
  REDIRECT_URI: string;
  DEERE_CLIENT_ID: string;
  DEERE_ENVIRONMENT: string;
  DEERE_CLIENT_SECRET: string;
  CNH_CLIENT_ID: string;
  CNH_ENVIRONMENT: string;
  CNH_CONNECTION: string;
  CNH_CLIENT_SECRET: string;
  CNH_SUBSCRIPTION_KEY: string;
  CNH_USE_PKCE?: string;
  TOKEN_ENCRYPTION_KEY: string;
  MOCK_PROVIDERS?: string;
  STAFF_API_SECRET?: string;
}

export interface SessionRecord {
  idHash: string;
  rawId: string;
}

export interface ConnectionRow {
  id: string;
  session_id_hash: string;
  provider: ProviderId;
  environment: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: number | null;
  scope: string | null;
  pending_org_connection: number;
  org_connect_started_at: number | null;
  refresh_lock_until: number | null;
  refresh_lock_owner: string | null;
  mill_id?: string | null;
  status?: string | null;
}

export interface MillRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface MillInviteRow {
  id: string;
  mill_id: string;
  token_hash: string;
  kind: "connect" | "manage";
  expires_at: number;
  used_at: number | null;
  started_session_hash: string | null;
  created_at: number;
}

export interface MillConnectionRow {
  id: string;
  mill_id: string;
  provider: ProviderId;
  environment: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  token_expires_at: number | null;
  scope: string | null;
  pending_org_connection: number;
  org_connect_started_at: number | null;
  refresh_lock_until: number | null;
  refresh_lock_owner: string | null;
  status: string;
  connecting_session_hash: string | null;
  created_at: number;
  updated_at: number;
}

export interface MillOrgRow {
  mill_id: string;
  org_id: string;
  org_name: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  scope: string;
}

export interface NamedItem {
  id: string;
  name: string;
}

export interface InventoryResult {
  provider: ProviderId;
  organizations: NamedItem[];
  organizationCount: number;
  organizationCountPartial: boolean;
  fields: NamedItem[];
  fieldCount: number;
  fieldCountPartial: boolean;
  notes: string[];
  connectionsUrl?: string | null;
}

export interface RequestBudget {
  remaining: number;
}
