CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  session_id_hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  code_verifier_enc TEXT NOT NULL,
  return_to TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  session_id_hash TEXT NOT NULL,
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
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (session_id_hash, provider, environment)
);

CREATE INDEX idx_oauth_states_session ON oauth_states (session_id_hash);
CREATE INDEX idx_connections_session ON connections (session_id_hash);
