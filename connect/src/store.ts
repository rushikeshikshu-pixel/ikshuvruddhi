import { SESSION_TTL_MS, STATE_TTL_MS } from "./config";
import { randomToken, sha256Hex } from "./crypto";
import type { ConnectionRow, ProviderId, SessionRecord } from "./types";

export async function loadSession(
  db: D1Database,
  rawCookie: string | undefined,
  now: number,
): Promise<SessionRecord | null> {
  if (!rawCookie) return null;
  const idHash = await sha256Hex(rawCookie);
  const row = await db
    .prepare("SELECT id_hash, expires_at FROM sessions WHERE id_hash = ?")
    .bind(idHash)
    .first<{ id_hash: string; expires_at: number }>();
  if (row && row.expires_at > now) return { idHash, rawId: rawCookie };
  return null;
}

export async function createSession(db: D1Database, now: number): Promise<SessionRecord> {
  const rawId = randomToken(32);
  const idHash = await sha256Hex(rawId);
  await db
    .prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)")
    .bind(idHash, now, now + SESSION_TTL_MS)
    .run();
  return { idHash, rawId };
}

export async function loadOrCreateSession(
  db: D1Database,
  rawCookie: string | undefined,
  now: number,
): Promise<{ session: SessionRecord; setCookie: boolean }> {
  const existing = await loadSession(db, rawCookie, now);
  if (existing) return { session: existing, setCookie: false };
  return { session: await createSession(db, now), setCookie: true };
}

export async function insertOAuthState(
  db: D1Database,
  input: {
    state: string;
    sessionIdHash: string;
    provider: ProviderId;
    environment: string;
    codeVerifierEnc: string;
    returnTo: string | null;
    now: number;
    millId?: string | null;
    inviteId?: string | null;
    flow?: string | null;
  },
): Promise<void> {
  const stateHash = await sha256Hex(input.state);
  await db
    .prepare(
      `INSERT INTO oauth_states
        (state_hash, session_id_hash, provider, environment, code_verifier_enc, return_to, created_at, expires_at, consumed_at, mill_id, invite_id, flow)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .bind(
      stateHash,
      input.sessionIdHash,
      input.provider,
      input.environment,
      input.codeVerifierEnc,
      input.returnTo,
      input.now,
      input.now + STATE_TTL_MS,
      input.millId || null,
      input.inviteId || null,
      input.flow || null,
    )
    .run();
}

export interface ConsumedState {
  provider: ProviderId;
  environment: string;
  codeVerifierEnc: string;
  returnTo: string | null;
  millId: string | null;
  inviteId: string | null;
  flow: string | null;
}

export async function consumeOAuthState(
  db: D1Database,
  state: string,
  sessionIdHash: string,
  now: number,
): Promise<ConsumedState | null> {
  const stateHash = await sha256Hex(state);
  const row = await db
    .prepare(
      `SELECT provider, environment, code_verifier_enc, return_to, session_id_hash, expires_at, consumed_at, mill_id, invite_id, flow
       FROM oauth_states WHERE state_hash = ?`,
    )
    .bind(stateHash)
    .first<{
      provider: ProviderId;
      environment: string;
      code_verifier_enc: string;
      return_to: string | null;
      session_id_hash: string;
      expires_at: number;
      consumed_at: number | null;
      mill_id: string | null;
      invite_id: string | null;
      flow: string | null;
    }>();
  if (!row) return null;
  if (row.consumed_at) return null;
  if (row.expires_at <= now) return null;
  if (row.session_id_hash !== sessionIdHash) return null;
  const result = await db
    .prepare("UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL")
    .bind(now, stateHash)
    .run();
  if (!result.meta.changes) return null;
  return {
    provider: row.provider,
    environment: row.environment,
    codeVerifierEnc: row.code_verifier_enc,
    returnTo: row.return_to,
    millId: row.mill_id || null,
    inviteId: row.invite_id || null,
    flow: row.flow || null,
  };
}

export async function getConnection(
  db: D1Database,
  sessionIdHash: string,
  provider: ProviderId,
  environment: string,
): Promise<ConnectionRow | null> {
  return db
    .prepare(
      `SELECT id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner
       FROM connections WHERE session_id_hash = ? AND provider = ? AND environment = ?`,
    )
    .bind(sessionIdHash, provider, environment)
    .first<ConnectionRow>();
}

export async function listConnections(db: D1Database, sessionIdHash: string, environmentByProvider: Record<ProviderId, string>) {
  const rows = await db
    .prepare(
      `SELECT id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner
       FROM connections WHERE session_id_hash = ?`,
    )
    .bind(sessionIdHash)
    .all<ConnectionRow>();
  return (rows.results || []).filter((row) => row.environment === environmentByProvider[row.provider]);
}

export async function upsertConnection(
  db: D1Database,
  input: {
    sessionIdHash: string;
    provider: ProviderId;
    environment: string;
    accessTokenEnc: string;
    refreshTokenEnc: string | null;
    expiresAt: number | null;
    scope: string;
    pendingOrgConnection: boolean;
    now: number;
  },
): Promise<void> {
  const existing = await getConnection(db, input.sessionIdHash, input.provider, input.environment);
  if (existing) {
    await db
      .prepare(
        `UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?,
          pending_org_connection = ?, org_connect_started_at = ?, refresh_lock_until = NULL, refresh_lock_owner = NULL,
          updated_at = ? WHERE id = ? AND session_id_hash = ?`,
      )
      .bind(
        input.accessTokenEnc,
        input.refreshTokenEnc,
        input.expiresAt,
        input.scope,
        input.pendingOrgConnection ? 1 : 0,
        input.pendingOrgConnection ? input.now : null,
        input.now,
        existing.id,
        input.sessionIdHash,
      )
      .run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO connections
        (id, session_id_hash, provider, environment, access_token_enc, refresh_token_enc, token_expires_at, scope,
         pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    )
    .bind(
      randomToken(16),
      input.sessionIdHash,
      input.provider,
      input.environment,
      input.accessTokenEnc,
      input.refreshTokenEnc,
      input.expiresAt,
      input.scope,
      input.pendingOrgConnection ? 1 : 0,
      input.pendingOrgConnection ? input.now : null,
      input.now,
      input.now,
    )
    .run();
}

export async function updateTokens(
  db: D1Database,
  connectionId: string,
  sessionIdHash: string,
  accessTokenEnc: string,
  refreshTokenEnc: string | null,
  expiresAt: number | null,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,
        refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ?
       WHERE id = ? AND session_id_hash = ?`,
    )
    .bind(accessTokenEnc, refreshTokenEnc, expiresAt, now, connectionId, sessionIdHash)
    .run();
}

export async function setPendingOrgConnection(
  db: D1Database,
  connectionId: string,
  sessionIdHash: string,
  pending: boolean,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE connections SET pending_org_connection = ?, org_connect_started_at = ?, updated_at = ?
       WHERE id = ? AND session_id_hash = ?`,
    )
    .bind(pending ? 1 : 0, pending ? now : null, now, connectionId, sessionIdHash)
    .run();
}

export async function deleteConnection(
  db: D1Database,
  sessionIdHash: string,
  provider: ProviderId,
  environment: string,
): Promise<ConnectionRow | null> {
  const existing = await getConnection(db, sessionIdHash, provider, environment);
  if (!existing) return null;
  await db
    .prepare("DELETE FROM connections WHERE id = ? AND session_id_hash = ?")
    .bind(existing.id, sessionIdHash)
    .run();
  return existing;
}

export async function acquireRefreshLock(
  db: D1Database,
  connectionId: string,
  owner: string,
  now: number,
  lockUntil: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE connections SET refresh_lock_until = ?, refresh_lock_owner = ?
       WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`,
    )
    .bind(lockUntil, owner, connectionId, now)
    .run();
  return Boolean(result.meta.changes);
}

export async function releaseRefreshLock(db: D1Database, connectionId: string, owner: string): Promise<void> {
  await db
    .prepare(
      "UPDATE connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?",
    )
    .bind(connectionId, owner)
    .run();
}

export async function listExpiredConnections(db: D1Database, now: number): Promise<ConnectionRow[]> {
  const rows = await db
    .prepare(
      `SELECT c.id, c.session_id_hash, c.provider, c.environment, c.access_token_enc, c.refresh_token_enc, c.token_expires_at,
              c.scope, c.pending_org_connection, c.org_connect_started_at, c.refresh_lock_until, c.refresh_lock_owner
       FROM connections c
       INNER JOIN sessions s ON s.id_hash = c.session_id_hash
       WHERE s.expires_at <= ?`,
    )
    .bind(now)
    .all<ConnectionRow>();
  return rows.results || [];
}

export async function deleteExpiredData(db: D1Database, now: number): Promise<{ sessions: number; states: number }> {
  await db.prepare("DELETE FROM oauth_states WHERE expires_at <= ? OR (consumed_at IS NOT NULL AND consumed_at <= ?)").bind(now, now - STATE_TTL_MS).run();
  await db
    .prepare(
      `DELETE FROM connections WHERE session_id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ?)`,
    )
    .bind(now)
    .run();
  const sessions = await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  const leftoverStates = await db.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE expires_at <= ?").bind(now).first<{ n: number }>();
  return { sessions: sessions.meta.changes || 0, states: leftoverStates?.n || 0 };
}
