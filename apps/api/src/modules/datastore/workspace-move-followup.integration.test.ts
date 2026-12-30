// D-Any follow-up (2026-12-30).
// 1. An OLD workspace (customers and products still in core) uses "Move everything" in one click: the job first moves
//    core's customers and products into the Customers and Products apps (N2 step 4, verified), then every app's data into
//    the new MySQL. When an app fails, the first step is undone too: everything stays as it was (flags back to core).
// 2. "Move back to One": from the workspace MySQL into a fresh hosted database, verified, switched in one transaction;
//    the MySQL copy is kept. A failed move back switches nothing and drops the fresh database.
// Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a test MySQL) and the usual test databases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const MY = process.env.MYSQL_TEST_URL;
const skip = inventoryTestsEnabled && MY ? false : 'needs the test databases and MYSQL_TEST_URL';
const run = Date.now().toString(36);
const tls = (uri: string) => ({ uri, ssl: { rejectUnauthorized: false } });
const dbs: string[] = [];
let h: CoreWithInventory;
before(async () => {
  if (skip) return;
  // MASTER_DATA_IN_NEW not set: new workspaces keep customers and products in core (an "old" workspace)
  h = await coreWithInventory({ dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100, movePollMs: 50, masterSettleMs: 0, outboxWaitMs: 2000 },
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
  for (let i = 0; i < 600; i++) {
    const r = (await call('GET', '/v1/data-store/move', tok)).json().move;
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('move did not finish');
}
type Part = { slug: string; status: string; rows?: number; tables?: { table: string; rows: number }[]; error?: string };
const flags = async (tid: string) => (await h.admin.query(`SELECT settings->>'productsIn' AS p, settings->>'customersIn' AS c FROM tenants WHERE id=$1`, [tid])).rows[0];
/** Rows of one table in a hosted database by name (the owner login). */
async function inHosted(database: string, sql: string) {
  const u = new URL(h.config.DATABASE_OWNER_URL!); u.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { return (await c.query(sql)).rows; } finally { await c.end(); }
}
const dbExists = async (name: string) => !!(await h.admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount;

test('OLD WORKSPACE: Move everything moves core customers/products into the apps first; a failure undoes it; then one click works; then MOVE BACK to One', { skip }, async () => {
  const u = new URL(MY!);
  const s = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `mvold-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Old', businessName: `Old Shop ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  const t = s.json() as { accessToken: string; tenantId: string };
  // moving FROM a workspace database takes every subscribed app that can run there; this harness runs only these apps
  await h.admin.query(`DELETE FROM app_subscriptions WHERE tenant_id=$1 AND app_slug <> ALL($2)`, [t.tenantId, ['inventory', 'payments', 'whatsapp', 'ai', 'webhooks', 'products', 'customers']]);
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const p = await call('POST', '/v1/products', t.accessToken, { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 });
  assert.equal(p.statusCode, 201, p.body);
  const cu = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', whatsappNumber: '+919876500021' });
  assert.equal(cu.statusCode, 201, cu.body);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/a', events: ['order.created'] })).statusCode, 201);
  assert.deepEqual(await flags(t.tenantId), { p: null, c: null });       // in core
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().masterDataInCore, true);

  const target = (database: string) => ({ engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' });
  // direct connect is still refused, pointing to Move everything
  const direct = await call('POST', '/v1/data-store', t.accessToken, target(await scratch()));
  assert.deepEqual([direct.statusCode, direct.json().error.code], [409, 'master_data_in_core']);
  assert.match(direct.json().error.message, /Move everything/);

  // 1. the webhooks app cannot be reached: the master-data step ran and is undone; nothing else switched
  h.down('webhooks', t.tenantId);
  const bad = await call('POST', '/v1/data-store/move', t.accessToken, target(await scratch()));
  assert.equal(bad.statusCode, 202, bad.body);
  const failed = await waitMove(t.accessToken);
  h.up('webhooks');
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.master.status, 'undone', JSON.stringify(failed.master));
  assert.match(failed.error, /Nothing was switched/);
  assert.deepEqual(await flags(t.tenantId), { p: 'core', c: 'core' });   // back on core, as before
  const runs = (await h.admin.query(`SELECT kind, status FROM master_data_moves WHERE tenant_id=$1 AND status <> 'dry_run' ORDER BY started_at`, [t.tenantId])).rows;
  assert.deepEqual(runs.map((r) => `${r.kind}:${r.status}`), ['move:done', 'rollback:done']);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);
  const listed = await call('GET', '/v1/customers?q=Sharma', t.accessToken);   // core serves them again, writes go on
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().data[0].id, cu.json().id);
  const cu2 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Stores', whatsappNumber: '+919876500022' });
  assert.equal(cu2.statusCode, 201, cu2.body);

  // 2. one click: core -> apps (verified), then every app -> MySQL (verified), one switch
  const database = await scratch();
  const ok = await call('POST', '/v1/data-store/move', t.accessToken, target(database));
  assert.equal(ok.statusCode, 202, ok.body);
  const done = await waitMove(t.accessToken);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.master.status, 'done');
  const parts = done.apps as Part[];
  for (const slug of ['customers', 'products', 'webhooks']) assert.equal(parts.find((x) => x.slug === slug)?.status, 'done', JSON.stringify(parts));
  assert.equal(parts.find((x) => x.slug === 'customers')!.tables!.find((x) => x.table === 'customers')!.rows, 2);   // both, incl. the one made after the failure
  assert.deepEqual(await flags(t.tenantId), { p: 'app', c: 'app' });
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store.engine, 'mysql');
  const my = await mysql.createConnection(tls(`${u.protocol}//${u.username}:${u.password}@${u.host}/${database}`));
  const ids = async (sql: string) => ((await my.query(sql))[0] as { id: string }[]).map((r) => r.id).sort();
  assert.deepEqual(await ids('SELECT id FROM cus_customers'), [cu.json().id, cu2.json().id].sort());   // same ids as in core
  assert.deepEqual(await ids('SELECT id FROM prd_products'), [p.json().id]);
  // a new customer in MySQL, before going back (after core's 10 s "where is it" cache; in production the master step's
  // pause covers those seconds, here it is 0)
  await new Promise((r) => setTimeout(r, 10_500));
  const cu3 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Verma Mart', whatsappNumber: '+919876500023' });
  assert.equal(cu3.statusCode, 201, cu3.body);

  // 3. move back to One, first failing (an app is down): nothing switches, the fresh database is dropped
  const hostedBefore = (await h.admin.query(`SELECT id, database_name FROM data_stores WHERE tenant_id=$1 AND kind='hosted' AND status <> 'disconnected'`, [t.tenantId])).rows[0];
  h.down('products', t.tenantId);
  const back1 = await call('POST', '/v1/data-store/move-to-hosted', t.accessToken, {});
  assert.equal(back1.statusCode, 202, back1.body);
  assert.deepEqual([back1.json().to_hosted, back1.json().host, back1.json().database_name], [true, null, null]);   // our address is never shown
  const failedBack = await waitMove(t.accessToken);
  h.up('products');
  assert.equal(failedBack.status, 'failed', JSON.stringify(failedBack));
  assert.match(failedBack.error, /Nothing was switched/);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store.engine, 'mysql');
  assert.equal(await dbExists(`ws_${t.tenantId.replace(/-/g, '')}_${failedBack.id.replace(/-/g, '').slice(0, 8)}`), false);

  // 4. move back to One: every app copies into a fresh hosted database and verifies, then one switch
  const back = await call('POST', '/v1/data-store/move-to-hosted', t.accessToken, {});
  assert.equal(back.statusCode, 202, back.body);
  const backDone = await waitMove(t.accessToken);
  assert.equal(backDone.status, 'done', JSON.stringify(backDone));
  assert.equal(backDone.from_store, 'mysql');
  for (const slug of ['customers', 'products', 'webhooks']) assert.equal((backDone.apps as Part[]).find((x) => x.slug === slug)?.status, 'done');
  const info = (await call('GET', '/v1/data-store', t.accessToken)).json();
  assert.equal(info.store, null);                                        // no own database any more: hosted
  const hosted = (await h.admin.query(`SELECT id, database_name FROM data_stores WHERE tenant_id=$1 AND kind='hosted' AND status <> 'disconnected'`, [t.tenantId])).rows;
  assert.equal(hosted.length, 1);
  assert.equal(hosted[0].id, backDone.id);
  assert.notEqual(hosted[0].database_name, hostedBefore?.database_name);
  assert.equal((await inHosted(hosted[0].database_name, 'SELECT id FROM cus_customers')).length, 3);
  if (hostedBefore) assert.equal(await dbExists(hostedBefore.database_name), true);   // the old hosted copy is kept
  // reads and writes now go to the new hosted database
  assert.equal((await call('GET', '/v1/customers?q=Verma', t.accessToken)).json().data[0].id, cu3.json().id);
  const cu4 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Jain Kirana', whatsappNumber: '+919876500024' });
  assert.equal(cu4.statusCode, 201, cu4.body);
  assert.equal((await inHosted(hosted[0].database_name, 'SELECT id FROM cus_customers')).length, 4);
  // their MySQL is kept as it was
  assert.equal((await ids('SELECT id FROM cus_customers')).length, 3);
  await my.end();
  // nothing to move back from now
  assert.equal((await call('POST', '/v1/data-store/move-to-hosted', t.accessToken, {})).json().error.code, 'move_same_store');
});
