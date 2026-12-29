// The records contract on SQL Server (D-Any phase 5): each case on a fresh scratch database migrated from the schema.
// Needs MSSQL_TEST_URL (scripts/test-integration.sh starts a small SQL Server in Docker when Docker is available).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import mssql from 'mssql';
import { StoreManager, staticResolver } from '../store/manager.js';
import { MssqlAdapter, mssqlConfig, toNamedParams } from '../store/mssql.js';
import { drainOutbox } from '../events/outbox.js';
import { consumeOnceRecords } from '../events/consumer.js';
import { scratchMssql } from '../testing/index.js';
import { contractSchema, recordsContract } from './contract.js';
import { mssqlDialect, schemaMigrations } from './sql.js';
import { defineSchema } from './schema.js';

const skip = process.env.MSSQL_TEST_URL ? false : 'no MSSQL_TEST_URL';
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['mssql' as const], events: { emits: ['item.created'], consumes: ['thing.happened'] } };

async function scratch(): Promise<string> { const d = await scratchMssql('rct'); cleanup.push(d.drop); return d.url; }
async function storeFor(url: string, tenant = 'T1', schema = contractSchema) {
  const stores = new StoreManager({ manifest, schema, migrationsDir: '/nonexistent', resolver: staticResolver(() => ({ id: url, engine: 'mssql', connection: url })) });
  cleanup.unshift(() => stores.close());   // pools close before the databases are dropped
  return stores.forTenant(tenant);
}

for (const c of recordsContract) {
  test(`records on mssql: ${c.name}`, { skip }, async () => {
    const s = await storeFor(await scratch());
    await c.run((fn) => s.records(({ rec }) => fn(rec)));
  });
}

test('mssql: DDL from the schema (binary-collated NVARCHAR, exact decimals, DATETIME2, GO batches); migrations idempotent; store owner', { skip }, async () => {
  const m = schemaMigrations(contractSchema, mssqlDialect);
  assert.match(m[0]!.sql, /CREATE TABLE "rct_items" \("id" NVARCHAR\(36\) COLLATE Latin1_General_100_BIN2 NOT NULL, "sku" NVARCHAR\(255\) COLLATE Latin1_General_100_BIN2 NOT NULL, "qty" INT NOT NULL, "price" DECIMAL\(18,2\) NOT NULL, "active" BIT NOT NULL/);
  assert.match(m[0]!.sql, /\nGO\n/);
  assert.match(m[1]!.sql, /ALTER TABLE "rct_items" ADD "color"/);
  const url = await scratch();
  await storeFor(url);
  await storeFor(url);                                                                      // a restart: nothing twice
  const p = await new mssql.ConnectionPool(mssqlConfig(url, 1)).connect();
  const v = await p.request().query('SELECT version FROM rct_schema_version ORDER BY version');
  assert.deepEqual(v.recordset.map((x: { version: number }) => x.version), [1, 2, 3]);
  await p.close();
  await assert.rejects(storeFor(url, 'T2'), { code: 'datastore_belongs_to_other' });
  assert.equal(toNamedParams('SELECT $2, $1, $10'), 'SELECT @p2, @p1, @p10');
});

test('mssql: a unique key with a nullable column allows many empty values (filtered index); [ and _ in contains are literal; paging with offset', { skip }, async () => {
  const schema = defineSchema('rct_', [{ version: 1, tables: { t: { key: 'id', columns: { id: 'text', code: { type: 'text', nullable: true }, name: 'text' }, unique: [['code']] } } }]);
  const s = await storeFor(await scratch(), 'T1', schema);
  await s.records(async ({ rec }) => {
    await rec.insert('t', { id: 'a', code: null, name: 'x[1]' });
    await rec.insert('t', { id: 'b', code: null, name: 'y_2' });
    await rec.insert('t', { id: 'c', code: 'C', name: 'Zed' });
    assert.equal(await rec.insertIfAbsent('t', { id: 'd', code: 'C', name: 'dup' }), false);
    await rec.insert('t', { id: 'e', code: 'E', name: 'after' });                        // the transaction goes on
  });
  await assert.rejects(s.records(({ rec }) => rec.insert('t', { id: 'd', code: 'C', name: 'dup' })), { name: 'RecordConflict' });
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', { name: { contains: '[1' } }))).map((r) => r.id), ['a']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', { name: { contains: 'Y_' } }))).map((r) => r.id), ['b']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', {}, { orderBy: [['id', 'asc']], offset: 1 }))).map((r) => r.id), ['b', 'c', 'e']);
  assert.deepEqual((await s.records(({ rec }) => rec.find('t', {}, { offset: 2, limit: 1, orderBy: [['id', 'asc']] }))).map((r) => r.id), ['c']);
  assert.deepEqual(await s.records(({ rec }) => rec.find('t', {}, { limit: 0 })), []);
});

test('mssql: events on records (publish, drain once, consume once, once); named lock serialises; a refused database fails fast after 3 tries', { skip }, async () => {
  const s = await storeFor(await scratch());
  await s.records(async ({ rec, publish }) => { await rec.insert('jobs', { id: 'j1', status: 'p', due_at: new Date(), tries: 0 }); await publish('item.created', { id: 'j1' }); });
  assert.equal(await drainOutbox(s, async () => {}), 1);
  assert.equal(await drainOutbox(s, async () => {}), 0);
  const e = { eventId: 'ev-1', tenantId: 'T1', type: 'thing.happened', payload: {}, source: 'core' };
  assert.deepEqual([await consumeOnceRecords(s, e, async () => {}), await consumeOnceRecords(s, e, async () => {})], ['processed', 'duplicate']);
  assert.equal((await s.onceRecords('k', async () => ({ v: 1 })) as { v: number }).v, 1);
  assert.equal((await s.onceRecords('k', async () => ({ v: 2 })) as { v: number }).v, 1);
  const order: string[] = [];
  await Promise.all(['a', 'b'].map((n) => s.records(async ({ rec }) => { await rec.lock('counter'); order.push(`${n}+`); await new Promise((r) => setTimeout(r, 50)); order.push(`${n}-`); })));
  assert.ok(order.join('') === 'a+a-b+b-' || order.join('') === 'b+b-a+a-', order.join(''));

  const down = new MssqlAdapter('mssql://nobody:x@127.0.0.1:1/none?tls=off');
  cleanup.push(() => down.close());
  for (let i = 0; i < 3; i++) await assert.rejects(down.tx(async () => 1), { code: 'datastore_unavailable' });
  assert.equal(down.state, 'open');
  const t = Date.now(); await assert.rejects(down.tx(async () => 1), { code: 'datastore_unavailable' });
  assert.ok(Date.now() - t < 50);
});
