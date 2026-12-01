// Integration tests for customers / products / pricing + tenant isolation + record-level access.
// Needs a migrated Postgres:  DATABASE_URL=... DATABASE_ADMIN_URL=... MASTER_KEY=... JWT_SECRET=...
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';

let app: FastifyInstance;
let admin: Pool;

before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  admin = createPool(config.DATABASE_ADMIN_URL!, 3);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: admin, otpSender: { async send() {} } });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}

/** There is no invite flow yet, so create a user with a given role directly (test-only). */
async function userWithRole(tenantId: string, role: string, name: string): Promise<{ token: string; userId: string }> {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))', [tenantId, u.id, role]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } });
  assert.equal(l.statusCode, 200, l.body);
  return { token: l.json().accessToken, userId: u.id };
}

const mkProduct = async (t: Auth, sku: string, extra: object = {}) => {
  const r = await call('POST', '/v1/products', t.accessToken, { sku, name: `Prod ${sku}`, basePrice: 100, taxRate: 18, hsnSac: '1006', ...extra });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
};
const mkCustomer = async (t: Auth, businessName: string, extra: object = {}) => {
  const r = await call('POST', '/v1/customers', t.accessToken, { businessName, ...extra });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
};

test('customers: create (auto code), read, update, validation, soft delete', { skip }, async () => {
  const t = await newTenant('cust');
  const c1 = await mkCustomer(t, 'ABC Traders', { whatsappNumber: '+919876543210', gstin: '27ABCDE1234F1Z5' });
  assert.match(c1.code, /^CUS-\d{5}$/);
  const c2 = await mkCustomer(t, 'XYZ Stores');
  assert.notEqual(c1.code, c2.code);

  assert.equal((await call('PATCH', `/v1/customers/${c1.id}`, t.accessToken, { creditLimit: 50000, paymentTermsDays: 30 })).json().credit_limit, '50000.00');
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Bad', whatsappNumber: '98765' })).statusCode, 400);
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Bad', gstin: 'NOTAGSTIN' })).statusCode, 400);
  assert.equal((await call('POST', '/v1/customers', t.accessToken, { businessName: 'Dup', whatsappNumber: '+919876543210' })).statusCode, 409);
  assert.equal((await call('PATCH', `/v1/customers/${c1.id}`, t.accessToken, { code: 'HACK', tenant_id: 'x' })).statusCode, 400); // unknown fields rejected

  const list = (await call('GET', '/v1/customers?q=abc', t.accessToken)).json().data;
  assert.deepEqual(list.map((c: { business_name: string }) => c.business_name), ['ABC Traders']);

  assert.equal((await call('DELETE', `/v1/customers/${c2.id}`, t.accessToken)).statusCode, 204);
  assert.equal((await call('GET', `/v1/customers/${c2.id}`, t.accessToken)).statusCode, 404);
});

test('products: create (no stock columns in core: stock is the Inventory app\'s), hsn validation, duplicate sku, soft delete', { skip }, async () => {
  const t = await newTenant('prod');
  const p = await mkProduct(t, 'RICE-1', { minOrderQty: 5, qtyMultiple: 5 });
  assert.ok(!('available' in p) && !('on_hand' in p));
  assert.equal((await call('POST', '/v1/products', t.accessToken, { sku: 'RICE-1', name: 'dup', basePrice: 1 })).statusCode, 409);
  assert.equal((await call('POST', '/v1/products', t.accessToken, { sku: 'X', name: 'x', basePrice: 1, hsnSac: 'abc' })).statusCode, 400);
  assert.equal((await call('POST', '/v1/products', t.accessToken, { sku: 'N', name: 'n', basePrice: -5 })).statusCode, 400);
  assert.equal((await call('DELETE', `/v1/products/${p.id}`, t.accessToken)).statusCode, 204);
  assert.equal((await call('GET', `/v1/products/${p.id}`, t.accessToken)).statusCode, 404);
});

test('ISOLATION: tenant B cannot read, change or reference tenant A records', { skip }, async () => {
  const a = await newTenant('isoa');
  const b = await newTenant('isob');
  const custA = await mkCustomer(a, 'A Customer');
  const prodA = await mkProduct(a, 'A-SKU');
  const listA = (await call('POST', '/v1/price-lists', a.accessToken, { name: 'A list', type: 'group' })).json();
  const groupA = (await call('POST', '/v1/customer-groups', a.accessToken, { name: 'A group' })).json();
  await mkCustomer(b, 'B Customer');

  // reads
  assert.equal((await call('GET', `/v1/customers/${custA.id}`, b.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/products/${prodA.id}`, b.accessToken)).statusCode, 404);
  assert.deepEqual((await call('GET', '/v1/customers', b.accessToken)).json().data.map((c: { business_name: string }) => c.business_name), ['B Customer']);
  assert.equal((await call('GET', '/v1/products', b.accessToken)).json().data.length, 0);
  assert.equal((await call('GET', '/v1/price-lists', b.accessToken)).json().data.length, 0);
  assert.equal((await call('GET', '/v1/customer-groups', b.accessToken)).json().data.length, 0);
  assert.equal((await call('GET', `/v1/customers/${custA.id}/price?productId=${prodA.id}`, b.accessToken)).statusCode, 404);

  // writes
  assert.equal((await call('PATCH', `/v1/customers/${custA.id}`, b.accessToken, { creditLimit: 1 })).statusCode, 404);
  assert.equal((await call('DELETE', `/v1/customers/${custA.id}`, b.accessToken)).statusCode, 404);
  assert.equal((await call('PATCH', `/v1/products/${prodA.id}`, b.accessToken, { basePrice: 1 })).statusCode, 404);
  assert.equal((await call('GET', `/v1/price-lists/${listA.id}/items`, b.accessToken)).statusCode, 400);

  // cross-tenant references: FK checks bypass RLS, so the API itself must refuse foreign ids
  assert.equal((await call('POST', '/v1/customers', b.accessToken, { businessName: 'Evil', groupId: groupA.id })).statusCode, 400);
  assert.equal((await call('POST', '/v1/customers', b.accessToken, { businessName: 'Evil', priceListId: listA.id })).statusCode, 400);
  assert.equal((await call('POST', `/v1/price-lists/${listA.id}/items`, b.accessToken, { productId: prodA.id, price: 1 })).statusCode, 400);
  const ownProductB = await mkProduct(b, 'B-SKU');
  assert.equal((await call('POST', '/v1/customer-prices', b.accessToken, { customerId: custA.id, productId: ownProductB.id, price: 1 })).statusCode, 400);
  assert.equal((await call('POST', '/v1/customer-groups', b.accessToken, { name: 'g', priceListId: listA.id })).statusCode, 400);

  // A's data is untouched
  assert.equal((await call('GET', `/v1/customers/${custA.id}`, a.accessToken)).json().business_name, 'A Customer');
  assert.equal((await call('GET', `/v1/products/${prodA.id}`, a.accessToken)).json().base_price, '100.00');
});

test('same codes/SKUs are allowed in different tenants (tenant-scoped uniqueness)', { skip }, async () => {
  const a = await newTenant('uqa');
  const b = await newTenant('uqb');
  await mkProduct(a, 'SAME');
  await mkProduct(b, 'SAME');
  assert.equal((await call('POST', '/v1/customers', a.accessToken, { businessName: 'x', code: 'C-1' })).statusCode, 201);
  assert.equal((await call('POST', '/v1/customers', b.accessToken, { businessName: 'x', code: 'C-1' })).statusCode, 201);
});

test('RECORD-LEVEL ACCESS: salesperson sees only assigned customers; manager sees all', { skip }, async () => {
  const t = await newTenant('rla');
  const sp = await userWithRole(t.tenantId, 'salesperson', 'sp1');
  const mgr = await userWithRole(t.tenantId, 'sales_manager', 'mgr1');
  const mine = await mkCustomer(t, 'Mine Ltd', { assignedUserId: sp.userId });
  const other = await mkCustomer(t, 'Not Mine Ltd');
  const prod = await mkProduct(t, 'RLA-1');

  assert.deepEqual((await call('GET', '/v1/customers', sp.token)).json().data.map((c: { id: string }) => c.id), [mine.id]);
  assert.equal((await call('GET', `/v1/customers/${other.id}`, sp.token)).statusCode, 404);
  assert.equal((await call('GET', `/v1/customers/${other.id}/price?productId=${prod.id}`, sp.token)).statusCode, 404);
  assert.equal((await call('GET', `/v1/customers/${mine.id}/price?productId=${prod.id}`, sp.token)).statusCode, 200);
  assert.equal((await call('GET', '/v1/customers', mgr.token)).json().data.length, 2);

  // permissions: salesperson can't write customers/products/prices
  assert.equal((await call('POST', '/v1/customers', sp.token, { businessName: 'x' })).statusCode, 403);
  assert.equal((await call('POST', '/v1/products', sp.token, { sku: 'z', name: 'z', basePrice: 1 })).statusCode, 403);
  assert.equal((await call('POST', '/v1/customer-prices', sp.token, { customerId: mine.id, productId: prod.id, price: 1 })).statusCode, 403);
  assert.equal((await call('GET', `/v1/customers/${mine.id}/prices`, sp.token)).statusCode, 403); // negotiated price table is pricing.write only
});

test('PRICING end-to-end: precedence, slabs, validity, exclusion, no leakage between customers', { skip }, async () => {
  const t = await newTenant('price');
  const prod = await mkProduct(t, 'P-100');
  const price = async (cust: string, qty: number) => (await call('GET', `/v1/customers/${cust}/price?productId=${prod.id}&qty=${qty}`, t.accessToken)).json();

  const group = (await call('POST', '/v1/customer-groups', t.accessToken, { name: 'Gold' })).json();
  const groupList = (await call('POST', '/v1/price-lists', t.accessToken, { name: 'Gold prices', type: 'group' })).json();
  await call('POST', `/v1/price-lists/${groupList.id}/items`, t.accessToken, { productId: prod.id, price: 90 });
  await call('POST', `/v1/price-lists/${groupList.id}/items`, t.accessToken, { productId: prod.id, minQty: 10, price: 85 });
  await call('PATCH', `/v1/customer-groups/${group.id}`, t.accessToken, { priceListId: groupList.id });

  const plain = await mkCustomer(t, 'Plain Co');
  const gold = await mkCustomer(t, 'Gold Co', { groupId: group.id });
  const vip = await mkCustomer(t, 'VIP Co', { groupId: group.id });
  const blocked = await mkCustomer(t, 'Blocked Co');

  // base / group / slab
  assert.deepEqual([(await price(plain.id, 1)).priceSource, (await price(plain.id, 1)).unitPrice], ['base', '100.00']);
  assert.deepEqual([(await price(gold.id, 1)).priceSource, (await price(gold.id, 1)).unitPrice], ['group_list', '90.00']);
  assert.equal((await price(gold.id, 10)).unitPrice, '85.00');
  assert.equal((await price(gold.id, 10)).lineTotal, '1003.00'); // 850 + 18% tax

  // negotiated price beats group price, only for that customer
  assert.equal((await call('POST', '/v1/customer-prices', t.accessToken, { customerId: vip.id, productId: prod.id, price: 70 })).statusCode, 201);
  assert.deepEqual([(await price(vip.id, 1)).priceSource, (await price(vip.id, 1)).unitPrice], ['customer_product', '70.00']);
  assert.equal((await price(gold.id, 1)).unitPrice, '90.00');   // gold unaffected by vip's deal
  assert.equal((await price(plain.id, 1)).unitPrice, '100.00'); // plain unaffected

  // customer-specific list beats group list
  const custList = (await call('POST', '/v1/price-lists', t.accessToken, { name: 'Gold Co list', type: 'customer' })).json();
  await call('POST', `/v1/price-lists/${custList.id}/items`, t.accessToken, { productId: prod.id, discountPct: 20 });
  await call('PATCH', `/v1/customers/${gold.id}`, t.accessToken, { priceListId: custList.id });
  assert.deepEqual([(await price(gold.id, 1)).priceSource, (await price(gold.id, 1)).unitPrice], ['customer_list', '80.00']);

  // expired negotiated price is ignored (falls back to group price)
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: plain.id, productId: prod.id, price: 1, validTo: '2020-01-01' });
  assert.equal((await price(plain.id, 1)).unitPrice, '100.00');

  // exclusion blocks the product for that customer only
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: blocked.id, productId: prod.id, isExcluded: true });
  const ex = await price(blocked.id, 1);
  assert.deepEqual([ex.ok, ex.code], [false, 'excluded']);
  assert.equal((await price(plain.id, 1)).ok, true);

  // invalid quantity
  assert.equal((await call('GET', `/v1/customers/${plain.id}/price?productId=${prod.id}&qty=-1`, t.accessToken)).statusCode, 400);
});

test('negotiated prices never appear in product APIs, and the price source is hidden without permission', { skip }, async () => {
  const t = await newTenant('leak');
  const prod = await mkProduct(t, 'LEAK-1');
  const cust = await mkCustomer(t, 'Secret Deal Co');
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: cust.id, productId: prod.id, price: 42.42 });

  const productJson = JSON.stringify((await call('GET', '/v1/products', t.accessToken)).json());
  assert.ok(!productJson.includes('42.42'), 'negotiated price leaked into /v1/products');
  assert.ok(!productJson.includes(cust.id));

  // a read-only user has no pricing.view_negotiated -> gets the price but not how it was derived
  const ro = await userWithRole(t.tenantId, 'inventory_manager', 'inv1'); // has product.read but NOT pricing.read
  assert.equal((await call('GET', `/v1/customers/${cust.id}/price?productId=${prod.id}`, ro.token)).statusCode, 403);
});

test('audit trail records customer/product/price changes with the actor', { skip }, async () => {
  const t = await newTenant('aud');
  const me = (await call('GET', '/v1/me', t.accessToken)).json();
  const prod = await mkProduct(t, 'AUD-1');
  await call('PATCH', `/v1/products/${prod.id}`, t.accessToken, { basePrice: 150 });
  const rows = (await admin.query(`SELECT action, actor_user_id, after_data FROM audit_log WHERE tenant_id=$1 AND action LIKE 'product.%' ORDER BY id`, [t.tenantId])).rows;
  assert.deepEqual(rows.map((r) => r.action), ['product.create', 'product.update']);
  assert.ok(rows.every((r) => r.actor_user_id === me.id));
  assert.equal(rows[1].after_data.before.base_price, '100.00'); // previous price is preserved
});
