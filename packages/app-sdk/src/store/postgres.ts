import pg from 'pg';
import { HttpError, datastoreUnavailable } from '../errors.js';
import type { Db, EngineAdapter, StoreHealth } from './types.js';

export interface BreakerOptions {
  /** consecutive connection failures that open the circuit (default 3) */
  threshold?: number;
  /** first pause while open, doubled on every failed trial up to maxCooldownMs (default 30 s, max 5 min) */
  cooldownMs?: number;
  maxCooldownMs?: number;
  now?: () => number;
}

/** Errors that mean "the database is not reachable", not "this query is wrong": only these count for the breaker. */
export function isConnectionError(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  const code = err?.code ?? '';
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)$/.test(code)) return true;
  if (/^(08...|57P0[123]|53300)$/.test(code)) return true;                    // connection exceptions, admin shutdown, too many connections
  return /connection terminated|timeout exceeded when trying to connect|Connection terminated unexpectedly/i.test(err?.message ?? '');
}

/**
 * Postgres engine adapter: a small pool per store (bounded RAM), 15 s statement timeout, advisory locks, and a circuit
 * breaker. When a store cannot be reached `threshold` times in a row, calls fail at once with 503 datastore_unavailable
 * (no waiting on connect timeouts, no pile-up of requests) for a cool-down; then ONE trial call is let through: success
 * closes the circuit, failure opens it again for twice as long. Query errors (bad SQL, constraint violations) never count.
 */
export class PostgresAdapter implements EngineAdapter {
  readonly engine = 'postgres' as const;
  readonly skipLocked = 'FOR UPDATE SKIP LOCKED';
  private pool: pg.Pool;
  private readonly threshold: number;
  private readonly baseCooldown: number;
  private readonly maxCooldown: number;
  private readonly now: () => number;
  private failures = 0;
  private openUntil = 0;
  private cooldown: number;
  private trialRunning = false;
  private lastOkAt: number | null = null;
  private lastFailAt: number | null = null;
  private latencyMs: number | null = null;

  constructor(connection: string | pg.PoolConfig, opts: { max?: number; breaker?: BreakerOptions } = {}) {
    const base: pg.PoolConfig = typeof connection === 'string' ? { connectionString: connection } : connection;
    this.pool = new pg.Pool({ max: opts.max ?? 2, idleTimeoutMillis: 60_000, connectionTimeoutMillis: 5_000, statement_timeout: 15_000, ...base });
    this.pool.on('error', () => { /* an idle client died; the next checkout reconnects */ });
    this.threshold = opts.breaker?.threshold ?? 3;
    this.baseCooldown = opts.breaker?.cooldownMs ?? 30_000;
    this.maxCooldown = opts.breaker?.maxCooldownMs ?? 5 * 60_000;
    this.now = opts.breaker?.now ?? Date.now;
    this.cooldown = this.baseCooldown;
  }

  /** closed: normal; open: failing fast until the cool-down ends; half_open: the cool-down ended, the next call is the trial */
  get state(): StoreHealth['state'] {
    if (this.failures < this.threshold) return 'closed';
    return this.now() < this.openUntil ? 'open' : 'half_open';
  }

  private refuse(): never {
    const wait = Math.max(1, Math.ceil((this.openUntil - this.now()) / 1000));
    throw new HttpError(503, 'datastore_unavailable', `Your database is not reachable right now. We will try again in about ${wait} seconds.`, { retryAfterSeconds: wait });
  }

  private ok(ms: number) {
    this.failures = 0; this.cooldown = this.baseCooldown; this.openUntil = 0;
    this.lastOkAt = this.now(); this.latencyMs = ms;
  }

  private failed() {
    this.failures++; this.lastFailAt = this.now();
    if (this.failures >= this.threshold) {
      if (this.failures > this.threshold) this.cooldown = Math.min(this.cooldown * 2, this.maxCooldown);   // a failed trial: wait longer
      this.openUntil = this.now() + this.cooldown;
    }
  }

  /** Lets a call through, or refuses at once while the circuit is open (only one trial at a time when half open). */
  private async gate<T>(fn: () => Promise<T>): Promise<T> {
    const s = this.state;
    if (s === 'open') this.refuse();
    if (s === 'half_open') { if (this.trialRunning) this.refuse(); this.trialRunning = true; }
    const started = this.now();
    try {
      const out = await fn();
      this.ok(this.now() - started);
      return out;
    } catch (e) {
      if (e instanceof HttpError && e.code === 'datastore_unavailable') { this.failed(); throw e; }
      if (isConnectionError(e)) { this.failed(); throw datastoreUnavailable(); }
      this.ok(this.now() - started);   // the database answered (the query itself failed): it is reachable
      throw e;
    } finally {
      if (s === 'half_open') this.trialRunning = false;
    }
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    // only reaching the database goes through the breaker; the app's own errors inside fn never trip it
    const c = await this.gate(async () => { try { return await this.pool.connect(); } catch (e) { if (isConnectionError(e)) throw datastoreUnavailable(); throw e; } });
    const db: Db = {
      query: async <R>(sql: string, params?: unknown[]) => (await c.query(sql, params)).rows as R[],
      execute: async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rowCount ?? 0,
      lock: async (name: string) => { await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]); }
    };
    let broken = false;
    try {
      await c.query('BEGIN');
      const out = await fn(db);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if (isConnectionError(e)) { broken = true; this.failed(); throw datastoreUnavailable(); }   // the connection died mid-transaction
      throw e;
    } finally {
      c.release(broken);
    }
  }

  isUniqueViolation(e: unknown): boolean { return (e as { code?: string } | null)?.code === '23505'; }

  /** A probe (SELECT 1) that goes through the breaker like any call, so the monitor also closes a recovered circuit. */
  async health(): Promise<StoreHealth> {
    const t = this.now();
    let ok = false;
    try { await this.gate(() => this.pool.query('SELECT 1')); ok = true; } catch { ok = false; }
    return { ok, latencyMs: ok ? this.now() - t : null, ...this.status() };
  }

  /** What is known without touching the database. */
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'> {
    return { state: this.state, consecutiveFailures: this.failures, lastOkAt: this.lastOkAt, lastFailAt: this.lastFailAt, lastLatencyMs: this.latencyMs };
  }

  async close(): Promise<void> { await this.pool.end().catch(() => {}); }
}
