// D-Any phase 3: "Move everything". A workspace keeps customers, products and webhooks in One's hosted database; the
// subscriber chooses their own MySQL 8 and moves everything in one step. Every app copies and verifies its tables, then
// the workspace switches in one transaction; the hosted copy stays. When one app fails, nothing switches and the job
// says which app. Disconnecting afterwards needs an explicit "apps start empty" confirmation.
// Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a test MySQL) and the usual test databases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const MY = process.env.MYSQL_TEST_URL;
const skip = inventoryTestsEnabled && MY ? false : 'needs the test databases and MYSQL_TEST_URL';
const run = Date.now().toString(36);
const tls = (uri: string) => ({ uri, ssl: { rejectUnauthorized: false } });
const dbs: string[] = [];
let h: CoreWithInventory;
before(async () => {
  if (skip) return;
  h = await coreWithInventory({ config: { MASTER_DATA_IN_NEW: 'app' }, dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100, movePollMs: 50 },
    webhooks: { lookup: async () => ['93.184.216.34'], send: async () => ({ status: 200 }) } });
});
after(async () => {
  if (h) await h.close();
  if (MY) { const c = await mysql.createConnection(tls(MY)); for (const d of dbs) await c.query(`DROP DATABASE IF EXISTS \`${d}\``); await c.end(); }
});
async function scratch() {
  const name = `crmt_${randomBytes(5).toString('hex')}`; dbs.push(name);
  const c = await mysql.createConnection(tls(MY!)); await c.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); await c.end();
  return name;
}
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) => h.core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function waitMove(tok: string) {
  for (let i = 0; i < 400; i++) {
    const r = (await call('GET', '/v1/data-store/move', tok)).json().move;
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('move did not finish');
}
type Part = { slug: string; status: string; rows?: number; tables?: { table: string; rows: number }[]; error?: string };

test('MOVE EVERYTHING: hosted -> own MySQL; a failing app switches nothing; then every app verified and switched; the hosted copy stays; disconnect needs confirmation', { skip }, async () => {
  const u = new URL(MY!);
  const s = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `mvall-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Mv', businessName: `Move All ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  const t = s.json() as { accessToken: string; tenantId: string };
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const p = await call('POST', '/v1/products', t.accessToken, { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 });
  assert.equal(p.statusCode, 201, p.body);
  const cu = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', whatsappNumber: '+919876500011' });
  assert.equal(cu.statusCode, 201, cu.body);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/a', events: ['order.created'] })).statusCode, 201);
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM cus_customers')).length, 1);

  const target = (database: string) => ({ engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' });
  // connecting directly would leave the hosted data behind: refused, pointing to Move everything
  const direct = await call('POST', '/v1/data-store', t.accessToken, target(await scratch()));
  assert.deepEqual([direct.statusCode, direct.json().error.code], [409, 'hosted_has_data']);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().hostedHasData, true);
  assert.equal((await call('POST', '/v1/data-store/move', t.accessToken, { ...target(await scratch()), engine: 'postgres' })).json().error.code, 'move_target_not_supported');
  assert.equal((await call('POST', '/v1/data-store/move', t.accessToken, { ...target(await scratch()), password: 'wrong' })).json().error.code, 'datastore_auth_failed');
  assert.equal((await call('GET', '/v1/data-store/move', t.accessToken)).json().move, null);

  // 1. one app cannot be reached: the job fails naming it, NOTHING switches, the apps keep working on the hosted data
  h.down('webhooks', t.tenantId);
  const bad = await call('POST', '/v1/data-store/move', t.accessToken, target(await scratch()));
  assert.equal(bad.statusCode, 202, bad.body);
  assert.ok(!bad.body.includes(decodeURIComponent(u.password)));
  const failed = await waitMove(t.accessToken);
  h.up('webhooks');
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.match(failed.error, /^Connect other tools .*Nothing was switched/);
  assert.equal((failed.apps as Part[]).find((x) => x.slug === 'webhooks')!.status, 'failed');
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);
  assert.equal((await h.admin.query(`SELECT count(*)::int AS n FROM data_stores WHERE tenant_id=$1 AND kind='byodb' AND status <> 'disconnected'`, [t.tenantId])).rows[0].n, 0);
  assert.equal((await h.admin.query(`SELECT count(*)::int AS n FROM data_store_moves WHERE tenant_id=$1 AND status='running'`, [t.tenantId])).rows[0].n, 0);
  const listed = await call('GET', '/v1/customers?q=Sharma', t.accessToken);   // the apps were let go: requests flow again
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().data.length, 1);

  // 2. into a fresh, empty database: every app copies and verifies, then the workspace switches
  const database = await scratch();
  const ok = await call('POST', '/v1/data-store/move', t.accessToken, target(database));
  assert.equal(ok.statusCode, 202, ok.body);
  assert.deepEqual([ok.json().status, ok.json().from_store, ok.json().engine], ['running', 'hosted', 'mysql']);
  assert.equal((await call('POST', '/v1/data-store/move', t.accessToken, target(await scratch()))).json().error.code, 'move_running');
  const done = await waitMove(t.accessToken);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const parts = done.apps as Part[];
  for (const slug of ['customers', 'products', 'webhooks']) assert.equal(parts.find((x) => x.slug === slug)?.status, 'done', JSON.stringify(parts));
  assert.equal(parts.find((x) => x.slug === 'customers')!.tables!.find((x) => x.table === 'customers')!.rows, 1);
  assert.equal(parts.find((x) => x.slug === 'webhooks')!.tables!.find((x) => x.table === 'endpoints')!.rows, 1);

  const info = (await call('GET', '/v1/data-store', t.accessToken)).json();
  assert.deepEqual([info.store.engine, info.store.database_name, info.store.id], ['mysql', database, done.id]);
  // reads and new writes go to their MySQL
  assert.equal((await call('GET', '/v1/customers?q=Sharma', t.accessToken)).json().data[0].id, cu.json().id);
  const cu2 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Stores', whatsappNumber: '+919876500012' });
  assert.equal(cu2.statusCode, 201, cu2.body);
  const c = await mysql.createConnection(tls(`${u.protocol}//${u.username}:${u.password}@${u.host}/${database}`));
  const ids = async (sql: string) => ((await c.query(sql))[0] as { id: string }[]).map((r) => r.id).sort();
  assert.deepEqual(await ids('SELECT id FROM cus_customers'), [cu.json().id, cu2.json().id].sort());
  assert.deepEqual(await ids('SELECT id FROM prd_products'), [p.json().id]);
  assert.equal((await ids('SELECT id FROM wh_endpoints')).length, 1);
  await c.end();
  // the hosted copy is kept as it was (never deleted by a move)
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM cus_customers')).length, 1);

  // disconnect guard: no silent fall back to the (stale) hosted copy
  const g = await call('DELETE', '/v1/data-store', t.accessToken);
  assert.deepEqual([g.statusCode, g.json().error.code], [409, 'disconnect_needs_confirmation']);
  assert.match(g.json().error.message, /start empty/);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store.engine, 'mysql');
  assert.equal((await call('DELETE', '/v1/data-store?confirm=start_empty', t.accessToken)).statusCode, 204);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);
});
