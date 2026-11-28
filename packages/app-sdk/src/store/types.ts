export type Engine = 'postgres' | 'mysql' | 'sheets';

/** Where one tenant's data for one app lives. Resolved by core (data_stores) and handed to the app. */
export interface StoreConfig {
  id: string;                                       // data_stores.id; adapters (pools) are shared per store
  engine: Engine;
  connection: string | Record<string, unknown>;     // postgres: URL or pg config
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
  health(): Promise<{ ok: boolean; latencyMs: number }>;
  close(): Promise<void>;
}

export interface StoreResolver {
  resolve(tenantId: string, appSlug: string): Promise<StoreConfig>;
}
