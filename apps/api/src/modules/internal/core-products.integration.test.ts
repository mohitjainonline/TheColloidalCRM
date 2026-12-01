// Integration tests (P12): products stay in core as master data; apps use them and core's prices through
// /internal/core/products and /internal/core/pricing/quote (SDK: client.products, client.pricing) and hear product.* events.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, HttpError, generateKeyPair } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const coreKeys = generateKeyPair(), ordersKeys = generateKeyPair(), stockKeys = generateKeyPair(), invKeys = generateKeyPair();
const b64 = (pem: string) => Buffer.from(pem).toString('base64');

let core: FastifyInstance; let admin: Pool; let orders: CoreClient; let stock: CoreClient; let inventory: CoreClient;

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4);
  const config = { ...base, DEV_APPS: 'demo-stock,demo-orders', CORE_SIGNING_KEY: coreKeys.privateKey,
    APP_PUBLIC_KEYS: `demo-orders=${b64(ordersKeys.publicKey)},demo-stock=${b64(stockKeys.publicKey)},inventory=${b64(invKeys.publicKey)}` };
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} } });
  await core.listen({ port: 0, host: '127.0.0.1' });
  const coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;
  orders = new CoreClient({ coreUrl, appSlug: 'demo-orders', privateKey: ordersKeys.privateKey });
  stock = new CoreClient({ coreUrl, appSlug: 'demo-stock', privateKey: stockKeys.privateKey });
  inventory = new CoreClient({ coreUrl, appSlug: 'inventory', privateKey: invKeys.privateKey });
});
after(async () => { if (core) await core.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, tok: string, payload?: unknown) => core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function workspace(name: string): Promise<Auth> {   // DEFAULT_APPS=all in tests: Customers and Products are on; add the demo apps
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  assert.equal((await call('POST', '/v1/marketplace/apps/demo-orders/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  return t;
}
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as HttpError).code; } };

test('CORE PRODUCTS API: an app lists and reads products (no stock columns), with the same rules, audit and events', { skip }, async () => {
  const t = await workspace('cp1');
  const p = (await call('POST', '/v1/products', t.accessToken, { sku: 'W-1', name: 'Widget', basePrice: 100, taxRate: 18 })).json();
  assert.ok(!('on_hand' in p));                                       // no stock in core any more (P20): it is the Inventory app's
  const viaApp = await orders.products.get(t.tenantId, p.id);
  assert.equal(viaApp.sku, 'W-1');
  assert.ok(!('on_hand' in viaApp) && !('reserved' in viaApp) && !('available' in viaApp));   // stock belongs to Inventory, not to every app
  assert.deepEqual((await orders.products.list(t.tenantId, { skus: ['W-1'] })).map((x) => x.id), [p.id]);
  assert.deepEqual((await orders.products.list(t.tenantId, { q: 'widg', active: true })).map((x) => x.id), [p.id]);
  assert.equal(await code(orders.products.create(t.tenantId, { sku: 'W-2', name: 'x', basePrice: 1 })), 'forbidden_scope');   // demo-orders reads only
  assert.equal(await code(stock.products.list(t.tenantId)), 'forbidden_scope');

  // a price change by a person is announced with the old and the new price
  await call('PATCH', `/v1/products/${p.id}`, t.accessToken, { basePrice: 120 });
  const ev = (await admin.query(`SELECT event_type, payload FROM outbox_events WHERE tenant_id=$1 AND entity_id=$2 ORDER BY created_at`, [t.tenantId, p.id])).rows;
  assert.deepEqual(ev.map((e) => e.event_type), ['product.created', 'product.updated']);
  assert.deepEqual([ev[1].payload.basePrice, ev[1].payload.before.basePrice, ev[1].payload.fields], ['120.00', '100.00', ['basePrice']]);
});

test('CORE PRICING: an app gets the customer\'s real price for each line, from core\'s engine', { skip }, async () => {
  const t = await workspace('cp2');
  const p = (await call('POST', '/v1/products', t.accessToken, { sku: 'P-1', name: 'Paint', basePrice: 200, taxRate: 18 })).json();
  const off = (await call('POST', '/v1/products', t.accessToken, { sku: 'P-2', name: 'Old paint', basePrice: 50, taxRate: 18, isActive: false })).json();
  const list = (await call('POST', '/v1/price-lists', t.accessToken, { name: 'Wholesale', type: 'customer' })).json();
  assert.equal((await call('POST', `/v1/price-lists/${list.id}/items`, t.accessToken, { productId: p.id, price: 150 })).statusCode, 201);
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Hardware', priceListId: list.id })).json();
  const plain = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Walk-in' })).json();

  const two = await orders.pricing.quote(t.tenantId, cust.id, [{ productId: p.id, qty: 2 }, { productId: off.id, qty: 1 }]);
  const q1 = two[0]!, q2 = two[1]!;
  assert.ok(q1.ok && q1.unitPrice === '150.00' && q1.priceSource === 'customer_list' && q1.lineTotal === '354.00', JSON.stringify(q1));
  assert.ok(!q2.ok && q2.code === 'product_inactive', JSON.stringify(q2));
  const q3 = (await orders.pricing.quote(t.tenantId, plain.id, [{ productId: p.id, qty: 1 }]))[0]!;
  assert.ok(q3.ok && q3.unitPrice === '200.00' && q3.priceSource === 'base');
  assert.equal(await code(orders.pricing.quote(t.tenantId, '00000000-0000-4000-8000-000000000000', [{ productId: p.id, qty: 1 }])), 'not_found');
  assert.equal(await code(stock.pricing.quote(t.tenantId, cust.id, [{ productId: p.id, qty: 1 }])), 'forbidden_scope');
  const other = await workspace('cp3');
  assert.equal(await code(orders.pricing.quote(other.tenantId, cust.id, [{ productId: p.id, qty: 1 }])), 'not_found');   // another workspace's customer
});

test('CORE PRODUCTS RULES: only workspaces with the Products app', { skip }, async () => {
  const gone = await workspace('cp4');
  await admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='products'`, [gone.tenantId]);
  assert.equal(await code(orders.products.list(gone.tenantId)), 'app_not_subscribed');
});

test('CORE WORKSPACE (P13a): the Inventory app reads the business profile and order settings; apps without the scope cannot', { skip }, async () => {
  const t = await workspace('cp5');
  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { legalName: 'Asha Traders', gstin: '27ABCDE1234F1Z5' })).statusCode, 200);
  const w = await inventory.workspace.get(t.tenantId);
  assert.deepEqual([w.legalName, w.gstin, w.stateCode, w.timezone, w.currency, w.settings.creditPolicy, w.settings.allowBackorder], ['Asha Traders', '27ABCDE1234F1Z5', '27', 'Asia/Kolkata', 'INR', 'flag', false]);
  assert.equal(await code(stock.workspace.get(t.tenantId)), 'forbidden_scope');
  const c = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Opening' })).json();
  assert.equal((await inventory.customers.get(t.tenantId, c.id)).opening_balance, '0.00');   // the ledger needs it
});
