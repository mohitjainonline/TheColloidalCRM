import { createHash } from 'node:crypto';
import sql from 'mssql';
import { HttpError, datastoreUnavailable } from '../errors.js';
import { isConnectionError } from './postgres.js';
import type { Db, EngineAdapter, StoreHealth } from './types.js';

/**
 * How core hands over a customer's SQL Server (D-Any phase 5). Core checked that `host` resolves to a public address:
 * we connect to THAT address (`pinAddress`) and keep the name for TLS (`serverName`), so the certificate's name is
 * verified and a DNS change between check and connect cannot redirect us. `tlsMode` 'verify' = encrypt with a trusted
 * certificate; 'require' = encrypt, any certificate (self-signed); `plaintext` only in tests.
 */
export interface MssqlConnection {
  host: string; pinAddress?: string; port: number; user: string; password: string; database: string;
  tlsMode?: 'verify' | 'require'; plaintext?: boolean; connectTimeout?: number;
}

/** Errors that mean "cannot reach the database" (they count for the breaker; query errors never do). */
export function isMssqlConnectionError(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code ?? '';
  return isConnectionError(e) || /^(ESOCKET|ECONNCLOSED|ETIMEOUT|ELOGIN|ENOTOPEN|ECONNRESET|EINSTLOOKUP)$/.test(code);
}

/** The SDK writes `$1, $2`; SQL Server takes named parameters. `$n` becomes `@pn`. */
export function toNamedParams(text: string): string { return text.replace(/\$(\d+)/g, (_, n: string) => `@p${n}`); }

/** Parses `mssql://user:pass@host:port/db?tls=require` (tests) or takes the object core sends. */
export function mssqlConfig(c: string | MssqlConnection, max: number): sql.config {
  let o: MssqlConnection;
  if (typeof c === 'string') {
    const u = new URL(c);
    o = { host: u.hostname, port: Number(u.port || 1433), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1),
      tlsMode: (u.searchParams.get('tls') as 'verify' | 'require' | null) ?? 'verify', plaintext: u.searchParams.get('tls') === 'off' };
  } else o = c;
  return {
    server: o.pinAddress ?? o.host, port: o.port, user: o.user, password: o.password, database: o.database,
    connectionTimeout: o.connectTimeout ?? 5_000, requestTimeout: 15_000,
    pool: { max, min: 0, idleTimeoutMillis: 30_000 },
    options: {
      encrypt: !o.plaintext, trustServerCertificate: o.tlsMode === 'require',
      // the certificate is checked against the NAME while we connect to the pinned address
      ...(o.pinAddress && o.pinAddress !== o.host ? { serverName: o.host } : {}),
      useUTC: true, enableArithAbort: true, appName: 'One'
    }
  };
}

/** Binds a value with a type SQL Server will not round (Dates as DATETIME2, integers as INT/BIGINT, text as NVARCHAR). */
function bind(r: sql.Request, name: string, v: unknown): void {
  if (v === null || v === undefined) r.input(name, sql.NVarChar(sql.MAX), null);
  else if (v instanceof Date) r.input(name, sql.DateTime2(3), v);
  else if (typeof v === 'boolean') r.input(name, sql.Bit, v);
  else if (typeof v === 'number') r.input(name, Number.isInteger(v) ? (Math.abs(v) <= 2_147_483_647 ? sql.Int : sql.BigInt) : sql.Float, v);
  else r.input(name, sql.NVarChar(sql.MAX), typeof v === 'string' ? v : JSON.stringify(v));
}

/**
 * SQL Server engine adapter (D-Any phase 5): a small pool per store, UTC, 15 s statement limit, named locks
 * (sp_getapplock, owned by the transaction) and the same circuit breaker as Postgres/MySQL (3 connection failures open
 * it; a trial after 30 s, doubling to 5 minutes). DDL is transactional on SQL Server. A statement text without
 * parameters may hold several batches separated by a line `GO` (migrations); each runs in the same transaction.
 */
export class MssqlAdapter implements EngineAdapter {
  readonly engine = 'mssql' as const;
  readonly skipLocked = '';
  private pool: sql.ConnectionPool;
  private connecting: Promise<sql.ConnectionPool> | undefined;
  private failures = 0; private openUntil = 0; private cooldown = 30_000;
  private lastOkAt: number | null = null; private lastFailAt: number | null = null; private latencyMs: number | null = null;

  constructor(connection: string | MssqlConnection, opts: { max?: number } = {}) {
    this.pool = new sql.ConnectionPool(mssqlConfig(connection, opts.max ?? 2));
    this.pool.on('error', () => {});
  }

  get state(): StoreHealth['state'] { return this.failures < 3 ? 'closed' : Date.now() < this.openUntil ? 'open' : 'half_open'; }
  private ok(ms: number) { this.failures = 0; this.cooldown = 30_000; this.openUntil = 0; this.lastOkAt = Date.now(); this.latencyMs = ms; }
  private failed() {
    this.failures++; this.lastFailAt = Date.now();
    if (this.failures > 3) this.cooldown = Math.min(this.cooldown * 2, 5 * 60_000);
    if (this.failures >= 3) this.openUntil = Date.now() + this.cooldown;
  }

  private async connect(): Promise<sql.ConnectionPool> {
    if (this.state === 'open') throw new HttpError(503, 'datastore_unavailable', 'Your database is not reachable right now. Try again in a minute.', { retryAfterSeconds: Math.ceil((this.openUntil - Date.now()) / 1000) });
    if (this.pool.connected) return this.pool;
    const t = Date.now();
    try {
      this.connecting ??= this.pool.connect().finally(() => { this.connecting = undefined; });
      const p = await this.connecting; this.ok(Date.now() - t); return p;
    } catch (e) { if (isMssqlConnectionError(e)) { this.failed(); throw datastoreUnavailable(); } throw e; }
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const pool = await this.connect();
    const tr = new sql.Transaction(pool);
    try { await tr.begin(sql.ISOLATION_LEVEL.READ_COMMITTED); }
    catch (e) { if (isMssqlConnectionError(e)) { this.failed(); throw datastoreUnavailable(); } throw e; }
    // one statement at a time on the transaction's connection (app code may start several at once, e.g. Promise.all;
    // node-postgres queues them, the mssql driver would refuse)
    let queue: Promise<unknown> = Promise.resolve();
    const run = (text: string, params?: unknown[]) => {
      const next = queue.then(() => {
        const r = new sql.Request(tr);
        (params ?? []).forEach((v, i) => bind(r, `p${i + 1}`, v));
        return r.query(toNamedParams(text));
      });
      queue = next.catch(() => {});
      return next;
    };
    const db: Db = {
      query: async <R>(text: string, params?: unknown[]) => ((await run(text, params)).recordset ?? []) as R[],
      execute: async (text: string, params?: unknown[]) => {
        if (params?.length) return (await run(text, params)).rowsAffected.reduce((a, b) => a + b, 0);
        let n = 0;
        for (const batch of text.split(/^\s*GO\s*$/m).map((b) => b.trim()).filter((b) => b && b !== ';')) n += (await run(batch)).rowsAffected.reduce((a, b) => a + b, 0);
        return n;
      },
      lock: async (name: string) => {
        const key = `crm:${createHash('sha1').update(name).digest('hex').slice(0, 32)}`;
        const r = await run(`DECLARE @rc INT; EXEC @rc = sp_getapplock @Resource = $1, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 15000; SELECT @rc AS rc`, [key]);
        if (Number((r.recordset?.[0] as { rc?: number } | undefined)?.rc ?? -1) < 0) throw new HttpError(503, 'datastore_busy', 'The database is busy with the same work. Try again.');
      }
    };
    try {
      const out = await fn(db);
      await tr.commit();
      return out;
    } catch (e) {
      await tr.rollback().catch(() => {});
      if (isMssqlConnectionError(e)) { this.failed(); throw datastoreUnavailable(); }
      throw e;
    }
  }

  isUniqueViolation(e: unknown): boolean {
    const x = e as { number?: number; originalError?: { info?: { number?: number } } } | null;
    return [2627, 2601].includes(Number(x?.number ?? x?.originalError?.info?.number));
  }
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'> {
    return { state: this.state, consecutiveFailures: this.failures, lastOkAt: this.lastOkAt, lastFailAt: this.lastFailAt, lastLatencyMs: this.latencyMs };
  }
  async health(): Promise<StoreHealth> {
    const t = Date.now();
    try { await this.tx((db) => db.query('SELECT 1 AS x')); return { ok: true, latencyMs: Date.now() - t, ...this.status() }; }
    catch { return { ok: false, latencyMs: null, ...this.status() }; }
  }
  async close(): Promise<void> { await this.pool.close().catch(() => {}); }
}
