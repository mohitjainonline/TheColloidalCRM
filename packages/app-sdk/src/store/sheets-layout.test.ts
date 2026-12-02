// Unit tests (no network): the Google Sheets tab layout and the one-batchUpdate-per-migration plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { META_SHEET_ID, bookkeepingTabs, checkSheetsMigration, loadSheetsMigrations, planMigration, type SheetsMigration } from './sheets-layout.js';

const m1: SheetsMigration = { version: 1, name: '001_items.json', tabs: [{ name: 'tst_items', columns: ['id', 'sku', 'qty'] }], addColumns: [] };
const fresh = { tabs: [{ title: '_meta', sheetId: META_SHEET_ID, columns: ['app_prefix', 'version', 'name', 'applied_at'] }], applied: [] };

test('sheets layout: the first migration adds the SDK tabs and the app tabs, frozen bold headers, protected, and its _meta row, in ONE batch', () => {
  const r = planMigration(fresh, m1, 'tst_', new Date('2026-12-02T10:00:00Z')) as any[];
  const added = r.filter((x) => x.addSheet).map((x) => x.addSheet.properties);
  assert.deepEqual(added.map((p) => p.title), [...bookkeepingTabs('tst_').map((t) => t.name), 'tst_items']);
  assert.deepEqual(added.map((p) => p.sheetId), [2, 3, 4, 5, 6]);                          // after _meta (1)
  assert.ok(added.every((p) => p.gridProperties.frozenRowCount === 1));
  const items = r.find((x) => x.updateCells?.start.sheetId === 6).updateCells;
  assert.deepEqual(items.rows[0].values.map((v: any) => [v.userEnteredValue.stringValue, v.userEnteredFormat.textFormat.bold]), [['id', true], ['sku', true], ['qty', true]]);
  assert.equal(r.filter((x) => x.addProtectedRange).length, 5);
  assert.ok(r.filter((x) => x.addProtectedRange).every((x) => x.addProtectedRange.protectedRange.warningOnly === true));
  const meta = r.at(-1).appendCells;
  assert.equal(meta.sheetId, META_SHEET_ID);
  assert.deepEqual(meta.rows[0].values.map((v: any) => v.userEnteredValue.stringValue ?? v.userEnteredValue.numberValue), ['tst_', 1, '001_items.json', '2026-12-02T10:00:00.000Z']);
});

test('sheets layout: a later migration adds columns to an existing tab; an applied one plans nothing; mistakes are refused', () => {
  const after1 = { tabs: [...fresh.tabs, { title: 'tst_items', sheetId: 6, columns: ['id', 'sku', 'qty'] }], applied: [{ prefix: 'tst_', version: 1 }] };
  assert.equal(planMigration(after1, m1, 'tst_'), null);
  const m2: SheetsMigration = { version: 2, name: '002_notes.json', tabs: [{ name: 'tst_notes', columns: ['id', 'item_id', 'body'] }], addColumns: [{ tab: 'tst_items', columns: ['price', 'sku'] }] };
  const r = planMigration(after1, m2, 'tst_') as any[];
  assert.equal(r.filter((x) => x.addSheet).length, 1);                                       // no bookkeeping tabs again
  assert.deepEqual(r.find((x) => x.appendDimension).appendDimension, { sheetId: 6, dimension: 'COLUMNS', length: 1 });   // only the new column
  assert.equal(r.find((x) => x.updateCells?.start.sheetId === 6).updateCells.start.columnIndex, 3);

  assert.throws(() => checkSheetsMigration({ ...m1, tabs: [{ name: 'orders', columns: ['id'] }] }, 'tst_'), /must start with "tst_"/);
  assert.throws(() => checkSheetsMigration({ ...m1, tabs: [{ name: 'tst_x', columns: ['id', 'id'] }] }, 'tst_'), /twice/);
  assert.throws(() => checkSheetsMigration({ ...m1, tabs: [{ name: 'tst_x', columns: ['Bad Col'] }] }, 'tst_'), /column "Bad Col"/);
  assert.throws(() => checkSheetsMigration({ ...m1, addColumns: [{ tab: 'inv_orders', columns: ['x'] }] }, 'tst_'), /another app's tab/);
  assert.throws(() => planMigration(after1, { version: 2, name: '002_dup.json', tabs: [{ name: 'tst_items', columns: ['id'] }], addColumns: [] }, 'tst_'), /already exists/);
  // another app in the same spreadsheet: its own bookkeeping, its own version row
  const other = planMigration(after1, { version: 1, name: '001_x.json', tabs: [{ name: 'oth_x', columns: ['id'] }], addColumns: [] }, 'oth_') as any[];
  assert.ok(other.some((x) => x.addSheet?.properties.title === 'oth_outbox'));
});

test('sheets layout: migration files are read in order and must be numbered without gaps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sheets-mig-'));
  await mkdir(join(dir, 'sheets'));
  await writeFile(join(dir, 'sheets', '001_items.json'), JSON.stringify({ tabs: m1.tabs }));
  assert.deepEqual((await loadSheetsMigrations(dir)).map((m) => [m.version, m.tabs[0]!.name]), [[1, 'tst_items']]);
  await writeFile(join(dir, 'sheets', '003_skip.json'), JSON.stringify({ tabs: [] }));
  await assert.rejects(loadSheetsMigrations(dir), /without gaps/);
  assert.deepEqual(await loadSheetsMigrations(join(dir, 'missing')), []);
});
