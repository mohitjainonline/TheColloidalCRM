// Integration tests: GST invoices, ledger, payments, credential vault, verified payment webhooks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';
import { InvalidSignature, type GatewayRegistry } from '../integrations/gateway.js';

const enabled = inventoryTestsEnabled;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const SELLER_GSTIN = '27ABCDE1234F1Z5';
let app: FastifyInstance;
let admin: Pool;
/** The payment webhook records into the Inventory app (13d); the other tests here cover core's old billing routes until 13f. */
let h: CoreWithInventory;

/** Test-only adapter: HMAC-SHA256(rawBody, webhookSecret) in x-test-signature. Real providers get their own adapter later. */
const testGateway: GatewayRegistry = {
  razorpay: {
    parse(raw, headers, secrets) {
      const expected = createHmac('sha256', secrets.webhookSecret ?? '').update(raw).digest('hex');
      if (headers['x-test-signature'] !== expected) throw new InvalidSignature();
      const b = JSON.parse(raw);
      return [{ eventId: b.id, type: b.type, providerPaymentId: b.paymentId, amount: b.amount, currency: b.currency, invoiceId: b.invoiceId ?? null }];
    }
  }
};

before(async () => {
  if (!enabled) return;
  h = await coreWithInventory({ gateways: testGateway });
  app = h.core; admin = h.admin;
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}`, ...headers } });

async function newTenant(name: string, gstin: string | null = SELLER_GSTIN): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  if (gstin) await admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [t.tenantId, gstin]);
  return t;
}
async function userWithRole(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))', [tenantId, u.id, role]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } });
  return { token: l.json().accessToken as string, userId: u.id as string };
}
async function seed(t: Auth, custExtra: object = {}) {
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `B-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18, hsnSac: '1006' })).json();
  await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: 1000, type: 'opening', reason: 'opening stock' });
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Cust ${randomUUID().slice(0, 4)}`, paymentTermsDays: 30, ...custExtra })).json();
  return { prod, cust };
}
const mkOrder = async (t: Auth, prod: { id: string }, cust: { id: string }, qty = 2, extra: object = {}) => {
  const r = await call('POST', '/v1/orders', t.accessToken, { customerId: cust.id, lines: [{ productId: prod.id, qty }], ...extra }, { 'idempotency-key': randomUUID() });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
};
const invoiceOf = async (t: Auth, orderId: string, body: object = {}) => call('POST', `/v1/orders/${orderId}/invoice`, t.accessToken, body);
const outstanding = async (t: Auth, custId: string) => (await call('GET', `/v1/customers/${custId}/outstanding`, t.accessToken)).json();
const invOutstanding = async (t: Auth, custId: string) => (await h.invCall('GET', `/customers/${custId}/outstanding`, t.tenantId)).json();
const pay = (who: { accessToken?: string; token?: string }, body: object) => call('POST', '/v1/payments/manual', (who.accessToken ?? who.token)!, body);

test('GST invoice, intra-state: CGST+SGST from line snapshots, ledger debit, due date from terms', { skip }, async () => {
  const t = await newTenant('b1');
  const { prod, cust } = await seed(t, { gstin: SELLER_GSTIN });
  const o = await mkOrder(t, prod, cust, 2, { shippingCharge: 50 });
  const r = await invoiceOf(t, o.id);
  assert.equal(r.statusCode, 201, r.body);
  const inv = r.json();
  assert.match(inv.invoice_no, /^INV-\d{5}$/);
  assert.deepEqual([inv.place_of_supply, inv.taxable_value, inv.cgst, inv.sgst, inv.igst, inv.shipping_charge, inv.total, inv.amount_paid],
    ['27', '200.00', '18.00', '18.00', '0.00', '50.00', '286.00', '0.00']);
  assert.equal(inv.lines.length, 1);
  assert.deepEqual([inv.lines[0].hsn_sac, inv.lines[0].taxable_value, inv.lines[0].cgst, inv.lines[0].sgst], ['1006', '200.00', '18.00', '18.00']);
  assert.equal(inv.seller_snapshot.gstin, SELLER_GSTIN);
  assert.equal(inv.buyer_snapshot.gstin, SELLER_GSTIN);
  const days = (Date.parse(inv.due_date) - Date.parse(inv.issue_date)) / 86_400_000;
  assert.equal(days, 30);
  assert.equal((await call('GET', `/v1/orders/${o.id}`, t.accessToken)).json().payment_status, 'pending');

  const out = await outstanding(t, cust.id);
  assert.equal(out.outstanding, '286.00');
  const led = (await call('GET', `/v1/customers/${cust.id}/ledger`, t.accessToken)).json();
  assert.deepEqual(led.entries.map((e: { entry_type: string; debit: string; balance: string }) => [e.entry_type, e.debit, e.balance]), [['invoice', '286.00', '286.00']]);
});

test('GST invoice, inter-state: all IGST; placeOfSupply can be overridden; unregistered buyer defaults to seller state', { skip }, async () => {
  const t = await newTenant('b2');
  const a = await seed(t, { gstin: '29ABCDE1234F1Z5' });
  const inter = (await invoiceOf(t, (await mkOrder(t, a.prod, a.cust)).id)).json();
  assert.deepEqual([inter.place_of_supply, inter.cgst, inter.sgst, inter.igst], ['29', '0.00', '0.00', '36.00']);

  const b = await seed(t); // no GSTIN
  const unreg = (await invoiceOf(t, (await mkOrder(t, b.prod, b.cust)).id)).json();
  assert.deepEqual([unreg.place_of_supply, unreg.cgst, unreg.igst], ['27', '18.00', '0.00']);
  const c = await seed(t);
  const forced = (await invoiceOf(t, (await mkOrder(t, c.prod, c.cust)).id, { placeOfSupply: '07' })).json();
  assert.deepEqual([forced.place_of_supply, forced.igst], ['07', '36.00']);
});

test('invoice rules: one live invoice per order, status checks, seller state required', { skip }, async () => {
  const t = await newTenant('b3');
  const { prod, cust } = await seed(t);
  const o = await mkOrder(t, prod, cust);
  assert.equal((await invoiceOf(t, o.id)).statusCode, 201);
  assert.equal((await invoiceOf(t, o.id)).statusCode, 409);

  const cancelled = await mkOrder(t, prod, cust);
  await call('POST', `/v1/orders/${cancelled.id}/cancel`, t.accessToken, { reason: 'changed my mind' });
  assert.equal((await invoiceOf(t, cancelled.id)).statusCode, 409);

  await admin.query(`UPDATE tenants SET settings = settings || '{"orderApprovalThreshold": 1}' WHERE id=$1`, [t.tenantId]);
  const pending = await mkOrder(t, prod, cust);
  assert.equal(pending.status, 'pending_approval');
  assert.equal((await invoiceOf(t, pending.id)).statusCode, 409); // not approved yet

  const nogst = await newTenant('b3x', null);
  const s = await seed(nogst);
  const r = await invoiceOf(nogst, (await mkOrder(nogst, s.prod, s.cust)).id);
  assert.equal(r.statusCode, 422);
  assert.equal(r.json().error.code, 'seller_state_missing');
  assert.equal((await invoiceOf(t, o.id, { placeOfSupply: 'XX' })).statusCode, 400);
});

test('void: reverses the ledger, allows re-issue, refused once money is allocated', { skip }, async () => {
  const t = await newTenant('b4');
  const { prod, cust } = await seed(t);
  const o = await mkOrder(t, prod, cust);
  const inv = (await invoiceOf(t, o.id)).json();
  assert.equal((await call('POST', `/v1/invoices/${inv.id}/void`, t.accessToken, {})).statusCode, 400); // reason required
  assert.equal((await call('POST', `/v1/invoices/${inv.id}/void`, t.accessToken, { reason: 'wrong GST state' })).json().status, 'void');
  assert.equal((await outstanding(t, cust.id)).outstanding, '0.00');
  assert.equal((await call('POST', `/v1/invoices/${inv.id}/void`, t.accessToken, { reason: 'twice over' })).statusCode, 409);

  const again = (await invoiceOf(t, o.id)).json(); // re-issue after void
  assert.notEqual(again.id, inv.id);
  await pay(t, { customerId: cust.id, invoiceId: again.id, amount: 10, method: 'cash' });
  assert.equal((await call('POST', `/v1/invoices/${again.id}/void`, t.accessToken, { reason: 'too late now' })).statusCode, 409);
});

test('MANUAL PAYMENTS: partial -> paid, order status follows, ledger and outstanding stay consistent', { skip }, async () => {
  const t = await newTenant('b5');
  const { prod, cust } = await seed(t);
  const o = await mkOrder(t, prod, cust); // total 236
  const inv = (await invoiceOf(t, o.id)).json();

  const p1 = await pay(t, { customerId: cust.id, invoiceId: inv.id, amount: 100, method: 'bank_transfer' });
  assert.equal(p1.statusCode, 201, p1.body);
  assert.deepEqual([p1.json().allocations[0].amount, p1.json().unallocated], ['100.00', '0.00']);
  let i = (await call('GET', `/v1/invoices/${inv.id}`, t.accessToken)).json();
  assert.deepEqual([i.status, i.amount_paid], ['partially_paid', '100.00']);
  assert.equal((await call('GET', `/v1/orders/${o.id}`, t.accessToken)).json().payment_status, 'partial');
  assert.equal((await outstanding(t, cust.id)).outstanding, '136.00');

  // overpay: only the balance is allocated, the rest is kept as customer credit (not lost, not over-allocated)
  const p2 = await pay(t, { customerId: cust.id, invoiceId: inv.id, amount: 200, method: 'cash' });
  assert.deepEqual([p2.json().allocations[0].amount, p2.json().unallocated], ['136.00', '64.00']);
  i = (await call('GET', `/v1/invoices/${inv.id}`, t.accessToken)).json();
  assert.deepEqual([i.status, i.amount_paid], ['paid', '236.00']);
  assert.equal((await call('GET', `/v1/orders/${o.id}`, t.accessToken)).json().payment_status, 'paid');
  const out = await outstanding(t, cust.id);
  assert.deepEqual([out.outstanding, out.unallocatedCredit], ['-64.00', '64.00']);

  // a settled invoice can't be paid again (manual entries are strict)
  assert.equal((await pay(t, { customerId: cust.id, invoiceId: inv.id, amount: 1, method: 'cash' })).statusCode, 409);
  // validation
  assert.equal((await pay(t, { customerId: cust.id, amount: 0, method: 'cash' })).statusCode, 400);
  assert.equal((await pay(t, { customerId: cust.id, amount: -5, method: 'cash' })).statusCode, 400);
  assert.equal((await pay(t, { customerId: cust.id, amount: 5, method: 'gateway' })).statusCode, 400); // gateway payments can't be typed in by hand
  assert.equal((await pay(t, { customerId: cust.id, amount: 5, method: 'cash', status: 'captured' })).statusCode, 400);

  const led = (await call('GET', `/v1/customers/${cust.id}/ledger`, t.accessToken)).json();
  assert.equal(led.closingBalance, '-64.00');
  assert.deepEqual(led.entries.map((e: { entry_type: string }) => e.entry_type), ['invoice', 'payment', 'payment']);
});

test('FIFO: payment without an invoice settles the oldest due invoice first', { skip }, async () => {
  const t = await newTenant('b6');
  const { prod, cust } = await seed(t);
  const i1 = (await invoiceOf(t, (await mkOrder(t, prod, cust)).id)).json(); // 236
  const i2 = (await invoiceOf(t, (await mkOrder(t, prod, cust)).id)).json(); // 236
  await admin.query(`UPDATE invoices SET due_date = due_date - 10 WHERE id=$1`, [i1.id]); // i1 is older
  const r = await pay(t, { customerId: cust.id, amount: 300, method: 'cheque' });
  assert.deepEqual(r.json().allocations.map((a: { invoiceNo: string; amount: string }) => [a.invoiceNo, a.amount]), [[i1.invoice_no, '236.00'], [i2.invoice_no, '64.00']]);
  const g = async (id: string) => (await call('GET', `/v1/invoices/${id}`, t.accessToken)).json();
  assert.deepEqual([(await g(i1.id)).status, (await g(i2.id)).status], ['paid', 'partially_paid']);
  assert.equal((await outstanding(t, cust.id)).outstanding, '172.00');
});

test('AGEING buckets use invoice balances and due dates', { skip }, async () => {
  const t = await newTenant('b7');
  const { prod, cust } = await seed(t);
  const ids: string[] = [];
  for (let n = 0; n < 4; n++) ids.push((await invoiceOf(t, (await mkOrder(t, prod, cust)).id)).json().id);
  // due: in the future, 15 days ago, 45 days ago, 120 days ago
  for (const [id, d] of [[ids[0], -5], [ids[1], 15], [ids[2], 45], [ids[3], 120]] as const) {
    await admin.query(`UPDATE invoices SET due_date = (now() AT TIME ZONE 'Asia/Kolkata')::date - $2::int WHERE id=$1`, [id, d]);
  }
  const a = (await outstanding(t, cust.id)).ageing;
  assert.deepEqual([a.current, a['1-30'], a['31-60'], a['61-90'], a['90+']], ['236.00', '236.00', '236.00', '0.00', '236.00'].map((x) => (x === '0.00' ? '0.00' : x)));
  const overdue = (await call('GET', '/v1/invoices?overdue=true', t.accessToken)).json().data;
  assert.equal(overdue.length, 3);
});

test('PERMISSIONS & ACCESS: salesperson cannot touch billing; accounts can; scoping applies', { skip }, async () => {
  const t = await newTenant('b8');
  const sp = await userWithRole(t.tenantId, 'salesperson', 'sp8');
  const acc = await userWithRole(t.tenantId, 'accounts', 'acc8');
  const mgr = await userWithRole(t.tenantId, 'sales_manager', 'mgr8');
  const { prod, cust } = await seed(t, { assignedUserId: sp.userId });
  const o = await mkOrder(t, prod, cust);
  assert.equal((await call('POST', `/v1/orders/${o.id}/invoice`, sp.token, {})).statusCode, 403);
  const inv = (await call('POST', `/v1/orders/${o.id}/invoice`, acc.token, {})).json();
  assert.ok(inv.id);
  assert.equal((await call('GET', '/v1/invoices', sp.token)).statusCode, 403);
  assert.equal((await pay(sp, { customerId: cust.id, amount: 10, method: 'cash' })).statusCode, 403);
  assert.equal((await call('GET', `/v1/customers/${cust.id}/ledger`, sp.token)).statusCode, 403);
  assert.equal((await pay(mgr, { customerId: cust.id, amount: 10, method: 'cash' })).statusCode, 403); // managers can read, not record
  assert.equal((await pay(acc, { customerId: cust.id, amount: 10, method: 'cash' })).statusCode, 201);
  assert.equal((await call('GET', '/v1/invoices', mgr.token)).json().data.length, 1);
});

test('ISOLATION: another tenant cannot read, void, pay or invoice anything', { skip }, async () => {
  const a = await newTenant('b9a');
  const b = await newTenant('b9b');
  const sa = await seed(a);
  const oa = await mkOrder(a, sa.prod, sa.cust);
  const ia = (await invoiceOf(a, oa.id)).json();
  const sb = await seed(b);

  assert.equal((await call('GET', `/v1/invoices/${ia.id}`, b.accessToken)).statusCode, 404);
  assert.equal((await call('GET', '/v1/invoices', b.accessToken)).json().data.length, 0);
  assert.equal((await invoiceOf(b, oa.id)).statusCode, 404);
  assert.equal((await call('POST', `/v1/invoices/${ia.id}/void`, b.accessToken, { reason: 'hostile void' })).statusCode, 404);
  assert.equal((await pay(b, { customerId: sa.cust.id, amount: 100, method: 'cash' })).statusCode, 404);
  assert.equal((await pay(b, { customerId: sb.cust.id, invoiceId: ia.id, amount: 100, method: 'cash' })).statusCode, 400); // A's invoice id
  assert.equal((await call('GET', `/v1/customers/${sa.cust.id}/ledger`, b.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/customers/${sa.cust.id}/outstanding`, b.accessToken)).statusCode, 404);
  assert.equal((await outstanding(a, sa.cust.id)).outstanding, '236.00'); // untouched
});

test('CONNECTIONS: secrets are encrypted at rest, never returned, isolated per tenant, destroyed on disconnect', { skip }, async () => {
  const a = await newTenant('b10a');
  const b = await newTenant('b10b');
  const secret = `whsec_${randomUUID()}`;
  const r = await call('POST', '/v1/connections', a.accessToken, { kind: 'payment', provider: 'razorpay', label: 'Main', secrets: { keyId: 'rzp_live_x', keySecret: 'ks_' + randomUUID(), webhookSecret: secret }, config: { mode: 'live' } });
  assert.equal(r.statusCode, 201, r.body);
  const conn = r.json();
  assert.equal(conn.secret_enc, undefined);
  assert.ok(!r.body.includes(secret));
  assert.ok(!(await call('GET', '/v1/connections', a.accessToken)).body.includes(secret));

  const raw = (await admin.query('SELECT secret_enc FROM connections WHERE id=$1', [conn.id])).rows[0].secret_enc as Buffer;
  assert.ok(raw.length > 28 && !raw.includes(Buffer.from(secret)), 'secret stored in plaintext');

  assert.equal((await call('GET', '/v1/connections', b.accessToken)).json().data.length, 0);
  assert.equal((await call('DELETE', `/v1/connections/${conn.id}`, b.accessToken)).statusCode, 404);
  assert.equal((await call('POST', '/v1/connections', a.accessToken, { kind: 'payment', provider: 'unknownpay', secrets: { k: 'v' } })).statusCode, 400);
  const sp = await userWithRole(a.tenantId, 'salesperson', 'sp10');
  assert.equal((await call('GET', '/v1/connections', sp.token)).statusCode, 403);

  assert.equal((await call('DELETE', `/v1/connections/${conn.id}`, a.accessToken)).statusCode, 204);
  const after = (await admin.query('SELECT secret_enc, status FROM connections WHERE id=$1', [conn.id])).rows[0];
  assert.deepEqual([after.secret_enc, after.status], [null, 'disconnected']);
});

// ---------------------------------------------------------------------------- verified webhooks
async function gatewaySetup(name: string) {
  const t = await newTenant(name);
  const { prod, cust } = await seed(t);
  const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json(); // 236.00
  assert.ok(inv.id, JSON.stringify(inv));
  const webhookSecret = `whsec_${randomUUID()}`;
  const conn = (await call('POST', '/v1/connections', t.accessToken, { kind: 'payment', provider: 'razorpay', secrets: { webhookSecret } })).json();
  const send = (body: object, opts: { secret?: string; connId?: string } = {}) => {
    const raw = JSON.stringify(body);
    return app.inject({
      method: 'POST', url: `/webhooks/payments/${opts.connId ?? conn.id}`, payload: raw,
      headers: { 'content-type': 'application/json', 'x-test-signature': createHmac('sha256', opts.secret ?? webhookSecret).update(raw).digest('hex') }
    });
  };
  const ev = (o: object = {}) => ({ id: `evt_${randomUUID()}`, type: 'captured', paymentId: `pay_${randomUUID()}`, amount: '236.00', currency: 'INR', invoiceId: inv.id, ...o });
  return { t, cust, inv, conn, webhookSecret, send, ev };
}

test('WEBHOOK: verified capture pays the invoice; bad/missing signature changes nothing', { skip }, async () => {
  const g = await gatewaySetup('w1');
  const bad = await g.send(g.ev(), { secret: 'wrong-secret' });
  assert.equal(bad.statusCode, 401);
  const unsigned = await app.inject({ method: 'POST', url: `/webhooks/payments/${g.conn.id}`, payload: JSON.stringify(g.ev()), headers: { 'content-type': 'application/json' } });
  assert.equal(unsigned.statusCode, 401);
  assert.equal((await h.invCall('GET', `/invoices/${g.inv.id}`, g.t.tenantId)).json().status, 'issued'); // still unpaid

  const e = g.ev();
  const ok = await g.send(e);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().results[0].result, 'captured');
  const i = (await h.invCall('GET', `/invoices/${g.inv.id}`, g.t.tenantId)).json();
  assert.deepEqual([i.status, i.amount_paid], ['paid', '236.00']);
  assert.equal((await invOutstanding(g.t, g.cust.id)).outstanding, '0.00');
  const p = (await h.invCall('GET', '/payments', g.t.tenantId)).json().data[0];
  assert.equal(p.method, 'gateway');

  // a tampered body (amount changed after signing) is rejected
  const raw = JSON.stringify(g.ev({ amount: '1.00' }));
  const sig = createHmac('sha256', g.webhookSecret).update(raw).digest('hex');
  const tampered = await app.inject({ method: 'POST', url: `/webhooks/payments/${g.conn.id}`, payload: raw.replace('1.00', '9999.00'), headers: { 'content-type': 'application/json', 'x-test-signature': sig } });
  assert.equal(tampered.statusCode, 401);
});

test('WEBHOOK: duplicate delivery and a re-sent payment under a new event id never allocate twice', { skip }, async () => {
  const g = await gatewaySetup('w2');
  const e = g.ev({ amount: '100.00' });
  assert.equal((await g.send(e)).json().results[0].result, 'captured');
  assert.equal((await g.send(e)).json().results[0].result, 'duplicate');              // same event id
  assert.equal((await g.send({ ...e, id: `evt_${randomUUID()}` })).json().results[0].result, 'duplicate'); // new event id, same provider payment id
  const par = await Promise.all([1, 2, 3, 4, 5].map(() => g.send(e)));
  assert.ok(par.every((r) => r.statusCode === 200));
  const i = (await h.invCall('GET', `/invoices/${g.inv.id}`, g.t.tenantId)).json();
  assert.deepEqual([i.status, i.amount_paid], ['partially_paid', '100.00']);
  assert.equal((await h.invCall('GET', '/payments', g.t.tenantId)).json().data.length, 1);
  assert.equal((await invOutstanding(g.t, g.cust.id)).outstanding, '136.00');
});

test('WEBHOOK: failed payments do not pay; overpayment is kept as credit; unknown/foreign invoices and currency mismatch are ignored', { skip }, async () => {
  const g = await gatewaySetup('w3');
  const failed = await g.send(g.ev({ type: 'failed' }));
  assert.equal(failed.json().results[0].result, 'failed_recorded');
  assert.equal((await h.invCall('GET', `/invoices/${g.inv.id}`, g.t.tenantId)).json().status, 'issued');
  assert.equal((await invOutstanding(g.t, g.cust.id)).outstanding, '236.00');

  assert.equal((await g.send(g.ev({ invoiceId: randomUUID() }))).json().results[0].result, 'ignored_unknown_invoice');
  assert.equal((await g.send(g.ev({ invoiceId: null }))).json().results[0].result, 'ignored_unknown_invoice');
  assert.equal((await g.send(g.ev({ currency: 'USD' }))).json().results[0].result, 'ignored_currency_mismatch');

  // another tenant's invoice id echoed through this connection must not be payable from here
  const other = await gatewaySetup('w3b');
  assert.equal((await g.send(g.ev({ invoiceId: other.inv.id }))).json().results[0].result, 'ignored_unknown_invoice');
  assert.equal((await h.invCall('GET', `/invoices/${other.inv.id}`, other.t.tenantId)).json().status, 'issued');

  const over = await g.send(g.ev({ amount: '300.00' }));
  assert.equal(over.json().results[0].result, 'captured');
  const out = await invOutstanding(g.t, g.cust.id);
  assert.equal(out.outstanding, '-64.00');   // the extra 64.00 is kept as the customer's credit
  assert.equal((await h.invCall('GET', `/invoices/${g.inv.id}`, g.t.tenantId)).json().amount_paid, '236.00');
});

test('WEBHOOK: disconnected, unknown and cross-wired connections are refused', { skip }, async () => {
  const a = await gatewaySetup('w4a');
  const b = await gatewaySetup('w4b');
  // signing with tenant B's secret but calling tenant A's connection fails
  assert.equal((await a.send(a.ev(), { secret: b.webhookSecret })).statusCode, 401);
  assert.equal((await a.send(a.ev(), { connId: randomUUID() })).statusCode, 404);
  assert.equal((await call('DELETE', `/v1/connections/${a.conn.id}`, a.t.accessToken)).statusCode, 204);
  assert.equal((await a.send(a.ev())).statusCode, 404); // disconnected: no new calls are processed
  assert.equal((await h.invCall('GET', `/invoices/${a.inv.id}`, a.t.tenantId)).json().status, 'issued');
});

test('concurrent payments on one invoice never over-allocate', { skip }, async () => {
  const t = await newTenant('b11');
  const { prod, cust } = await seed(t);
  const inv = (await invoiceOf(t, (await mkOrder(t, prod, cust)).id)).json(); // 236
  const rs = await Promise.all([1, 2, 3, 4].map(() => pay(t, { customerId: cust.id, invoiceId: inv.id, amount: 100, method: 'cash' })));
  const ok = rs.filter((r) => r.statusCode === 201);
  const i = (await call('GET', `/v1/invoices/${inv.id}`, t.accessToken)).json();
  assert.ok(Number(i.amount_paid) <= 236);
  const allocated = ok.reduce((s, r) => s + r.json().allocations.reduce((x: number, a: { amount: string }) => x + Number(a.amount), 0), 0);
  assert.equal(allocated, Number(i.amount_paid));
  assert.equal(i.amount_paid, '236.00'); // 100+100+36 filled it; the rest were refused or became credit
});

test('audit + outbox: invoices and payments emit events for the worker', { skip }, async () => {
  const t = await newTenant('b12');
  const { prod, cust } = await seed(t);
  const inv = (await invoiceOf(t, (await mkOrder(t, prod, cust)).id)).json();
  await pay(t, { customerId: cust.id, invoiceId: inv.id, amount: 50, method: 'cash' });
  const ev = (await admin.query(`SELECT event_type FROM outbox_events WHERE tenant_id=$1 AND event_type IN ('invoice.created','payment.received') ORDER BY created_at`, [t.tenantId])).rows.map((r) => r.event_type);
  assert.deepEqual(ev, ['invoice.created', 'payment.received']);
  const au = (await admin.query(`SELECT action FROM audit_log WHERE tenant_id=$1 AND action IN ('invoice.create','payment.record') ORDER BY id`, [t.tenantId])).rows.map((r) => r.action);
  assert.deepEqual(au, ['invoice.create', 'payment.record']);
});
