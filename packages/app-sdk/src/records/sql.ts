import type { Db } from '../store/types.js';
import type { Migration } from '../store/migrations.js';
import { RecordConflict, condOf, type FindOptions, type Patch, type Records, type Row, type Value, type Where } from './api.js';
import { tableOf, type Column, type ColType, type Schema, type Table } from './schema.js';

/** What differs between SQL engines. Postgres now; MySQL plugs in its own (R3). */
export interface SqlDialect {
  readonly name: 'postgres' | 'mysql';
  ph(n: number): string;                       // placeholder for the n-th parameter (1-based)
  id(name: string): string;                    // quoted identifier
  type(c: Column, indexed: boolean): string;  // column type in DDL (indexed: part of the key, a unique key or an index)
  forUpdate: string;
  skipLocked: string;
  insertIgnore(table: string, cols: string[], ph: string[], keyCol: string): string;
  isUniqueViolation(e: unknown): boolean;
  /** turns a value read from the driver into the code value of the column's type */
  read(c: Column, v: unknown): Value;
  /** turns a code value into what the driver takes for the column's type */
  write(c: Column, v: Value): unknown;
  sumText(expr: string): string;
  castParam(c: Column, ph: string): string;
  /** appended to CREATE TABLE (MySQL: engine and character set) */
  tableSuffix?: string;
}

/** A calendar day as 'YYYY-MM-DD'. node-postgres gives DATE as a local-midnight Date; mysql2 (timezone 'Z') as a UTC-midnight one. */
const pad2 = (n: number) => String(n).padStart(2, '0');
const dayOf = (v: unknown, utc: boolean): string => v instanceof Date
  ? (utc ? `${v.getUTCFullYear()}-${pad2(v.getUTCMonth() + 1)}-${pad2(v.getUTCDate())}` : `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`)
  : String(v).slice(0, 10);
const asDate = (v: unknown) => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

export const postgresDialect: SqlDialect = {
  name: 'postgres',
  ph: (n) => `$${n}`,
  id: (n) => `"${n}"`,
  type: (c) => ({ uuid: 'uuid', text: 'text', int: 'integer', decimal: `numeric(18,${c.scale})`, bool: 'boolean', timestamp: 'timestamptz', date: 'date', json: 'jsonb' } satisfies Record<ColType, string>)[c.type],
  forUpdate: ' FOR UPDATE',
  skipLocked: ' FOR UPDATE SKIP LOCKED',
  insertIgnore: (t, cols, ph) => `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${ph.join(', ')}) ON CONFLICT DO NOTHING`,
  isUniqueViolation: (e) => (e as { code?: string } | null)?.code === '23505',
  read: (c, v) => {
    if (v === null || v === undefined) return null;
    switch (c.type) {
      case 'int': return Number(v);
      case 'decimal': return String(v);
      case 'bool': return v === true || v === 't' || v === 'true' || v === 1;
      case 'timestamp': return asDate(v);
      case 'date': return dayOf(v, false);
      case 'json': return (typeof v === 'string' ? JSON.parse(v) : v) as Value;
      default: return String(v);
    }
  },
  write: (c, v) => (v === null || v === undefined ? null : c.type === 'json' ? JSON.stringify(v) : c.type === 'decimal' ? String(v) : c.type === 'date' ? dayOf(v, true) : v),
  sumText: (e) => `COALESCE(SUM(${e}), 0)::text`,
  castParam: (c, ph) => (c.type === 'json' ? `${ph}::jsonb` : c.type === 'decimal' ? `${ph}::numeric` : c.type === 'int' ? `${ph}::integer` : c.type === 'date' ? `${ph}::date` : ph)
};

/** The DDL for each schema step, as migrations the SDK's migrator applies in order (version = step). */
export function schemaMigrations(schema: Schema, d: SqlDialect): Migration[] {
  const p = schema.prefix;
  const seen = new Map<string, Table>();   // tables as they are after each step (so names of keys/indexes are stable)
  const ixName = (t: string, cols: string[], kind: 'uq' | 'ix') => `${p}${t}__${cols.join('_')}_${kind}`.slice(0, 60);
  return schema.steps.map((s) => {
    const sql: string[] = [];
    for (const [name] of Object.entries(s.tables ?? {})) {
      const t = schema.tables.get(name)!;
      const atStep = t.columns.filter((c) => Object.prototype.hasOwnProperty.call(s.tables![name]!.columns, c.name));
      const indexed = new Set([t.key, ...t.unique.flat(), ...t.index.flat()]);
      sql.push(`CREATE TABLE ${d.id(p + name)} (${atStep.map((c) => `${d.id(c.name)} ${d.type(c, indexed.has(c.name))}${c.nullable ? '' : ' NOT NULL'}`).join(', ')}, PRIMARY KEY (${d.id(t.key)}))${d.tableSuffix ?? ''}`);
      for (const u of s.tables![name]!.unique ?? []) sql.push(`CREATE UNIQUE INDEX ${d.id(ixName(name, u, 'uq'))} ON ${d.id(p + name)} (${u.map(d.id).join(', ')})`);
      for (const x of s.tables![name]!.index ?? []) sql.push(`CREATE INDEX ${d.id(ixName(name, x, 'ix'))} ON ${d.id(p + name)} (${x.map(d.id).join(', ')})`);
      seen.set(name, t);
    }
    for (const [name, cols] of Object.entries(s.addColumns ?? {})) {
      for (const cn of Object.keys(cols)) {
        const c = schema.tables.get(name)!.columns.find((x) => x.name === cn)!;
        const tb = schema.tables.get(name)!;
        sql.push(`ALTER TABLE ${d.id(p + name)} ADD COLUMN ${d.id(c.name)} ${d.type(c, [...tb.unique.flat(), ...tb.index.flat()].includes(c.name))}`);
      }
    }
    for (const [name, us] of Object.entries(s.addUnique ?? {})) for (const u of us) sql.push(`CREATE UNIQUE INDEX ${d.id(ixName(name, u, 'uq'))} ON ${d.id(p + name)} (${u.map(d.id).join(', ')})`);
    for (const [name, xs] of Object.entries(s.addIndex ?? {})) for (const x of xs) sql.push(`CREATE INDEX ${d.id(ixName(name, x, 'ix'))} ON ${d.id(p + name)} (${x.map(d.id).join(', ')})`);
    return { version: s.version, name: `${String(s.version).padStart(3, '0')}_schema_v${s.version}.sql`, sql: sql.join(';\n') + ';' };
  });
}

/** The records API over one SQL transaction. */
export function sqlRecords(db: Db, schema: Schema, d: SqlDialect = postgresDialect): Records {
  const T = (name: string) => tableOf(schema, name);
  const C = (t: Table, name: string) => {
    const c = t.columns.find((x) => x.name === name);
    if (!c) throw new Error(`no column "${t.name}.${name}"`);
    return c;
  };
  const tbl = (t: Table) => d.id(schema.prefix + t.name);
  const readRow = (t: Table, r: Record<string, unknown>): Row => Object.fromEntries(t.columns.map((c) => [c.name, d.read(c, r[c.name])]));

  const where = (t: Table, w: Where | undefined, params: unknown[]): string => {
    const parts: string[] = [];
    for (const [k, cond] of Object.entries(w ?? {})) {
      const c = C(t, k); const col = d.id(c.name);
      const { op, v } = condOf(cond);
      const add = (x: Value) => { params.push(d.write(c, x)); return d.castParam(c, d.ph(params.length)); };
      if (op === 'eq') parts.push(v === null ? `${col} IS NULL` : `${col} = ${add(v as Value)}`);
      else if (op === 'ne') parts.push(v === null ? `${col} IS NOT NULL` : `(${col} <> ${add(v as Value)} OR ${col} IS NULL)`);
      else if (op === 'in') { const list = v as Value[]; parts.push(list.length ? `${col} IN (${list.map(add).join(', ')})` : '1 = 0'); }
      else if (op === 'contains') {
        params.push('%' + String(v).toLowerCase().replace(/[\\%_]/g, (m) => '\\' + m) + '%');
        parts.push(d.name === 'postgres' ? `${col} ILIKE ${d.ph(params.length)}` : `LOWER(${col}) LIKE ${d.ph(params.length)}`);
      }
      else if (op === 'startsWith') { params.push(String(v).replace(/[\\%_]/g, (m) => '\\' + m) + '%'); parts.push(`${col} LIKE ${d.ph(params.length)}`); }
      else parts.push(`${col} ${({ lt: '<', lte: '<=', gt: '>', gte: '>=' } as const)[op]} ${add(v as Value)}`);
    }
    return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
  };
  const order = (t: Table, o?: FindOptions['orderBy']) => (o?.length ? ` ORDER BY ${o.map(([k, dir]) => `${d.id(C(t, k).name)} ${dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}` : '');
  const lim = (o?: { limit?: number; offset?: number }) => `${o?.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(o.limit))}` : ''}${o?.offset ? ` OFFSET ${Math.max(0, Math.floor(o.offset))}` : ''}`;
  const conflict = (t: Table, e: unknown): never => {
    if (d.isUniqueViolation(e)) throw new RecordConflict(t.name, [t.key, ...t.unique.flat()]);
    throw e;
  };
  const insertSql = (t: Table, row: Row) => {
    const cols = t.columns.filter((c) => row[c.name] !== undefined);
    const params = cols.map((c) => d.write(c, row[c.name]!));
    return { cols: cols.map((c) => d.id(c.name)), ph: cols.map((c, i) => d.castParam(c, d.ph(i + 1))), params };
  };

  return {
    async get(table, key, o) {
      const t = T(table); const params: unknown[] = [];
      const rows = await db.query(`SELECT * FROM ${tbl(t)}${where(t, { [t.key]: key }, params)}${o?.forUpdate ? d.forUpdate : ''}`, params);
      return rows[0] ? readRow(t, rows[0]) : undefined;
    },
    async find(table, w, o) {
      const t = T(table); const params: unknown[] = [];
      return (await db.query(`SELECT * FROM ${tbl(t)}${where(t, w, params)}${order(t, o?.orderBy)}${lim(o)}${o?.forUpdate ? d.forUpdate : ''}`, params)).map((r) => readRow(t, r));
    },
    async count(table, w) {
      const t = T(table); const params: unknown[] = [];
      return Number((await db.query<{ n: unknown }>(`SELECT count(*) AS n FROM ${tbl(t)}${where(t, w, params)}`, params))[0]!.n);
    },
    async sum(table, column, w) {
      const t = T(table); const c = C(t, column); const params: unknown[] = [];
      if (c.type !== 'int' && c.type !== 'decimal') throw new Error(`sum: "${t.name}.${column}" is not a number column`);
      return String((await db.query<{ s: unknown }>(`SELECT ${d.sumText(d.id(c.name))} AS s FROM ${tbl(t)}${where(t, w, params)}`, params))[0]!.s);
    },
    async insert(table, row) {
      const t = T(table); const s = insertSql(t, row);
      try { await db.execute(`INSERT INTO ${tbl(t)} (${s.cols.join(', ')}) VALUES (${s.ph.join(', ')})`, s.params); } catch (e) { conflict(t, e); }
    },
    async insertIfAbsent(table, row) {
      const t = T(table); const s = insertSql(t, row);
      // MySQL: a duplicate key fails only that statement (the transaction goes on), and the driver counts matched rows,
      // so "insert, and a duplicate means it was there" is the exact form; Postgres: ON CONFLICT DO NOTHING
      if (d.name === 'mysql') {
        try { await db.execute(`INSERT INTO ${tbl(t)} (${s.cols.join(', ')}) VALUES (${s.ph.join(', ')})`, s.params); return true; }
        catch (e) { if (d.isUniqueViolation(e)) return false; throw e; }
      }
      return (await db.execute(d.insertIgnore(tbl(t), s.cols, s.ph, d.id(t.key)), s.params)) > 0;
    },
    async update(table, w, patch) {
      const t = T(table); const params: unknown[] = []; const sets: string[] = [];
      for (const [k, v] of Object.entries(patch)) {
        const c = C(t, k); const col = d.id(c.name);
        if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).length === 1 && 'inc' in v) {
          if (c.type !== 'int' && c.type !== 'decimal') throw new Error(`inc: "${t.name}.${k}" is not a number column`);
          params.push(String((v as { inc: number | string }).inc));
          sets.push(`${col} = ${col} + ${d.castParam(c, d.ph(params.length))}`);
        } else { params.push(d.write(c, v as Value)); sets.push(`${col} = ${d.castParam(c, d.ph(params.length))}`); }
      }
      if (!sets.length) return 0;
      try { return await db.execute(`UPDATE ${tbl(t)} SET ${sets.join(', ')}${where(t, w, params)}`, params); } catch (e) { return conflict(t, e); }
    },
    async delete(table, w) {
      const t = T(table); const params: unknown[] = [];
      return db.execute(`DELETE FROM ${tbl(t)}${where(t, w, params)}`, params);
    },
    async claim(table, w, o) {
      const t = T(table); const params: unknown[] = [];
      return (await db.query(`SELECT * FROM ${tbl(t)}${where(t, w, params)}${order(t, o.orderBy)}${lim(o)}${d.skipLocked}`, params)).map((r) => readRow(t, r));
    },
    lock: (name) => db.lock(name)
  };
}

/**
 * MySQL 8 (R3). Text that is part of a key, a unique key or an index is VARCHAR(255) (MySQL cannot index unbounded
 * TEXT); other text is TEXT. Timestamps are DATETIME(3) in UTC (the driver runs with timezone 'Z'); decimals stay exact
 * strings; JSON is MySQL's JSON type; booleans are TINYINT(1). "Insert if absent" is a plain INSERT whose duplicate-key
 * error (1062) means "it was there": the driver counts matched rows, so ON DUPLICATE KEY would report 1 either way, and
 * INSERT IGNORE would also hide other errors. A failed statement does not end a MySQL transaction.
 */
export const mysqlDialect: SqlDialect = {
  name: 'mysql',
  ph: () => '?',
  id: (n) => `\`${n}\``,
  type: (c, indexed) => ({ uuid: 'CHAR(36)', text: indexed ? 'VARCHAR(255)' : 'TEXT', int: 'INT', decimal: `DECIMAL(18,${c.scale})`, bool: 'TINYINT(1)', timestamp: 'DATETIME(3)', date: 'DATE', json: 'JSON' } satisfies Record<ColType, string>)[c.type],
  forUpdate: ' FOR UPDATE',
  skipLocked: ' FOR UPDATE SKIP LOCKED',
  insertIgnore: (t, cols, ph, key) => `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${ph.join(', ')}) ON DUPLICATE KEY UPDATE ${key} = ${key}`,
  isUniqueViolation: (e) => (e as { errno?: number; code?: string } | null)?.errno === 1062 || (e as { code?: string } | null)?.code === 'ER_DUP_ENTRY',
  read: (c, v) => {
    if (v === null || v === undefined) return null;
    switch (c.type) {
      case 'int': return Number(v);
      case 'decimal': return String(v);
      case 'bool': return v === 1 || v === true || v === '1';
      case 'timestamp': return v instanceof Date ? v : new Date(String(v).replace(' ', 'T') + 'Z');
      case 'date': return dayOf(v, true);
      case 'json': return (typeof v === 'string' ? JSON.parse(v) : v) as Value;
      default: return Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
    }
  },
  write: (c, v) => (v === null || v === undefined ? null : c.type === 'json' ? JSON.stringify(v) : c.type === 'decimal' ? String(v) : c.type === 'bool' ? (v ? 1 : 0) : c.type === 'date' ? dayOf(v, true) : c.type === 'timestamp' ? (v instanceof Date ? v : new Date(String(v))) : v),
  sumText: (e) => `CAST(COALESCE(SUM(${e}), 0) AS CHAR)`,
  castParam: (c, ph) => (c.type === 'json' ? `CAST(${ph} AS JSON)` : ph),
  tableSuffix: ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin'
};
