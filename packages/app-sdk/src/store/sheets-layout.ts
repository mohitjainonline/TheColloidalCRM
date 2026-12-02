import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Google Sheets tab layout (P22). An app's "tables" on a Sheets store are tabs of ONE spreadsheet (the app's own, in the
 * person's Drive). Each migration is a JSON file `migrations/sheets/NNN_name.json`:
 *
 *   { "tabs": [ { "name": "inv_orders", "columns": ["id", "order_no", "customer_id", "status", "total", "created_at"] } ],
 *     "addColumns": [ { "tab": "inv_orders", "columns": ["notes"] } ] }
 *
 * Layout rules (same spirit as the SQL migrations):
 * - every tab starts with the app's table prefix (several apps can share one spreadsheet without colliding);
 * - row 1 is the header (frozen, bold); every row below is one record; column order is the header's;
 * - every tab is a protected range in "warning only" mode with a "Managed by One: do not edit" description, so a person
 *   editing it by hand is warned (a guarantee is not possible on Sheets: see docs/byodb-design.md section 9);
 * - the `_meta` tab (made by core when the spreadsheet is created) holds one row per applied migration:
 *   app prefix | version | name | applied_at. That is the schema version of each app;
 * - each migration becomes ONE `spreadsheets.batchUpdate` (Google applies the requests of one batchUpdate atomically),
 *   including its `_meta` row: a migration is either fully there or not at all.
 * The SDK's bookkeeping tabs (outbox, processed events, idempotency, store owner) are added in the first migration.
 */
export interface SheetsTab { name: string; columns: string[] }
export interface SheetsMigration { version: number; name: string; tabs: SheetsTab[]; addColumns: { tab: string; columns: string[] }[] }
/** What the spreadsheet holds now (read with spreadsheets.get, fields sheets.properties + the header rows). */
export interface SheetsState { tabs: { title: string; sheetId: number; columns: string[] }[]; applied: { prefix: string; version: number }[] }

export const META_TAB = '_meta';
export const META_SHEET_ID = 1;
const NAME = /^[a-z][a-z0-9_]{0,99}$/;
const COLUMN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_COLUMNS = 60;
const PROTECT_NOTE = 'Managed by One: do not edit. Changes made here by hand can be lost or break the app.';

/** The SDK's own tabs, the Sheets twin of the SQL bookkeeping tables (outbox, dedupe, idempotency, store owner). */
export function bookkeepingTabs(prefix: string): SheetsTab[] {
  return [
    { name: `${prefix}store_owner`, columns: ['tenant_id'] },
    { name: `${prefix}outbox`, columns: ['id', 'tenant_id', 'event_type', 'payload', 'created_at', 'published_at'] },
    { name: `${prefix}processed_events`, columns: ['event_id', 'event_type', 'processed_at'] },
    { name: `${prefix}idempotency`, columns: ['key', 'result', 'created_at'] }
  ];
}

/** Reads `<dir>/sheets/NNN_name.json`, numbered 001, 002, ... without gaps. A missing folder means "no Sheets support". */
export async function loadSheetsMigrations(dir: string): Promise<SheetsMigration[]> {
  const folder = join(dir, 'sheets');
  let files: string[];
  try { files = await readdir(folder); } catch { return []; }
  const list = await Promise.all(files.filter((f) => /^\d{3}_[a-z0-9_]+\.json$/.test(f)).sort().map(async (f) => {
    const j = JSON.parse(await readFile(join(folder, f), 'utf8')) as Partial<SheetsMigration>;
    return { version: Number(f.slice(0, 3)), name: f, tabs: j.tabs ?? [], addColumns: j.addColumns ?? [] };
  }));
  list.forEach((m, i) => { if (m.version !== i + 1) throw new Error(`Migrations in ${folder} must be numbered 001, 002, ... without gaps (found ${m.name})`); });
  return list;
}

/** Same rule as for SQL: every tab carries the app's prefix; names and columns are plain identifiers. */
export function checkSheetsMigration(m: SheetsMigration, prefix: string): void {
  const bad: string[] = [];
  for (const t of m.tabs) {
    if (!NAME.test(t.name) || !t.name.startsWith(prefix)) bad.push(`tab "${t.name}" (must start with "${prefix}", lowercase letters, digits, _)`);
    if (!t.columns.length || t.columns.length > MAX_COLUMNS) bad.push(`tab "${t.name}": 1 to ${MAX_COLUMNS} columns`);
    if (new Set(t.columns).size !== t.columns.length) bad.push(`tab "${t.name}": a column appears twice`);
    for (const c of t.columns) if (!COLUMN.test(c)) bad.push(`tab "${t.name}": column "${c}"`);
  }
  for (const a of m.addColumns) {
    if (!a.tab.startsWith(prefix)) bad.push(`addColumns on "${a.tab}" (another app's tab)`);
    for (const c of a.columns) if (!COLUMN.test(c)) bad.push(`tab "${a.tab}": column "${c}"`);
  }
  if (bad.length) throw new Error(`${m.name}: ${bad.join('; ')}`);
}

const cell = (v: string, bold = false) => ({ userEnteredValue: { stringValue: v }, ...(bold ? { userEnteredFormat: { textFormat: { bold: true } } } : {}) });

/**
 * The `requests` of ONE spreadsheets.batchUpdate that brings the spreadsheet from `state` to this migration applied
 * (first migration: the SDK's bookkeeping tabs too). Pure: no network. Returns null when it is already applied.
 */
export function planMigration(state: SheetsState, m: SheetsMigration, prefix: string, now = new Date()): unknown[] | null {
  checkSheetsMigration(m, prefix);
  if (state.applied.some((a) => a.prefix === prefix && a.version >= m.version)) return null;
  const have = new Map(state.tabs.map((t) => [t.title, t]));
  let nextId = Math.max(META_SHEET_ID, ...state.tabs.map((t) => t.sheetId)) + 1;
  const requests: unknown[] = [];
  const tabs = m.version === 1 ? [...bookkeepingTabs(prefix), ...m.tabs] : m.tabs;
  for (const t of tabs) {
    if (have.has(t.name)) throw new Error(`${m.name}: the tab "${t.name}" already exists`);
    const sheetId = nextId++;
    requests.push(
      { addSheet: { properties: { sheetId, title: t.name, gridProperties: { rowCount: 1000, columnCount: t.columns.length, frozenRowCount: 1 } } } },
      { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows: [{ values: t.columns.map((c) => cell(c, true)) }], fields: 'userEnteredValue,userEnteredFormat.textFormat.bold' } },
      { addProtectedRange: { protectedRange: { range: { sheetId }, description: PROTECT_NOTE, warningOnly: true } } }
    );
    have.set(t.name, { title: t.name, sheetId, columns: t.columns });
  }
  for (const a of m.addColumns) {
    const t = have.get(a.tab);
    if (!t) throw new Error(`${m.name}: addColumns on "${a.tab}", which does not exist`);
    const fresh = a.columns.filter((c) => !t.columns.includes(c));
    if (!fresh.length) continue;
    if (t.columns.length + fresh.length > MAX_COLUMNS) throw new Error(`${m.name}: "${a.tab}" would have more than ${MAX_COLUMNS} columns`);
    requests.push(
      { appendDimension: { sheetId: t.sheetId, dimension: 'COLUMNS', length: fresh.length } },
      { updateCells: { start: { sheetId: t.sheetId, rowIndex: 0, columnIndex: t.columns.length }, rows: [{ values: fresh.map((c) => cell(c, true)) }], fields: 'userEnteredValue,userEnteredFormat.textFormat.bold' } }
    );
    t.columns = [...t.columns, ...fresh];
  }
  // the version row goes in the same batchUpdate: the migration and its record are atomic together
  requests.push({ appendCells: { sheetId: META_SHEET_ID, rows: [{ values: [cell(prefix), { userEnteredValue: { numberValue: m.version } }, cell(m.name), cell(now.toISOString())] }], fields: 'userEnteredValue' } });
  return requests;
}

/** The header row of `_meta`, written by core when it creates the spreadsheet. */
export const META_COLUMNS = ['app_prefix', 'version', 'name', 'applied_at'];
