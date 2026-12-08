/**
 * An app's data model, written once in code and valid for every engine (R1). The SDK turns it into SQL tables (Postgres,
 * MySQL) or into tabs of a Google Sheet; apps never write SQL against a records store.
 *
 *   export const schema = defineSchema('wh_', [
 *     { version: 1, tables: {
 *       endpoints: { key: 'id', columns: { id: 'uuid', url: 'text', events: 'json', active: 'bool', created_at: 'timestamp' } },
 *       deliveries: { key: 'id', columns: { ... }, unique: [['endpoint_id', 'event_id']], index: [['status', 'next_attempt_at']] } } },
 *     { version: 2, addColumns: { endpoints: { description: { type: 'text', nullable: true } } } }
 *   ]);
 *
 * Values in code: uuid/text = string, int = number, decimal = string (exact, never a float), bool = boolean,
 * timestamp = Date, date = 'YYYY-MM-DD' (a calendar day, no time zone: invoice and due dates), json = any JSON value. Columns are NOT NULL unless `nullable: true` (new columns added later are
 * always nullable, so old rows stay valid). Steps only add: tables, columns, unique keys, indexes.
 */
export type ColType = 'uuid' | 'text' | 'int' | 'decimal' | 'bool' | 'timestamp' | 'date' | 'json';
export interface ColumnDef { type: ColType; nullable?: boolean; scale?: number }
export interface TableDef { key: string; columns: Record<string, ColType | ColumnDef>; unique?: string[][]; index?: string[][] }
export interface SchemaStep {
  version: number;
  tables?: Record<string, TableDef>;
  addColumns?: Record<string, Record<string, ColType | ColumnDef>>;
  addUnique?: Record<string, string[][]>;
  addIndex?: Record<string, string[][]>;
}
export interface Column { name: string; type: ColType; nullable: boolean; scale: number }
export interface Table { name: string; key: string; columns: Column[]; unique: string[][]; index: string[][] }
export interface Schema { prefix: string; version: number; steps: readonly SchemaStep[]; tables: ReadonlyMap<string, Table> }

const IDENT = /^[a-z][a-z0-9_]{0,40}$/;
const TYPES: ReadonlySet<ColType> = new Set(['uuid', 'text', 'int', 'decimal', 'bool', 'timestamp', 'date', 'json']);

const col = (name: string, d: ColType | ColumnDef, forceNullable = false): Column => {
  const c = typeof d === 'string' ? { type: d } : d;
  if (!IDENT.test(name)) throw new Error(`bad column name "${name}"`);
  if (!TYPES.has(c.type)) throw new Error(`column "${name}": unknown type "${c.type}"`);
  return { name, type: c.type, nullable: forceNullable || !!c.nullable, scale: c.type === 'decimal' ? (c.scale ?? 2) : 0 };
};

/** Validates the steps and computes the final tables. Throws with a readable message on any mistake (at startup). */
export function defineSchema(prefix: string, steps: SchemaStep[]): Schema {
  if (!/^[a-z][a-z0-9]{1,5}_$/.test(prefix)) throw new Error(`bad table prefix "${prefix}"`);
  const tables = new Map<string, Table>();
  steps.forEach((s, i) => { if (s.version !== i + 1) throw new Error(`schema steps must be versions 1, 2, ... without gaps (found ${s.version})`); });
  const known = (t: string, cols: string[], what: string) => {
    const tb = tables.get(t);
    if (!tb) throw new Error(`${what}: no table "${t}"`);
    for (const c of cols) if (!tb.columns.some((x) => x.name === c)) throw new Error(`${what}: no column "${t}.${c}"`);
    return tb;
  };
  for (const s of steps) {
    for (const [name, def] of Object.entries(s.tables ?? {})) {
      if (!IDENT.test(name)) throw new Error(`bad table name "${name}"`);
      if (tables.has(name)) throw new Error(`step ${s.version}: table "${name}" exists already`);
      const columns = Object.entries(def.columns).map(([n, d]) => col(n, d));
      const t: Table = { name, key: def.key, columns, unique: [], index: [] };
      tables.set(name, t);
      const k = known(name, [def.key], `table "${name}" key`).columns.find((c) => c.name === def.key)!;
      if (k.nullable) throw new Error(`table "${name}": the key cannot be nullable`);
      for (const u of def.unique ?? []) { known(name, u, `table "${name}" unique`); t.unique.push(u); }
      for (const x of def.index ?? []) { known(name, x, `table "${name}" index`); t.index.push(x); }
    }
    for (const [t, cols] of Object.entries(s.addColumns ?? {})) {
      const tb = known(t, [], `step ${s.version} addColumns`);
      for (const [n, d] of Object.entries(cols)) {
        if (tb.columns.some((c) => c.name === n)) throw new Error(`step ${s.version}: column "${t}.${n}" exists already`);
        tb.columns.push(col(n, d, true));
      }
    }
    for (const [t, us] of Object.entries(s.addUnique ?? {})) for (const u of us) known(t, u, `step ${s.version} addUnique`).unique.push(u);
    for (const [t, xs] of Object.entries(s.addIndex ?? {})) for (const x of xs) known(t, x, `step ${s.version} addIndex`).index.push(x);
  }
  return Object.freeze({ prefix, version: steps.length, steps: Object.freeze([...steps]), tables });
}

/** The table and its columns, or a clear error (app code asking for something the schema does not have). */
export function tableOf(schema: Schema, name: string): Table {
  const t = schema.tables.get(name);
  if (!t) throw new Error(`no table "${name}" in the ${schema.prefix} schema`);
  return t;
}
