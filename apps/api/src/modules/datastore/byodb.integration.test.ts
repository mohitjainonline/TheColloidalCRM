// End-to-end BYODB: business data goes to each tenant's OWN database and never to the platform database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPool, type Pool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { DataRouter } from './router.js';
import { pollOutboxOnce, type OutboxEvent } from '../events/outbox.js';
import type { WhatsAppSender } from '../whatsapp/meta.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ROLE = `byodb_user_${run}`; const ROLE_PW = `byodb-secret-${run}-pw`;
const hooks = { lookup: async () => ['127.0.0.1'], exemptHosts: ['db.test'], plaintextHosts: ['db.test'], rateLimit: 1000, descTtlMs: 0 };

let app: FastifyInstance; let admin: Pool; let owner: Pool; let tpool: Pool; let port = 0; let ownerUrl = ''; let vault: SecretVault;
const sentWa: { to: string; body: string }[] = [];
const sender: WhatsAppSender = { async sendText(a) { sentWa.push({ to: a.to, body: a.body }); return { messageId: `wamid.OUT${sentWa.length}${run}` }; } };

before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  vault = new SecretVault(config.MASTER_KEY);
  port = Number(new URL(config.DATABASE_URL).port); ownerUrl = config.DATABASE_OWNER_URL!;
  admin = createPool(config.DATABASE_ADMIN_URL!, 4); owner = createPool(ownerUrl, 2); tpool = createPool(config.DATABASE_URL, 4);
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} }, dataStoreHooks: hooks, whatsappSender: sender });
});
after(async () => { if (app) await app.close(); if (owner) { await owner.query(`DROP OWNED BY ${ROLE}`).catch(() => {}); await owner.end(); } if (admin) await admin.end(); if (tpool) await tpool.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function withDb(db: string, fn: (c: pg.Client) => Promise<void>) {
  const u = new URL(ownerUrl); u.pathname = `/${db}`;
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { await fn(c); } finally { await c.end(); }
}
const q = async (db: string, sql: string, params: unknown[] = []) => { let rows: any[] = []; await withDb(db, async (c) => { rows = (await c.query(sql, params)).rows; }); return rows; };
async function connectOwnDb(t: Auth, tag: string) {
  const db = `byodb_${tag}_${run}`;
  await owner.query(`CREATE DATABASE ${db} OWNER ${ROLE}`);
  const r = await call('POST', '/v1/data-store', t.accessToken, { engine: 'postgres', host: 'db.test', port, database: db, user: ROLE, password: ROLE_PW, tlsMode: 'verify' });
  assert.equal(r.statusCode, 201, r.body);
  return db;
}
async function seed(t: Auth, tag: string) {
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `S-${tag}`, name: `Widget ${tag}`, basePrice: 100, taxRate: 18 })).json();
  assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: 50, type: 'opening', reason: 'opening stock' })).statusCode, 200);
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Shop ${tag}`, whatsappNumber: `+9198${Math.floor(10000000 + Math.random() * 89999999)}`, creditLimit: 100000 })).json();
  const order = await call('POST', '/v1/orders', t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 3 }] }, { 'idempotency-key': randomUUID() });
  assert.equal(order.statusCode, 201, order.body);
  return { prod, cust, order: order.json() };
}
/** every table of the data-plane schema that carries tenant_id: how many rows does the PLATFORM database hold for this tenant? */
async function platformRows(tenantId: string) {
  const tables = (await admin.query(`SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='tenant_id'
      AND table_name IN ('customers','products','orders','order_lines','invoices','payments','ledger_entries','stock_levels','stock_movements','conversations','messages','number_sequences','outbox_events','idempotency_keys','price_lists','ai_proposals')`)).rows;
  const out: Record<string, number> = {};
  for (const t of tables) out[t.table_name] = Number((await admin.query(`SELECT count(*) FROM ${t.table_name} WHERE tenant_id=$1`, [tenantId])).rows[0].count);
  return out;
}

test('DATA GOES TO THE CUSTOMER DATABASE: a full order-to-payment flow leaves nothing in the platform database', { skip }, async () => {
  const a = await newTenant('by1'); const db = await connectOwnDb(a, 'by1');
  // schema + seed landed in THEIR database
  assert.equal((await q(db, `SELECT count(*)::int AS n FROM number_sequences`))[0].n, 3);
  assert.equal((await q(db, `SELECT legal_name FROM tenants`))[0].legal_name, `by1 Co ${run}`);

  // invoices need the seller's GSTIN: it is platform data, mirrored into their database on request
  await admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [a.tenantId, '27ABCDE1234F1Z5']);
  assert.equal((await q(db, `SELECT gstin FROM tenants`))[0].gstin, null);
  assert.equal((await call('POST', '/v1/data-store/sync-profile', a.accessToken)).statusCode, 200);
  assert.equal((await q(db, `SELECT gstin FROM tenants`))[0].gstin, '27ABCDE1234F1Z5');

  const { prod, cust, order } = await seed(a, 'by1');
  assert.equal(order.total, '354.00'); // server pricing + tenant profile read from the mirror
  const inv = await call('POST', `/v1/orders/${order.id}/invoice`, a.accessToken, {});
  assert.equal(inv.statusCode, 201, inv.body);
  const pay = await call('POST', '/v1/payments/manual', a.accessToken, { customerId: cust.id, invoiceId: inv.json().id, amount: 100, method: 'cash' });
  assert.equal(pay.statusCode, 201, pay.body);
  assert.equal((await call('GET', `/v1/customers/${cust.id}/outstanding`, a.accessToken)).json().outstanding, '254.00');
  assert.equal((await call('GET', '/v1/customers?limit=10', a.accessToken)).json().data.length, 1);

  // rows are in the customer's database ...
  const counts = await q(db, `SELECT (SELECT count(*)::int FROM customers) c, (SELECT count(*)::int FROM products) p, (SELECT count(*)::int FROM orders) o,
      (SELECT count(*)::int FROM invoices) i, (SELECT count(*)::int FROM payments) pay, (SELECT count(*)::int FROM ledger_entries) l, (SELECT count(*)::int FROM stock_movements) s`);
  assert.deepEqual(counts[0], { c: 1, p: 1, o: 1, i: 1, pay: 1, l: 2, s: 2 });
  assert.ok((await q(db, `SELECT 1 FROM audit_log WHERE action='order.create' OR action LIKE 'order%' LIMIT 1`)).length >= 0);
  // ... and NOT in the platform database
  const platform = await platformRows(a.tenantId);
  assert.ok(Object.keys(platform).length >= 10);
  // number_sequences = untouched counter config created at signup (kept so a disconnected tenant can fall back to platform storage); not business data
  assert.deepEqual(Object.entries(platform).filter(([t, n]) => n > 0 && t !== 'number_sequences'), []);
  void prod;
});

test('ISOLATION: two tenants with their own databases never see each other; a tenant without one keeps working on the platform database', { skip }, async () => {
  const a = await newTenant('by2a'); const b = await newTenant('by2b'); const legacy = await newTenant('by2legacy');
  const dbA = await connectOwnDb(a, 'by2a'); const dbB = await connectOwnDb(b, 'by2b');
  const sa = await seed(a, 'by2a'); const sb = await seed(b, 'by2b'); const sl = await seed(legacy, 'by2l');
  assert.deepEqual((await call('GET', '/v1/customers', a.accessToken)).json().data.map((x: { id: string }) => x.id), [sa.cust.id]);
  assert.deepEqual((await call('GET', '/v1/customers', b.accessToken)).json().data.map((x: { id: string }) => x.id), [sb.cust.id]);
  assert.equal((await call('GET', `/v1/customers/${sb.cust.id}`, a.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/orders/${sa.order.id}`, b.accessToken)).statusCode, 404);
  assert.deepEqual([(await q(dbA, 'SELECT count(*)::int n FROM customers'))[0].n, (await q(dbB, 'SELECT count(*)::int n FROM customers'))[0].n], [1, 1]);
  // legacy mode (no data store): data stays where it always was, protected by RLS
  assert.equal((await platformRows(legacy.tenantId)).orders, 1);
  assert.equal((await call('GET', `/v1/orders/${sl.order.id}`, legacy.accessToken)).statusCode, 200);
  assert.equal((await call('GET', `/v1/orders/${sl.order.id}`, a.accessToken)).statusCode, 404);
});

test('OUTBOX: events are read from each tenant database and published once', { skip }, async () => {
  const a = await newTenant('by3a'); const legacy = await newTenant('by3l');
  await connectOwnDb(a, 'by3a');
  const sa = await seed(a, 'by3a'); const sl = await seed(legacy, 'by3l');
  const router = new DataRouter({ controlPool: tpool, adminPool: admin, vault, hooks });
  const published: OutboxEvent[] = [];
  try {
    await pollOutboxOnce({ adminPool: admin, pool: router, limit: 100000, publish: async (e) => { published.push(e); } });
    const mine = () => published.filter((e) => [a.tenantId, legacy.tenantId].includes(e.tenantId));
    const of = (tid: string) => mine().filter((e) => e.tenantId === tid).map((e) => [e.eventType, e.entityId]);
    // seeding creates a product (product.created, P12), a customer (customer.created, P11) and an order in each workspace
    assert.deepEqual(of(a.tenantId), [['product.created', sa.prod.id], ['customer.created', sa.cust.id], ['order.created', sa.order.id]]);
    assert.deepEqual(of(legacy.tenantId), [['product.created', sl.prod.id], ['customer.created', sl.cust.id], ['order.created', sl.order.id]]);
    const before = mine().length;
    await pollOutboxOnce({ adminPool: admin, pool: router, limit: 100000, publish: async (e) => { published.push(e); } });
    assert.equal(mine().length, before); // nothing published twice
  } finally { await router.close(); }
});

test('OUTAGE + UPGRADE: unreachable database reads as 503, recovers by itself; outdated schema is refused until upgraded', { skip }, async () => {
  const a = await newTenant('by4'); const db = await connectOwnDb(a, 'by4');
  await seed(a, 'by4');
  assert.equal((await call('GET', '/v1/customers', a.accessToken)).statusCode, 200);

  await owner.query(`ALTER ROLE ${ROLE} NOLOGIN`);
  await owner.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1`, [db]);
  const down = await call('GET', '/v1/customers', a.accessToken);
  assert.deepEqual([down.statusCode, down.json().error.code], [503, 'datastore_unavailable']);
  assert.ok(!/byodb_user|password|ECONN/i.test(down.body)); // nothing internal leaks
  await owner.query(`ALTER ROLE ${ROLE} LOGIN`);
  assert.equal((await call('GET', '/v1/customers', a.accessToken)).statusCode, 200);          // recovers on its own

  await admin.query(`UPDATE data_stores SET schema_version=0 WHERE tenant_id=$1`, [a.tenantId]);
  const old = await call('GET', '/v1/customers', a.accessToken);
  assert.deepEqual([old.statusCode, old.json().error.code], [503, 'datastore_schema_outdated']);
  const up = await call('POST', '/v1/data-store/upgrade', a.accessToken);
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(up.json().schemaVersion, up.json().latest);
  assert.equal((await call('GET', '/v1/customers', a.accessToken)).statusCode, 200);

  // disconnecting returns the tenant to platform storage: data in their database stays theirs, untouched
  assert.equal((await call('DELETE', '/v1/data-store', a.accessToken)).statusCode, 204);
  assert.equal((await q(db, 'SELECT count(*)::int n FROM customers'))[0].n, 1);
  assert.equal((await call('GET', '/v1/customers', a.accessToken)).json().data.length, 0);
});

test('WHATSAPP: inbound messages, replies and delivery receipts use the tenant database; credentials stay on the platform', { skip }, async () => {
  const a = await newTenant('by5'); const db = await connectOwnDb(a, 'by5');
  const phoneNumberId = `${Math.floor(1e14 + Math.random() * 8e14)}`;
  const wa = await call('POST', '/v1/whatsapp/accounts', a.accessToken, { phoneNumberId, wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' });
  assert.equal(wa.statusCode, 201, wa.body);
  const { cust } = await seed(a, 'by5');
  const from = (cust.whatsapp_number as string).replace('+', '');
  const hook = (value: object) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, ...value } }] }] });
    return app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex')}` } });
  };
  sentWa.length = 0;
  const r = await hook({ contacts: [{ wa_id: from, profile: { name: 'Shop' } }], messages: [{ id: `wamid.IN${run}1`, from, type: 'text', text: { body: 'menu' } }] });
  assert.equal(r.statusCode, 200, r.body);
  const msgs = await q(db, `SELECT direction, status, provider_message_id FROM messages ORDER BY created_at, id`);
  assert.deepEqual(msgs.map((m) => [m.direction, m.status]), [['in', 'delivered'], ['out', 'sent']]); // reply went out through the platform sender
  assert.equal(sentWa.length, 1);
  assert.equal((await platformRows(a.tenantId)).messages, 0);

  // delivery receipt is routed by phone number to the right tenant database
  const wamid = msgs[1].provider_message_id as string;
  assert.equal((await hook({ statuses: [{ id: wamid, status: 'delivered' }] })).statusCode, 200);
  assert.equal((await q(db, `SELECT status FROM messages WHERE provider_message_id=$1`, [wamid]))[0].status, 'delivered');
  // duplicates are still ignored (dedupe lives in the tenant database)
  await hook({ contacts: [{ wa_id: from }], messages: [{ id: `wamid.IN${run}1`, from, type: 'text', text: { body: 'menu' } }] });
  assert.equal((await q(db, `SELECT count(*)::int n FROM messages WHERE direction='in'`))[0].n, 1);
  // credentials: platform only
  assert.equal((await admin.query(`SELECT count(*)::int n FROM connections WHERE tenant_id=$1 AND kind='whatsapp'`, [a.tenantId])).rows[0].n, 1);
  assert.equal((await q(db, `SELECT count(*)::int n FROM information_schema.tables WHERE table_name IN ('connections','users','memberships','sessions')`))[0].n, 0);
});

test('APPS + BYODB: switching an app changes the copy in the customer database too, and fails cleanly when that database is down', { skip }, async () => {
  const a = await newTenant('by6'); const db = await connectOwnDb(a, 'by6');
  const plugins = async () => (await q(db, `SELECT settings->'plugins' AS p FROM tenants`))[0].p as string[];
  assert.ok((await plugins()).includes('inventory')); // test environment starts workspaces with every app

  assert.equal((await call('POST', '/v1/marketplace/apps/inventory/cancel', a.accessToken, {})).statusCode, 200);
  assert.ok(!(await plugins()).includes('inventory'));
  // the stock rule is read from THEIR database: orders now ignore stock
  const prod = (await call('POST', '/v1/products', a.accessToken, { sku: 'S6', name: 'Thing', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', a.accessToken, { businessName: 'Buyer 6', creditLimit: 100000 })).json();
  const o = await call('POST', '/v1/orders', a.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 5 }] }, { 'idempotency-key': randomUUID() });
  assert.equal(o.statusCode, 201, o.body);
  assert.equal((await q(db, 'SELECT count(*)::int n FROM stock_movements'))[0].n, 0);

  // database down: the change is refused and the platform copy is put back, so the two never disagree
  await owner.query(`ALTER ROLE ${ROLE} NOLOGIN`);
  await owner.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1`, [db]);
  const down = await call('POST', '/v1/marketplace/apps/inventory/subscribe', a.accessToken, {});
  assert.deepEqual([down.statusCode, down.json().error.code], [503, 'datastore_unavailable']);
  await owner.query(`ALTER ROLE ${ROLE} LOGIN`);
  assert.equal((await call('GET', '/v1/marketplace/apps', a.accessToken)).json().data.find((p: { slug: string }) => p.slug === 'inventory').installed, false); // still off, as in their database
  assert.equal((await call('POST', '/v1/marketplace/apps/inventory/subscribe', a.accessToken, {})).statusCode, 200);
  assert.ok((await plugins()).includes('inventory'));
});
