export type Engine = 'postgres' | 'mysql' | 'sheets' | 'mssql' | 'mongodb';

/** Where one tenant's data for one app lives. Resolved by core (data_stores) and handed to the app. */
export interface StoreConfig {
  id: string;                                       // data_stores.id; adapters (pools) are shared per store
  engine: Engine;
  connection: string | Record<string, unknown>;     // postgres: URL or pg config. The RUNTIME login: rows only, no DDL
  /** Optional second login for migrations (table owner, may run DDL). Used once per store and process, then closed. */
  migrator?: string | Record<string, unknown>;
}

/** A store's health as the adapter sees it (never connection details). */
export interface StoreHealth {
  ok: boolean;
  latencyMs: number | null;
  /** circuit breaker: closed = normal, open = failing fast for a while, half_open = the next call is a trial */
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
  lastLatencyMs: number | null;
}

/**
 * The only database handle app code sees. SQL uses `$1, $2` placeholders on every engine (adapters translate).
 * Write portable SQL: app-side UUIDs, no RETURNING, no similarity(), JSON read and written whole.
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a statement and returns affected rows. Without params it may hold several statements (migrations). */
  execute(sql: string, params?: unknown[]): Promise<number>;
  /** Named lock held until the transaction ends (serialises migrations, counters, ...). */
  lock(name: string): Promise<void>;
}

export interface EngineAdapter {
  readonly engine: Engine;
  /** Suffix for "claim rows nobody else is processing" (postgres and mysql 8: FOR UPDATE SKIP LOCKED). */
  readonly skipLocked: string;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  isUniqueViolation(e: unknown): boolean;
  /** A probe through the breaker (a success closes a recovered circuit). */
  health(): Promise<StoreHealth>;
  /** What is known without touching the database. */
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'>;
  close(): Promise<void>;
}

export interface StoreResolver {
  resolve(tenantId: string, appSlug: string): Promise<StoreConfig>;
  /** The store a move (R9) copies INTO: core gives it only while that move is running, for this workspace and app. */
  resolveMove?(tenantId: string, appSlug: string, moveId: string): Promise<StoreConfig>;
  /** Forget what was cached for a workspace (its store changed). */
  forget?(tenantId: string): void;
}
