// The records contract on MongoDB (D-Any phase 5): each case on a fresh database of a replica set.
// Needs MONGO_TEST_URL (scripts/test-integration.sh starts a one-member replica set in Docker when Docker is available).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { StoreManager, staticResolver } from '../store/manager.js';
import { drainOutbox } from '../events/outbox.js';
import { consumeOnceRecords } from '../events/consumer.js';
import { scratchMongo } from '../testing/index.js';
import { contractSchema, recordsContract } from './contract.js';
import { defineSchema } from './schema.js';
import { MongoStore, atScale, mongoClientFor } from './mongo.js';

const URL_ = process.env.MONGO_TEST_URL;
const skip = URL_ ? false : 'no MONGO_TEST_URL';
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['mongodb' as const], events: { emits: ['item.created'], consumes: ['thing.happened'] } };

async function scratch(): Promise<string> { const d = await scratchMongo('rct'); cleanup.push(d.drop); return d.url; }
async function storeFor(url: string, tenant = 'T1', schema = contractSchema) {
  const stores = new StoreManager({ manifest, schema, migrationsDir: '/nonexistent', resolver: staticResolver(() => ({ id: url, engine: 'mongodb', connection: url })) });
  cleanup.push(() => stores.close());
  return stores.forTenant(tenant);
}

for (const c of recordsContract) {
  test(`records on mongodb: ${c.name}`, { skip }, async () => {
    const s = await storeFor(await scratch());
    await c.run((fn) => s.records(({ rec }) => fn(rec)));
  });
}

test('mongodb: decimals at scale (rounding, exponent forms)', () => {
  assert.deepEqual(['12.5', '12.505', '-0.004', '1.5E+3', '0.995', '7', '-2.345'].map((x) => atScale(x, 2)), ['12.50', '12.51', '0.00', '1500.00', '1.00', '7.00', '-2.35']);
  assert.equal(atScale('3', 0), '3');
});

test('mongodb: collections + indexes from the schema, versions recorded, migrations idempotent; store owner; key as _id', { skip }, async () => {
  const url = await scratch();
  const s = await storeFor(url);
  await storeFor(url);
  await s.records(({ rec }) => rec.insert('items', { id: 'i1', sku: 'A', qty: 1, price: '2.50', active: true, created_at: new Date(), data: { x: [1] } }));
  const c = new MongoClient(URL_!); await c.connect();
  try {
    const db = c.db(new URL(url).pathname.slice(1));
    assert.deepEqual((await db.collection('rct_schema_version').find({}).sort({ _id: 1 }).toArray()).map((v) => v._id), [1, 2, 3]);
    const ix = (await db.collection('rct_items').indexes()).map((i) => i.name);
    assert.ok(ix.includes('rct_items__sku_uq') && ix.includes('rct_items__active_created_at_ix'), ix.join());
    const doc = await db.collection('rct_items').findOne({ _id: 'i1' as never });
    assert.equal(doc?.sku, 'A'); assert.equal(String(doc?.price), '2.50'); assert.deepEqual(doc?.data, { x: [1] });
  } finally { await c.close(); }
  await assert.rejects(storeFor(url, 'T2'), { code: 'datastore_belongs_to_other' });
});

test('mongodb: nullable unique (partial index), regex text is literal, a conflicting insert does not end the transaction, offset paging', { skip }, async () => {
  const schema = defineSchema('rct_', [{ version: 1, tables: { t: { key: 'id', columns: { id: 'text', code: { type: 'text', nullable: true }, name: 'text' }, unique: [['code']] } } }]);
  const s = await storeFor(await scratch(), 'T1', schema);
  await s.records(async ({ rec }) => {
    await rec.insert('t', { id: 'a', code: null, name: 'a.b(1)' });
    await rec.insert('t', { id: 'b', code: null, name: 'A*B' });
    await rec.insert('t', { id: 'c', code: 'C', name: 'Zed' });
    assert.equal(await rec.insertIfAbsent('t', { id: 'd', code: 'C', name: 'dup' }), false);
    await assert.rejects(rec.insert('t', { id: 'e', code: 'C', name: 'dup' }), { name: 'RecordConflict' });
    await rec.insert('t', { id: 'f', code: 'F', name: 'after' });                        // the transaction goes on
  });
  assert.equal(await s.records(({ rec }) => rec.count('t')), 4);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', { name: { contains: '.B(' } }))).map((r) => r.id), ['a']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', { name: { contains: '*' } }))).map((r) => r.id), ['b']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', { name: { startsWith: 'a.' } }))).map((r) => r.id), ['a']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', {}, { orderBy: [['id', 'desc']], offset: 1, limit: 2 }))).map((r) => r.id), ['c', 'b']);
});

test('mongodb: events on records; concurrent read-modify-write under a named lock is exact (conflicts retried)', { skip }, async () => {
  const s = await storeFor(await scratch());
  await s.records(async ({ rec, publish }) => { await rec.insert('jobs', { id: 'j1', status: 'p', due_at: new Date(), tries: 0 }); await publish('item.created', { id: 'j1' }); });
  assert.equal(await drainOutbox(s, async () => {}), 1);
  assert.equal(await drainOutbox(s, async () => {}), 0);
  const e = { eventId: 'ev-1', tenantId: 'T1', type: 'thing.happened', payload: {}, source: 'core' };
  assert.deepEqual([await consumeOnceRecords(s, e, async () => {}), await consumeOnceRecords(s, e, async () => {})], ['processed', 'duplicate']);
  assert.equal((await s.onceRecords('k', async () => ({ v: 1 })) as { v: number }).v, 1);
  assert.equal((await s.onceRecords('k', async () => ({ v: 2 })) as { v: number }).v, 1);
  await Promise.all(Array.from({ length: 4 }, () => s.records(async ({ rec }) => {
    await rec.lock('counter');
    const j = (await rec.get('jobs', 'j1'))!;
    await rec.update('jobs', { id: 'j1' }, { tries: (j.tries as number) + 1 });
  })));
  assert.equal((await s.records(({ rec }) => rec.get('jobs', 'j1')))!.tries, 4);
});

test('mongodb: a single server (no replica set) is refused with a clear message; only pinned hosts are connected to', { skip }, async () => {
  const st = new MongoStore(URL_!, { prefix: 'rct_' });
  cleanup.push(() => st.close());
  // the server answers "hello" like a single mongod (no setName)
  const client = (st as unknown as { client: MongoClient }).client;
  const realDb = client.db.bind(client);
  (client as unknown as { db: (n: string) => unknown }).db = (n: string) => {
    const d = realDb(n);
    if (n !== 'admin') return d;
    return new Proxy(d, { get: (t, k) => (k === 'command' ? async (c: Record<string, unknown>) => ('hello' in c ? { isWritablePrimary: true } : t.command(c)) : Reflect.get(t, k)) });
  };
  await assert.rejects(st.migrateRecords(contractSchema, 'T1'), { code: 'mongodb_not_replica_set', message: /replica set/ });
  const o = mongoClientFor({ hosts: [{ host: 'db.example.com', port: 27017, pinAddress: '203.0.113.9' }], database: 'x', user: 'u', password: 'p' }).options as unknown as { lookup: (h: string, o: object, cb: (...a: unknown[]) => void) => void };
  const got: unknown[][] = [];
  o.lookup('DB.example.com', {}, (...a) => got.push(a));
  o.lookup('other.example.com', {}, (...a) => got.push(a));
  assert.deepEqual(got[0], [null, '203.0.113.9', 4]);
  assert.match(String(got[1]![0]), /not checked/);
});
