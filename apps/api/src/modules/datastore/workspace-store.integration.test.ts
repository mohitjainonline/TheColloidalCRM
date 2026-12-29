// D-Any phase 1: a workspace chooses ONE database for all its business data. Here: MySQL 8 at workspace level.
// Customers and products (in the Customers / Products apps) and every other app with no store of its own keep their data
// in that MySQL; core's platform tables keep nothing of it. A workspace whose customers are still in core is refused
// (core's own tables only run on PostgreSQL). Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a test MySQL).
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
let h: CoreWithInventory; let legacy: CoreWithInventory;
before(async () => {
  if (skip) return;
  const lookup = async () => ['93.184.216.34'];
  h = await coreWithInventory({ config: { MASTER_DATA_IN_NEW: 'app' }, dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100 }, webhooks: { lookup, send: async () => ({ status: 200 }) } });
});
after(async () => {
  if (h) await h.close();
  if (legacy) await legacy.close();
  if (MY) { const c = await mysql.createConnection(tls(MY)); for (const d of dbs) await c.query(`DROP DATABASE IF EXISTS \`${d}\``); await c.end(); }
});
async function scratch() {
  const name = `crmt_${randomBytes(5).toString('hex')}`; dbs.push(name);
  const c = await mysql.createConnection(tls(MY!)); await c.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); await c.end();
  return name;
}
const signup = async (core: CoreWithInventory['core'], name: string) => {
  const s = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  return s.json() as { accessToken: string; tenantId: string };
};

test('WORKSPACE STORE (MySQL): customers, products and apps keep their data in the workspace MySQL; core keeps none of it', { skip }, async () => {
  const u = new URL(MY!);
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) => h.core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
  const t = await signup(h.core, 'wsmy');
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const database = await scratch();
  const base = { engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' };

  assert.equal((await call('POST', '/v1/data-store', t.accessToken, { ...base, password: 'wrong' })).json().error.code, 'datastore_auth_failed');
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, { ...base, engine: 'oracle' })).statusCode, 400);
  const ok = await call('POST', '/v1/data-store', t.accessToken, base);
  assert.equal(ok.statusCode, 201, ok.body);
  assert.deepEqual([ok.json().engine, ok.json().database_name, ok.json().schema_version], ['mysql', database, 0]);
  assert.ok(!ok.body.includes(base.password));
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, base)).statusCode, 409);   // one workspace store
  const info = (await call('GET', '/v1/data-store', t.accessToken)).json();
  assert.deepEqual(info.supportedEngines, ['postgres', 'mysql', 'mssql', 'mongodb']);
  assert.equal(info.store.engine, 'mysql');
  assert.equal((await call('POST', '/v1/data-store/check', t.accessToken)).json().ok, true);
  assert.equal((await call('POST', '/v1/data-store/upgrade', t.accessToken)).statusCode, 404);  // core's schema is PostgreSQL only

  // the same addresses as always: a product, a customer, a webhook endpoint
  const p = await call('POST', '/v1/products', t.accessToken, { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 });
  assert.equal(p.statusCode, 201, p.body);
  const cu = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', whatsappNumber: '+919876500011' });
  assert.equal(cu.statusCode, 201, cu.body);
  const ep = await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/ws', events: ['customer.created'] });
  assert.equal(ep.statusCode, 201, ep.body);
  const found = (await call('GET', '/v1/customers?q=Sharma', t.accessToken)).json().data;
  assert.deepEqual(found.map((c: { id: string }) => c.id), [cu.json().id]);

  // ...and they are in THEIR MySQL, not in core's database
  const c = await mysql.createConnection(tls(`${u.protocol}//${u.username}:${u.password}@${u.host}/${database}`));
  const ids = async (sql: string) => ((await c.query(sql))[0] as { id: string }[]).map((r) => r.id);
  assert.deepEqual(await ids('SELECT id FROM cus_customers'), [cu.json().id]);
  assert.deepEqual(await ids('SELECT id FROM prd_products'), [p.json().id]);
  assert.deepEqual(await ids('SELECT id FROM wh_endpoints'), [ep.json().id]);
  await c.end();
  assert.equal((await h.admin.query('SELECT count(*)::int AS n FROM customers WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 0);
  assert.equal((await h.admin.query('SELECT count(*)::int AS n FROM products WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 0);
  const rows = (await h.admin.query(`SELECT engine, app_slug FROM data_stores WHERE tenant_id=$1 AND status <> 'disconnected'`, [t.tenantId])).rows;
  assert.deepEqual(rows, [{ engine: 'mysql', app_slug: null }]);
});

test('WORKSPACE STORE (MySQL): refused while customers and products are still in core; the database allows only the known engines at workspace level', { skip }, async () => {
  legacy = await coreWithInventory({ dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100 } });
  const u = new URL(MY!);
  const t = await signup(legacy.core, 'wsold');
  const database = await scratch();
  const r = await legacy.core.inject({ method: 'POST', url: '/v1/data-store', headers: { authorization: `Bearer ${t.accessToken}` },
    payload: { engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' } });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().error.code, 'master_data_in_core');
  // migrations 034-036: PostgreSQL, MySQL, Google Sheet, SQL Server and MongoDB at workspace level; nothing else
  await assert.rejects(legacy.admin.query(`INSERT INTO data_stores (tenant_id, engine) VALUES ($1, 'oracle')`, [t.tenantId]), /data_stores_(workspace_engine|engine_check)/);
  await assert.rejects(legacy.admin.query(`INSERT INTO data_stores (tenant_id, engine) VALUES ($1, 'mongo')`, [t.tenantId]), /data_stores_(workspace_engine|engine_check)/);
});
