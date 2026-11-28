// Integration tests: apps (plugins). A new workspace is EMPTY (no apps); apps are added and removed per workspace and enforced on the server.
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
  // the REAL product default: DEFAULT_PLUGINS is empty (the test script sets it to 'all' for the other suites)
  const config = { ...loadConfig(), DEFAULT_PLUGINS: '' };
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} }, whatsappSender: sender, aiFetch: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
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
const install = (t: Auth, slug: string) => call('POST', `/v1/plugins/${slug}/install`, t.accessToken, {});
const uninstall = (t: Auth, slug: string) => call('POST', `/v1/plugins/${slug}/uninstall`, t.accessToken, {});
const order = (t: Auth, customerId: string, productId: string, qty: number) =>
  call('POST', '/v1/orders', t.accessToken, { customerId, lines: [{ productId, qty }] }, { 'idempotency-key': randomUUID() });

test('NEW WORKSPACE IS EMPTY: no apps, no data, and every app route is refused on the server', { skip }, async () => {
  const t = await newTenant('pl1');
  const w = (await call('GET', '/v1/workspace', t.accessToken)).json();
  assert.deepEqual([w.plugins, w.counts, w.profileComplete, w.dataStore.connected], [[], { customers: 0, products: 0, orders: 0, invoices: 0 }, false, false]);
  const list = (await call('GET', '/v1/plugins', t.accessToken)).json().data as { slug: string; installed: boolean }[];
  assert.deepEqual(list.map((p) => [p.slug, p.installed]), [['inventory', false], ['whatsapp', false], ['ai', false], ['payments', false], ['webhooks', false]]);

  const id = randomUUID();
  const refused: [string, string, unknown?][] = [
    ['POST', '/v1/inventory/adjust', { productId: id, qty: 1, reason: 'abc' }], ['GET', `/v1/inventory/${id}/movements`], ['GET', '/v1/ai/status'], ['POST', '/v1/ai/command', { text: 'hello' }],
    ['POST', `/v1/customers/${id}/ai/summary`, {}], ['GET', '/v1/conversations'], ['GET', '/v1/whatsapp/accounts'], ['GET', '/v1/webhooks/endpoints'],
    ['POST', `/v1/invoices/${id}/payment-link`, {}], ['GET', `/v1/invoices/${id}/payment-requests`]
  ];
  for (const [m, url, body] of refused) {
    const r = await call(m as 'GET' | 'POST', url, t.accessToken, body);
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'plugin_not_installed'], `${m} ${url}`);
  }
  for (const [kind, provider, secrets] of [['ai', 'openai', { apiKey: 'sk-test-1234567890' }], ['whatsapp', 'meta_whatsapp', { accessToken: 'x'.repeat(20) }], ['payment', 'razorpay', { keyId: 'k', keySecret: 's', webhookSecret: 'w' }]] as const) {
    const r = await call('POST', '/v1/connections', t.accessToken, { kind, provider, secrets, config: { model: 'm' } });
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'plugin_not_installed'], kind);
  }
  // core is always there
  assert.equal((await call('GET', '/v1/customers', t.accessToken)).statusCode, 200);
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).statusCode, 200);
  assert.equal((await call('GET', '/v1/invoices', t.accessToken)).statusCode, 200);
  // unauthenticated callers still get 401, not a plugin error
  assert.equal((await app.inject({ method: 'GET', url: '/v1/ai/status' })).statusCode, 401);
});

test('INVENTORY APP: without it orders ignore stock; with it stock is enforced; removing it keeps the data', { skip }, async () => {
  const t = await newTenant('pl2');
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: 'W1', name: 'Widget', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Sharma Traders', creditLimit: 1000000 })).json();

  // no Inventory app: selling with zero stock just works, and no stock records are created
  const o1 = await order(t, cust.id, prod.id, 5);
  assert.equal(o1.statusCode, 201, o1.body);
  assert.deepEqual((await admin.query(`SELECT (SELECT count(*)::int FROM stock_movements WHERE tenant_id=$1) AS moves, (SELECT COALESCE(sum(reserved),0)::int FROM stock_levels WHERE tenant_id=$1) AS reserved`, [t.tenantId])).rows[0], { moves: 0, reserved: 0 }); // nothing reserved or recorded
  assert.equal((await call('POST', `/v1/orders/${o1.json().id}/cancel`, t.accessToken, { reason: 'test cancel' })).statusCode, 200); // cancel needs no stock work

  // add the app: stock rules apply
  const sp = await salesperson(t.tenantId, 'sp-pl2');
  assert.equal((await call('POST', '/v1/plugins/inventory/install', sp, {})).statusCode, 403); // only people who manage apps may add them
  const ins = await install(t, 'inventory');
  assert.deepEqual([ins.statusCode, ins.json().plugins], [200, ['inventory']]);
  assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: 10, type: 'opening', reason: 'opening stock' })).statusCode, 200);
  assert.equal((await order(t, cust.id, prod.id, 50)).json().error.code, 'insufficient_stock');
  assert.equal((await order(t, cust.id, prod.id, 4)).statusCode, 201);

  // remove the app: hidden and refused, stock rules off again, but nothing is deleted
  assert.equal((await uninstall(t, 'inventory')).statusCode, 200);
  assert.equal((await call('GET', `/v1/inventory/${prod.id}/movements`, t.accessToken)).statusCode, 403);
  assert.equal((await order(t, cust.id, prod.id, 50)).statusCode, 201);
  assert.ok(Number((await admin.query(`SELECT on_hand FROM stock_levels WHERE tenant_id=$1 AND product_id=$2`, [t.tenantId, prod.id])).rows[0].on_hand) === 10);
  assert.equal((await install(t, 'inventory')).statusCode, 200);
  assert.ok((await call('GET', `/v1/inventory/${prod.id}/movements`, t.accessToken)).json().data.length >= 1); // history is back
  assert.equal((await install(t, 'nonsense')).statusCode, 404);
  assert.ok((await admin.query(`SELECT 1 FROM audit_log WHERE tenant_id=$1 AND action IN ('plugin.install','plugin.uninstall')`, [t.tenantId])).rowCount);
});

test('WHATSAPP APP: connecting needs the app; switching it off stops inbound processing', { skip }, async () => {
  const t = await newTenant('pl3');
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId: '9999000011', wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 403);
  await install(t, 'whatsapp');
  assert.equal((await call('GET', '/v1/plugins', t.accessToken)).json().data.find((p: { slug: string }) => p.slug === 'whatsapp').needsSetup, true); // added but not connected yet
  const phoneNumberId = `${Math.floor(1e14 + Math.random() * 8e14)}`;
  assert.equal((await call('POST', '/v1/whatsapp/accounts', t.accessToken, { phoneNumberId, wabaId: '123456789012', accessToken: 'EAAG-test-token-123456' })).statusCode, 201);
  const wa = (await call('GET', '/v1/plugins', t.accessToken)).json().data.find((p: { slug: string }) => p.slug === 'whatsapp');
  assert.deepEqual([wa.installed, wa.connected, wa.needsSetup], [true, 1, false]);

  const hook = async (text: string) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: '919800000001' }], messages: [{ id: `wamid.${randomUUID()}`, from: '919800000001', type: 'text', text: { body: text } }] } }] }] });
    const r = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', process.env.META_APP_SECRET!).update(raw).digest('hex')}` } });
    return r.json().results[0] as string;
  };
  assert.equal(await hook('hello'), 'unknown_contact'); // processed: this number is not a customer yet
  await uninstall(t, 'whatsapp');
  assert.equal(await hook('hello again'), 'ignored_app_off');
  assert.equal((await admin.query(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1 AND direction='in'`, [t.tenantId])).rows[0].n, 1); // nothing new stored
});

test('BUSINESS PROFILE: invoices need it; GSTIN is validated; progress is reported', { skip }, async () => {
  const t = await newTenant('pl4');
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
  assert.equal((await call('PATCH', '/v1/business-profile', await salesperson(t.tenantId, 'sp-pl4'), { legalName: 'Hacked' })).statusCode, 403);
});

test('EXISTING WORKSPACES KEEP EVERYTHING: a workspace from before apps existed has all apps on', { skip }, async () => {
  const t = await newTenant('pl5');
  await admin.query(`UPDATE tenants SET settings = settings - 'plugins' WHERE id=$1`, [t.tenantId]); // how every older workspace looks
  const list = (await call('GET', '/v1/plugins', t.accessToken)).json().data as { installed: boolean }[];
  assert.ok(list.every((p) => p.installed));
  assert.equal((await call('GET', '/v1/ai/status', t.accessToken)).statusCode, 200);
  // turning one off materialises the list: the rest stay on
  const u = await uninstall(t, 'webhooks');
  assert.deepEqual(u.json().plugins, ['inventory', 'whatsapp', 'ai', 'payments']);
});
