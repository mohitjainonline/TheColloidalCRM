import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { hasDatabase, scratchDatabase } from '../testing/index.js';
import { uuidv7 } from '../ids.js';
import { loadMigrations, migrate, schemaVersion } from './migrations.js';
import { PostgresAdapter } from './postgres.js';
import { StoreManager, staticResolver } from './manager.js';
import type { StoreConfig } from './types.js';

const DIR = fileURLToPath(new URL('../../test-fixtures/migrations', import.meta.url));
const manifest = { slug: 'tst', tablePrefix: 'tst_', engines: ['postgres' as const], events: { emits: ['item.created'], consumes: [] } };
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });

async function db(label: string) { const d = await scratchDatabase(label); cleanup.push(d.drop); return d.url; }

test('store: migrations install, are idempotent, and claim the store for one tenant', { skip: !hasDatabase }, async () => {
  const url = await db('sdk_mig');
  const a = new PostgresAdapter(url); cleanup.push(() => a.close());
  const migrations = await loadMigrations(DIR, 'postgres');
  assert.deepEqual((await migrate(a, { prefix: 'tst_', tenantId: 'T1', migrations })).applied, [1, 2]);
  assert.deepEqual((await migrate(a, { prefix: 'tst_', tenantId: 'T1', migrations })).applied, []);
  assert.equal(await schemaVersion(a, 'tst_'), 2);
  await assert.rejects(migrate(a, { prefix: 'tst_', tenantId: 'T2', migrations }), { code: 'datastore_belongs_to_other', status: 409 });
  // a second app in the same store has its own bookkeeping and does not collide
  await migrate(a, { prefix: 'oth_', tenantId: 'T1', migrations: [{ version: 1, name: '001_x.sql', sql: 'CREATE TABLE oth_x (id uuid PRIMARY KEY)' }] });
  assert.equal(await schemaVersion(a, 'oth_'), 1);
  assert.equal(await schemaVersion(a, 'tst_'), 2);
});

test('store: two replicas migrating at once apply each migration exactly once', { skip: !hasDatabase }, async () => {
  const url = await db('sdk_race');
  const a = new PostgresAdapter(url), b = new PostgresAdapter(url); cleanup.push(() => a.close(), () => b.close());
  const migrations = await loadMigrations(DIR, 'postgres');
  const [ra, rb] = await Promise.all([migrate(a, { prefix: 'tst_', tenantId: 'T1', migrations }), migrate(b, { prefix: 'tst_', tenantId: 'T1', migrations })]);
  assert.deepEqual([...ra.applied, ...rb.applied].sort(), [1, 2]);
});

test('store: a failed transaction leaves neither data nor events; undeclared events are refused', { skip: !hasDatabase }, async () => {
  const url = await db('sdk_tx');
  const stores = new StoreManager({ manifest, resolver: staticResolver(() => ({ id: 's1', engine: 'postgres', connection: url })), migrationsDir: DIR });
  cleanup.push(() => stores.close());
  const s = await stores.forTenant('T1');
  await assert.rejects(s.tx(async ({ db: d, table, publish }) => {
    await d.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, 'A', 1)`, [uuidv7()]);
    await publish('item.created', { sku: 'A' });
    throw new Error('boom');
  }), /boom/);
  await assert.rejects(s.tx(({ publish }) => publish('item.deleted', {})), /not listed/);
  const counts = await s.tx(async ({ db: d, table }) => [
    (await d.query<{ n: string }>(`SELECT count(*) AS n FROM ${table('items')}`))[0]!.n,
    (await d.query<{ n: string }>(`SELECT count(*) AS n FROM ${table('outbox')}`))[0]!.n]);
  assert.deepEqual(counts, ['0', '0']);
  assert.throws(() => s.table('items; drop table x'), /bad table name/);
});

test('store: tenants are routed to their own stores; the LRU bound closes old pools but stays correct', { skip: !hasDatabase }, async () => {
  const urls: Record<string, string> = { T1: await db('sdk_r1'), T2: await db('sdk_r2') };
  const resolver = staticResolver((tid): StoreConfig => ({ id: `store-${tid}`, engine: 'postgres', connection: urls[tid]! }));
  const stores = new StoreManager({ manifest, resolver, migrationsDir: DIR, maxStores: 1 });
  cleanup.push(() => stores.close());
  const add = async (tid: string, sku: string) => (await stores.forTenant(tid)).tx(({ db: d, table }) => d.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, $2, 1)`, [uuidv7(), sku]));
  const skus = async (tid: string) => (await stores.forTenant(tid)).tx(async ({ db: d, table }) => (await d.query<{ sku: string }>(`SELECT sku FROM ${table('items')} ORDER BY sku`)).map((r) => r.sku));
  await add('T1', 'one'); await add('T2', 'two'); await add('T1', 'uno');
  assert.deepEqual(await skus('T1'), ['one', 'uno']);
  assert.deepEqual(await skus('T2'), ['two']);
  assert.deepEqual(stores.tenants().sort(), ['T1', 'T2']);
});

test('store: an unsupported engine and an unreachable database give clear errors', { skip: !hasDatabase }, async () => {
  const sheets = new StoreManager({ manifest, resolver: staticResolver(() => ({ id: 'x', engine: 'sheets', connection: {} })), migrationsDir: DIR });
  await assert.rejects(sheets.forTenant('T1'), { code: 'engine_not_supported', status: 422 });
  const down = new StoreManager({ manifest, resolver: staticResolver(() => ({ id: 'd', engine: 'postgres', connection: 'postgres://u:p@127.0.0.1:1/x' })), migrationsDir: DIR });
  cleanup.push(() => down.close());
  await assert.rejects(down.forTenant('T1'), { code: 'datastore_unavailable', status: 503 });
});

test('store.once: runs once per key, even when called twice at the same moment; a failure leaves no key behind', { skip: !hasDatabase }, async () => {
  const url = await db('sdk_once');
  const stores = new StoreManager({ manifest, resolver: staticResolver(() => ({ id: 'once', engine: 'postgres', connection: url })), migrationsDir: DIR });
  cleanup.push(() => stores.close());
  const s = await stores.forTenant('T1');
  let runs = 0;
  const op = () => s.once('reserve:o1', async ({ db: d, table }) => { runs++; await d.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, 'O1', 1)`, [uuidv7()]); return { ok: runs }; });
  const results = await Promise.all([op(), op(), op()]);
  assert.deepEqual(results.map((r) => r.ok), [results[0]!.ok, results[0]!.ok, results[0]!.ok]);
  assert.deepEqual(await op(), results[0]);
  const n = await s.tx(async ({ db: d, table }) => (await d.query<{ n: string }>(`SELECT count(*) AS n FROM ${table('items')} WHERE sku='O1'`))[0]!.n);
  assert.equal(n, '1');
  await assert.rejects(s.once('k2', async () => { throw new Error('nope'); }), /nope/);
  assert.deepEqual(await s.once('k2', async () => 'second try'), 'second try');
});
