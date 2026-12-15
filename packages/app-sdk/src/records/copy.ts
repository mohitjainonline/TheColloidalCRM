import { createHash } from 'node:crypto';
import { HttpError } from '../errors.js';
import type { TenantStore } from '../store/manager.js';
import type { Row, Value } from './api.js';
import { withBookkeeping } from './bookkeeping.js';
import type { Column, Schema, Table } from './schema.js';

/**
 * Copying one workspace's records from one store to another (R9: a Google Sheet to a database, the hosted database to
 * the workspace's own, one database to another). Every table of the app's records schema and the SDK's bookkeeping
 * (outbox, processed events, idempotency) is copied row by row; the store owner row is not (the target is claimed for
 * the same workspace when it is opened). The target must be empty; afterwards each table is compared on both sides:
 * the number of rows and a checksum of every value (normalised per column type, rows in key order). A failed copy
 * removes what it wrote (the target was empty, so only our rows are removed; nothing else in that database is touched).
 */
export interface CopyReport { tables: { table: string; rows: number; checksum: string }[]; rows: number; ms: number }

const SKIP = new Set(['store_owner']);
const PAGE = 500;

/** One value as text, the same whatever the engine returned (decimals at their scale, times in ISO, JSON with sorted keys). */
function norm(c: Column, v: Value | undefined): string {
  if (v === null || v === undefined) return '∅';
  switch (c.type) {
    case 'decimal': {
      const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(String(v).trim());
      if (!m) return String(v);
      const frac = ((m[3] ?? '') + '0'.repeat(c.scale)).slice(0, c.scale);
      const int = (m[2] || '0').replace(/^0+(?=\d)/, '');
      const neg = m[1] === '-' && /[1-9]/.test(int + frac);
      return `${neg ? '-' : ''}${int}${c.scale ? `.${frac}` : ''}`;
    }
    case 'timestamp': return (v instanceof Date ? v : new Date(String(v))).toISOString();
    case 'date': return String(v).slice(0, 10);
    case 'int': return String(Number(v));
    case 'bool': return v ? '1' : '0';
    case 'json': return stable(v);
    default: return String(v);
  }
}
function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

export async function readAll(s: TenantStore, t: Table): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await s.records(({ rec }) => rec.find(t.name, {}, { orderBy: [[t.key, 'asc']], limit: PAGE, offset }));
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}
/** Checksum of rows of one table, the same whichever engine they came from (values normalised per column type). */
export function checksum(t: Table, rows: Row[]): string {
  const h = createHash('sha256');
  const lines = rows.map((r) => t.columns.map((c) => norm(c, r[c.name])).join('\u0001')).sort();
  for (const l of lines) h.update(l).update('\n');
  return h.digest('hex');
}

/** What the tables of a schema (with the SDK's bookkeeping) hold in one store: rows and checksum per table. */
export async function storeFingerprint(store: TenantStore, schema: Schema): Promise<CopyReport['tables']> {
  const out: CopyReport['tables'] = [];
  for (const t of withBookkeeping(schema).tables.values()) {
    if (SKIP.has(t.name)) continue;
    const rows = await readAll(store, t);
    out.push({ table: t.name, rows: rows.length, checksum: checksum(t, rows) });
  }
  return out;
}

export async function copyRecords(src: TenantStore, dst: TenantStore, schema: Schema, o: { batch?: number } = {}): Promise<CopyReport> {
  const t0 = Date.now();
  const tables = [...withBookkeeping(schema).tables.values()].filter((t) => !SKIP.has(t.name));
  // the target must be empty: we never mix two workspaces' data or overwrite someone's rows
  for (const t of tables) if (await dst.records(({ rec }) => rec.count(t.name)))
    throw new HttpError(409, 'target_not_empty', 'The new database already has data of this app. Use an empty database.');
  const batch = Math.max(1, o.batch ?? 200);
  try {
    const report: CopyReport['tables'] = [];
    for (const t of tables) {
      const rows = await readAll(src, t);
      for (let i = 0; i < rows.length; i += batch) {
        const part = rows.slice(i, i + batch);
        await dst.records(async ({ rec }) => { for (const r of part) await rec.insert(t.name, r); });
      }
      report.push({ table: t.name, rows: rows.length, checksum: checksum(t, rows) });
    }
    // verify on the target, read back, table by table
    const after = await storeFingerprint(dst, schema);
    for (const want of report) {
      const got = after.find((x) => x.table === want.table);
      if (!got || got.rows !== want.rows || got.checksum !== want.checksum)
        throw new HttpError(500, 'copy_mismatch', `The copy of ${want.table} does not match (${got?.rows ?? 0} of ${want.rows} rows). Nothing was switched.`);
    }
    return { tables: report, rows: report.reduce((n, t) => n + t.rows, 0), ms: Date.now() - t0 };
  } catch (e) {
    // undo: the target was empty, so every row in our tables there is ours
    for (const t of tables) await dst.records(({ rec }) => rec.delete(t.name, {})).catch(() => {});
    throw e;
  }
}
