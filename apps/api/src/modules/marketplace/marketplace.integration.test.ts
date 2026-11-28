// Integration tests: apps marketplace. A new workspace is EMPTY (no apps, not even Customers); apps are subscribed per
// workspace with their dependencies, enforced on the server, and cancelling keeps the data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';
import type { WhatsAppSender } from '../whatsapp/meta.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let app: FastifyInstance; let admin: Pool;
const sent: string[] = [];
const sender: WhatsAppSender = { async sendText(a) { sent.push(a.body); return { messageId: `wamid.P${sent.length}${run}` }; } };
before(async () => {
  if (!enabled) return;
  // the REAL product default: DEFAULT_APPS is empty (the test script sets it to 'all' for the other suites)
  const config = { ...loadConfig(), DEFAULT_APPS: '', DEV_APPS: '' };
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} }, whatsappSender: sender, aiFetch: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
type AppRow = { slug: string; installed: boolean; status: string | null; access: string | null; missingDependencies: string[]; trialEndsAt: string | null; needsSetup: boolean; connected: number };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function salesperson(tenantId: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'))`, [tenantId, u.id]);
  return (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
}
const subscribe = (t: Auth, slug: string, withDependencies?: boolean) => call('POST', `/v1/marketplace/apps/${slug}/subscribe`, t.accessToken, withDependencies === undefined ? {} : { withDependencies });
const cancel = (t: Auth, slug: string) => call('POST', `/v1/marketplace/apps/${slug}/cancel`, t.accessToken, {});
const apps = async (t: Auth) => (await call('GET', '/v1/marketplace/apps', t.accessToken)).json().data as AppRow[];
const mirror = async (t: Auth) => (await admin.query(`SELECT settings->'plugins' AS p FROM tenants WHERE id=$1`, [t.tenantId])).rows[0].p as string[];
const order = (t: Auth, customerId: string, productId: string, qty: number) =>
  call('POST', '/v1/orders', t.accessToken, { customerId, lines: [{ productId, qty }] }, { 'idempotency-key': randomUUID() });

test('NEW WORKSPACE IS EMPTY: no apps at all, and every app route (Customers included) is refused on the server', { skip }, async () => {
  const t = await newTenant('mk1');
  const w = (await call('GET', '/v1/workspace', t.accessToken)).json();
  assert.deepEqual([w.apps, w.profileComplete, w.dataStore.connected], [[], false, false]);
  const list = await apps(t);
  assert.deepEqual(list.map((a) => a.slug), ['customers', 'products', 'inventory', 'orders', 'invoices', 'payments', 'whatsapp', 'ai', 'webhooks']);
  assert.ok(list.every((a) => !a.installed && a.status === null));
  assert.deepEqual(list.find((a) => a.slug === 'orders')!.missingDependencies, ['customers', 'products']);
  assert.equal((await admin.query('SELECT count(*)::int n FROM app_subscriptions WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 0);

  const id = randomUUID();
  const refused: [string, string, unknown?][] = [
    ['GET', '/v1/customers'], ['POST', '/v1/customers', { businessName: 'X' }], ['GET', '/v1/customer-groups'], ['GET', '/v1/products'], ['GET', '/v1/price-lists'],
    ['GET', `/v1/customers/${id}/price`], ['GET', '/v1/orders'], ['POST', `/v1/orders/${id}/invoice`, {}], ['GET', '/v1/invoices'], ['GET', '/v1/payments'],
    ['GET', `/v1/customers/${id}/ledger`], ['POST', '/v1/inventory/adjust', { productId: id, qty: 1, reason: 'abc' }], ['GET', '/v1/ai/status'],
    ['POST', `/v1/customers/${id}/ai/summary`, {}], ['GET', '/v1/conversations'], ['GET', '/v1/whatsapp/accounts'], ['GET', '/v1/webhooks/endpoints'],
    ['POST', `/v1/invoices/${id}/payment-link`, {}]
  ];
  for (const [m, url, body] of refused) {
    const r = await call(m as 'GET' | 'POST', url, t.accessToken, body);
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'app_not_subscribed'], `${m} ${url}`);
  }
  const conn = await call('POST', '/v1/connections', t.accessToken, { kind: 'ai', provider: 'openai', secrets: { apiKey: 'sk-test-1234567890' }, config: { model: 'm' } });
  assert.deepEqual([conn.statusCode, conn.json().error.code], [403, 'app_not_subscribed']);
  // core stays free
  for (const url of ['/v1/workspace', '/v1/business-profile', '/v1/me', '/v1/marketplace/apps', '/v1/data-store']) assert.equal((await call('GET', url, t.accessToken)).statusCode, 200, url);
  // unauthenticated callers still get 401, not an app error
  assert.equal((await app.inject({ method: 'GET', url: '/v1/customers' })).statusCode, 401);
});

test('DEPENDENCIES: an app needs its dependencies first; they can come along in one step; a used app cannot be cancelled', { skip }, async () => {
  const t = await newTenant('mk2');
  const no = await subscribe(t, 'orders');
  assert.deepEqual([no.statusCode, no.json().error.code], [409, 'app_dependency_missing']);
  assert.match(no.json().error.message, /Orders needs Customers and Products/);
  assert.equal((await subscribe(t, 'payments')).json().error.message, 'Online payments needs Customers, Products, Orders and Invoices & ledger. Add them first.');

  const yes = await subscribe(t, 'orders', true);
  assert.deepEqual([yes.statusCode, yes.json().added], [200, ['customers', 'products', 'orders']]);
  const rows = (await apps(t)).filter((a) => a.installed);
  assert.deepEqual(rows.map((a) => [a.slug, a.status, a.access]), [['customers', 'trial', 'full'], ['products', 'trial', 'full'], ['orders', 'trial', 'full']]);
  const days = (Date.parse(rows[0]!.trialEndsAt!) - Date.now()) / 86_400_000;
  assert.ok(days > 13.9 && days <= 14, `trial ends in ${days} days`);
  assert.deepEqual(await mirror(t), ['customers', 'products', 'orders']);
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).statusCode, 200);
  assert.deepEqual((await subscribe(t, 'orders')).json().added, []);   // already on: nothing changes

  const blocked = await cancel(t, 'customers');
  assert.deepEqual([blocked.statusCode, blocked.json().error.code, blocked.json().error.message], [409, 'app_has_dependents', 'Orders uses Customers. Turn it off first.']);
  const sp = await salesperson(t.tenantId, 'sp-mk2');
  assert.equal((await call('POST', '/v1/marketplace/apps/invoices/subscribe', sp, {})).statusCode, 403);   // only people who manage apps
  assert.equal((await subscribe(t, 'nonsense')).statusCode, 404);
  assert.equal((await call('POST', '/v1/marketplace/apps/orders/subscribe', t.accessToken, { extra: 1 })).statusCode, 400);

  assert.deepEqual((await cancel(t, 'orders')).json(), { slug: 'orders', cancelled: true, endsAt: null });
  assert.deepEqual((await cancel(t, 'orders')).json(), { slug: 'orders', cancelled: false, endsAt: null });   // already off
  assert.equal((await cancel(t, 'customers')).statusCode, 200);
  assert.deepEqual(await mirror(t), ['products']);
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).json().error.code, 'app_not_subscribed');
  const audits = (await admin.query(`SELECT action, after_data->>'slug' AS slug FROM audit_log WHERE tenant_id=$1 AND action LIKE 'app.%' ORDER BY created_at, id`, [t.tenantId])).rows;
  assert.equal(audits.filter((a) => a.action === 'app.subscribe').length, 3);
  assert.deepEqual(audits.filter((a) => a.action === 'app.cancel').map((a) => a.slug).sort(), ['customers', 'orders']);
});

test('CANCEL KEEPS DATA: subscribing again brings everything back, as active (no second trial)', { skip }, async () => {
  const t = await newTenant('mk3');
  await subscribe(t, 'customers');
  const c = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Kept Traders' })).json();
  await cancel(t, 'customers');
  assert.equal((await call('GET', `/v1/customers/${c.id}`, t.accessToken)).statusCode, 403);
  assert.deepEqual((await subscribe(t, 'customers')).json().added, ['customers']);
  assert.equal((await call('GET', `/v1/customers/${c.id}`, t.accessToken)).json().business_name, 'Kept Traders');
  assert.equal((await apps(t)).find((a) => a.slug === 'customers')!.status, 'active');
});

test('READ-ONLY (lapsed subscription): reads work, writes are refused, background work for the app stops', { skip }, async () => {
  const t = await newTenant('mk4');
  await subscribe(t, 'customers');
  await admin.query(`UPDATE app_subscriptions SET status='read_only' WHERE tenant_id=$1 AND app_slug='customers'`, [t.tenantId]); // what billing (P6) will do
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).statusCode, 200);
  const w = await call('POST', '/v1/customers', t.accessToken, { businessName: 'Nope' });
  assert.deepEqual([w.statusCode, w.json().error.code], [403, 'app_read_only']);
  assert.equal((await apps(t)).find((a) => a.slug === 'customers')!.access, 'read_only');
  assert.deepEqual((await call('GET', '/v1/workspace', t.accessToken)).json().apps, ['customers']);   // still in the menu
  const renew = await subscribe(t, 'customers');
  assert.deepEqual([renew.statusCode, renew.json().error.code], [409, 'app_renewal_needed']);
});

test('INVENTORY APP: without it orders ignore stock; with it stock is enforced; turning it off keeps the data', { skip }, async () => {
  const t = await newTenant('mk5');
  await subscribe(t, 'orders', true);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: 'W1', name: 'Widget', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', creditLimit: 1000000 })).json();

  const o1 = await order(t, cust.id, prod.id, 5);
  assert.equal(o1.statusCode, 201, o1.body);
  assert.deepEqual((await admin.query(`SELECT (SELECT count(*)::int FROM stock_movements WHERE tenant_id=$1) AS moves, (SELECT COALESCE(sum(reserved),0)::int FROM stock_levels WHERE tenant_id=$1) AS reserved`, [t.tenantId])).rows[0], { moves: 0, reserved: 0 });
  assert.equal((await call('POST', `/v1/orders/${o1.json().id}/cancel`, t.accessToken, { reason: 'test cancel' })).statusCode, 200);

  assert.deepEqual((await subscribe(t, 'inventory')).json().added, ['inventory']);
  assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: 10, type: 'opening', reason: 'opening stock' })).statusCode, 200);
  assert.equal((await order(t, cust.id, prod.id, 50)).json().error.code, 'insufficient_stock');
  assert.equal((await order(t, cust.id, prod.id, 4)).statusCode, 201);

  assert.equal((await cancel(t, 'inventory')).statusCode, 200);
  assert.equal((await call('GET', `/v1/inventory/${prod.id}/movements`, t.accessToken)).statusCode, 403);
  assert.equal((await order(t, cust.id, prod.id, 50)).statusCode, 201);
  assert.equal(Number((await admin.query(`SELECT on_hand FROM stock_levels WHERE tenant_id=$1 AND product_id=$2`, [t.tenantId, prod.id])).rows[0].on_hand), 10);
  assert.equal((await subscribe(t, 'inventory')).statusCode, 200);
  assert.ok((await call('GET', `/v1/inventory/${prod.id}/movements`, t.accessToken)).json().data.length >= 1);
  assert.equal((await cancel(t, 'products')).json().error.code, 'app_has_dependents');   // Orders and Inventory use it
});

test('WHATSAPP APP: connecting needs the app; turning it off stops inbound processing', { skip }, async () => {
  const t = await newTenant('mk6');
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId: '9999000011', wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 403);
  await subscribe(t, 'whatsapp', true);
  assert.equal((await apps(t)).find((a) => a.slug === 'whatsapp')!.needsSetup, true);
  const phoneNumberId = `${Math.floor(1e14 + Math.random() * 8e14)}`;
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId, wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 201);
  const wa = (await apps(t)).find((a) => a.slug === 'whatsapp')!;
  assert.deepEqual([wa.installed, wa.connected, wa.needsSetup], [true, 1, false]);

  const hook = async (text: string) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: '919800000001' }], messages: [{ id: `wamid.${randomUUID()}`, from: '919800000001', type: 'text', text: { body: text } }] } }] }] });
    const r = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex')}` } });
    return r.json().results[0] as string;
  };
  assert.equal(await hook('hello'), 'unknown_contact');
  await cancel(t, 'whatsapp');
  assert.equal(await hook('hello again'), 'ignored_app_off');
  assert.equal((await admin.query(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1 AND direction='in'`, [t.tenantId])).rows[0].n, 1);
});

test('BUSINESS PROFILE: invoices need it; GSTIN is validated; progress is reported', { skip }, async () => {
  const t = await newTenant('mk7');
  await subscribe(t, 'invoices', true);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: 'P', name: 'Thing', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Buyer', creditLimit: 100000 })).json();
  const o = (await order(t, cust.id, prod.id, 1)).json();
  assert.equal((await call('POST', `/v1/orders/${o.id}/invoice`, t.accessToken, {})).json().error.code, 'seller_state_missing');

  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { gstin: '27ABC' })).statusCode, 400);
  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { nothing: 1 })).statusCode, 400);
  const p = await call('PATCH', '/v1/business-profile', t.accessToken, { legalName: 'Acme Traders Pvt Ltd', gstin: '27abcde1234f1z5', address: { line1: '12 Market Road', city: 'Pune', pincode: '411001' } });
  assert.equal(p.statusCode, 200, p.body);
  assert.deepEqual([p.json().legalName, p.json().gstin], ['Acme Traders Pvt Ltd', '27ABCDE1234F1Z5']);
  assert.equal((await call('GET', '/v1/workspace', t.accessToken)).json().profileComplete, true);
  assert.equal((await call('POST', `/v1/orders/${o.id}/invoice`, t.accessToken, {})).statusCode, 201);
  assert.equal((await call('GET', '/v1/workspace', t.accessToken)).json().counts.invoices, 1);
  assert.equal((await call('PATCH', '/v1/business-profile', await salesperson(t.tenantId, 'sp-mk7'), { legalName: 'Hacked' })).statusCode, 403);
});

test('CONCURRENT SUBSCRIBES: the same app requested twice at once is added once', { skip }, async () => {
  const t = await newTenant('mk8');
  const rs = await Promise.all([subscribe(t, 'customers'), subscribe(t, 'customers'), subscribe(t, 'customers')]);
  assert.ok(rs.every((r) => r.statusCode === 200), rs.map((r) => r.body).join());
  assert.equal(rs.filter((r) => r.json().added.length === 1).length, 1);
  assert.equal((await admin.query('SELECT count(*)::int n FROM app_subscriptions WHERE tenant_id=$1', [t.tenantId])).rows[0].n, 1);
});
