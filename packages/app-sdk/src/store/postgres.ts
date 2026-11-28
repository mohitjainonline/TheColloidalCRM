import pg from 'pg';
import { datastoreUnavailable } from '../errors.js';
import type { Db, EngineAdapter } from './types.js';

/** Postgres engine adapter: a small pool per store (bounded RAM), 15 s statement timeout, advisory locks. */
export class PostgresAdapter implements EngineAdapter {
  readonly engine = 'postgres' as const;
  readonly skipLocked = 'FOR UPDATE SKIP LOCKED';
  private pool: pg.Pool;

  constructor(connection: string | pg.PoolConfig, opts: { max?: number } = {}) {
    const base: pg.PoolConfig = typeof connection === 'string' ? { connectionString: connection } : connection;
    this.pool = new pg.Pool({ max: opts.max ?? 2, idleTimeoutMillis: 60_000, connectionTimeoutMillis: 5_000, statement_timeout: 15_000, ...base });
    this.pool.on('error', () => { /* an idle client died; the next checkout reconnects */ });
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    let c: pg.PoolClient;
    try { c = await this.pool.connect(); } catch { throw datastoreUnavailable(); }
    const db: Db = {
      query: async <R>(sql: string, params?: unknown[]) => (await c.query(sql, params)).rows as R[],
      execute: async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rowCount ?? 0,
      lock: async (name: string) => { await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]); }
    };
    try {
      await c.query('BEGIN');
      const out = await fn(db);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  isUniqueViolation(e: unknown): boolean { return (e as { code?: string } | null)?.code === '23505'; }

  async health(): Promise<{ ok: boolean; latencyMs: number }> {
    const t = Date.now();
    try { await this.pool.query('SELECT 1'); return { ok: true, latencyMs: Date.now() - t }; } catch { return { ok: false, latencyMs: Date.now() - t }; }
  }

  async close(): Promise<void> { await this.pool.end().catch(() => {}); }
}
