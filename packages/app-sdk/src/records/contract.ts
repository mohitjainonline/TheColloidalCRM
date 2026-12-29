// The records contract (R1): what every engine must do, the same way. Each adapter's tests call `recordsContract` with a
// way to run a transaction on a fresh store of THAT engine (Postgres now, Google Sheets and MySQL next). Exported from
// '@crm/app-sdk/testing' so engines written later reuse it unchanged.
import assert from 'node:assert/strict';
import { RecordConflict, type Records } from './api.js';
import { defineSchema, type Schema } from './schema.js';

export const contractSchema: Schema = defineSchema('rct_', [
  { version: 1, tables: {
    items: { key: 'id', columns: { id: 'uuid', sku: 'text', qty: 'int', price: { type: 'decimal', scale: 2 }, active: 'bool', data: { type: 'json', nullable: true },
      created_at: 'timestamp', note: { type: 'text', nullable: true } }, unique: [['sku']], index: [['active', 'created_at']] },
    jobs: { key: 'id', columns: { id: 'text', status: 'text', due_at: 'timestamp', tries: 'int' }, index: [['status', 'due_at']] }
  } },
  { version: 2, addColumns: { items: { color: 'text' } } },
  { version: 3, addColumns: { items: { due: 'date' } } }
]);

/** `tx` runs fn in ONE transaction on a fresh store (already migrated to contractSchema); a throw rolls it back. */
export type ContractTx = <T>(fn: (r: Records) => Promise<T>) => Promise<T>;
export interface ContractCase { name: string; run(tx: ContractTx): Promise<void> }

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const day = (d: number) => new Date(Date.UTC(2026, 11, d, 10, 0, 0));

export const recordsContract: ContractCase[] = [
  { name: 'dates: a calendar day round-trips as YYYY-MM-DD (no time zone shift), compares and sorts by day', async run(tx) {
    await tx(async (r) => {
      for (const [n, due] of [[1, '2026-01-31'], [2, '2026-02-01'], [3, '2025-12-31'], [4, null]] as const)
        await r.insert('items', { id: id(n), sku: `D-${n}`, qty: n, price: '1.00', active: true, data: null, created_at: day(n), note: null, due });
    });
    const dues = (rows: { due?: unknown }[]) => rows.map((x) => x.due);
    assert.deepEqual(dues(await tx((r) => r.find('items', { due: { ne: null } }, { orderBy: [['due', 'asc']] }))), ['2025-12-31', '2026-01-31', '2026-02-01']);
    assert.deepEqual(dues(await tx((r) => r.find('items', { due: { lt: '2026-02-01' } }, { orderBy: [['due', 'desc']] }))), ['2026-01-31', '2025-12-31']);
    assert.deepEqual(dues(await tx((r) => r.find('items', { due: '2026-02-01' }))), ['2026-02-01']);
    await tx((r) => r.update('items', { id: id(4) }, { due: '2027-03-01' }));
    assert.equal((await tx((r) => r.get('items', id(4))))!.due, '2027-03-01');
  } },
  { name: 'types round-trip exactly: uuid, text, int, decimal as an exact string, bool, json, timestamp, null', async run(tx) {
    await tx((r) => r.insert('items', { id: id(1), sku: 'A-1', qty: 3, price: '12.50', active: true, data: { a: [1, 'x'], b: null }, created_at: day(1), note: null, color: 'red', due: '2026-12-31' }));
    const got = await tx((r) => r.get('items', id(1)));
    assert.deepEqual(got, { id: id(1), sku: 'A-1', qty: 3, price: '12.50', active: true, data: { a: [1, 'x'], b: null }, created_at: day(1), note: null, color: 'red', due: '2026-12-31' });
    assert.equal(await tx((r) => r.get('items', id(99))), undefined);
  } },
  { name: 'find: filters (eq, ne, in, lt..gte, startsWith, null), order, limit, offset; count and sum', async run(tx) {
    await tx(async (r) => {
      for (let i = 1; i <= 6; i++) await r.insert('items', { id: id(i), sku: `S-${i}`, qty: i, price: `${i}.10`, active: i % 2 === 0, data: null, created_at: day(i), note: i === 3 ? 'n' : null });
    });
    const skus = (rows: { sku?: unknown }[]) => rows.map((x) => x.sku);
    assert.deepEqual(skus(await tx((r) => r.find('items', { active: true }, { orderBy: [['qty', 'desc']] }))), ['S-6', 'S-4', 'S-2']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { qty: { gte: 2 }, created_at: { lt: day(5) } }, { orderBy: [['sku', 'asc']] }))), ['S-2', 'S-3', 'S-4']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { in: ['S-1', 'S-5', 'nope'] } }, { orderBy: [['sku', 'asc']] }))), ['S-1', 'S-5']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { in: [] } }))), []);
    assert.deepEqual(skus(await tx((r) => r.find('items', { note: null }, { orderBy: [['qty', 'asc']], limit: 2, offset: 1 }))), ['S-2', 'S-4']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { note: { ne: null } }))), ['S-3']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { note: { ne: 'n' } }, { orderBy: [['qty', 'asc']], limit: 2 }))), ['S-1', 'S-2']);   // ne also keeps nulls
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { startsWith: 'S-' }, qty: { lte: 1 } }))), ['S-1']);
    // contains: anywhere, any case; % and _ are plain characters
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { contains: 's-' } }, { orderBy: [['qty', 'asc']], limit: 2 }))), ['S-1', 'S-2']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { contains: '-5' } }))), ['S-5']);
    assert.deepEqual(skus(await tx((r) => r.find('items', { sku: { contains: '%' } }))), []);
    assert.equal(await tx((r) => r.count('items', { sku: { contains: '_' } })), 0);
    assert.equal(await tx((r) => r.count('items', { active: false })), 3);
    assert.equal(await tx((r) => r.count('items')), 6);
    assert.equal(await tx((r) => r.sum('items', 'price', { active: true })), '12.30');    // 2.10 + 4.10 + 6.10, exact
    assert.equal(Number(await tx((r) => r.sum('items', 'qty'))), 21);
    assert.equal(Number(await tx((r) => r.sum('items', 'price', { sku: 'none' }))), 0);
  } },
  { name: 'unique keys: insert refuses a taken key or unique value; insertIfAbsent does nothing; update to a taken value refuses', async run(tx) {
    await tx((r) => r.insert('items', { id: id(1), sku: 'U-1', qty: 1, price: '1.00', active: true, created_at: day(1) }));
    await assert.rejects(tx((r) => r.insert('items', { id: id(2), sku: 'U-1', qty: 1, price: '1.00', active: true, created_at: day(1) })), RecordConflict);
    await assert.rejects(tx((r) => r.insert('items', { id: id(1), sku: 'U-9', qty: 1, price: '1.00', active: true, created_at: day(1) })), RecordConflict);
    assert.equal(await tx((r) => r.insertIfAbsent('items', { id: id(3), sku: 'U-1', qty: 7, price: '1.00', active: true, created_at: day(1) })), false);
    assert.equal(await tx((r) => r.insertIfAbsent('items', { id: id(3), sku: 'U-3', qty: 7, price: '1.00', active: true, created_at: day(1) })), true);
    await assert.rejects(tx((r) => r.update('items', { id: id(3) }, { sku: 'U-1' })), RecordConflict);
    assert.equal(await tx((r) => r.count('items')), 2);
  } },
  { name: 'update: values, inc on int and decimal (exact), only matching rows; delete', async run(tx) {
    await tx(async (r) => {
      await r.insert('items', { id: id(1), sku: 'P-1', qty: 5, price: '10.00', active: true, created_at: day(1) });
      await r.insert('items', { id: id(2), sku: 'P-2', qty: 5, price: '10.00', active: false, created_at: day(2) });
    });
    assert.equal(await tx((r) => r.update('items', { active: true }, { qty: { inc: -2 }, price: { inc: '0.05' }, note: 'x', data: { k: 1 } })), 1);
    const one = (await tx((r) => r.get('items', id(1))))!;
    assert.deepEqual([one.qty, one.price, one.note, one.data], [3, '10.05', 'x', { k: 1 }]);
    assert.equal((await tx((r) => r.get('items', id(2))))!.qty, 5);
    assert.equal(await tx((r) => r.update('items', { sku: 'none' }, { qty: 1 })), 0);
    assert.equal(await tx((r) => r.delete('items', { sku: { in: ['P-2', 'none'] } })), 1);
    assert.equal(await tx((r) => r.count('items')), 1);
  } },
  { name: 'transactions: everything in a failed transaction is undone', async run(tx) {
    await assert.rejects(tx(async (r) => {
      await r.insert('items', { id: id(1), sku: 'T-1', qty: 1, price: '1.00', active: true, created_at: day(1) });
      await r.insert('jobs', { id: 'j1', status: 'pending', due_at: day(1), tries: 0 });
      throw new Error('boom');
    }), /boom/);
    assert.deepEqual([await tx((r) => r.count('items')), await tx((r) => r.count('jobs'))], [0, 0]);
  } },
  { name: 'claim: due rows in order, a limit, and the claimer can update them in the same transaction', async run(tx) {
    await tx(async (r) => { for (let i = 1; i <= 4; i++) await r.insert('jobs', { id: `j${i}`, status: i === 2 ? 'done' : 'pending', due_at: day(5 - i), tries: 0 }); });
    const got = await tx(async (r) => {
      const rows = await r.claim('jobs', { status: 'pending', due_at: { lte: day(10) } }, { orderBy: [['due_at', 'asc']], limit: 2 });
      for (const j of rows) await r.update('jobs', { id: j.id! }, { tries: { inc: 1 }, status: 'running' });
      return rows.map((j) => j.id);
    });
    assert.deepEqual(got, ['j4', 'j3']);
    assert.equal(await tx((r) => r.count('jobs', { status: 'running', tries: 1 })), 2);
  } }
];
