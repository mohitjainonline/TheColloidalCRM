// D-Any phase 5: "Move everything" into SQL Server and into MongoDB. A workspace keeps customers, products and webhooks in
// One's hosted database; the subscriber moves everything into their own SQL Server (or MongoDB replica set) in one step.
// Every app copies and verifies its tables, the workspace switches in one transaction, new writes land in the new place,
// the hosted copy stays. Also: the connection test route for both engines (version, wrong password, refused hosts).
// Needs the usual test databases plus MSSQL_TEST_URL / MONGO_TEST_URL (scripts/test-integration.sh starts both in Docker).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mssql from 'mssql';
import { MongoClient } from 'mongodb';
import { scratchMssql, scratchMongo } from '@crm/app-sdk/testing';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const MS = process.env.MSSQL_TEST_URL, MO = process.env.MONGO_TEST_URL;
const run = Date.now().toString(36);
const drops: (() => Promise<void>)[] = [];
let h: CoreWithInventory;
before(async () => {
  if (!inventoryTestsEnabled || (!MS && !MO)) return;
  h = await coreWithInventory({ config: { MASTER_DATA_IN_NEW: 'app' }, dataStoreHooks: { exemptHosts: ['127.0.0.1'], plaintextHosts: MO ? ['127.0.0.1'] : [], rateLimit: 100, movePollMs: 50 },
    webhooks: { lookup: async () => ['93.184.216.34'], send: async () => ({ status: 200 }) } });
  if (MO) {   // a login for the form (the test server does not enforce logins, but checks one that is given)
    const c = new MongoClient(MO); await c.connect();
    await c.db('admin').command({ createUser: 'crm', pwd: 'crmtest', roles: ['root'] }).catch(() => {});
    await c.close();
  }
});
after(async () => { if (h) await h.close(); for (const d of drops) await d().catch(() => {}); });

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

/** A workspace with a product, a customer and a webhook endpoint in the hosted database. */
async function workspace(label: string) {
  const s = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${label}-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Mv', businessName: `${label} ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  const t = s.json() as { accessToken: string; tenantId: string };
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const p = await call('POST', '/v1/products', t.accessToken, { sku: 'RICE-5', name: 'Basmati Rice 5kg', basePrice: 500, taxRate: 5 });
  assert.equal(p.statusCode, 201, p.body);
  const cu = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', whatsappNumber: '+919876500011' });
  assert.equal(cu.statusCode, 201, cu.body);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/a', events: ['order.created'] })).statusCode, 201);
  return { t, productId: p.json().id as string, customerId: cu.json().id as string };
}

async function moveAndCheck(tok: string, target: Record<string, unknown>, engine: string, database: string) {
  const ok = await call('POST', '/v1/data-store/move', tok, target);
  assert.equal(ok.statusCode, 202, ok.body);
  assert.deepEqual([ok.json().status, ok.json().from_store, ok.json().engine], ['running', 'hosted', engine]);
  assert.ok(!ok.body.includes(String(target.password)));
  const done = await waitMove(tok);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const parts = done.apps as Part[];
  for (const slug of ['customers', 'products', 'webhooks']) assert.equal(parts.find((x) => x.slug === slug)?.status, 'done', JSON.stringify(parts));
  assert.equal(parts.find((x) => x.slug === 'customers')!.tables!.find((x) => x.table === 'customers')!.rows, 1);
  const info = (await call('GET', '/v1/data-store', tok)).json();
  assert.deepEqual([info.store.engine, info.store.database_name, info.store.id], [engine, database, done.id]);
}

test('MOVE EVERYTHING: hosted -> own SQL Server; every app verified and switched; reads and new writes there; hosted copy stays', { skip: inventoryTestsEnabled && MS ? false : 'needs the test databases and MSSQL_TEST_URL' }, async () => {
  const { t, customerId, productId } = await workspace('mvms');
  const u = new URL(MS!);
  const db = await scratchMssql('crmt'); drops.push(db.drop);
  const database = new URL(db.url).pathname.slice(1);
  const target = { engine: 'mssql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' };

  // the connection test: version, create rights; a wrong password is named as such (never the driver's text)
  const ping = (await call('POST', '/v1/data-store/test', t.accessToken, target)).json();
  assert.equal(ping.ok, true, JSON.stringify(ping));
  assert.match(ping.serverVersion, /^(SQL Server|Azure SQL) \d+/);
  assert.equal(ping.canCreateTables, true);
  assert.equal((await call('POST', '/v1/data-store/test', t.accessToken, { ...target, password: 'wrong' })).json().category, 'auth_failed');
  assert.equal((await call('POST', '/v1/data-store/test', t.accessToken, { ...target, host: '10.1.2.3' })).json().category, 'invalid_host');
  // connecting directly would leave the hosted data behind
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, target)).json().error.code, 'hosted_has_data');

  await moveAndCheck(t.accessToken, target, 'mssql', database);
  assert.equal((await call('GET', '/v1/customers?q=Sharma', t.accessToken)).json().data[0].id, customerId);
  const cu2 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Stores', whatsappNumber: '+919876500012' });
  assert.equal(cu2.statusCode, 201, cu2.body);
  const p = await new mssql.ConnectionPool({ server: '127.0.0.1', port: Number(u.port), user: target.user, password: target.password, database, options: { encrypt: true, trustServerCertificate: true } }).connect();
  try {
    const ids = async (q: string) => (await p.request().query(q)).recordset.map((r: { id: string }) => r.id).sort();
    assert.deepEqual(await ids('SELECT id FROM cus_customers'), [customerId, cu2.json().id].sort());
    assert.deepEqual(await ids('SELECT id FROM prd_products'), [productId]);
    assert.equal((await ids('SELECT id FROM wh_endpoints')).length, 1);
  } finally { await p.close(); }
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM cus_customers')).length, 1);   // the hosted copy as it was
  assert.equal((await call('DELETE', '/v1/data-store', t.accessToken)).json().error.code, 'disconnect_needs_confirmation');
});

test('MOVE EVERYTHING: hosted -> own MongoDB (replica set); every app verified and switched; reads and new writes there; hosted copy stays', { skip: inventoryTestsEnabled && MO ? false : 'needs the test databases and MONGO_TEST_URL' }, async () => {
  const { t, customerId, productId } = await workspace('mvmo');
  const u = new URL(MO!);
  const db = await scratchMongo('crmt'); drops.push(db.drop);
  const database = new URL(db.url).pathname.slice(1);
  const target = { engine: 'mongodb', host: '127.0.0.1', port: Number(u.port), database, user: 'crm', password: 'crmtest', tlsMode: 'require' };

  const ping = (await call('POST', '/v1/data-store/test', t.accessToken, target)).json();
  assert.equal(ping.ok, true, JSON.stringify(ping));
  assert.match(ping.serverVersion, /^MongoDB \d+/);
  assert.equal((await call('POST', '/v1/data-store/test', t.accessToken, { ...target, password: 'wrong' })).json().category, 'auth_failed');
  assert.equal((await call('POST', '/v1/data-store/test', t.accessToken, { ...target, host: 'mongodb+srv://localhost' })).json().category, 'invalid_host');
  assert.equal((await call('POST', '/v1/data-store/test', t.accessToken, { ...target, host: '127.0.0.1:80' })).json().category, 'invalid_host');

  await moveAndCheck(t.accessToken, target, 'mongodb', database);
  assert.equal((await call('GET', '/v1/customers?q=sharma', t.accessToken)).json().data[0].id, customerId);   // contains, any case
  const cu2 = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Stores', whatsappNumber: '+919876500012' });
  assert.equal(cu2.statusCode, 201, cu2.body);
  const c = new MongoClient(MO!); await c.connect();
  try {
    const ids = async (coll: string) => (await c.db(database).collection(coll).find({}, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)).sort();
    assert.deepEqual(await ids('cus_customers'), [customerId, cu2.json().id].sort());
    assert.deepEqual(await ids('prd_products'), [productId]);
    assert.equal((await ids('wh_endpoints')).length, 1);
  } finally { await c.close(); }
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM cus_customers')).length, 1);
});
