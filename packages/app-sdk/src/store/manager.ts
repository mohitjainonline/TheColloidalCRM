import { HttpError } from '../errors.js';
import type { AppManifest } from '../manifest.js';
import { writeOutbox } from '../events/outbox.js';
import { loadMigrations, migrate, type Migration } from './migrations.js';
import { PostgresAdapter } from './postgres.js';
import type { Db, EngineAdapter, StoreConfig, StoreHealth, StoreResolver } from './types.js';
import { RecordConflict, type Records, type Value } from '../records/api.js';
import type { Schema } from '../records/schema.js';
import { mssqlDialect, mysqlDialect, postgresDialect, schemaMigrations, sqlRecords, type SqlDialect } from '../records/sql.js';
import { MySqlAdapter } from './mysql.js';
import { MssqlAdapter, type MssqlConnection } from './mssql.js';
import { MongoStore, type MongoConnection } from '../records/mongo.js';
import { withBookkeeping } from '../records/bookkeeping.js';
import { SheetsStore } from '../records/sheets.js';
import { SheetsClient } from '../records/sheets-client.js';
import { copyRecords, type CopyReport } from '../records/copy.js';
import { uuidv7 } from '../ids.js';

/** What a transaction callback receives: the DB handle, table names with the app prefix, and event publishing. */
export interface Tx {
  db: Db;
  tenantId: string;
  table(name: string): string;
  /** Writes the event to the app's outbox in THIS transaction; delivered only if the transaction commits. */
  publish(type: string, payload: unknown): Promise<string>;
}

/** What a records transaction callback receives: the portable data API and event publishing (R1). */
export interface RecordsTx {
  rec: Records;
  tenantId: string;
  /** Writes the event to the app's outbox in THIS transaction; delivered only if the transaction commits. */
  publish(type: string, payload: unknown): Promise<string>;
}

/** One tenant's data for one app. */
export class TenantStore {
  constructor(readonly tenantId: string, readonly prefix: string, readonly adapter: EngineAdapter, private readonly emits: ReadonlySet<string>, private readonly schema?: Schema) {}

  /**
   * A transaction on the app's records (portable: the same code runs on every engine). Apps that declare a `schema` use
   * this instead of SQL; see records/api.ts.
   */
  records<T>(fn: (r: RecordsTx) => Promise<T>): Promise<T> {
    const schema = this.schema;
    if (!schema) throw new Error('This app has no records schema (StoreManager option `schema`).');
    const full = withBookkeeping(schema);
    // events go through the records too (the outbox is a records table on every engine)
    const ctx = (rec: Records): RecordsTx => ({ rec, tenantId: this.tenantId, publish: async (type, payload) => {
      if (!this.emits.has(type)) throw new Error(`Event "${type}" is not listed in the manifest's events.emits`);
      const id = uuidv7();
      await rec.insert('outbox', { id, tenant_id: this.tenantId, event_type: type, payload: (payload ?? null) as Value, created_at: new Date(), published_at: null });
      return id;
    } });
    if (isRecordsNative(this.adapter)) return this.adapter.recordsTx(full, (rec) => fn(ctx(rec)));
    const dialect = dialectFor(this.adapter.engine);
    if (!dialect) throw new HttpError(501, 'engine_not_available', `${this.adapter.engine} stores are not supported yet.`);
    return this.adapter.tx((db) => fn(ctx(sqlRecords(db, full, dialect))));
  }

  /** Is this store used through records (the app declared a schema)? */
  get usesRecords(): boolean { return !!this.schema; }

  /** `once` on records: runs fn once per key, ever; a repeat gets the first result back. Works on every engine. */
  async onceRecords<T>(key: string, fn: (r: RecordsTx) => Promise<T>): Promise<T> {
    const read = (rec: Records) => rec.get('idempotency', key);
    try {
      return await this.records(async (r) => {
        const hit = await read(r.rec);
        if (hit) return hit.result as T;
        const out = await fn(r);
        await r.rec.insert('idempotency', { key, result: (out ?? null) as Value, created_at: new Date() });
        return out;
      });
    } catch (e) {
      if (e instanceof RecordConflict) { const hit = await this.records((r) => read(r.rec)); if (hit) return hit.result as T; }
      throw e;
    }
  }
  get engine() { return this.adapter.engine; }

  table(name: string): string {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`bad table name "${name}"`);
    return this.prefix + name;
  }

  /**
   * Runs `fn` once per key, ever: a repeat (a retried internal call, a redelivered request) gets the first result back
   * without running again. Result and key commit in the same transaction as `fn`'s changes. Results must be JSON.
   */
  async once<T>(key: string, fn: (t: Tx) => Promise<T>): Promise<T> {
    const table = this.table('idempotency');
    const stored = async () => this.adapter.tx(async (db) => (await db.query<{ result: unknown }>(`SELECT result FROM ${table} WHERE key = $1`, [key]))[0]);
    try {
      return await this.tx(async (t) => {
        const hit = (await t.db.query<{ result: unknown }>(`SELECT result FROM ${table} WHERE key = $1`, [key]))[0];
        if (hit) return (typeof hit.result === 'string' ? JSON.parse(hit.result) : hit.result) as T;
        const out = await fn(t);
        await t.db.execute(`INSERT INTO ${table} (key, result) VALUES ($1, $2)`, [key, JSON.stringify(out ?? null)]);
        return out;
      });
    } catch (e) {
      // the same key ran at the same moment elsewhere and won: return its result
      if (this.adapter.isUniqueViolation(e)) { const hit = await stored(); if (hit) return (typeof hit.result === 'string' ? JSON.parse(hit.result) : hit.result) as T; }
      throw e;
    }
  }

  tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
    return this.adapter.tx((db) => fn({
      db, tenantId: this.tenantId,
      table: (n) => this.table(n),
      publish: (type, payload) => writeOutbox(db, this.prefix, this.tenantId, type, payload, this.emits)
    }));
  }
}

/** Stores without SQL (Google Sheets, MongoDB): records transactions and schema migrations are their own. */
export interface RecordsNative extends EngineAdapter {
  recordsTx<T>(schema: Schema, fn: (r: Records) => Promise<T>): Promise<T>;
  migrateRecords(schema: Schema, tenantId: string): Promise<{ version: number; applied: number[] }>;
}
export const isRecordsNative = (a: EngineAdapter): a is RecordsNative => typeof (a as Partial<RecordsNative>).recordsTx === 'function' && typeof (a as Partial<RecordsNative>).migrateRecords === 'function';
/** The SQL dialect of an engine (undefined: not a SQL engine). */
export function dialectFor(engine: StoreConfig['engine']): SqlDialect | undefined {
  return engine === 'postgres' ? postgresDialect : engine === 'mysql' ? mysqlDialect : engine === 'mssql' ? mssqlDialect : undefined;
}

export function defaultAdapterFor(cfg: StoreConfig): EngineAdapter {
  if (cfg.engine === 'postgres') return new PostgresAdapter(cfg.connection as string);
  if (cfg.engine === 'mysql') return new MySqlAdapter(cfg.connection as string);
  if (cfg.engine === 'mssql') return new MssqlAdapter(cfg.connection as string | MssqlConnection);
  throw new HttpError(501, 'engine_not_available', `${cfg.engine} stores are not supported yet.`);
}

/** The adapter migrations run with: the store's migrator login (table owner) when it has one, used once and closed. */
export function defaultMigratorFor(cfg: StoreConfig): EngineAdapter | undefined {
  if (!cfg.migrator) return undefined;
  if (cfg.engine === 'postgres') return new PostgresAdapter(cfg.migrator as string, { max: 1 });
  if (cfg.engine === 'mysql') return new MySqlAdapter(cfg.migrator as string, { max: 1 });
  if (cfg.engine === 'mssql') return new MssqlAdapter(cfg.migrator as string | MssqlConnection, { max: 1 });
  throw new HttpError(501, 'engine_not_available', `${cfg.engine} stores are not supported yet.`);
}

export const staticResolver = (fn: (tenantId: string) => StoreConfig | Promise<StoreConfig>): StoreResolver => ({ resolve: async (tid) => fn(tid) });

export interface StoreManagerOptions {
  manifest: Pick<AppManifest, 'slug' | 'tablePrefix' | 'engines' | 'events'>;
  resolver: StoreResolver;
  migrationsDir: string;
  /** Open adapters (pools) kept at once; least recently used is closed beyond this. */
  maxStores?: number;
  adapterFor?: (cfg: StoreConfig) => EngineAdapter;
  migratorFor?: (cfg: StoreConfig) => EngineAdapter | undefined;
  /** The app's records schema (R1). When given, the store's tables come from it (no SQL migration files). */
  schema?: Schema;
  /** Google Sheets stores: cache and size limits, and the HTTP client options (tests pass a fake Google). */
  sheets?: { cacheTtlMs?: number; maxRowsPerTab?: number; now?: () => number };
  sheetsClient?: import('../records/sheets-client.js').SheetsClientOptions;
}

/**
 * Routes each tenant to its store for this app, keeps a bounded LRU of adapters (one per store, shared by tenants
 * only if core says so), and migrates a store the first time this process opens it.
 */
export class StoreManager {
  private adapters = new Map<string, EngineAdapter>();
  private ready = new Map<string, Promise<void>>();
  private migrations = new Map<string, Promise<Migration[]>>();
  private seen = new Set<string>();
  /** which workspaces use each open store (a store is closed by `forget` only when no other workspace uses it) */
  private users = new Map<string, Set<string>>();
  private readonly emits: ReadonlySet<string>;

  constructor(private readonly o: StoreManagerOptions) { this.emits = new Set(o.manifest.events.emits); }

  /** Tenants this process has served; the outbox poller drains these. */
  tenants(): string[] { return [...this.seen]; }

  // R9 moves: while a workspace's data is copied to a new store, its requests wait (503) so nothing is written to the old one
  private blocked = new Map<string, string>();
  private moves = new Map<string, { tenantId: string; state: 'running' | 'done' | 'failed'; report?: CopyReport; error?: { code: string; message: string } }>();

  async forTenant(tenantId: string): Promise<TenantStore> {
    if (this.blocked.has(tenantId)) throw new HttpError(503, 'datastore_moving', 'Your data is being moved to a new database. Try again in a minute.', { retryAfterSeconds: 30 });
    return this.open(tenantId, await this.o.resolver.resolve(tenantId, this.o.manifest.slug));
  }

  /**
   * Copy this workspace's records to the store core named for move `moveId`, verify, and keep the workspace waiting until
   * core switches (`switched`) or the move fails. Runs in the background; `moveStatus` reports. One move at a time per workspace.
   */
  startMove(tenantId: string, moveId: string): { state: 'running' } {
    if (!this.o.schema) throw new HttpError(422, 'move_not_supported', 'This app cannot move its data yet.');
    if (!this.o.resolver.resolveMove) throw new HttpError(501, 'move_not_supported', 'Moving data is not available here.');
    if (this.blocked.has(tenantId)) throw new HttpError(409, 'move_running', 'A move is already running for this workspace.');
    this.blocked.set(tenantId, moveId);
    this.moves.set(moveId, { tenantId, state: 'running' });
    void (async () => {
      try {
        const src = await this.open(tenantId, await this.o.resolver.resolve(tenantId, this.o.manifest.slug));
        const target = await this.o.resolver.resolveMove!(tenantId, this.o.manifest.slug, moveId);
        if (target.engine === 'sheets') throw new HttpError(422, 'move_target_not_supported', 'Data can be moved into a database, not into a Google Sheet.');
        const dst = await this.open(tenantId, target);
        this.moves.set(moveId, { tenantId, state: 'done', report: await copyRecords(src, dst, this.o.schema!) });   // still waiting for `switched`
      } catch (e) {
        const err = e instanceof HttpError ? { code: e.code, message: e.message } : { code: 'move_failed', message: 'The copy failed; nothing was switched. Try again.' };
        this.moves.set(moveId, { tenantId, state: 'failed', error: err });
        this.blocked.delete(tenantId);
      }
    })();
    return { state: 'running' };
  }
  moveStatus(moveId: string) { return this.moves.get(moveId) ?? { state: 'unknown' as const }; }
  /** Core switched the workspace to the new store (or gave up): forget the old one and let requests through again. */
  switched(tenantId: string): void { this.o.resolver.forget?.(tenantId); this.blocked.delete(tenantId); }

  /**
   * The workspace no longer has this app (it removed the app, or the workspace was deleted): stop polling it, drop its
   * cached store settings and close its database connection unless another workspace shares it. If the workspace comes
   * back, its next request opens everything again.
   */
  async forget(tenantId: string): Promise<void> {
    this.seen.delete(tenantId);
    this.o.resolver.forget?.(tenantId);
    for (const [storeId, ws] of [...this.users]) {
      if (!ws.delete(tenantId)) continue;
      this.ready.delete(`${storeId}:${tenantId}`);
      if (ws.size) continue;
      this.users.delete(storeId);
      const a = this.adapters.get(storeId);
      this.adapters.delete(storeId);
      for (const k of [...this.ready.keys()]) if (k.startsWith(`${storeId}:`)) this.ready.delete(k);
      await a?.close().catch(() => {});
    }
  }

  private async open(tenantId: string, cfg: StoreConfig): Promise<TenantStore> {
    const { slug, tablePrefix, engines } = this.o.manifest;
    void slug;
    if (!engines.includes(cfg.engine)) throw new HttpError(422, 'engine_not_supported', `This app cannot use a ${cfg.engine} store. Supported: ${engines.join(', ')}.`);
    const adapter = this.adapter(cfg, tenantId);
    const key = `${cfg.id}:${tenantId}`;
    let r = this.ready.get(key);
    if (!r && isRecordsNative(adapter)) {
      // a Google Sheet (tabs, one atomic batchUpdate per step) or MongoDB (collections and indexes): from the records schema
      if (!this.o.schema) throw new HttpError(422, 'engine_not_supported', `This app cannot keep its data in ${adapter.engine === 'sheets' ? 'a Google Sheet' : 'MongoDB'} yet.`);
      r = adapter.migrateRecords(this.o.schema, tenantId).then(() => {});
      this.ready.set(key, r);
      r.catch(() => this.ready.delete(key));
    }
    if (!r) {
      // DDL runs with the migrator login when the store has one (the runtime login may only read and write rows)
      r = this.migrationsFor(cfg.engine).then(async (migrations) => {
        const migrator = (this.o.migratorFor ?? defaultMigratorFor)(cfg);
        try { await migrate(migrator ?? adapter, { prefix: tablePrefix, tenantId, migrations }); }
        finally { if (migrator) await migrator.close(); }
      });
      this.ready.set(key, r);
      r.catch(() => this.ready.delete(key));   // retried on the next request
    }
    await r;
    this.seen.add(tenantId);
    let u = this.users.get(cfg.id); if (!u) this.users.set(cfg.id, u = new Set()); u.add(tenantId);
    return new TenantStore(tenantId, tablePrefix, adapter, this.emits, this.o.schema);
  }

  /**
   * The stores this process has open: breaker state and the last result (never connection details). `probe` runs a
   * SELECT 1 through each breaker first, which also closes a circuit whose database is back.
   */
  async health(probe = false): Promise<{ storeId: string; health: StoreHealth | Omit<StoreHealth, 'ok' | 'latencyMs'> }[]> {
    return Promise.all([...this.adapters.entries()].map(async ([storeId, a]) => ({ storeId, health: probe ? await a.health() : a.status() })));
  }

  /** Probes every open store regularly (default every 30 s); a recovered database is noticed without waiting for a user. */
  startHealthMonitor(everyMs = 30_000, onResult?: (r: { storeId: string; health: StoreHealth }) => void): () => void {
    let busy = false;
    const t = setInterval(() => {
      if (busy) return; busy = true;
      this.health(true).then((rs) => { for (const r of rs) onResult?.(r as { storeId: string; health: StoreHealth }); }).catch(() => {}).finally(() => { busy = false; });
    }, everyMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  async close(): Promise<void> {
    const all = [...this.adapters.values()];
    this.adapters.clear(); this.ready.clear(); this.users.clear();
    await Promise.all(all.map((a) => a.close()));
  }

  private adapter(cfg: StoreConfig, tenantId: string): EngineAdapter {
    const hit = this.adapters.get(cfg.id);
    if (hit) { this.adapters.delete(cfg.id); this.adapters.set(cfg.id, hit); return hit; }   // LRU touch
    const a = cfg.engine === 'sheets' && !this.o.adapterFor
      ? new SheetsStore({ prefix: this.o.manifest.tablePrefix, ...this.o.sheets,
          // the access token comes from core each time it is needed (core refreshes it; the resolver caches it briefly)
          client: new SheetsClient(async () => {
            const c = (await this.o.resolver.resolve(tenantId, this.o.manifest.slug)).connection as { spreadsheetId: string; accessToken: string };
            return { spreadsheetId: c.spreadsheetId, accessToken: c.accessToken };
          }, this.o.sheetsClient) })
      : cfg.engine === 'mongodb' && !this.o.adapterFor
        ? new MongoStore(cfg.connection as string | MongoConnection, { prefix: this.o.manifest.tablePrefix })
        : (this.o.adapterFor ?? defaultAdapterFor)(cfg);
    this.adapters.set(cfg.id, a);
    while (this.adapters.size > (this.o.maxStores ?? 50)) {
      const [oldId, old] = this.adapters.entries().next().value as [string, EngineAdapter];
      this.adapters.delete(oldId); this.users.delete(oldId);
      for (const k of [...this.ready.keys()]) if (k.startsWith(`${oldId}:`)) this.ready.delete(k);
      void old.close();
    }
    return a;
  }

  private migrationsFor(engine: StoreConfig['engine']): Promise<Migration[]> {
    let m = this.migrations.get(engine);
    if (!m) {
      const schema = this.o.schema;
      if (schema && schema.prefix !== this.o.manifest.tablePrefix) throw new Error(`schema prefix "${schema.prefix}" differs from the manifest's "${this.o.manifest.tablePrefix}"`);
      const d = dialectFor(engine);
      m = schema && d ? Promise.resolve(schemaMigrations(schema, d)) : loadMigrations(this.o.migrationsDir, engine);
      this.migrations.set(engine, m);
    }
    return m;
  }
}
