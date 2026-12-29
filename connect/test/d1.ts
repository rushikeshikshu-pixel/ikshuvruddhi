type Row = Record<string, unknown>;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryD1 {
  sessions = new Map<string, Row>();
  states = new Map<string, Row>();
  connections = new Map<string, Row>();
  mills = new Map<string, Row>();
  invites = new Map<string, Row>();
  millConnections = new Map<string, Row>();
  millOrgs = new Map<string, Row>();

  prepare(query: string) {
    return new MemoryStatement(this, query);
  }

  async batch(statements: MemoryStatement[]) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }

  async exec() {
    return {};
  }
}

class MemoryStatement {
  private values: unknown[] = [];
  constructor(
    private db: MemoryD1,
    private sql: string,
  ) {}

  bind(...values: unknown[]) {
    this.values = values;
    return this;
  }

  async first<T>(colName?: string): Promise<T | null> {
    const result = await this.all<Row>();
    const row = result.results[0];
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return row as T;
  }

  async all<T>() {
    const results = this.select() as T[];
    return { results, success: true, meta: { changes: 0 } };
  }

  async run() {
    const changes = this.mutate();
    return { results: [], success: true, meta: { changes } };
  }

  private select(): Row[] {
    const sql = this.sql.replace(/\s+/g, " ").trim();
    const v = this.values;
    if (sql.startsWith("SELECT id_hash, expires_at FROM sessions WHERE id_hash = ?")) {
      const row = this.db.sessions.get(String(v[0]));
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM oauth_states WHERE state_hash = ?")) {
      const row = this.db.states.get(String(v[0]));
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM connections WHERE session_id_hash = ? AND provider = ? AND environment = ?")) {
      return [...this.db.connections.values()]
        .filter((row) => row.session_id_hash === v[0] && row.provider === v[1] && row.environment === v[2])
        .map(clone);
    }
    if (sql.includes("FROM connections WHERE session_id_hash = ?")) {
      return [...this.db.connections.values()].filter((row) => row.session_id_hash === v[0]).map(clone);
    }
    if (sql.includes("FROM connections c") && sql.includes("INNER JOIN sessions")) {
      const expired = new Set(
        [...this.db.sessions.values()].filter((row) => Number(row.expires_at) <= Number(v[0])).map((row) => row.id_hash),
      );
      return [...this.db.connections.values()].filter((row) => expired.has(row.session_id_hash)).map(clone);
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM oauth_states WHERE expires_at <= ?")) {
      const n = [...this.db.states.values()].filter((row) => Number(row.expires_at) <= Number(v[0])).length;
      return [{ n }];
    }
    if (sql.startsWith("SELECT id, name, created_at, updated_at FROM mills WHERE id = ?")) {
      const row = this.db.mills.get(String(v[0]));
      return row ? [clone(row)] : [];
    }
    if (sql.startsWith("SELECT id, name, created_at, updated_at FROM mills ORDER BY created_at ASC")) {
      return [...this.db.mills.values()].sort((a, b) => Number(a.created_at) - Number(b.created_at)).map(clone);
    }
    if (sql.includes("FROM mill_invites WHERE token_hash = ?")) {
      const row = [...this.db.invites.values()].find((item) => item.token_hash === v[0]);
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM mill_invites WHERE id = ?")) {
      const row = this.db.invites.get(String(v[0]));
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM mill_connections WHERE mill_id = ?")) {
      const row = [...this.db.millConnections.values()].find((item) => item.mill_id === v[0]);
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM mill_connections WHERE id = ?")) {
      const row = this.db.millConnections.get(String(v[0]));
      return row ? [clone(row)] : [];
    }
    if (sql.includes("FROM mill_connections WHERE connecting_session_hash = ? AND environment = ?")) {
      const row = [...this.db.millConnections.values()].find(
        (item) => item.connecting_session_hash === v[0] && item.environment === v[1],
      );
      return row ? [clone(row)] : [];
    }
    if (sql.startsWith("SELECT mill_id FROM mill_orgs WHERE org_id = ?")) {
      const row = [...this.db.millOrgs.values()].find((item) => item.org_id === v[0]);
      return row ? [{ mill_id: row.mill_id }] : [];
    }
    if (sql.includes("FROM mill_orgs WHERE mill_id = ?")) {
      return [...this.db.millOrgs.values()]
        .filter((row) => row.mill_id === v[0])
        .sort((a, b) => String(a.org_name).localeCompare(String(b.org_name)))
        .map(clone);
    }
    throw new Error(`unsupported select: ${sql}`);
  }

  private mutate(): number {
    const sql = this.sql.replace(/\s+/g, " ").trim();
    const v = this.values;
    if (sql.startsWith("INSERT INTO sessions")) {
      this.db.sessions.set(String(v[0]), { id_hash: v[0], created_at: v[1], expires_at: v[2] });
      return 1;
    }
    if (sql.startsWith("INSERT INTO oauth_states")) {
      this.db.states.set(String(v[0]), {
        state_hash: v[0],
        session_id_hash: v[1],
        provider: v[2],
        environment: v[3],
        code_verifier_enc: v[4],
        return_to: v[5],
        created_at: v[6],
        expires_at: v[7],
        consumed_at: null,
        mill_id: v[8] ?? null,
        invite_id: v[9] ?? null,
        flow: v[10] ?? null,
      });
      return 1;
    }
    if (sql.startsWith("UPDATE oauth_states SET consumed_at")) {
      const row = this.db.states.get(String(v[1]));
      if (!row || row.consumed_at) return 0;
      row.consumed_at = v[0];
      return 1;
    }
    if (sql.startsWith("INSERT INTO connections")) {
      this.db.connections.set(String(v[0]), {
        id: v[0],
        session_id_hash: v[1],
        provider: v[2],
        environment: v[3],
        access_token_enc: v[4],
        refresh_token_enc: v[5],
        token_expires_at: v[6],
        scope: v[7],
        pending_org_connection: v[8],
        org_connect_started_at: v[9],
        refresh_lock_until: null,
        refresh_lock_owner: null,
        created_at: v[10],
        updated_at: v[11],
      });
      return 1;
    }
    if (sql.startsWith("UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?")) {
      const row = [...this.db.connections.values()].find((item) => item.id === v[8] && item.session_id_hash === v[9]);
      if (!row) return 0;
      row.access_token_enc = v[0];
      row.refresh_token_enc = v[1];
      row.token_expires_at = v[2];
      row.scope = v[3];
      row.pending_org_connection = v[4];
      row.org_connect_started_at = v[5];
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      row.updated_at = v[6];
      return 1;
    }
    if (sql.startsWith("UPDATE connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,")) {
      const row = [...this.db.connections.values()].find((item) => item.id === v[4] && item.session_id_hash === v[5]);
      if (!row) return 0;
      row.access_token_enc = v[0];
      row.refresh_token_enc = v[1];
      row.token_expires_at = v[2];
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      row.updated_at = v[3];
      return 1;
    }
    if (sql.startsWith("UPDATE connections SET pending_org_connection")) {
      const row = [...this.db.connections.values()].find((item) => item.id === v[3] && item.session_id_hash === v[4]);
      if (!row) return 0;
      row.pending_org_connection = v[0];
      row.org_connect_started_at = v[1];
      row.updated_at = v[2];
      return 1;
    }
    if (sql.startsWith("DELETE FROM connections WHERE id = ? AND session_id_hash = ?")) {
      const row = this.db.connections.get(String(v[0]));
      if (!row || row.session_id_hash !== v[1]) return 0;
      this.db.connections.delete(String(v[0]));
      return 1;
    }
    if (sql.startsWith("UPDATE connections SET refresh_lock_until = ?, refresh_lock_owner = ?")) {
      const row = this.db.connections.get(String(v[2]));
      if (!row) return 0;
      const now = Number(v[3]);
      if (row.refresh_lock_until && Number(row.refresh_lock_until) >= now) return 0;
      row.refresh_lock_until = v[0];
      row.refresh_lock_owner = v[1];
      return 1;
    }
    if (sql.startsWith("DELETE FROM oauth_states WHERE expires_at <= ?")) {
      let changes = 0;
      for (const [key, row] of this.db.states) {
        const expired = Number(row.expires_at) <= Number(v[0]);
        const consumedOld = row.consumed_at != null && Number(row.consumed_at) <= Number(v[1]);
        if (expired || consumedOld) {
          this.db.states.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    if (sql.startsWith("DELETE FROM connections WHERE session_id_hash IN")) {
      const expired = new Set(
        [...this.db.sessions.values()].filter((row) => Number(row.expires_at) <= Number(v[0])).map((row) => row.id_hash),
      );
      let changes = 0;
      for (const [key, row] of this.db.connections) {
        if (expired.has(row.session_id_hash)) {
          this.db.connections.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    if (sql.startsWith("DELETE FROM sessions WHERE expires_at <= ?")) {
      let changes = 0;
      for (const [key, row] of this.db.sessions) {
        if (Number(row.expires_at) <= Number(v[0])) {
          this.db.sessions.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    if (sql.startsWith("UPDATE connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?")) {
      const row = this.db.connections.get(String(v[0]));
      if (!row || row.refresh_lock_owner !== v[1]) return 0;
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      return 1;
    }
    if (sql.startsWith("INSERT INTO mills")) {
      this.db.mills.set(String(v[0]), { id: v[0], name: v[1], created_at: v[2], updated_at: v[3] });
      return 1;
    }
    if (sql.startsWith("UPDATE mills SET updated_at")) {
      const row = this.db.mills.get(String(v[1]));
      if (!row) return 0;
      row.updated_at = v[0];
      return 1;
    }
    if (sql.startsWith("INSERT INTO mill_invites")) {
      this.db.invites.set(String(v[0]), {
        id: v[0],
        mill_id: v[1],
        token_hash: v[2],
        kind: v[3],
        expires_at: v[4],
        used_at: null,
        started_session_hash: null,
        created_at: v[5],
      });
      return 1;
    }
    if (sql.startsWith("UPDATE mill_invites SET started_session_hash")) {
      const row = this.db.invites.get(String(v[1]));
      if (!row || row.used_at || Number(row.expires_at) <= Number(v[2])) return 0;
      if (row.started_session_hash && row.started_session_hash !== v[3]) return 0;
      row.started_session_hash = v[0];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_invites SET started_session_hash = NULL")) {
      const row = this.db.invites.get(String(v[0]));
      if (!row || row.used_at) return 0;
      row.started_session_hash = null;
      return 1;
    }
    if (sql.startsWith("UPDATE mill_invites SET used_at")) {
      const row = this.db.invites.get(String(v[1]));
      if (!row || row.used_at || Number(row.expires_at) <= Number(v[2])) return 0;
      row.used_at = v[0];
      return 1;
    }
    if (sql.startsWith("DELETE FROM mill_invites WHERE expires_at")) {
      let changes = 0;
      for (const [key, row] of this.db.invites) {
        if (Number(row.expires_at) <= Number(v[0]) && !row.used_at && row.kind === "connect") {
          this.db.invites.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    if (sql.startsWith("INSERT INTO mill_connections")) {
      this.db.millConnections.set(String(v[0]), {
        id: v[0],
        mill_id: v[1],
        provider: v[2],
        environment: v[3],
        access_token_enc: v[4],
        refresh_token_enc: v[5],
        token_expires_at: v[6],
        scope: v[7],
        pending_org_connection: v[8],
        org_connect_started_at: v[9],
        refresh_lock_until: null,
        refresh_lock_owner: null,
        status: "connected",
        connecting_session_hash: v[10],
        created_at: v[11],
        updated_at: v[12],
      });
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?")) {
      const row = [...this.db.millConnections.values()].find((item) => item.id === v[8] && item.mill_id === v[9]);
      if (!row) return 0;
      row.access_token_enc = v[0];
      row.refresh_token_enc = v[1];
      row.token_expires_at = v[2];
      row.scope = v[3];
      row.pending_org_connection = v[4];
      row.org_connect_started_at = v[5];
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      row.status = "connected";
      row.connecting_session_hash = v[6];
      row.updated_at = v[7];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?,")) {
      const row = [...this.db.millConnections.values()].find((item) => item.id === v[4] && item.mill_id === v[5]);
      if (!row) return 0;
      row.access_token_enc = v[0];
      row.refresh_token_enc = v[1];
      row.token_expires_at = v[2];
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      row.status = "connected";
      row.updated_at = v[3];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET status = 'needs_reconnect'")) {
      const row = [...this.db.millConnections.values()].find((item) => item.id === v[1] && item.mill_id === v[2]);
      if (!row) return 0;
      row.status = "needs_reconnect";
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      row.updated_at = v[0];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET pending_org_connection")) {
      const row = [...this.db.millConnections.values()].find((item) => item.id === v[3] && item.mill_id === v[4]);
      if (!row) return 0;
      row.pending_org_connection = v[0];
      row.org_connect_started_at = v[1];
      row.updated_at = v[2];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET refresh_lock_until = ?, refresh_lock_owner = ?")) {
      const row = this.db.millConnections.get(String(v[2]));
      if (!row) return 0;
      const now = Number(v[3]);
      if (row.refresh_lock_until && Number(row.refresh_lock_until) >= now) return 0;
      row.refresh_lock_until = v[0];
      row.refresh_lock_owner = v[1];
      return 1;
    }
    if (sql.startsWith("UPDATE mill_connections SET refresh_lock_until = NULL, refresh_lock_owner = NULL WHERE id = ? AND refresh_lock_owner = ?")) {
      const row = this.db.millConnections.get(String(v[0]));
      if (!row || row.refresh_lock_owner !== v[1]) return 0;
      row.refresh_lock_until = null;
      row.refresh_lock_owner = null;
      return 1;
    }
    if (sql.startsWith("DELETE FROM mill_orgs WHERE mill_id = ?")) {
      let changes = 0;
      for (const [key, row] of this.db.millOrgs) {
        if (row.mill_id === v[0]) {
          this.db.millOrgs.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    if (sql.startsWith("INSERT INTO mill_orgs")) {
      const taken = [...this.db.millOrgs.values()].find((row) => row.org_id === v[1] && row.mill_id !== v[0]);
      if (taken) throw new Error("unique_org");
      this.db.millOrgs.set(`${v[0]}:${v[1]}`, { mill_id: v[0], org_id: v[1], org_name: v[2] });
      return 1;
    }
    if (sql.startsWith("DELETE FROM mill_connections WHERE mill_id = ?")) {
      let changes = 0;
      for (const [key, row] of this.db.millConnections) {
        if (row.mill_id === v[0]) {
          this.db.millConnections.delete(key);
          changes += 1;
        }
      }
      return changes;
    }
    throw new Error(`unsupported mutate: ${sql}`);
  }
}
