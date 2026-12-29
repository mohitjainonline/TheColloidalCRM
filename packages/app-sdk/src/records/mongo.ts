import { Decimal128, MongoClient, type ClientSession, type Document, type Filter, type MongoClientOptions, type Sort } from 'mongodb';
import { HttpError, datastoreUnavailable } from '../errors.js';
import type { Db, EngineAdapter, StoreHealth } from '../store/types.js';
import { RecordConflict, condOf, type Records, type Row, type Value, type Where } from './api.js';
import { withBookkeeping } from './bookkeeping.js';
import { tableOf, type Column, type ColType, type Schema, type Table } from './schema.js';

/**
 * MongoDB as a records store (D-Any phase 5, D-Mongo). One store = one database; each table of the app's records schema
 * is a collection `<prefix><table>` whose documents carry the key as `_id` and every column as a field (null kept).
 * Types: decimal = Decimal128 (exact sums and increments, read back at the column's scale), timestamp = BSON date,
 * date = 'YYYY-MM-DD' text (sorts and compares by day), json = the value embedded, bool, int, text.
 *
 * Transactions need a replica set (MongoDB Atlas is one, also M0; a self-hosted server can run as a one-member replica
 * set). A single server is refused on connect with a clear message. Every records transaction is a MongoDB transaction
 * (snapshot reads, majority writes); a write conflict with another transaction is retried (the whole callback, a few
 * times), which is also how `lock(name)` serialises work: it writes one document per name in `<prefix>_locks`.
 * Unique keys are unique indexes (nullable columns: partial indexes, so several rows may leave them empty). `contains` is
 * a case-insensitive regular expression of the escaped text; `startsWith` an anchored one.
 * Migrations: collections and indexes per schema step, versions in `<prefix>schema_version`, the owner in
 * `<prefix>store_owner` (same rule as SQL: one workspace per database).
 */
export interface MongoConnection {
  hosts: { host: string; port: number; pinAddress?: string }[];
  database: string; user: string; password: string;
  tlsMode?: 'verify' | 'require'; plaintext?: boolean;
  replicaSet?: string; authSource?: string; connectTimeout?: number;
}

const BSON_TYPE: Record<ColType, string> = { uuid: 'string', text: 'string', date: 'string', int: 'number', decimal: 'decimal', bool: 'bool', timestamp: 'date', json: 'object' };
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const pad2 = (n: number) => String(n).padStart(2, '0');
const dayOf = (v: unknown): string => v instanceof Date ? `${v.getUTCFullYear()}-${pad2(v.getUTCMonth() + 1)}-${pad2(v.getUTCDate())}` : String(v).slice(0, 10);

/** A decimal text at exactly `scale` places, rounded half away from zero (like numeric(18,s)); accepts 1.5E+3 forms. */
export function atScale(raw: string, scale: number): string {
  let s = raw.trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return s;
  const neg = m[1] === '-';
  let digits = (m[2] || '') + (m[3] || ''); let point = (m[2] || '').length + Number(m[4] ?? 0);
  if (point < 0) { digits = '0'.repeat(-point) + digits; point = 0; }
  if (digits.length < point) digits += '0'.repeat(point - digits.length);
  let int = digits.slice(0, point) || '0'; let frac = digits.slice(point);
  if (frac.length > scale) {
    const up = Number(frac[scale]) >= 5;
    frac = frac.slice(0, scale);
    if (up) {
      const all = (int + frac).split('').map(Number);
      let i = all.length - 1;
      for (; i >= 0; i--) { if (all[i]! < 9) { all[i]!++; break; } all[i] = 0; }
      const joined = (i < 0 ? '1' : '') + all.join('');
      int = joined.slice(0, joined.length - scale) || '0'; frac = joined.slice(joined.length - scale);
    }
  }
  frac = (frac + '0'.repeat(scale)).slice(0, scale);
  int = int.replace(/^0+(?=\d)/, '');
  const zero = /^0*$/.test(int + frac);
  s = `${neg && !zero ? '-' : ''}${int}${scale ? `.${frac}` : ''}`;
  return s;
}

function write(c: Column, v: Value | undefined): unknown {
  if (v === null || v === undefined) return null;
  switch (c.type) {
    case 'decimal': return Decimal128.fromString(atScale(String(v), c.scale));
    case 'int': return Number(v);
    case 'bool': return !!v;
    case 'timestamp': return v instanceof Date ? v : new Date(String(v));
    case 'date': return dayOf(v);
    case 'json': return v;
    default: return String(v);
  }
}
function read(c: Column, v: unknown): Value {
  if (v === null || v === undefined) return null;
  switch (c.type) {
    case 'decimal': return atScale(String(v), c.scale);
    case 'int': return Number(v);
    case 'bool': return v === true;
    case 'timestamp': return v instanceof Date ? v : new Date(String(v));
    case 'date': return dayOf(v);
    case 'json': return v as Value;
    default: return String(v);
  }
}

const isNetworkError = (e: unknown) => {
  const x = e as { name?: string; code?: number } | null;
  return /^(MongoServerSelectionError|MongoNetworkError|MongoNetworkTimeoutError|MongoTopologyClosedError|MongoNotConnectedError)$/.test(x?.name ?? '') || x?.code === 18;
};
const hasLabel = (e: unknown, label: string) => typeof (e as { hasErrorLabel?: unknown } | null)?.hasErrorLabel === 'function' && (e as { hasErrorLabel(l: string): boolean }).hasErrorLabel(label);
const isDuplicate = (e: unknown) => (e as { code?: number } | null)?.code === 11000;

/** One operation at a time in a transaction (app code may start several at once; a session runs one). */
function serialised(r: Records): Records {
  let queue: Promise<unknown> = Promise.resolve();
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(r) as [string, (...a: unknown[]) => Promise<unknown>][]) {
    out[k] = (...a: unknown[]) => { const next = queue.then(() => f(...a)); queue = next.catch(() => {}); return next; };
  }
  return out as unknown as Records;
}

export const NOT_REPLICA_SET = 'Your MongoDB runs as a single server. One keeps every change in a transaction, and MongoDB offers transactions only on a replica set: use MongoDB Atlas (every Atlas cluster, also the free one, is a replica set), or start your server as a one-member replica set (mongod --replSet rs0, then rs.initiate() once).';

/** Driver options for a connection core handed over (pinned addresses: we connect only to the checked ones). */
export function mongoClientFor(c: string | MongoConnection, o: { max?: number } = {}): { uri: string; options: MongoClientOptions; database: string } {
  const base: MongoClientOptions = { maxPoolSize: o.max ?? 3, minPoolSize: 0, serverSelectionTimeoutMS: 5_000, connectTimeoutMS: 5_000, socketTimeoutMS: 20_000, retryWrites: true, appName: 'One' };
  if (typeof c === 'string') {
    const u = new URL(c);
    return { uri: c, options: base, database: u.pathname.slice(1) || 'test' };
  }
  const hosts = c.hosts.map((h) => `${h.host.includes(':') ? `[${h.host}]` : h.host}:${h.port}`).join(',');
  const uri = `mongodb://${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}@${hosts}/${encodeURIComponent(c.database)}`;
  const pins = new Map(c.hosts.filter((h) => h.pinAddress).map((h) => [h.host.toLowerCase(), h.pinAddress!]));
  const options: MongoClientOptions = {
    ...base, authSource: c.authSource ?? 'admin', ...(c.replicaSet ? { replicaSet: c.replicaSet } : {}),
    tls: !c.plaintext, ...(c.tlsMode === 'require' ? { tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true } : {}),
    connectTimeoutMS: c.connectTimeout ?? 5_000
  };
  if (pins.size) {
    // every host name resolves to the address core checked; a member we were not told about is refused
    (options as Record<string, unknown>).lookup = (host: string, opts: { all?: boolean } | ((...a: unknown[]) => void), cb?: (...a: unknown[]) => void) => {
      const done = (typeof opts === 'function' ? opts : cb)!;
      const ip = pins.get(host.toLowerCase());
      if (!ip) return done(Object.assign(new Error(`host ${host} was not checked`), { code: 'ENOTFOUND' }));
      const family = ip.includes(':') ? 6 : 4;
      if (typeof opts === 'object' && opts?.all) done(null, [{ address: ip, family }]); else done(null, ip, family);
    };
  }
  return { uri, options, database: c.database };
}

/** Is the server a replica set member or a sharded cluster (transactions possible)? */
export async function mongoSupportsTransactions(client: MongoClient): Promise<boolean> {
  const h = await client.db('admin').command({ hello: 1 });
  return !!h.setName || h.msg === 'isdbgrid';
}

export class MongoStore implements EngineAdapter {
  readonly engine = 'mongodb' as const;
  readonly skipLocked = '';
  private client: MongoClient;
  private readonly database: string;
  private ready: Promise<MongoClient> | undefined;
  private failures = 0; private openUntil = 0; private cooldown = 30_000;
  private lastOkAt: number | null = null; private lastFailAt: number | null = null; private latencyMs: number | null = null;

  constructor(connection: string | MongoConnection, private readonly o: { prefix: string; max?: number }) {
    const c = mongoClientFor(connection, { max: o.max });
    this.client = new MongoClient(c.uri, c.options);
    this.database = c.database;
  }

  get state(): StoreHealth['state'] { return this.failures < 3 ? 'closed' : Date.now() < this.openUntil ? 'open' : 'half_open'; }
  private ok(ms: number) { this.failures = 0; this.cooldown = 30_000; this.openUntil = 0; this.lastOkAt = Date.now(); this.latencyMs = ms; }
  private failed() {
    this.failures++; this.lastFailAt = Date.now();
    if (this.failures > 3) this.cooldown = Math.min(this.cooldown * 2, 5 * 60_000);
    if (this.failures >= 3) this.openUntil = Date.now() + this.cooldown;
  }

  /** Connects once (and checks for a replica set); afterwards the driver keeps the pool. */
  private async connect(): Promise<MongoClient> {
    if (this.state === 'open') throw new HttpError(503, 'datastore_unavailable', 'Your database is not reachable right now. Try again in a minute.', { retryAfterSeconds: Math.ceil((this.openUntil - Date.now()) / 1000) });
    const t = Date.now();
    this.ready ??= (async () => {
      await this.client.connect();
      if (!(await mongoSupportsTransactions(this.client))) throw new HttpError(422, 'mongodb_not_replica_set', NOT_REPLICA_SET);
      return this.client;
    })();
    try { const c = await this.ready; this.ok(Date.now() - t); return c; }
    catch (e) {
      this.ready = undefined;
      if (isNetworkError(e)) { this.failed(); throw datastoreUnavailable(); }
      throw e;
    }
  }

  private coll(name: string) { return this.client.db(this.database).collection(this.o.prefix + name); }
  private get locks() { return this.client.db(this.database).collection<{ _id: string; n: number }>(`${this.o.prefix}_locks`); }

  /** One records transaction; a transient conflict re-runs it (up to 5 times). */
  async recordsTx<T>(schema: Schema, fn: (r: Records) => Promise<T>): Promise<T> {
    const client = await this.connect();
    for (let attempt = 1; ; attempt++) {
      const session = client.startSession();
      try {
        session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
        const out = await fn(serialised(this.records(session, schema)));
        for (let i = 0; ; i++) {
          try { await session.commitTransaction(); break; }
          catch (e) { if (hasLabel(e, 'UnknownTransactionCommitResult') && i < 3) continue; throw e; }
        }
        return out;
      } catch (e) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => {});
        if (hasLabel(e, 'TransientTransactionError') && attempt < 5) { await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 40 * attempt)); continue; }
        if (isNetworkError(e)) { this.failed(); throw datastoreUnavailable(); }
        throw e;
      } finally {
        await session.endSession().catch(() => {});
      }
    }
  }

  private records(session: ClientSession, schema: Schema): Records {
    const T = (name: string) => tableOf(schema, name);
    const C = (t: Table, name: string) => { const c = t.columns.find((x) => x.name === name); if (!c) throw new Error(`no column "${t.name}.${name}"`); return c; };
    const field = (t: Table, c: Column) => (c.name === t.key ? '_id' : c.name);
    const readDoc = (t: Table, d: Document): Row => Object.fromEntries(t.columns.map((c) => [c.name, read(c, d[field(t, c)])]));
    const filter = (t: Table, w: Where | undefined): Filter<Document> => {
      const f: Record<string, unknown> = {};
      for (const [k, cond] of Object.entries(w ?? {})) {
        const c = C(t, k); const name = field(t, c);
        const { op, v } = condOf(cond);
        if (op === 'eq') f[name] = v === null ? null : write(c, v as Value);
        else if (op === 'ne') f[name] = { $ne: v === null ? null : write(c, v as Value) };
        else if (op === 'in') f[name] = { $in: (v as Value[]).map((x) => write(c, x)) };
        else if (op === 'startsWith') f[name] = { $regex: `^${escRe(String(v))}` };
        else if (op === 'contains') f[name] = { $regex: escRe(String(v)), $options: 'i' };
        else f[name] = { [`$${op}`]: write(c, v as Value) };
      }
      return f;
    };
    const sort = (t: Table, o?: [string, 'asc' | 'desc'][]): Sort | undefined => (o?.length ? Object.fromEntries(o.map(([k, dir]) => [field(t, C(t, k)), dir === 'desc' ? -1 : 1])) as Sort : undefined);
    const docOf = (t: Table, row: Row): Document => {
      const d: Document = {};
      for (const c of t.columns) d[field(t, c)] = write(c, row[c.name]);
      return d;
    };
    const conflict = (t: Table): never => { throw new RecordConflict(t.name, [t.key, ...t.unique.flat()]); };
    /** Is the key or a unique value of this row taken? (checked first: a failed write would end a MongoDB transaction) */
    const taken = async (t: Table, d: Document) => {
      const ors: Document[] = [{ _id: d._id }];
      for (const u of t.unique) {
        const cols = u.map((n) => C(t, n));
        if (cols.every((c) => d[field(t, c)] !== null && d[field(t, c)] !== undefined)) ors.push(Object.fromEntries(cols.map((c) => [field(t, c), d[field(t, c)]])));
      }
      return !!(await this.coll(t.name).findOne({ $or: ors }, { session, projection: { _id: 1 } }));
    };
    const find = async (t: Table, w: Where | undefined, o: { orderBy?: [string, 'asc' | 'desc'][]; limit?: number; offset?: number } = {}) => {
      if (o.limit !== undefined && Math.floor(o.limit) <= 0) return [];
      const cur = this.coll(t.name).find(filter(t, w), { session, sort: sort(t, o.orderBy), skip: o.offset ? Math.max(0, Math.floor(o.offset)) : undefined, limit: o.limit !== undefined ? Math.floor(o.limit) : undefined });
      return (await cur.toArray()).map((d) => readDoc(t, d));
    };
    return {
      async get(table, key) { const t = T(table); return (await find(t, { [t.key]: key }, { limit: 1 }))[0]; },
      find: (table, w, o) => find(T(table), w, o),
      count: async (table, w) => { const t = T(table); return this.coll(t.name).countDocuments(filter(t, w), { session }); },
      sum: async (table, column, w) => {
        const t = T(table); const c = C(t, column);
        if (c.type !== 'int' && c.type !== 'decimal') throw new Error(`sum: "${t.name}.${column}" is not a number column`);
        const r = await this.coll(t.name).aggregate([{ $match: filter(t, w) }, { $group: { _id: null, s: { $sum: `$${field(t, c)}` } } }], { session }).toArray();
        if (!r.length) return '0';
        return c.type === 'decimal' ? atScale(String(r[0]!.s), c.scale) : String(r[0]!.s);
      },
      insert: async (table, row) => {
        const t = T(table); const d = docOf(t, row);
        if (await taken(t, d)) conflict(t);
        try { await this.coll(t.name).insertOne(d, { session }); } catch (e) { if (isDuplicate(e)) conflict(t); throw e; }
      },
      insertIfAbsent: async (table, row) => {
        const t = T(table); const d = docOf(t, row);
        if (await taken(t, d)) return false;
        try { await this.coll(t.name).insertOne(d, { session }); return true; } catch (e) { if (isDuplicate(e)) return false; throw e; }
      },
      update: async (table, w, patch) => {
        const t = T(table); const set: Document = {}; const inc: Document = {};
        for (const [k, v] of Object.entries(patch)) {
          const c = C(t, k);
          if (c.name === t.key) {
            // a patch may repeat the row's own key (`update(t, { key: x }, { key: x, ... })`); changing a key is not supported (_id)
            if (w[t.key] !== undefined && condOf(w[t.key]!).op === 'eq' && String(write(c, condOf(w[t.key]!).v as Value)) === String(write(c, v as Value))) continue;
            throw new Error(`update: the key "${t.name}.${k}" cannot change on MongoDB`);
          }
          if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).length === 1 && 'inc' in v) {
            if (c.type !== 'int' && c.type !== 'decimal') throw new Error(`inc: "${t.name}.${k}" is not a number column`);
            const n = (v as { inc: number | string }).inc;
            inc[c.name] = c.type === 'decimal' ? Decimal128.fromString(atScale(String(n), c.scale)) : Number(n);
          } else set[c.name] = write(c, v as Value);
        }
        if (!Object.keys(set).length && !Object.keys(inc).length) return 0;
        try {
          const r = await this.coll(t.name).updateMany(filter(t, w), { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(inc).length ? { $inc: inc } : {}) }, { session });
          return r.matchedCount;
        } catch (e) { if (isDuplicate(e)) conflict(t); throw e; }
      },
      delete: async (table, w) => { const t = T(table); return (await this.coll(t.name).deleteMany(filter(t, w), { session })).deletedCount; },
      claim: (table, w, o) => find(T(table), w, { orderBy: o.orderBy, limit: o.limit }),
      lock: async (name) => { await this.locks.updateOne({ _id: name }, { $inc: { n: 1 } }, { upsert: true, session }); }
    };
  }

  // ------------------------------------------------------------------ migrations (the app's schema -> collections + indexes)
  /** Collections and indexes per schema step (each step recorded in `<prefix>schema_version`), and claims the store. */
  async migrateRecords(schema: Schema, tenantId: string): Promise<{ version: number; applied: number[] }> {
    const client = await this.connect();
    const db = client.db(this.database);
    const p = this.o.prefix;
    try {
      const have = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
      const full = withBookkeeping(schema);
      for (const name of [...[...full.tables.keys()].map((n) => p + n), `${p}schema_version`, `${p}_locks`])
        if (!have.has(name)) await db.createCollection(name).catch((e) => { if ((e as { code?: number }).code !== 48) throw e; });   // 48: exists (another replica won)
      await db.collection(`${p}outbox`).createIndex({ published_at: 1, _id: 1 }, { name: `${p}outbox_pending` });

      // the owner: one workspace per database (as on SQL)
      await this.recordsTx(full, async (r) => {
        const owner = (await r.find('store_owner', {}, { limit: 1 }))[0];
        if (!owner) await r.insert('store_owner', { tenant_id: tenantId });
        else if (owner.tenant_id !== tenantId) throw new HttpError(409, 'datastore_belongs_to_other', 'This database already holds this app\'s data for another workspace. Use a different database.');
      });

      const versions = db.collection<{ _id: number; name: string; applied_at: Date }>(`${p}schema_version`);
      const done = new Set((await versions.find({}).toArray()).map((v) => v._id));
      const applied: number[] = [];
      const ixName = (t: string, cols: string[], kind: 'uq' | 'ix') => `${p}${t}__${cols.join('_')}_${kind}`.slice(0, 60);
      for (const s of schema.steps) {
        if (done.has(s.version)) continue;
        const uniques: [string, string[]][] = [...Object.entries(s.tables ?? {}).flatMap(([n, d]) => (d.unique ?? []).map((u) => [n, u] as [string, string[]])), ...Object.entries(s.addUnique ?? {}).flatMap(([n, us]) => us.map((u) => [n, u] as [string, string[]]))];
        const indexes: [string, string[]][] = [...Object.entries(s.tables ?? {}).flatMap(([n, d]) => (d.index ?? []).map((x) => [n, x] as [string, string[]])), ...Object.entries(s.addIndex ?? {}).flatMap(([n, xs]) => xs.map((x) => [n, x] as [string, string[]]))];
        for (const [name, cols] of uniques) {
          const t = schema.tables.get(name)!;
          const cs = cols.map((n) => t.columns.find((c) => c.name === n)!);
          const key = Object.fromEntries(cs.map((c) => [c.name === t.key ? '_id' : c.name, 1]));
          const nullable = cs.filter((c) => c.nullable);
          await db.collection(p + name).createIndex(key, { name: ixName(name, cols, 'uq'), unique: true,
            ...(nullable.length ? { partialFilterExpression: Object.fromEntries(nullable.map((c) => [c.name, { $type: BSON_TYPE[c.type] }])) } : {}) });
        }
        for (const [name, cols] of indexes) {
          const t = schema.tables.get(name)!;
          await db.collection(p + name).createIndex(Object.fromEntries(cols.map((n) => [n === t.key ? '_id' : n, 1])), { name: ixName(name, cols, 'ix') });
        }
        try { await versions.insertOne({ _id: s.version, name: `${String(s.version).padStart(3, '0')}_schema_v${s.version}`, applied_at: new Date() }); applied.push(s.version); }
        catch (e) { if (!isDuplicate(e)) throw e; }
      }
      return { version: schema.steps.length, applied };
    } catch (e) {
      if (isNetworkError(e)) { this.failed(); throw datastoreUnavailable(); }
      throw e;
    }
  }

  // ------------------------------------------------------------------ EngineAdapter
  tx<T>(_fn: (db: Db) => Promise<T>): Promise<T> {
    return Promise.reject(new HttpError(501, 'engine_not_available', 'A MongoDB store has no SQL: this app must use the records API.'));
  }
  isUniqueViolation(e: unknown): boolean { return e instanceof RecordConflict || isDuplicate(e); }
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'> {
    return { state: this.state, consecutiveFailures: this.failures, lastOkAt: this.lastOkAt, lastFailAt: this.lastFailAt, lastLatencyMs: this.latencyMs };
  }
  async health(): Promise<StoreHealth> {
    const t = Date.now();
    try { const c = await this.connect(); await c.db(this.database).command({ ping: 1 }); return { ok: true, latencyMs: Date.now() - t, ...this.status() }; }
    catch { return { ok: false, latencyMs: null, ...this.status() }; }
  }
  async close(): Promise<void> { this.ready = undefined; await this.client.close().catch(() => {}); }
}
