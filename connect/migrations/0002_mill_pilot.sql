-- Additive mill-pilot schema. Safe on the live D1 that already has 0001_init.
-- Does not alter or drop existing session, oauth_states, or connections tables.

ALTER TABLE oauth_states ADD COLUMN mill_id TEXT;
ALTER TABLE oauth_states ADD COLUMN invite_id TEXT;
ALTER TABLE oauth_states ADD COLUMN flow TEXT;

CREATE TABLE mills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE mill_invites (
  id TEXT PRIMARY KEY,
  mill_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  started_session_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE mill_connections (
  id TEXT PRIMARY KEY,
  mill_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  token_expires_at INTEGER,
  scope TEXT,
  pending_org_connection INTEGER NOT NULL DEFAULT 0,
  org_connect_started_at INTEGER,
  refresh_lock_until INTEGER,
  refresh_lock_owner TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  connecting_session_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE mill_orgs (
  mill_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  org_name TEXT NOT NULL,
  PRIMARY KEY (mill_id, org_id)
);

CREATE INDEX idx_mill_invites_mill ON mill_invites (mill_id);
CREATE INDEX idx_mill_invites_hash ON mill_invites (token_hash);
CREATE INDEX idx_mill_connections_session ON mill_connections (connecting_session_hash);
CREATE INDEX idx_oauth_states_mill ON oauth_states (mill_id);
CREATE UNIQUE INDEX idx_mill_orgs_org ON mill_orgs (org_id);
