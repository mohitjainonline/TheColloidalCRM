/**
 * The portable data API apps use on a records store (R1). Every engine (Postgres, MySQL, Google Sheets, ...) implements
 * exactly this, with the same meaning; the same tests run on each. It is deliberately small: key lookups, filtered lists,
 * counts, inserts, updates, deletes, and "claim rows to process". Anything bigger (a report, an ageing table) is computed in
 * the app's code from these results.
 */
export type Value = string | number | boolean | Date | null | Record<string, unknown> | unknown[];
export type Row = Record<string, Value>;

/** One condition on a column. A plain value means "equals" (null means "is null"). `contains`: text column holds the
 *  given text anywhere, ignoring upper/lower case (D-Any phase 4 search pushdown: PG ILIKE, MySQL LOWER() LIKE, Sheets in memory). */
export type Cond = Value | { in: Value[] } | { ne: Value } | { lt: Value } | { lte: Value } | { gt: Value } | { gte: Value } | { startsWith: string } | { contains: string };
/** All conditions must hold (AND). `{}` matches every row. */
export type Where = Record<string, Cond>;
export interface FindOptions {
  orderBy?: [string, 'asc' | 'desc'][];
  limit?: number;
  offset?: number;
  /** keep the rows locked until the transaction ends (nobody else updates them meanwhile) */
  forUpdate?: boolean;
}
/** A patch: new values, or `{ inc: n }` to add to a number column (decimal: a string such as "-12.50"). */
export type Patch = Record<string, Value | { inc: number | string }>;

export interface Records {
  get(table: string, key: Value, o?: { forUpdate?: boolean }): Promise<Row | undefined>;
  find(table: string, where?: Where, o?: FindOptions): Promise<Row[]>;
  count(table: string, where?: Where): Promise<number>;
  /** Sum of a number column (decimal: an exact string; int: a string too), "0" when no row matches. */
  sum(table: string, column: string, where?: Where): Promise<string>;
  /** Throws RecordConflict when a unique key (or the key) is taken. */
  insert(table: string, row: Row): Promise<void>;
  /** Inserts, or does nothing when the row's key or a unique key is taken. Returns whether it inserted. */
  insertIfAbsent(table: string, row: Row): Promise<boolean>;
  update(table: string, where: Where, patch: Patch): Promise<number>;
  delete(table: string, where: Where): Promise<number>;
  /** Rows to process that nobody else is processing right now (Postgres/MySQL: SKIP LOCKED; Sheets: the single writer). */
  claim(table: string, where: Where, o: { orderBy?: [string, 'asc' | 'desc'][]; limit: number }): Promise<Row[]>;
  /** A named lock held until the transaction ends (counters, "one at a time" sections). */
  lock(name: string): Promise<void>;
}

/** A unique key (or the key) is already taken: the engine-neutral "duplicate". */
export class RecordConflict extends Error {
  constructor(readonly table: string, readonly columns: string[]) { super(`${table}: a row with the same ${columns.join(', ')} exists already`); this.name = 'RecordConflict'; }
}

const OPS = new Set(['in', 'ne', 'lt', 'lte', 'gt', 'gte', 'startsWith', 'contains']);
/** Splits a condition into operator and operand (plain values are "eq"). Shared by every engine. */
export function condOf(c: Cond): { op: 'eq' | 'in' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'startsWith' | 'contains'; v: Value | Value[] } {
  if (c !== null && typeof c === 'object' && !(c instanceof Date) && !Array.isArray(c)) {
    const keys = Object.keys(c);
    if (keys.length === 1 && OPS.has(keys[0]!)) return { op: keys[0] as 'in', v: (c as Record<string, Value>)[keys[0]!]! };
  }
  return { op: 'eq', v: c as Value };
}
