// The records contract on Google Sheets (R2), against an in-memory Google, plus what is special about Sheets: one atomic
// batchUpdate per transaction, rollback when Google refuses, 429 backoff, size cap, hand edits, store owner, events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeGoogleSheets } from '../testing/fake-google-sheets.js';
import { StoreManager, staticResolver } from '../store/manager.js';
import { drainOutbox } from '../events/outbox.js';
import { consumeOnceRecords } from '../events/consumer.js';
import { contractSchema, recordsContract } from './contract.js';

const google = new FakeGoogleSheets();
let n = 0;
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['sheets' as const], events: { emits: ['item.created'], consumes: ['thing.happened'] } };
function storesFor(id: string, o: { maxRowsPerTab?: number; cacheTtlMs?: number; now?: () => number } = {}) {
  return new StoreManager({ manifest, schema: contractSchema, migrationsDir: '/nonexistent',
    resolver: staticResolver(() => ({ id, engine: 'sheets', connection: { spreadsheetId: id, accessToken: 'at-test' } })),
    sheets: { maxRowsPerTab: o.maxRowsPerTab, cacheTtlMs: o.cacheTtlMs, now: o.now }, sheetsClient: { fetch: google.fetch, sleep: async () => {}, retries: 3 } });
}
async function fresh(o?: Parameters<typeof storesFor>[1]) {
  const id = google.create(`sheet-${++n}`);
  const stores = storesFor(id, o);
  return { id, stores, store: await stores.forTenant('T1') };
}

for (const c of recordsContract) {
  test(`records on google sheets: ${c.name}`, async () => {
    const { store } = await fresh();
    await c.run((fn) => store.records(({ rec }) => fn(rec)));
  });
}

test('sheets: the schema becomes tabs (prefix, header, protected), _meta has one row per step, the store is claimed for one workspace', async () => {
  const { id, stores } = await fresh();
  assert.deepEqual(google.titles(id).sort(), ['_meta', 'rct_idempotency', 'rct_items', 'rct_jobs', 'rct_outbox', 'rct_processed_events', 'rct_store_owner'].sort());
  assert.deepEqual(google.grid(id, 'rct_items')[0], ['id', 'sku', 'qty', 'price', 'active', 'data', 'created_at', 'note', 'color', 'due']);   // steps 2 and 3 added "color" and "due"
  assert.deepEqual(google.grid(id, '_meta').slice(1).map((r) => [r[0], r[1]]), [['rct_', '1'], ['rct_', '2'], ['rct_', '3']]);
  assert.deepEqual(google.grid(id, 'rct_store_owner'), [['tenant_id'], ['T1']]);
  await assert.rejects(stores.forTenant('T2').then((s) => s.records(async () => 1)), { code: 'datastore_belongs_to_other' });
  const again = storesFor(id);   // a restart: nothing is applied twice
  await (await again.forTenant('T1')).records(async () => 1);
  assert.equal(google.grid(id, '_meta').length, 4);
});

test('sheets: ONE batchUpdate per transaction whatever it changes; reads come from the cache; values are written as text', async () => {
  const { id, store } = await fresh();
  const before = google.batchUpdates;
  await store.records(async ({ rec }) => {
    for (let i = 1; i <= 3; i++) await rec.insert('items', { id: `00000000-0000-4000-8000-00000000000${i}`, sku: `S${i}`, qty: i, price: '=1+1', active: true, created_at: new Date('2026-12-02T00:00:00Z') });
    await rec.update('items', { sku: 'S1' }, { qty: { inc: 10 } });
    await rec.insert('jobs', { id: 'j1', status: 'pending', due_at: new Date(), tries: 0 });
  });
  assert.equal(google.batchUpdates - before, 1);
  const reads = google.reads;
  assert.equal(await store.records(({ rec }) => rec.count('items')), 3);
  assert.equal(google.reads, reads);                                                   // served from the cache
  assert.equal(google.grid(id, 'rct_items')[1]![3], '=1+1');                           // stored as text, never a formula
  assert.equal((await store.records(({ rec }) => rec.get('items', '00000000-0000-4000-8000-000000000001')))!.qty, 11);
});

test('sheets: when Google refuses the batchUpdate nothing is written and the transaction is undone (cache too); 429 is retried', async () => {
  const { id, store } = await fresh();
  await store.records(({ rec }) => rec.insert('jobs', { id: 'keep', status: 'pending', due_at: new Date(), tries: 0 }));
  google.fail(400, 1, 'write');
  await assert.rejects(store.records(async ({ rec }) => { await rec.insert('jobs', { id: 'lost', status: 'pending', due_at: new Date(), tries: 0 }); await rec.delete('jobs', { id: 'keep' }); }), { code: 'sheets_error' });
  assert.deepEqual((await store.records(({ rec }) => rec.find('jobs', {}))).map((j) => j.id), ['keep']);
  assert.deepEqual(google.grid(id, 'rct_jobs').slice(1).map((r) => r[0]), ['keep']);
  google.fail(429, 2, 'write');                                                       // busy twice, then fine
  await store.records(({ rec }) => rec.insert('jobs', { id: 'after-429', status: 'pending', due_at: new Date(), tries: 0 }));
  assert.equal(await store.records(({ rec }) => rec.count('jobs')), 2);
  google.fail(429, 10, 'write');                                                      // busy for good
  await assert.rejects(store.records(({ rec }) => rec.insert('jobs', { id: 'x', status: 'p', due_at: new Date(), tries: 0 })), { code: 'sheets_busy' });
  google.clearFaults();
});

test('sheets: deletes shift the rows below; updates after deletes land on the right row; a size cap refuses growth', async () => {
  const { id, store } = await fresh({ maxRowsPerTab: 5 });
  await store.records(async ({ rec }) => { for (let i = 1; i <= 5; i++) await rec.insert('jobs', { id: `j${i}`, status: 'pending', due_at: new Date(Date.UTC(2026, 0, i)), tries: 0 }); });
  await store.records(({ rec }) => rec.delete('jobs', { id: { in: ['j2', 'j4'] } }));
  await store.records(({ rec }) => rec.update('jobs', { id: 'j5' }, { status: 'done' }));
  assert.deepEqual(google.grid(id, 'rct_jobs').slice(1).map((r) => [r[0], r[1]]), [['j1', 'pending'], ['j3', 'pending'], ['j5', 'done']]);
  await store.records(async ({ rec }) => { await rec.insert('jobs', { id: 'j6', status: 'pending', due_at: new Date(), tries: 0 }); await rec.insert('jobs', { id: 'j7', status: 'pending', due_at: new Date(), tries: 0 }); });
  await assert.rejects(store.records(({ rec }) => rec.insert('jobs', { id: 'j8', status: 'pending', due_at: new Date(), tries: 0 })), { status: 507, code: 'store_full' });
});

test('sheets: a hand edit shows up after the cache time; a column moved or added by hand is kept', async () => {
  let now = 1_000_000;
  const { id, store } = await fresh({ cacheTtlMs: 60_000, now: () => now });
  await store.records(({ rec }) => rec.insert('jobs', { id: 'j1', status: 'pending', due_at: new Date(), tries: 0 }));
  google.edit(id, 'rct_jobs', 1, 1, 'edited-by-hand');
  google.edit(id, 'rct_jobs', 0, 4, 'my_note'); google.edit(id, 'rct_jobs', 1, 4, 'keep me');
  now += 61_000;
  const j = (await store.records(({ rec }) => rec.get('jobs', 'j1')))!;
  assert.equal(j.status, 'edited-by-hand');                                            // re-read after the cache time
  await store.records(({ rec }) => rec.update('jobs', { id: 'j1' }, { tries: { inc: 1 } }));
  assert.equal(google.grid(id, 'rct_jobs')[1]![4], 'keep me');                         // the person's own column survives our writes
});

test('sheets: events work on a Sheet: publish in the transaction, drain once, consume once', async () => {
  const { id, store } = await fresh();
  await store.records(async ({ rec, publish }) => {
    await rec.insert('jobs', { id: 'j1', status: 'pending', due_at: new Date(), tries: 0 });
    await publish('item.created', { id: 'j1' });
  });
  const sent: string[] = [];
  assert.equal(await drainOutbox(store, async (es) => { sent.push(...es.map((e) => e.type)); }), 1);
  assert.equal(await drainOutbox(store, async (es) => { sent.push(...es.map((e) => e.type)); }), 0);   // published once
  assert.deepEqual(sent, ['item.created']);
  assert.ok(google.grid(id, 'rct_outbox')[1]![5]);                                     // published_at written
  const e = { eventId: 'ev-1', tenantId: 'T1', type: 'thing.happened', payload: { x: 1 }, source: 'core' };
  let handled = 0;
  const h = async () => { handled++; };
  assert.equal(await consumeOnceRecords(store, e, h), 'processed');
  assert.equal(await consumeOnceRecords(store, e, h), 'duplicate');
  assert.equal(handled, 1);
  assert.equal(await store.onceRecords('k1', async () => ({ v: 1 })).then((r) => (r as { v: number }).v), 1);
  assert.equal(await store.onceRecords('k1', async () => ({ v: 2 })).then((r) => (r as { v: number }).v), 1);
});
