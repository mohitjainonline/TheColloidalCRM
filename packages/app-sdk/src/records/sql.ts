import type { Db } from '../store/types.js';
import type { Migration } from '../store/migrations.js';
import { RecordConflict, condOf, type FindOptions, type Patch, type Records, type Row, type Value, type Where } from './api.js';
import { tableOf, type Column, type ColType, type Schema, type Table } from './schema.js';

/** What differs between SQL engines. Postgres now; MySQL plugs in its own (R3). */
export interface SqlDialect {
  readonly name: 'postgres' | 'mysql' | 'mssql';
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
  /** SQL Server: row locks are table hints after the table name (WITH (UPDLOCK ...)), not a suffix */
  lockHint?: { forUpdate: string; skipLocked: string };
  /** a SELECT with limit/offset (SQL Server: TOP / OFFSET ... FETCH instead of LIMIT) */
  select?(p: { cols: string; from: string; where: string; order: string; limit?: number; offset?: number; lock: string }): string;
  /** the select list (SQL Server: decimals as exact text, the driver would give a float) */
  selectList?(t: Table): string;
  /** LIKE with the escape character spelled out where the engine has none by default (SQL Server: [ is a wildcard too) */
  like?(col: string, ph: string, anyCase: boolean): string;
  likeEscape?(text: string): string;
  /** ALTER TABLE ... ADD [COLUMN] */
  addColumn?: string;
  /** between DDL statements of one migration (SQL Server: GO, each runs as its own batch) */
  stmtSep?: string;
  /** a unique index; SQL Server counts NULLs as equal, so nullable columns get a filtered index (WHERE ... IS NOT NULL) */
  uniqueIndex?(name: string, table: string, cols: Column[]): string;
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
  const uq = (name: string, u: string[]) => d.uniqueIndex
    ? d.uniqueIndex(d.id(ixName(name, u, 'uq')), d.id(p + name), u.map((cn) => schema.tables.get(name)!.columns.find((c) => c.name === cn)!))
    : `CREATE UNIQUE INDEX ${d.id(ixName(name, u, 'uq'))} ON ${d.id(p + name)} (${u.map(d.id).join(', ')})`;
  return schema.steps.map((s) => {
    const sql: string[] = [];
    for (const [name] of Object.entries(s.tables ?? {})) {
      const t = schema.tables.get(name)!;
      const atStep = t.columns.filter((c) => Object.prototype.hasOwnProperty.call(s.tables![name]!.columns, c.name));
      const indexed = new Set([t.key, ...t.unique.flat(), ...t.index.flat()]);
      sql.push(`CREATE TABLE ${d.id(p + name)} (${atStep.map((c) => `${d.id(c.name)} ${d.type(c, indexed.has(c.name))}${c.nullable ? '' : ' NOT NULL'}`).join(', ')}, PRIMARY KEY (${d.id(t.key)}))${d.tableSuffix ?? ''}`);
      for (const u of s.tables![name]!.unique ?? []) sql.push(uq(name, u));
      for (const x of s.tables![name]!.index ?? []) sql.push(`CREATE INDEX ${d.id(ixName(name, x, 'ix'))} ON ${d.id(p + name)} (${x.map(d.id).join(', ')})`);
      seen.set(name, t);
    }
    for (const [name, cols] of Object.entries(s.addColumns ?? {})) {
      for (const cn of Object.keys(cols)) {
        const c = schema.tables.get(name)!.columns.find((x) => x.name === cn)!;
        const tb = schema.tables.get(name)!;
        sql.push(`ALTER TABLE ${d.id(p + name)} ${d.addColumn ?? 'ADD COLUMN'} ${d.id(c.name)} ${d.type(c, [...tb.unique.flat(), ...tb.index.flat()].includes(c.name))}`);
      }
    }
    for (const [name, us] of Object.entries(s.addUnique ?? {})) for (const u of us) sql.push(uq(name, u));
    for (const [name, xs] of Object.entries(s.addIndex ?? {})) for (const x of xs) sql.push(`CREATE INDEX ${d.id(ixName(name, x, 'ix'))} ON ${d.id(p + name)} (${x.map(d.id).join(', ')})`);
    return { version: s.version, name: `${String(s.version).padStart(3, '0')}_schema_v${s.version}.sql`, sql: sql.join(d.stmtSep ?? ';\n') + ';' };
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

  const esc = d.likeEscape ?? ((x: string) => x.replace(/[\\%_]/g, (m) => '\\' + m));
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
        params.push('%' + esc(String(v).toLowerCase()) + '%');
        parts.push(d.like ? d.like(col, d.ph(params.length), true) : d.name === 'postgres' ? `${col} ILIKE ${d.ph(params.length)}` : `LOWER(${col}) LIKE ${d.ph(params.length)}`);
      }
      else if (op === 'startsWith') { params.push(esc(String(v)) + '%'); parts.push(d.like ? d.like(col, d.ph(params.length), false) : `${col} LIKE ${d.ph(params.length)}`); }
      else parts.push(`${col} ${({ lt: '<', lte: '<=', gt: '>', gte: '>=' } as const)[op]} ${add(v as Value)}`);
    }
    return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
  };
  const order = (t: Table, o?: FindOptions['orderBy']) => (o?.length ? ` ORDER BY ${o.map(([k, dir]) => `${d.id(C(t, k).name)} ${dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}` : '');
  const cols = (t: Table) => d.selectList?.(t) ?? '*';
  const hint = (lock: 'forUpdate' | 'skipLocked' | undefined) => (lock && d.lockHint ? d.lockHint[lock] : '');
  const suffix = (lock: 'forUpdate' | 'skipLocked' | undefined) => (lock && !d.lockHint ? d[lock] : '');
  /** SELECT cols FROM t [hint] WHERE ... ORDER ... LIMIT ... [FOR UPDATE] */
  const select = (t: Table, w: string, o: { order?: string; limit?: number; offset?: number; lock?: 'forUpdate' | 'skipLocked' }) => d.select
    ? d.select({ cols: cols(t), from: tbl(t) + hint(o.lock), where: w, order: o.order ?? '', limit: o.limit, offset: o.offset, lock: suffix(o.lock) })
    : `SELECT ${cols(t)} FROM ${tbl(t)}${w}${o.order ?? ''}${lim(o)}${suffix(o.lock)}`;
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
      const rows = await db.query(select(t, where(t, { [t.key]: key }, params), { lock: o?.forUpdate ? 'forUpdate' : undefined }), params);
      return rows[0] ? readRow(t, rows[0]) : undefined;
    },
    async find(table, w, o) {
      const t = T(table); const params: unknown[] = [];
      return (await db.query(select(t, where(t, w, params), { order: order(t, o?.orderBy), limit: o?.limit, offset: o?.offset, lock: o?.forUpdate ? 'forUpdate' : undefined }), params)).map((r) => readRow(t, r));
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
      // MySQL / SQL Server: a duplicate key fails only that statement (the transaction goes on), and the driver counts matched rows,
      // so "insert, and a duplicate means it was there" is the exact form; Postgres: ON CONFLICT DO NOTHING
      if (d.name !== 'postgres') {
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
      return (await db.query(select(t, where(t, w, params), { order: order(t, o.orderBy), limit: o.limit, offset: undefined, lock: 'skipLocked' }), params)).map((r) => readRow(t, r));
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

/**
 * SQL Server 2019+ / Azure SQL (D-Any phase 5). Text is NVARCHAR with a binary collation (case-sensitive keys and
 * code-point order, as PostgreSQL and MySQL here; NVARCHAR(255) when indexed, else NVARCHAR(MAX)); timestamps are
 * DATETIME2(3) in UTC; decimals exact (read back as text: the driver would give a float); JSON is NVARCHAR(MAX) text;
 * booleans are BIT. Row locks are table hints (UPDLOCK, READPAST for "claim"); paging is TOP / OFFSET ... FETCH.
 * Unique keys with a nullable column are filtered indexes (SQL Server would otherwise allow only one NULL). LIKE gets an
 * explicit ESCAPE and `[` escaped (a wildcard in T-SQL). Each DDL statement runs as its own batch (GO).
 */
const MSSQL_TEXT = 'COLLATE Latin1_General_100_BIN2';
export const mssqlDialect: SqlDialect = {
  name: 'mssql',
  ph: (n) => `$${n}`,                          // the adapter turns $n into @pn
  id: (n) => `"${n}"`,
  type: (c, indexed) => ({ uuid: `NVARCHAR(36) ${MSSQL_TEXT}`, text: indexed ? `NVARCHAR(255) ${MSSQL_TEXT}` : `NVARCHAR(MAX) ${MSSQL_TEXT}`, int: 'INT', decimal: `DECIMAL(18,${c.scale})`, bool: 'BIT', timestamp: 'DATETIME2(3)', date: 'DATE', json: `NVARCHAR(MAX) ${MSSQL_TEXT}` } satisfies Record<ColType, string>)[c.type],
  forUpdate: '',
  skipLocked: '',
  lockHint: { forUpdate: ' WITH (UPDLOCK, ROWLOCK)', skipLocked: ' WITH (UPDLOCK, READPAST, ROWLOCK)' },
  select: ({ cols, from, where, order, limit, offset }) => {
    if (limit !== undefined && (!offset || limit <= 0)) return `SELECT TOP (${Math.max(0, Math.floor(limit))}) ${cols} FROM ${from}${where}${order}`;
    if (offset) return `SELECT ${cols} FROM ${from}${where}${order || ' ORDER BY (SELECT NULL)'} OFFSET ${Math.max(0, Math.floor(offset))} ROWS${limit !== undefined ? ` FETCH NEXT ${Math.floor(limit)} ROWS ONLY` : ''}`;
    return `SELECT ${cols} FROM ${from}${where}${order}`;
  },
  selectList: (t) => t.columns.map((c) => (c.type === 'decimal' ? `CAST("${c.name}" AS NVARCHAR(60)) AS "${c.name}"` : `"${c.name}"`)).join(', '),
  like: (col, ph, anyCase) => `${anyCase ? `LOWER(${col})` : col} LIKE ${ph} ESCAPE '\\'`,
  likeEscape: (x) => x.replace(/[\\%_[]/g, (m) => '\\' + m),
  addColumn: 'ADD',
  stmtSep: ';\nGO\n',
  uniqueIndex: (name, table, cols) => {
    const nullable = cols.filter((c) => c.nullable);
    return `CREATE UNIQUE INDEX ${name} ON ${table} (${cols.map((c) => `"${c.name}"`).join(', ')})${nullable.length ? ` WHERE ${nullable.map((c) => `"${c.name}" IS NOT NULL`).join(' AND ')}` : ''}`;
  },
  insertIgnore: () => { throw new Error('not used on SQL Server'); },
  isUniqueViolation: (e) => {
    const x = e as { number?: number; originalError?: { info?: { number?: number } } } | null;
    return [2627, 2601].includes(Number(x?.number ?? x?.originalError?.info?.number));
  },
  read: (c, v) => {
    if (v === null || v === undefined) return null;
    switch (c.type) {
      case 'int': return Number(v);
      case 'decimal': return String(v);
      case 'bool': return v === true || v === 1 || v === '1';
      case 'timestamp': return v instanceof Date ? v : new Date(String(v));
      case 'date': return dayOf(v, true);
      case 'json': return (typeof v === 'string' ? JSON.parse(v) : v) as Value;
      default: return String(v);
    }
  },
  write: (c, v) => (v === null || v === undefined ? null : c.type === 'json' ? JSON.stringify(v) : c.type === 'decimal' ? String(v) : c.type === 'bool' ? (v ? 1 : 0) : c.type === 'date' ? dayOf(v, true) : c.type === 'timestamp' ? (v instanceof Date ? v : new Date(String(v))) : v),
  sumText: (e) => `CAST(COALESCE(SUM(${e}), 0) AS NVARCHAR(60))`,
  castParam: (c, ph) => (c.type === 'decimal' ? `CAST(${ph} AS DECIMAL(38,${c.scale}))` : c.type === 'int' ? `CAST(${ph} AS INT)` : c.type === 'date' ? `CAST(${ph} AS DATE)` : ph)
};
