// Integration tests for orders + inventory. Needs a migrated Postgres (see crm.integration.test.ts header).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  admin = createPool(config.DATABASE_ADMIN_URL!, 4);
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} } });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });
const order = (tok: string, body: unknown, key = randomUUID()) => call('POST', '/v1/orders', tok, body, { 'idempotency-key': key });

async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
async function userWithRole(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))', [tenantId, u.id, role]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } });
  return { token: l.json().accessToken as string, userId: u.id as string };
}
async function seed(t: Auth, stock = 10, productExtra: object = {}, customerExtra: object = {}) {
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `S-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18, ...productExtra })).json();
  if (stock > 0) assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: stock, type: 'opening', reason: 'opening stock' })).statusCode, 200);
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Cust ${randomUUID().slice(0, 4)}`, ...customerExtra })).json();
  return { prod, cust };
}
const stockOf = async (t: Auth, productId: string) => (await call('GET', `/v1/products/${productId}`, t.accessToken)).json();

test('order is priced on the server and snapshots price/tax/rule on the line', { skip }, async () => {
  const t = await newTenant('o1');
  const { prod, cust } = await seed(t);
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: cust.id, productId: prod.id, price: 80 });

  const r = await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 3 }], shippingCharge: 50 });
  assert.equal(r.statusCode, 201, r.body);
  const o = r.json();
  assert.match(o.order_no, /^ORD-\d{5}$/);
  assert.equal(o.status, 'confirmed');
  const l = o.lines[0];
  assert.deepEqual([l.unit_price, l.list_price, l.price_source, l.tax_amt, l.line_total], ['80.00', '100.00', 'customer_product', '43.20', '283.20']);
  assert.ok(l.price_rule_id);
  assert.deepEqual([o.subtotal, o.tax_total, o.discount_total, o.shipping_charge, o.total], ['240.00', '43.20', '60.00', '50.00', '333.20']);

  // later price changes never touch the historical order
  await call('PATCH', `/v1/products/${prod.id}`, t.accessToken, { basePrice: 999 });
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: cust.id, productId: prod.id, price: 5, validFrom: '2020-01-01' });
  const again = (await call('GET', `/v1/orders/${o.id}`, t.accessToken)).json();
  assert.equal(again.lines[0].unit_price, '80.00');
  assert.equal(again.total, '333.20');
  assert.equal(again.history[0].to_status, 'confirmed');
});

test('client-supplied prices, totals, ids and unknown sources are rejected', { skip }, async () => {
  const t = await newTenant('o2');
  const { prod, cust } = await seed(t);
  const bad = async (body: object) => (await order(t.accessToken, body)).statusCode;
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 1, unitPrice: 1 }] }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }], total: 1 }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }], tenantId: randomUUID() }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }], source: 'whatsapp' }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 0 }] }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [] }), 400);
  assert.equal(await bad({ customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }, { productId: prod.id, qty: 2 }] }), 400);
  assert.equal((await stockOf(t, prod.id)).reserved, '0.000'); // nothing leaked through
});

test('IDEMPOTENCY: same key replays the same order and reserves stock once', { skip }, async () => {
  const t = await newTenant('o3');
  const { prod, cust } = await seed(t);
  const body = { customerId: cust.id, lines: [{ productId: prod.id, qty: 4 }] };
  const key = randomUUID();
  const a = await order(t.accessToken, body, key);
  const b = await order(t.accessToken, body, key);
  assert.equal(a.statusCode, 201);
  assert.equal(b.statusCode, 200);
  assert.equal(b.headers['idempotency-replayed'], 'true');
  assert.equal(a.json().id, b.json().id);
  assert.equal((await stockOf(t, prod.id)).reserved, '4.000');
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).json().data.length, 1);

  // same key, different body => refused
  assert.equal((await order(t.accessToken, { ...body, lines: [{ productId: prod.id, qty: 5 }] }, key)).statusCode, 422);
  // key is mandatory
  assert.equal((await call('POST', '/v1/orders', t.accessToken, body)).statusCode, 400);

  // parallel duplicates (e.g. a duplicated webhook) still produce exactly one order
  const k2 = randomUUID();
  const rs = await Promise.all([1, 2, 3, 4].map(() => order(t.accessToken, body, k2)));
  assert.equal(new Set(rs.filter((r) => r.statusCode < 300).map((r) => r.json().id)).size, 1);
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).json().data.length, 2);
  assert.equal((await stockOf(t, prod.id)).reserved, '8.000');
});

test('STOCK: cannot oversell; failed order leaves no trace; concurrent orders compete safely', { skip }, async () => {
  const t = await newTenant('o4');
  const { prod, cust } = await seed(t, 10);
  const lines = (q: number) => ({ customerId: cust.id, lines: [{ productId: prod.id, qty: q }] });

  assert.equal((await order(t.accessToken, lines(11))).statusCode, 409);
  assert.equal((await stockOf(t, prod.id)).reserved, '0.000');
  assert.equal((await call('GET', '/v1/orders', t.accessToken)).json().data.length, 0); // rolled back completely

  const rs = await Promise.all([order(t.accessToken, lines(6)), order(t.accessToken, lines(6))]); // 12 > 10 available
  assert.deepEqual(rs.map((r) => r.statusCode).sort(), [201, 409]);
  const s = await stockOf(t, prod.id);
  assert.deepEqual([s.on_hand, s.reserved, s.available], ['10.000', '6.000', '4.000']);

  // can't remove stock that open orders rely on
  assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: -5, reason: 'damaged goods' })).statusCode, 409);
  assert.equal((await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: -4, reason: 'damaged goods' })).statusCode, 200);
});

test('LIFECYCLE: cancel releases stock (reason required), dispatch consumes it, bad transitions refused', { skip }, async () => {
  const t = await newTenant('o5');
  const { prod, cust } = await seed(t, 10);
  const mk = async (q: number) => (await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: q }] })).json();

  const a = await mk(4);
  assert.equal((await call('POST', `/v1/orders/${a.id}/cancel`, t.accessToken, {})).statusCode, 400);
  const c = await call('POST', `/v1/orders/${a.id}/cancel`, t.accessToken, { reason: 'customer changed mind' });
  assert.equal(c.json().status, 'cancelled');
  assert.equal((await stockOf(t, prod.id)).reserved, '0.000');
  assert.equal((await call('POST', `/v1/orders/${a.id}/cancel`, t.accessToken, { reason: 'again please' })).statusCode, 409); // terminal
  assert.equal((await call('POST', `/v1/orders/${a.id}/status`, t.accessToken, { status: 'processing' })).statusCode, 409);

  const b = await mk(3);
  assert.equal((await call('POST', `/v1/orders/${b.id}/status`, t.accessToken, { status: 'dispatched' })).statusCode, 409); // must go via processing
  await call('POST', `/v1/orders/${b.id}/status`, t.accessToken, { status: 'processing' });
  const d = await call('POST', `/v1/orders/${b.id}/status`, t.accessToken, { status: 'dispatched' });
  assert.deepEqual([d.json().status, d.json().fulfilment_status], ['dispatched', 'full']);
  const s = await stockOf(t, prod.id);
  assert.deepEqual([s.on_hand, s.reserved], ['7.000', '0.000']);
  assert.equal((await call('POST', `/v1/orders/${b.id}/cancel`, t.accessToken, { reason: 'too late now' })).statusCode, 409); // can't cancel dispatched
  await call('POST', `/v1/orders/${b.id}/status`, t.accessToken, { status: 'delivered' });
  assert.equal((await call('POST', `/v1/orders/${b.id}/status`, t.accessToken, { status: 'completed' })).json().status, 'completed');
  assert.equal((await call('GET', `/v1/orders/${b.id}`, t.accessToken)).json().history.length, 5);
});

test('CREDIT: block / approval / flag policies are enforced and recorded on the order', { skip }, async () => {
  const t = await newTenant('o6');
  const mgr = await userWithRole(t.tenantId, 'sales_manager', 'mgr6');
  const sp = await userWithRole(t.tenantId, 'salesperson', 'sp6');
  const { prod, cust: blocked } = await seed(t, 100, {}, { creditLimit: 100, creditPolicy: 'block', assignedUserId: sp.userId });
  const mkCust = async (extra: object) => (await call('POST', '/v1/customers', t.accessToken, { businessName: `c${randomUUID().slice(0, 4)}`, assignedUserId: sp.userId, ...extra })).json();
  const body = (cid: string) => ({ customerId: cid, lines: [{ productId: prod.id, qty: 2 }] }); // total 236.00

  // block
  const r1 = await order(sp.token, body(blocked.id));
  assert.equal(r1.statusCode, 422);
  assert.equal(r1.json().error.code, 'credit_limit_exceeded');
  assert.equal((await stockOf(t, prod.id)).reserved, '0.000');

  // approval: pending, stock held, creator can't approve own, manager can
  const needsApproval = await mkCust({ creditLimit: 100, creditPolicy: 'approval' });
  const r2 = await order(sp.token, body(needsApproval.id));
  assert.equal(r2.statusCode, 201);
  assert.deepEqual([r2.json().status, r2.json().approval_status], ['pending_approval', 'pending']);
  assert.equal(r2.json().credit_check.exceeded, true);
  assert.equal((await stockOf(t, prod.id)).reserved, '2.000');
  assert.equal((await call('POST', `/v1/orders/${r2.json().id}/approve`, sp.token)).statusCode, 403); // salesperson lacks order.approve
  const ap = await call('POST', `/v1/orders/${r2.json().id}/approve`, mgr.token);
  assert.deepEqual([ap.json().status, ap.json().approval_status], ['confirmed', 'approved']);

  // manager creating AND approving own order is refused
  const own = await mkCust({ creditLimit: 100, creditPolicy: 'approval' });
  const r3 = await order(mgr.token, body(own.id));
  assert.equal(r3.statusCode, 201, r3.body);
  assert.equal((await call('POST', `/v1/orders/${r3.json().id}/approve`, mgr.token)).statusCode, 403);

  // rejecting a pending order releases its stock
  const before = (await stockOf(t, prod.id)).reserved;
  await call('POST', `/v1/orders/${r3.json().id}/cancel`, mgr.token, { reason: 'rejected by manager' });
  assert.equal(Number(before) - Number((await stockOf(t, prod.id)).reserved), 2);

  // flag: goes through but is marked; outstanding balance counts toward the limit
  const flagged = await mkCust({ creditLimit: 300, creditPolicy: 'flag' });
  await admin.query('UPDATE customers SET opening_balance=200 WHERE id=$1', [flagged.id]);
  const r4 = await order(sp.token, body(flagged.id));
  assert.equal(r4.json().status, 'confirmed');
  assert.deepEqual([r4.json().credit_check.flagged, r4.json().credit_check.outstanding], [true, '200.00']);
});

test('approval threshold from tenant settings forces approval', { skip }, async () => {
  const t = await newTenant('o7');
  await admin.query(`UPDATE tenants SET settings = settings || '{"orderApprovalThreshold": 500}' WHERE id=$1`, [t.tenantId]);
  const { prod, cust } = await seed(t, 100);
  const small = await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }] });
  const big = await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 10 }] });
  assert.equal(small.json().status, 'confirmed');
  assert.equal(big.json().status, 'pending_approval');
  assert.match(big.json().credit_check.approvalReason, /threshold/);
});

test('backorder setting allows ordering beyond stock', { skip }, async () => {
  const t = await newTenant('o8');
  await admin.query(`UPDATE tenants SET settings = settings || '{"allowBackorder": true}' WHERE id=$1`, [t.tenantId]);
  const { prod, cust } = await seed(t, 2);
  assert.equal((await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 5 }] })).statusCode, 201);
});

test('product rules are enforced when ordering (min qty, multiples, exclusion, inactive, untracked stock)', { skip }, async () => {
  const t = await newTenant('o9');
  const { prod, cust } = await seed(t, 100, { minOrderQty: 6, qtyMultiple: 6 });
  const q = async (qty: number, c = cust.id, p = prod.id) => (await order(t.accessToken, { customerId: c, lines: [{ productId: p, qty }] })).statusCode;
  assert.equal(await q(3), 400);
  assert.equal(await q(7), 400);
  assert.equal(await q(12), 201);
  await call('POST', '/v1/customer-prices', t.accessToken, { customerId: cust.id, productId: prod.id, isExcluded: true });
  assert.equal(await q(12), 400);
  const service = (await call('POST', '/v1/products', t.accessToken, { sku: 'SVC', name: 'Service', basePrice: 10, trackStock: false })).json();
  assert.equal(await q(1, cust.id, service.id), 201); // no stock row needed
  await call('PATCH', `/v1/products/${service.id}`, t.accessToken, { isActive: false });
  assert.equal(await q(1, cust.id, service.id), 400);
});

test('ACCESS: salesperson orders only for own customers; list/get respect scope; permissions enforced', { skip }, async () => {
  const t = await newTenant('o10');
  const sp1 = await userWithRole(t.tenantId, 'salesperson', 'sp10a');
  const sp2 = await userWithRole(t.tenantId, 'salesperson', 'sp10b');
  const acc = await userWithRole(t.tenantId, 'accounts', 'acc10');
  const { prod, cust: c1 } = await seed(t, 100, {}, { assignedUserId: sp1.userId });
  const c2 = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Other', assignedUserId: sp2.userId })).json();
  const body = (cid: string) => ({ customerId: cid, lines: [{ productId: prod.id, qty: 1 }] });

  const mine = await order(sp1.token, body(c1.id));
  assert.equal(mine.statusCode, 201);
  assert.equal(mine.json().salesperson_id, sp1.userId);
  assert.equal((await order(sp1.token, body(c2.id))).statusCode, 404);       // someone else's customer
  const theirs = (await order(sp2.token, body(c2.id))).json();

  assert.deepEqual((await call('GET', '/v1/orders', sp1.token)).json().data.map((o: { id: string }) => o.id), [mine.json().id]);
  assert.equal((await call('GET', `/v1/orders/${theirs.id}`, sp1.token)).statusCode, 404);
  assert.equal((await call('POST', `/v1/orders/${theirs.id}/status`, sp1.token, { status: 'processing' })).statusCode, 404);
  assert.equal((await call('GET', '/v1/orders', acc.token)).json().data.length, 2); // accounts sees all
  assert.equal((await order(acc.token, body(c1.id))).statusCode, 403);              // accounts can't create orders
  assert.equal((await call('POST', `/v1/orders/${mine.json().id}/cancel`, sp1.token, { reason: 'no permission' })).statusCode, 403);
  assert.equal((await call('POST', '/v1/inventory/adjust', sp1.token, { productId: prod.id, qty: 5, reason: 'sneaky add' })).statusCode, 403);
});

test('ISOLATION: another tenant cannot see, order against, or modify orders and stock', { skip }, async () => {
  const a = await newTenant('o11a');
  const b = await newTenant('o11b');
  const sa = await seed(a, 10);
  const sb = await seed(b, 10);
  const oa = (await order(a.accessToken, { customerId: sa.cust.id, lines: [{ productId: sa.prod.id, qty: 2 }] })).json();

  assert.equal((await call('GET', `/v1/orders/${oa.id}`, b.accessToken)).statusCode, 404);
  assert.equal((await call('GET', '/v1/orders', b.accessToken)).json().data.length, 0);
  assert.equal((await call('POST', `/v1/orders/${oa.id}/cancel`, b.accessToken, { reason: 'hostile cancel' })).statusCode, 404);
  assert.equal((await call('POST', `/v1/orders/${oa.id}/status`, b.accessToken, { status: 'processing' })).statusCode, 404);
  assert.equal((await order(b.accessToken, { customerId: sa.cust.id, lines: [{ productId: sb.prod.id, qty: 1 }] })).statusCode, 404); // A's customer
  assert.equal((await order(b.accessToken, { customerId: sb.cust.id, lines: [{ productId: sa.prod.id, qty: 1 }] })).statusCode, 400); // A's product
  assert.equal((await call('POST', '/v1/inventory/adjust', b.accessToken, { productId: sa.prod.id, qty: 100, reason: 'hostile add' })).statusCode, 400);
  assert.equal((await call('GET', `/v1/inventory/${sa.prod.id}/movements`, b.accessToken)).json().data.length, 0);

  // same idempotency key in two tenants does not collide
  const key = randomUUID();
  assert.equal((await order(a.accessToken, { customerId: sa.cust.id, lines: [{ productId: sa.prod.id, qty: 1 }] }, key)).statusCode, 201);
  assert.equal((await order(b.accessToken, { customerId: sb.cust.id, lines: [{ productId: sb.prod.id, qty: 1 }] }, key)).statusCode, 201);

  const s = await stockOf(a, sa.prod.id);
  assert.deepEqual([s.on_hand, s.reserved], ['10.000', '3.000']); // only A's own activity
});

test('audit + outbox: order events are recorded for the worker', { skip }, async () => {
  const t = await newTenant('o12');
  const { prod, cust } = await seed(t);
  const o = (await order(t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty: 1 }] })).json();
  await call('POST', `/v1/orders/${o.id}/cancel`, t.accessToken, { reason: 'test cancellation' });
  const ev = (await admin.query(`SELECT event_type FROM outbox_events WHERE tenant_id=$1 AND entity_id=$2 ORDER BY created_at`, [t.tenantId, o.id])).rows.map((r) => r.event_type);
  assert.deepEqual(ev, ['order.created', 'order.status_changed']);
  const au = (await admin.query(`SELECT action FROM audit_log WHERE tenant_id=$1 AND entity_id=$2 ORDER BY id`, [t.tenantId, o.id])).rows.map((r) => r.action);
  assert.deepEqual(au, ['order.create', 'order.cancelled']);
});
