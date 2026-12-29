import { HttpError } from '../errors.js';
import type { EngineAdapter, Db, StoreHealth } from '../store/types.js';
import { META_TAB, planMigration, type SheetsMigration, type SheetsState } from '../store/sheets-layout.js';
import { RecordConflict, condOf, type Cond, type FindOptions, type Patch, type Records, type Row, type Value, type Where } from './api.js';
import { tableOf, type Column, type Schema, type Table } from './schema.js';
import { SheetsClient } from './sheets-client.js';

/**
 * Google Sheets engine for the records API (R2), "small-shop mode" (docs/byodb-design.md section 9):
 * - ONE writer per spreadsheet in this process (a lock): transactions run one after the other;
 * - the app's tabs are cached in memory (re-read after `cacheTtlMs`, so a hand edit shows up within a minute);
 * - a transaction works on a copy of the cache; at the end ALL its changes go to Google in ONE spreadsheets.batchUpdate
 *   (applied atomically by Google). Only when Google accepted it does the copy become the cache; on any error nothing
 *   is written and the cache is unchanged (= rollback);
 * - unique keys are checked in memory (the single writer makes that sound), with SQL's meaning (NULLs never clash);
 * - size caps: a tab may hold `maxRowsPerTab` records; above that a write is refused with 507 (move to a database);
 *   status() reports the fullest tab so the app can warn from 70 %.
 * Cells are always written as text (exact decimals, no auto-formatting, a value starting with "=" is never a formula).
 * Run ONE replica of an app per Sheets store: the lock is per process (documented limit of the starter mode).
 */
export interface SheetsStoreOptions { client: SheetsClient; prefix: string; cacheTtlMs?: number; maxRowsPerTab?: number; now?: () => number }

interface Rec { ri: number | null; raw: string[]; v: Row; dirty: boolean }
interface TabCache { title: string; sheetId: number; header: string[]; rows: Rec[]; lastRow: number }

const encode = (c: Column, v: Value): string => {
  if (v === null || v === undefined) return '';
  switch (c.type) {
    case 'timestamp': return (v instanceof Date ? v : new Date(String(v))).toISOString();
    case 'date': return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
    case 'json': return JSON.stringify(v);
    case 'bool': return v ? 'true' : 'false';
    case 'int': return String(Math.trunc(Number(v)));
    default: return String(v);
  }
};
const decode = (c: Column, s: string | undefined): Value => {
  if (s === undefined || s === '') return c.nullable ? null : c.type === 'text' ? '' : null;
  switch (c.type) {
    case 'int': return Number(s);
    case 'bool': return s === 'true' || s === 'TRUE';
    case 'timestamp': return new Date(s);
    case 'json': try { return JSON.parse(s) as Value; } catch { return s; }
    default: return s;
  }
};

// exact decimal arithmetic on strings (scale digits), never floats
const toScaled = (v: Value, scale: number): bigint => {
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(String(v ?? '0').trim());
  if (!m) throw new Error(`not a number: ${String(v)}`);
  const frac = ((m[3] ?? '') + '0'.repeat(scale)).slice(0, scale);
  const n = BigInt((m[2] || '0') + frac);
  return m[1] === '-' ? -n : n;
};
const fromScaled = (n: bigint, scale: number): string => {
  const neg = n < 0n; const s = (neg ? -n : n).toString().padStart(scale + 1, '0');
  return `${neg ? '-' : ''}${scale ? `${s.slice(0, -scale)}.${s.slice(-scale)}` : s}`;
};

/** SQL-like comparison of two values of one column (null handled by callers). */
function compare(c: Column, a: Value, b: Value): number {
  switch (c.type) {
    case 'int': return Number(a) - Number(b);
    case 'decimal': { const x = toScaled(a, 12), y = toScaled(b, 12); return x < y ? -1 : x > y ? 1 : 0; }
    case 'timestamp': return (a instanceof Date ? a.getTime() : new Date(String(a)).getTime()) - (b instanceof Date ? b.getTime() : new Date(String(b)).getTime());
    case 'bool': return Number(!!a) - Number(!!b);
    case 'json': return JSON.stringify(a) === JSON.stringify(b) ? 0 : 1;
    default: return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }
}
const isNull = (v: Value | undefined) => v === null || v === undefined;

function matches(t: Table, row: Row, where?: Where): boolean {
  for (const [k, cond] of Object.entries(where ?? {})) {
    const c = t.columns.find((x) => x.name === k);
    if (!c) throw new Error(`no column "${t.name}.${k}"`);
    const v = row[k] ?? null; const { op, v: w } = condOf(cond as Cond);
    if (op === 'eq') { if (w === null ? !isNull(v) : isNull(v) || compare(c, v, w as Value) !== 0) return false; continue; }
    if (op === 'ne') { if (w === null ? isNull(v) : !isNull(v) && compare(c, v, w as Value) === 0) return false; continue; }
    if (op === 'in') { if (isNull(v) || !(w as Value[]).some((x) => !isNull(x) && compare(c, v, x) === 0)) return false; continue; }
    if (isNull(v)) return false;
    if (op === 'contains') { if (!String(v).toLowerCase().includes(String(w).toLowerCase())) return false; continue; }
    if (op === 'startsWith') { if (!String(v).startsWith(String(w))) return false; continue; }
    const r = compare(c, v, w as Value);
    if ((op === 'lt' && !(r < 0)) || (op === 'lte' && !(r <= 0)) || (op === 'gt' && !(r > 0)) || (op === 'gte' && !(r >= 0))) return false;
  }
  return true;
}

export class SheetsStore implements EngineAdapter {
  readonly engine = 'sheets' as const;
  readonly skipLocked = '';
  private cache = new Map<string, TabCache>();   // by tab title
  private loadedAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private failures = 0; private lastOkAt: number | null = null; private lastFailAt: number | null = null;
  private readonly ttl: number; private readonly maxRows: number; private readonly now: () => number;

  constructor(private readonly o: SheetsStoreOptions) {
    this.ttl = o.cacheTtlMs ?? 60_000; this.maxRows = o.maxRowsPerTab ?? 20_000; this.now = o.now ?? Date.now;
  }

  /** One at a time (the single writer). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async track<T>(fn: () => Promise<T>): Promise<T> {
    try { const r = await fn(); this.failures = 0; this.lastOkAt = this.now(); return r; }
    catch (e) { if (e instanceof HttpError && e.status >= 500) { this.failures++; this.lastFailAt = this.now(); } throw e; }
  }

  /** Reads this app's tabs (and _meta) into the cache. */
  private async load(): Promise<void> {
    const tabs = (await this.o.client.tabs()).filter((t) => t.title === META_TAB || t.title.startsWith(this.o.prefix));
    const data = await this.o.client.read(tabs.map((t) => t.title));
    const next = new Map<string, TabCache>();
    for (const t of tabs) {
      const rows = data.get(t.title) ?? [];
      const header = rows[0] ?? [];
      next.set(t.title, { title: t.title, sheetId: t.sheetId, header, lastRow: rows.length - 1,
        rows: rows.slice(1).map((raw, i) => ({ ri: i + 1, raw, v: {}, dirty: false })).filter((r) => r.raw.some((x) => x !== '')) });
    }
    this.cache = next; this.loadedAt = this.now();
  }
  private async fresh() { if (!this.loadedAt || this.now() - this.loadedAt > this.ttl) await this.load(); }

  // ------------------------------------------------------------------ migrations (the app's schema -> tabs)
  /** Applies the schema's steps as tabs (one atomic batchUpdate each, _meta row included) and claims the store. */
  async migrateRecords(schema: Schema, tenantId: string): Promise<{ version: number; applied: number[] }> {
    return this.serial(() => this.track(async () => {
      await this.load();
      const applied: number[] = [];
      for (const m of sheetsMigrations(schema)) {
        const state: SheetsState = {
          tabs: [...this.cache.values()].map((t) => ({ title: t.title, sheetId: t.sheetId, columns: t.header })),
          applied: (this.cache.get(META_TAB)?.rows ?? []).map((r) => ({ prefix: r.raw[0] ?? '', version: Number(r.raw[1]) }))
        };
        const req = planMigration(state, m, schema.prefix, new Date(this.now()));
        if (!req) continue;
        await this.o.client.batchUpdate(req);
        applied.push(m.version);
        await this.load();
      }
      const owner = this.cache.get(`${schema.prefix}store_owner`);
      const who = owner?.rows[0]?.raw[0];
      if (who && who !== tenantId) throw new HttpError(409, 'datastore_belongs_to_other', 'This Google Sheet already holds this app\'s data for another workspace. Connect a different one.');
      if (!who && owner) await this.o.client.batchUpdate([{ appendCells: { sheetId: owner.sheetId, rows: [{ values: [{ userEnteredValue: { stringValue: tenantId } }] }], fields: 'userEnteredValue' } }]);
      if (!who) await this.load();
      return { version: schema.version, applied };
    }));
  }

  // ------------------------------------------------------------------ transactions on records
  /** A transaction on the records of `schema` (app tables + bookkeeping): see the class comment. */
  recordsTx<T>(schema: Schema, fn: (rec: Records) => Promise<T>): Promise<T> {
    return this.serial(() => this.track(async () => {
      await this.fresh();
      const work = new Map<string, { tab: TabCache; t: Table; rows: Rec[]; deleted: number[]; touched: boolean }>();
      const open = (name: string) => {
        let w = work.get(name);
        if (w) return w;
        const t = tableOf(schema, name);
        const tab = this.cache.get(schema.prefix + name);
        if (!tab) throw new HttpError(503, 'datastore_unavailable', `The tab "${schema.prefix + name}" is missing from this app's Google Sheet. Connect the sheet again or contact support.`);
        for (const c of t.columns) if (!tab.header.includes(c.name)) throw new HttpError(503, 'datastore_unavailable', `The column "${c.name}" is missing from the tab "${tab.title}".`);
        const rows = tab.rows.map((r) => ({ ...r, v: Object.fromEntries(t.columns.map((c) => [c.name, decode(c, r.raw[tab.header.indexOf(c.name)])])) }));
        w = { tab, t, rows, deleted: [], touched: false };
        work.set(name, w);
        return w;
      };
      const unique = (w: ReturnType<typeof open>, row: Row, self?: Rec) => {
        for (const cols of [[w.t.key], ...w.t.unique]) {
          if (cols.some((k) => isNull(row[k]))) continue;
          const clash = w.rows.some((r) => r !== self && cols.every((k) => !isNull(r.v[k]) && compare(w.t.columns.find((c) => c.name === k)!, r.v[k]!, row[k]!) === 0));
          if (clash) return cols;
        }
        return null;
      };
      const complete = (t: Table, row: Row): Row => {
        const out: Row = {};
        for (const c of t.columns) {
          const v = row[c.name];
          if (isNull(v) && !c.nullable) throw new Error(`${t.name}.${c.name} is required`);
          out[c.name] = isNull(v) ? null : v!;
        }
        return out;
      };
      const sorted = (w: ReturnType<typeof open>, rows: Rec[], o?: FindOptions['orderBy']) => {
        if (!o?.length) return rows;
        return [...rows].sort((a, b) => {
          for (const [k, dir] of o) {
            const c = w.t.columns.find((x) => x.name === k)!;
            const x = a.v[k] ?? null, y = b.v[k] ?? null;
            if (isNull(x) && isNull(y)) continue;
            const r = isNull(x) ? 1 : isNull(y) ? -1 : compare(c, x!, y!);   // nulls last ascending, first descending (as Postgres)
            if (r !== 0) return dir === 'desc' ? -r : r;
          }
          return 0;
        });
      };
      const page = <X>(xs: X[], o?: { limit?: number; offset?: number }) => xs.slice(o?.offset ?? 0, o?.limit !== undefined ? (o.offset ?? 0) + o.limit : undefined);

      const rec: Records = {
        async get(table, key) { const w = open(table); const r = w.rows.find((x) => !isNull(x.v[w.t.key]) && compare(w.t.columns.find((c) => c.name === w.t.key)!, x.v[w.t.key]!, key) === 0); return r ? { ...r.v } : undefined; },
        async find(table, where, o) { const w = open(table); return page(sorted(w, w.rows.filter((r) => matches(w.t, r.v, where)), o?.orderBy), o).map((r) => ({ ...r.v })); },
        async count(table, where) { const w = open(table); return w.rows.filter((r) => matches(w.t, r.v, where)).length; },
        async sum(table, column, where) {
          const w = open(table); const c = w.t.columns.find((x) => x.name === column);
          if (!c || (c.type !== 'int' && c.type !== 'decimal')) throw new Error(`sum: "${table}.${column}" is not a number column`);
          const scale = c.type === 'decimal' ? c.scale : 0;
          return fromScaled(w.rows.filter((r) => matches(w.t, r.v, where) && !isNull(r.v[column])).reduce((s, r) => s + toScaled(r.v[column]!, scale), 0n), scale);
        },
        async insert(table, row) {
          const w = open(table); const full = complete(w.t, row);
          const clash = unique(w, full);
          if (clash) throw new RecordConflict(w.t.name, clash);
          w.rows.push({ ri: null, raw: [], v: full, dirty: true }); w.touched = true;
        },
        async insertIfAbsent(table, row) {
          try { await rec.insert(table, row); return true; } catch (e) { if (e instanceof RecordConflict) return false; throw e; }
        },
        async update(table, where, patch) {
          const w = open(table); let n = 0;
          for (const r of w.rows) {
            if (!matches(w.t, r.v, where)) continue;
            const next = { ...r.v };
            for (const [k, p] of Object.entries(patch as Patch)) {
              const c = w.t.columns.find((x) => x.name === k);
              if (!c) throw new Error(`no column "${table}.${k}"`);
              if (p !== null && typeof p === 'object' && !(p instanceof Date) && !Array.isArray(p) && Object.keys(p).length === 1 && 'inc' in p) {
                if (c.type !== 'int' && c.type !== 'decimal') throw new Error(`inc: "${table}.${k}" is not a number column`);
                const sc = c.type === 'decimal' ? c.scale : 0;
                next[k] = c.type === 'int' ? Number(next[k] ?? 0) + Number((p as { inc: number }).inc) : fromScaled(toScaled(next[k] ?? '0', sc) + toScaled(String((p as { inc: unknown }).inc), sc), sc);
              } else next[k] = p as Value;
              if (isNull(next[k]) && !c.nullable) throw new Error(`${table}.${k} is required`);
            }
            const clash = unique(w, next, r);
            if (clash) throw new RecordConflict(w.t.name, clash);
            r.v = next; r.dirty = true; w.touched = true; n++;
          }
          return n;
        },
        async delete(table, where) {
          const w = open(table); const keep: Rec[] = []; let n = 0;
          for (const r of w.rows) { if (matches(w.t, r.v, where)) { n++; if (r.ri !== null) w.deleted.push(r.ri); } else keep.push(r); }
          if (n) { w.rows = keep; w.touched = true; }
          return n;
        },
        async claim(table, where, o) { return rec.find(table, where, o); },   // the single writer: nobody else is processing
        async lock() { /* the whole transaction is exclusive already */ }
      };

      const out = await fn(rec);

      // ---- commit: ONE batchUpdate with every change, then the copy becomes the cache
      const requests: unknown[] = [];
      for (const w of work.values()) {
        if (!w.touched) continue;
        if (w.rows.length > this.maxRows) throw new HttpError(507, 'store_full', `${w.tab.title} is full for a Google Sheet (${this.maxRows} rows). Move this app to a database (Settings, Your database).`);
        const rowCells = (r: Rec) => {
          const cells = w.tab.header.map((_, i) => r.raw[i] ?? '');
          for (const c of w.t.columns) cells[w.tab.header.indexOf(c.name)] = encode(c, r.v[c.name] ?? null);
          return cells;
        };
        const values = (cells: string[]) => ({ values: cells.map((s) => (s === '' ? {} : { userEnteredValue: { stringValue: s } })) });
        for (const r of w.rows) if (r.dirty && r.ri !== null) {
          const cells = rowCells(r);
          requests.push({ updateCells: { start: { sheetId: w.tab.sheetId, rowIndex: r.ri, columnIndex: 0 }, rows: [values(cells)], fields: 'userEnteredValue' } });   // an empty cell is cleared
          r.raw = cells;
        }
        for (const ri of [...w.deleted].sort((a, b) => b - a)) requests.push({ deleteDimension: { range: { sheetId: w.tab.sheetId, dimension: 'ROWS', startIndex: ri, endIndex: ri + 1 } } });
        const fresh = w.rows.filter((r) => r.ri === null);
        if (fresh.length) {
          requests.push({ appendCells: { sheetId: w.tab.sheetId, rows: fresh.map((r) => { r.raw = rowCells(r); return values(r.raw); }), fields: 'userEnteredValue' } });
        }
      }
      if (requests.length) await this.o.client.batchUpdate(requests);
      // Google accepted: the working copy is the truth now (row numbers shift up past deleted rows; new rows at the end)
      for (const w of work.values()) {
        if (!w.touched) continue;
        const gone = [...w.deleted].sort((a, b) => a - b);
        const shift = (ri: number) => { let k = 0; while (k < gone.length && gone[k]! < ri) k++; return ri - k; };
        let last = w.tab.lastRow - gone.length;
        w.tab.rows = w.rows.map((r) => ({ ri: r.ri === null ? ++last : shift(r.ri), raw: r.raw, v: {}, dirty: false }));
        w.tab.lastRow = last;
      }
      return out;
    }));
  }

  // ------------------------------------------------------------------ EngineAdapter
  tx<T>(_fn: (db: Db) => Promise<T>): Promise<T> {
    return Promise.reject(new HttpError(501, 'engine_not_available', 'A Google Sheet store has no SQL: this app must use the records API.'));
  }
  isUniqueViolation(e: unknown): boolean { return e instanceof RecordConflict; }
  status(): Omit<StoreHealth, 'ok' | 'latencyMs'> {
    return { state: this.failures >= 3 ? 'open' : 'closed', consecutiveFailures: this.failures, lastOkAt: this.lastOkAt, lastFailAt: this.lastFailAt, lastLatencyMs: null };
  }
  async health(): Promise<StoreHealth> {
    const t = this.now();
    try { await this.track(() => this.o.client.tabs()); return { ok: true, latencyMs: this.now() - t, ...this.status() }; }
    catch { return { ok: false, latencyMs: null, ...this.status() }; }
  }
  /** How full the fullest tab is (0..1): warn people from 0.7, writes are refused at 1. */
  usage(): { tab: string; rows: number; fraction: number } | null {
    let best: { tab: string; rows: number; fraction: number } | null = null;
    for (const t of this.cache.values()) if (t.title !== META_TAB) { const f = t.rows.length / this.maxRows; if (!best || f > best.fraction) best = { tab: t.title, rows: t.rows.length, fraction: f }; }
    return best;
  }
  async close(): Promise<void> { this.cache.clear(); }
}

/** The schema's steps as Sheets migrations (tabs and added columns; keys and indexes live in memory). */
export function sheetsMigrations(schema: Schema): SheetsMigration[] {
  return schema.steps.map((s) => ({
    version: s.version, name: `${String(s.version).padStart(3, '0')}_schema_v${s.version}.json`,
    tabs: Object.entries(s.tables ?? {}).map(([name, def]) => ({ name: schema.prefix + name, columns: Object.keys(def.columns) })),
    addColumns: Object.entries(s.addColumns ?? {}).map(([name, cols]) => ({ tab: schema.prefix + name, columns: Object.keys(cols) }))
  }));
}
