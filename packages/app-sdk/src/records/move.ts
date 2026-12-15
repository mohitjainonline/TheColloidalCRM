import { HttpError } from '../errors.js';
import type { TenantStore } from '../store/manager.js';
import type { Row, Value } from './api.js';
import { checksum, readAll } from './copy.js';
import type { Schema, Table } from './schema.js';

/**
 * Moving a workspace's data from core into an app (N2 step 4: customers and products). Core reads its own rows, shapes
 * them as the app's tables and sends them in batches; the app writes them as they are (same ids, codes and times), with
 * no events (an import is not a change people made). Afterwards both sides compare every table: rows and a checksum of
 * every value, normalised per column type the same way on both sides (`checksum`, also used by core on its rows).
 * Only the tables an app lists as movable are touched. `clear` empties them first, so running the move again never
 * duplicates anything (core only moves a workspace whose data is still in core: nothing in these tables is in use).
 */
export interface MoveTable { table: string; rows: number; checksum: string; def: Table }

/** The movable tables' definitions, rows and checksums in this workspace's store. */
export async function moveFingerprint(store: TenantStore, schema: Schema, movable: readonly string[], names: readonly string[]): Promise<MoveTable[]> {
  const out: MoveTable[] = [];
  for (const name of names) {
    const t = movableTable(schema, movable, name);
    const rows = await readAll(store, t);
    out.push({ table: name, rows: rows.length, checksum: checksum(t, rows), def: t });
  }
  return out;
}

/** Writes core's rows as they are; `clear` first empties the named tables (one transaction per call). */
export async function moveImport(store: TenantStore, schema: Schema, movable: readonly string[], b: { clear?: string[]; rows?: Record<string, Row[]> }): Promise<{ cleared: string[]; inserted: number }> {
  const clear = b.clear ?? [];
  const batches = Object.entries(b.rows ?? {});
  for (const n of [...clear, ...batches.map(([n]) => n)]) movableTable(schema, movable, n);
  let inserted = 0;
  await store.records(async ({ rec }) => {
    for (const n of clear) await rec.delete(n, {});
    for (const [n, rows] of batches) {
      const t = movableTable(schema, movable, n);
      for (const r of rows) { await rec.insert(n, typed(t, r)); inserted++; }
    }
  });
  return { cleared: clear, inserted };
}

function movableTable(schema: Schema, movable: readonly string[], name: string): Table {
  const t = schema.tables.get(name);
  if (!t || !movable.includes(name)) throw new HttpError(400, 'bad_request', `"${name}" is not a table that can be moved`);
  return t;
}
/** A row as it came over JSON -> the column types (times back to Date); unknown columns are refused. */
function typed(t: Table, r: Row): Row {
  const out: Row = {};
  for (const k of Object.keys(r)) if (!t.columns.some((c) => c.name === k)) throw new HttpError(400, 'bad_request', `${t.name}: unknown column "${k}"`);
  for (const c of t.columns) {
    const v = r[c.name] as Value | undefined;
    out[c.name] = v === undefined || v === null ? null : c.type === 'timestamp' && !(v instanceof Date) ? new Date(String(v)) : v;
  }
  return out;
}
