import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { hasDatabase, scratchDatabase } from '../testing/index.js';
import { uuidv7 } from '../ids.js';
import { StoreManager, staticResolver, type TenantStore } from '../store/manager.js';
import { drainOutbox, OutboxPoller, type OutgoingEvent } from './outbox.js';
import { consumeOnce } from './consumer.js';

const DIR = fileURLToPath(new URL('../../test-fixtures/migrations', import.meta.url));
const manifest = { slug: 'tst', tablePrefix: 'tst_', engines: ['postgres' as const], events: { emits: ['item.created'], consumes: ['stock.reserved'] } };
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });

async function store(label: string): Promise<{ stores: StoreManager; s: TenantStore }> {
  const d = await scratchDatabase(label); cleanup.push(d.drop);
  const stores = new StoreManager({ manifest, resolver: staticResolver(() => ({ id: label, engine: 'postgres', connection: d.url })), migrationsDir: DIR });
  cleanup.push(() => stores.close());
  return { stores, s: await stores.forTenant('T1') };
}
const createItem = (s: TenantStore, sku: string) => s.tx(async ({ db, table, publish }) => {
  await db.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, $2, 1)`, [uuidv7(), sku]);
  return publish('item.created', { sku });
});

test('outbox: committed events are sent in order once; a failed send is retried', { skip: !hasDatabase }, async () => {
  const { s } = await store('ev_outbox');
  const ids = [await createItem(s, 'A'), await createItem(s, 'B')];
  await assert.rejects(drainOutbox(s, async () => { throw new Error('core down'); }), /core down/);
  const sent: OutgoingEvent[] = [];
  assert.equal(await drainOutbox(s, async (b) => { sent.push(...b); }), 2);
  assert.deepEqual(sent.map((e) => e.eventId), ids);
  assert.deepEqual(sent.map((e) => [e.tenantId, e.type, (e.payload as { sku: string }).sku]), [['T1', 'item.created', 'A'], ['T1', 'item.created', 'B']]);
  assert.equal(await drainOutbox(s, async () => { throw new Error('must not be called'); }), 0);
});

test('outbox poller: drains every known tenant and survives one that fails', { skip: !hasDatabase }, async () => {
  const { stores, s } = await store('ev_poller');
  for (let i = 0; i < 120; i++) await createItem(s, `S${i}`);   // more than one batch
  const errors: string[] = [];
  const sent: OutgoingEvent[] = [];
  const poller = new OutboxPoller({ stores, send: async (b) => { sent.push(...b); }, tenants: async () => ['BROKEN', 'T1'], onError: (tid) => errors.push(tid) });
  // BROKEN resolves to the same store, which is claimed by T1: refused, logged, and T1 still drains
  assert.equal(await poller.runOnce(), 120);
  assert.equal(new Set(sent.map((e) => e.eventId)).size, 120);
  assert.deepEqual(errors, ['BROKEN']);
});

test('consumer: an event is applied once even when delivered twice or concurrently; a failing handler leaves no trace', { skip: !hasDatabase }, async () => {
  const { s } = await store('ev_consume');
  await createItem(s, 'X');
  const reserve = async (eventId: string) => consumeOnce(s, { eventId, tenantId: 'T1', type: 'stock.reserved', source: 'inventory', payload: { sku: 'X' } },
    ({ db, table }) => db.execute(`UPDATE ${table('items')} SET qty = qty + 1 WHERE sku = 'X'`).then(() => {}));
  assert.equal(await reserve('e1'), 'processed');
  assert.equal(await reserve('e1'), 'duplicate');
  const both = await Promise.all([reserve('e2'), reserve('e2')]);
  assert.deepEqual(both.sort(), ['duplicate', 'processed']);
  await assert.rejects(consumeOnce(s, { eventId: 'e3', tenantId: 'T1', type: 'stock.reserved', source: 'inventory', payload: {} }, async () => { throw new Error('handler bug'); }), /handler bug/);
  const r = await s.tx(async ({ db, table }) => ({
    qty: (await db.query<{ qty: number }>(`SELECT qty FROM ${table('items')} WHERE sku = 'X'`))[0]!.qty,
    seen: (await db.query<{ event_id: string }>(`SELECT event_id FROM ${table('processed_events')} ORDER BY event_id`)).map((x) => x.event_id)
  }));
  assert.deepEqual(r, { qty: 3, seen: ['e1', 'e2'] });
});
