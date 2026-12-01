// Integration tests (13b): core's InventoryClient against the REAL Inventory app, which itself uses the REAL core internal API
// (customers, products, pricing engine, business profile) and a hosted database. Proves the contracts on both sides match.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, INTERNAL_HEADER, coreResolver, generateKeyPair, uuidv7 } from '@crm/app-sdk';
import { userToken } from '@crm/app-sdk/testing';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { EntitlementGate } from '../marketplace/entitlements.js';
import { InventoryClient } from './inventory.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const coreKeys = generateKeyPair(), invKeys = generateKeyPair();
const INVENTORY_APP = fileURLToPath(new URL('../../../../inventory/dist/app.js', import.meta.url));

let core: FastifyInstance; let inv: FastifyInstance; let admin: Pool; let owner: Pool; let client: InventoryClient; let invUrl = '';
const tenants: string[] = [];
let stores: { close(): Promise<void> } | undefined;

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 4); owner = createPool(base.DATABASE_OWNER_URL!, 2);
  const config = { ...base, CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `inventory=${Buffer.from(invKeys.publicKey).toString('base64')}`,
    HOSTED_DB_ENABLED: true, HOSTED_DB_HOST: '127.0.0.1', HOSTED_DB_PORT: Number(new URL(base.DATABASE_URL).port) };
  const appFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-inventory:8080', invUrl), init);
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, appFetch });
  await core.listen({ port: 0, host: '127.0.0.1' });
  const coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;

  const mod = await import(INVENTORY_APP) as { buildInventoryApp: (o: unknown) => Promise<FastifyInstance>; buildStores: (r: unknown) => { close(): Promise<void> } };
  const appCore = new CoreClient({ coreUrl, appSlug: 'inventory', privateKey: invKeys.privateKey });
  stores = mod.buildStores(coreResolver(appCore, 0));
  inv = await mod.buildInventoryApp({ corePublicKey: coreKeys.publicKey, stores, core: appCore });
  await inv.listen({ port: 0, host: '127.0.0.1' });
  invUrl = `http://127.0.0.1:${(inv.server.address() as AddressInfo).port}`;
  client = new InventoryClient({ gate: new EntitlementGate(admin), signingKey: (await import('../gateway/gateway.js')).loadSigningKey(coreKeys.privateKey),
    endpoints: new Map(), timeoutMs: 15_000, fetch: appFetch });
});
after(async () => {
  if (inv) await inv.close();
  if (stores) await stores.close();
  if (core) await core.close();
  if (owner) { for (const t of tenants) { const n = `ws_${t.replace(/-/g, '')}`; await owner.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}_rt`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}`).catch(() => {}); } await owner.end(); }
  if (admin) await admin.end();
});

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, tok: string, payload?: unknown) => core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function workspace(name: string): Promise<Auth> {   // DEFAULT_APPS=all in tests: Customers, Products and Inventory are on
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth; tenants.push(t.tenantId);
  return t;
}

test('INVENTORY CLIENT: a channel order priced by core\'s real engine, invoiced, paid by a gateway once, summarised for the AI', { skip }, async () => {
  const t = await workspace('ic1');
  assert.equal((await call('PATCH', '/v1/business-profile', t.accessToken, { legalName: 'Asha Traders', gstin: '27ABCDE1234F1Z5' })).statusCode, 200);
  const p = (await call('POST', '/v1/products', t.accessToken, { sku: 'PAINT-1', name: 'Paint 1L', basePrice: 200, taxRate: 18 })).json();
  const list = (await call('POST', '/v1/price-lists', t.accessToken, { name: 'Dealers', type: 'customer' })).json();
  await call('POST', `/v1/price-lists/${list.id}/items`, t.accessToken, { productId: p.id, price: 150 });
  const c = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gupta Hardware', gstin: '29ABCDE1234F1Z5', priceListId: list.id })).json();

  const first = await client.createOrder(t.tenantId, { customerId: c.id, lines: [{ productId: p.id, qty: 2 }], source: 'whatsapp', externalRef: `wamid.${run}` });
  const again = await client.createOrder(t.tenantId, { customerId: c.id, lines: [{ productId: p.id, qty: 2 }], source: 'whatsapp', externalRef: `wamid.${run}` });
  assert.deepEqual([first.order.status, first.order.total, again.replayed, again.order.id], ['confirmed', '354.00', true, first.order.id]);   // 150 x 2 (dealer price) + 18%
  assert.equal((first.order as unknown as { lines: { price_source: string }[] }).lines[0]!.price_source, 'customer_list');

  // a person invoices it in the app (as the gateway would forward); the seller details come from core's business profile
  const invoice = (await inv.inject({ method: 'POST', url: `/orders/${first.order.id}/invoice`, payload: {},
    headers: { [INTERNAL_HEADER]: userToken(coreKeys.privateKey, { app: 'inventory', tenantId: t.tenantId, perms: ['*'] }) } })).json();
  assert.deepEqual([invoice.seller_snapshot.name, invoice.igst, invoice.buyer_snapshot.state], ['Asha Traders', '54.00', '29']);   // Maharashtra -> Karnataka: IGST

  assert.equal((await client.getInvoice(t.tenantId, invoice.id)).due, '354.00');
  const paid = await client.recordPayment(t.tenantId, { customerId: c.id, invoiceId: invoice.id, amount: '354.00', provider: 'conn-x', providerRef: `pay_${run}` });
  assert.deepEqual([paid.duplicate, paid.allocations[0]!.amount], [false, '354.00']);
  assert.equal((await client.recordPayment(t.tenantId, { customerId: c.id, invoiceId: invoice.id, amount: '354.00', provider: 'conn-x', providerRef: `pay_${run}` })).duplicate, true);
  assert.equal((await client.getInvoice(t.tenantId, invoice.id)).due, '0.00');

  const s = await client.customerSummary(t.tenantId, c.id);
  assert.deepEqual([s.outstanding, s.topProducts90d[0]!.product], ['0.00', 'Paint 1L']);
  assert.equal((await client.outstanding(t.tenantId, c.id)).outstanding, '0.00');
  assert.deepEqual((await client.recentOrders(t.tenantId, { orderNo: first.order.order_no })).map((o) => o.id), [first.order.id]);
  assert.deepEqual(await client.counts(t.tenantId), { orders: 1, invoices: 1 });
  assert.equal((await client.listInvoices(t.tenantId, { status: 'paid' })).length, 1);
  assert.equal((await client.changeOrderStatus(t.tenantId, { orderId: first.order.id, to: 'processing' })).status, 'processing');
});

test('INVENTORY CLIENT RULES: only workspaces with the Inventory app; errors keep their status and code', { skip }, async () => {
  const t = await workspace('ic2');
  await admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='inventory'`, [t.tenantId]);
  await assert.rejects(client.counts(t.tenantId), { status: 403, code: 'app_not_subscribed' });
  const u = await workspace('ic3');
  await assert.rejects(client.createOrder(u.tenantId, { customerId: uuidv7(), lines: [{ productId: uuidv7(), qty: 1 }], source: 'api', externalRef: 'x' }), { status: 404 });
});
