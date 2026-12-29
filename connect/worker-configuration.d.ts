interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes?: number; last_row_id?: number };
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<unknown>;
}

interface ScheduledEvent {
  scheduledTime: number;
  cron: string;
}

interface Env {
  DB: D1Database;
  PUBLIC_ORIGIN: string;
  REDIRECT_URI: string;
  DEERE_CLIENT_ID: string;
  DEERE_ENVIRONMENT: string;
  CNH_CLIENT_ID: string;
  CNH_ENVIRONMENT: string;
  CNH_CONNECTION: string;
  CNH_USE_PKCE?: string;
  TOKEN_ENCRYPTION_KEY: string;
  DEERE_CLIENT_SECRET: string;
  CNH_CLIENT_SECRET: string;
  CNH_SUBSCRIPTION_KEY: string;
  MOCK_PROVIDERS?: string;
  STAFF_API_SECRET?: string;
}
