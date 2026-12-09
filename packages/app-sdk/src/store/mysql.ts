import { createHash } from 'node:crypto';
import net from 'node:net';
import mysql from 'mysql2/promise';
import { HttpError, datastoreUnavailable } from '../errors.js';
import { isConnectionError } from './postgres.js';
import type { Db, EngineAdapter, StoreHealth } from './types.js';

/** MySQL errors that mean "cannot reach the database" (they count for the breaker; query errors never do). */
export function isMysqlConnectionError(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code ?? '';
  return isConnectionError(e) || /^(PROTOCOL_CONNECTION_LOST|PROTOCOL_SEQUENCE_TIMEOUT|ER_CON_COUNT_ERROR|ER_SERVER_SHUTDOWN|ECONNABORTED|ER_ACCESS_DENIED_ERROR)$/.test(code);
}

/** The SDK writes `$1, $2` everywhere; MySQL takes `?` in order. Reused numbers repeat their value. */
export function toQuestionMarks(sql: string, params: unknown[] = []): { sql: string; params: unknown[] } {
  const out: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_, n: string) => { out.push(params[Number(n) - 1]); return '?'; });
  return { sql: text, params: sql.includes('$') ? out : params };
}

/**
 * MySQL 8 engine adapter (R3): a small pool per store, UTC, 15 s statement limit, named locks (GET_LOCK, released when
 * the transaction ends) and the same circuit breaker as Postgres (3 connection failures open it; a trial after 30 s,
 * doubling to 5 minutes). DDL in MySQL commits by itself, so a migration that fails half-way is not undone: migrations
 * stay small (one schema step each) and are applied under a lock.
 */
export class MySqlAdapter implements EngineAdapter {
  readonly engine = 'mysql' as const;
  readonly skipLocked = 'FOR UPDATE SKIP LOCKED';
  private pool: mysql.Pool;
  private failures = 0; private openUntil = 0; private cooldown = 30_000;
  private lastOkAt: number | null = null; private lastFailAt: number | null = null; private latencyMs: number | null = null;

  constructor(connection: string | (mysql.PoolOptions & { pinAddress?: string }), opts: { max?: number } = {}) {
    let base: mysql.PoolOptions = typeof connection === 'string' ? { uri: connection } : connection;
    // a customer database (core checked that `host` resolves to a public address): connect to THAT address, keep the name
    // for TLS so the certificate's name is verified, and a DNS change between check and connect cannot redirect us
    if (typeof connection !== 'string' && connection.pinAddress) {
      const { pinAddress, ...rest } = connection;
      base = { ...rest, stream: () => net.connect({ host: pinAddress, port: rest.port ?? 3306 }) as never };
    }
    this.pool = mysql.createPool({
      connectionLimit: opts.max ?? 2, waitForConnections: true, connectTimeout: 5_000, timezone: 'Z', multipleStatements: true,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false, charset: 'utf8mb4', ...base
    });
  }

  get state(): StoreHealth['state'] { return this.failures < 3 ? 'closed' : Date.now() < this.openUntil ? 'open' : 'half_open'; }
  private ok(ms: number) { this.failures = 0; this.cooldown = 30_000; this.openUntil = 0; this.lastOkAt = Date.now(); this.latencyMs = ms; }
  private failed() {
    this.failures++; this.lastFailAt = Date.now();
    if (this.failures > 3) this.cooldown = Math.min(this.cooldown * 2, 5 * 60_000);
    if (this.failures >= 3) this.openUntil = Date.now() + this.cooldown;
  }

  private async connect(): Promise<mysql.PoolConnection> {
    if (this.state === 'open') throw new HttpError(503, 'datastore_unavailable', 'Your database is not reachable right now. Try again in a minute.', { retryAfterSeconds: Math.ceil((this.openUntil - Date.now()) / 1000) });
    const t = Date.now();
    try { const c = await this.pool.getConnection(); this.ok(Date.now() - t); return c; }
    catch (e) { if (isMysqlConnectionError(e)) { this.failed(); throw datastoreUnavailable(); } throw e; }
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const c = await this.connect();
    let locked = false, broken = false;
    const db: Db = {
      query: async <R>(sql: string, params?: unknown[]) => { const q = toQuestionMarks(sql, params); const [rows] = await c.query({ sql: q.sql, timeout: 15_000 }, q.params); return (Array.isArray(rows) ? rows : []) as R[]; },
      execute: async (sql: string, params?: unknown[]) => {
        const q = toQuestionMarks(sql, params);
        const [r] = await c.query({ sql: q.sql, timeout: 15_000 }, q.params);
        return Array.isArray(r) ? 0 : ((r as mysql.ResultSetHeader).affectedRows ?? 0);
      },
      lock: async (name: string) => {
        // GET_LOCK names are at most 64 characters: use a hash
        // MySQL locks are server-wide: the database name is part of the key, so two databases never wait on each other
        const key = `crm:${createHash('sha1').update(name).digest('hex').slice(0, 32)}`;
        locked = true;   // whatever the answer, release at the end (a lock taken but misread must never stay held)
        const [rows] = await c.query("SELECT GET_LOCK(CONCAT(LEFT(COALESCE(DATABASE(), ''), 24), ':', ?), 15) AS got", [key]);
        if (Number((rows as { got: unknown }[])[0]?.got) !== 1) throw new HttpError(503, 'datastore_busy', 'The database is busy with the same work. Try again.');
      }
    };
    try {
      await c.query('START TRANSACTION');
      const out = await fn(db);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if (isMysqlConnectionError(e)) { broken = true; this.failed(); throw datastoreUnavailable(); }
      throw e;
    } finally {
      if (locked && !broken) await c.query('SELECT RELEASE_ALL_LOCKS()').catch(() => {});
      if (broken) c.destroy(); else c.release();
    }
  }

  isUniqueViolation(e: unknown): boolean { return (e as { errno?: number } | null)?.errno === 1062; }
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'> {
    return { state: this.state, consecutiveFailures: this.failures, lastOkAt: this.lastOkAt, lastFailAt: this.lastFailAt, lastLatencyMs: this.latencyMs };
  }
  async health(): Promise<StoreHealth> {
    const t = Date.now();
    try { await this.tx((db) => db.query('SELECT 1 AS x')); return { ok: true, latencyMs: Date.now() - t, ...this.status() }; }
    catch { return { ok: false, latencyMs: null, ...this.status() }; }
  }
  async close(): Promise<void> { await this.pool.end().catch(() => {}); }
}
