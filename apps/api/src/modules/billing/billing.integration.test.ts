// Integration tests: GST invoices, ledger, payments, credential vault, verified payment webhooks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';
import { fileURLToPath } from 'node:url';

const enabled = inventoryTestsEnabled;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const SELLER_GSTIN = '27ABCDE1234F1Z5';
let app: FastifyInstance;
let admin: Pool;
/** Payment connections and the payment webhook, which records into the Inventory app (13d). Invoices and payments themselves: apps/inventory tests. */
let h: CoreWithInventory;

/** Test-only adapter: HMAC-SHA256(rawBody, webhookSecret) in x-test-signature. Real providers get their own adapter later. */
/** the Online payments app's own error class, so it answers 401 for a bad signature (apps/payments/src/razorpay.ts) */
let InvalidSignature: new () => Error;
const testGateway = {
  razorpay: {
    parse(raw: string, headers: Record<string, string | undefined>, secrets: Record<string, string>) {
      const expected = createHmac('sha256', secrets.webhookSecret ?? '').update(raw).digest('hex');
      if (headers['x-test-signature'] !== expected) throw new InvalidSignature();
      const b = JSON.parse(raw);
      return [{ eventId: b.id, type: b.type, providerPaymentId: b.paymentId, amount: b.amount, currency: b.currency, invoiceId: b.invoiceId ?? null }];
    }
  }
};

before(async () => {
  if (!enabled) return;
  InvalidSignature = (await import(fileURLToPath(new URL('../../../../payments/dist/razorpay.js', import.meta.url)))).InvalidSignature;
  h = await coreWithInventory({ payments: { adapters: testGateway } });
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
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Cust ${randomUUID().slice(0, 4)}`, paymentTermsDays: 30, ...custExtra })).json();
  return { prod, cust };
}
const invOutstanding = async (t: Auth, custId: string) => (await h.invCall('GET', `/customers/${custId}/outstanding`, t.tenantId)).json();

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

