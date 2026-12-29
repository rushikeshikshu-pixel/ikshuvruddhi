import { randomToken, sha256Hex } from "./crypto";
import type { ConnectionRow, MillConnectionRow, MillInviteRow, MillOrgRow, MillRow, ProviderId } from "./types";

const MILL_CONNECTION_SELECT = `SELECT id, mill_id, provider, environment, access_token_enc, refresh_token_enc, token_expires_at,
              scope, pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner,
              status, connecting_session_hash, created_at, updated_at
       FROM mill_connections`;

export function millConnectionAsProviderRow(row: MillConnectionRow): ConnectionRow {
  return {
    id: row.id,
    session_id_hash: row.connecting_session_hash || "",
    provider: row.provider,
    environment: row.environment,
    access_token_enc: row.access_token_enc,
    refresh_token_enc: row.refresh_token_enc,
    token_expires_at: row.token_expires_at,
    scope: row.scope,
    pending_org_connection: row.pending_org_connection,
    org_connect_started_at: row.org_connect_started_at,
    refresh_lock_until: row.refresh_lock_until,
    refresh_lock_owner: row.refresh_lock_owner,
    mill_id: row.mill_id,
    status: row.status,
  };
}

export async function createMill(db: D1Database, name: string, now: number): Promise<MillRow> {
  const id = randomToken(12);
  await db.prepare("INSERT INTO mills (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").bind(id, name, now, now).run();
  return { id, name, created_at: now, updated_at: now };
}

export async function getMill(db: D1Database, millId: string): Promise<MillRow | null> {
  return db.prepare("SELECT id, name, created_at, updated_at FROM mills WHERE id = ?").bind(millId).first<MillRow>();
}

export async function listMills(db: D1Database): Promise<MillRow[]> {
  const rows = await db.prepare("SELECT id, name, created_at, updated_at FROM mills ORDER BY created_at ASC").all<MillRow>();
  return rows.results || [];
}

export async function createInvite(
  db: D1Database,
  millId: string,
  kind: "connect" | "manage",
  expiresAt: number,
  now: number,
): Promise<{ invite: MillInviteRow; rawToken: string }> {
  const rawToken = randomToken(24);
  const tokenHash = await sha256Hex(rawToken);
  const invite: MillInviteRow = {
    id: randomToken(12),
    mill_id: millId,
    token_hash: tokenHash,
    kind,
    expires_at: expiresAt,
    used_at: null,
    started_session_hash: null,
    created_at: now,
  };
  await db
    .prepare(
      `INSERT INTO mill_invites (id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    .bind(invite.id, millId, tokenHash, kind, expiresAt, now)
    .run();
  return { invite, rawToken };
}

export async function getInviteByToken(db: D1Database, rawToken: string): Promise<MillInviteRow | null> {
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  return db
    .prepare(
      `SELECT id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at
       FROM mill_invites WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first<MillInviteRow>();
}

export async function getInviteById(db: D1Database, inviteId: string): Promise<MillInviteRow | null> {
  return db
    .prepare(
      `SELECT id, mill_id, token_hash, kind, expires_at, used_at, started_session_hash, created_at
       FROM mill_invites WHERE id = ?`,
    )
    .bind(inviteId)
    .first<MillInviteRow>();
}

export async function bindInviteSession(db: D1Database, inviteId: string, sessionHash: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE mill_invites SET started_session_hash = ?
       WHERE id = ? AND used_at IS NULL AND expires_at > ? AND (started_session_hash IS NULL OR started_session_hash = ?)`,
    )
    .bind(sessionHash, inviteId, now, sessionHash)
    .run();
  return Boolean(result.meta.changes);
}

export async function unbindInviteSession(db: D1Database, inviteId: string): Promise<void> {
  await db.prepare("UPDATE mill_invites SET started_session_hash = NULL WHERE id = ? AND used_at IS NULL").bind(inviteId).run();
}

export async function consumeInvite(db: D1Database, inviteId: string, now: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE mill_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?")
    .bind(now, inviteId, now)
    .run();
  return Boolean(result.meta.changes);
}

export async function getMillConnection(db: D1Database, millId: string): Promise<MillConnectionRow | null> {
  return db.prepare(`${MILL_CONNECTION_SELECT} WHERE mill_id = ?`).bind(millId).first<MillConnectionRow>();
}

export async function getMillConnectionById(db: D1Database, connectionId: string): Promise<MillConnectionRow | null> {
  return db.prepare(`${MILL_CONNECTION_SELECT} WHERE id = ?`).bind(connectionId).first<MillConnectionRow>();
}

export async function getMillConnectionBySession(
  db: D1Database,
  sessionHash: string,
  environment: string,
): Promise<MillConnectionRow | null> {
  return db
    .prepare(`${MILL_CONNECTION_SELECT} WHERE connecting_session_hash = ? AND environment = ?`)
    .bind(sessionHash, environment)
    .first<MillConnectionRow>();
}

export async function upsertMillConnection(
  db: D1Database,
  input: {
    millId: string;
    provider: ProviderId;
    environment: string;
    accessTokenEnc: string;
    refreshTokenEnc: string | null;
    expiresAt: number | null;
    scope: string;
    pendingOrgConnection: boolean;
    connectingSessionHash: string;
    now: number;
  },
): Promise<MillConnectionRow> {
  const existing = await getMillConnection(db, input.millId);
  if (existing) {
    await db
      .prepare(
        `UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?,
          pending_org_connection = ?, org_connect_started_at = ?, refresh_lock_until = NULL, refresh_lock_owner = NULL,
          status = 'connected', connecting_session_hash = ?, updated_at = ?
         WHERE id = ? AND mill_id = ?`,
      )
      .bind(
        input.accessTokenEnc,
        input.refreshTokenEnc,
        input.expiresAt,
        input.scope,
        input.pendingOrgConnection ? 1 : 0,
        input.pendingOrgConnection ? input.now : null,
        input.connectingSessionHash,
        input.now,
        existing.id,
        input.millId,
      )
      .run();
    const updated = await getMillConnection(db, input.millId);
    if (!updated) throw new Error("mill_connection_missing");
    return updated;
  }
  const id = randomToken(16);
  await db
    .prepare(
      `INSERT INTO mill_connections
        (id, mill_id, provider, environment, access_token_enc, refresh_token_enc, token_expires_at, scope,
         pending_org_connection, org_connect_started_at, refresh_lock_until, refresh_lock_owner, status,
         connecting_session_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'connected', ?, ?, ?)`,
    )
    .bind(
      id,
      input.millId,
      input.provider,
      input.environment,
      input.accessTokenEnc,
      input.refreshTokenEnc,
      input.expiresAt,
      input.scope,
      input.pendingOrgConnection ? 1 : 0,
      input.pendingOrgConnection ? input.now : null,
      input.connectingSessionHash,
      input.now,
      input.now,
    )
    .run();
  const created = await getMillConnection(db, input.millId);
  if (!created) throw new Error("mill_connection_missing");
  return created;
}

export async function updateMillTokens(
  db: D1Database,
  connectionId: string,
  millId: string,
  accessTokenEnc: string,
  refreshTokenEnc: string | null,
  expiresAt: number | null,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,
        refresh_lock_until = NULL, refresh_lock_owner = NULL, status = 'connected', updated_at = ?
       WHERE id = ? AND mill_id = ?`,
    )
    .bind(accessTokenEnc, refreshTokenEnc, expiresAt, now, connectionId, millId)
    .run();
}

export async function markMillNeedsReconnect(db: D1Database, connectionId: string, millId: string, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE mill_connections SET status = 'needs_reconnect', refresh_lock_until = NULL, refresh_lock_owner = NULL, updated_at = ?
       WHERE id = ? AND mill_id = ?`,
    )
    .bind(now, connectionId, millId)
    .run();
}

export async function setMillPendingOrgConnection(
  db: D1Database,
  connectionId: string,
  millId: string,
  pending: boolean,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE mill_connections SET pending_org_connection = ?, org_connect_started_at = ?, updated_at = ?
       WHERE id = ? AND mill_id = ?`,
    )
    .bind(pending ? 1 : 0, pending ? now : null, now, connectionId, millId)
    .run();
}

export async function replaceMillOrgs(db: D1Database, millId: string, orgs: { id: string; name: string }[]): Promise<void> {
  await db.prepare("DELETE FROM mill_orgs WHERE mill_id = ?").bind(millId).run();
  for (const org of orgs) {
    await db
      .prepare("INSERT INTO mill_orgs (mill_id, org_id, org_name) VALUES (?, ?, ?)")
      .bind(millId, org.id, org.name)
      .run();
  }
}

export async function findMillIdByOrg(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db.prepare("SELECT mill_id FROM mill_orgs WHERE org_id = ?").bind(orgId).first<{ mill_id: string }>();
  return row?.mill_id || null;
}

export async function listMillOrgs(db: D1Database, millId: string): Promise<MillOrgRow[]> {
  const rows = await db
    .prepare("SELECT mill_id, org_id, org_name FROM mill_orgs WHERE mill_id = ? ORDER BY org_name ASC")
    .bind(millId)
    .all<MillOrgRow>();
  return rows.results || [];
}

export async function deleteMillConnection(db: D1Database, millId: string): Promise<MillConnectionRow | null> {
  const existing = await getMillConnection(db, millId);
  if (!existing) return null;
  await db.prepare("DELETE FROM mill_orgs WHERE mill_id = ?").bind(millId).run();
  await db.prepare("DELETE FROM mill_connections WHERE mill_id = ?").bind(millId).run();
  await db.prepare("UPDATE mills SET updated_at = ? WHERE id = ?").bind(Date.now(), millId).run();
  return existing;
}

export async function acquireMillRefreshLock(
  db: D1Database,
  connectionId: string,
  owner: string,
  now: number,
  lockUntil: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE mill_connections SET refresh_lock_until = ?, refresh_lock_owner = ?
       WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)`,
    )
    .bind(lockUntil, owner, connectionId, now)
    .run();
  return Boolean(result.meta.changes);
}

export async function releaseMillRefreshLock(db: D1Database, connectionId: string, owner: string): Promise<void> {
  await db
    .prepare(
      "UPDATE mill_connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?",
    )
    .bind(connectionId, owner)
    .run();
}

export async function expireUnusedInvites(db: D1Database, now: number): Promise<void> {
  await db.prepare("DELETE FROM mill_invites WHERE expires_at <= ? AND used_at IS NULL AND kind = 'connect'").bind(now).run();
}
