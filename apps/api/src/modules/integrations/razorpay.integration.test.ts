// Online payments end to end (P16): core (public webhook address, vault) + the REAL Online payments app + the REAL Inventory app.
// The adapter's own unit tests are in apps/payments. Needs a migrated Postgres (see crm.integration.test.ts header).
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
const GSTIN = '27ABCDE1234F1Z5';

type LinkReq = { amountMinor: number; currency: string; referenceId: string; description: string; notes: Record<string, string>; acceptPartial: boolean };
/** the app's own error class, so it treats the failure as Razorpay's (apps/payments/src/razorpay.ts) */
let GatewayApiError: new (message: string, retryable: boolean) => Error;
class FakeRazorpay {
  calls: { creds: { keyId: string; keySecret: string }; req: LinkReq }[] = [];
  fail: Error | null = null;
  async createPaymentLink(creds: { keyId: string; keySecret: string }, req: LinkReq) {
    if (this.fail) throw this.fail;
    this.calls.push({ creds, req });
    return { id: `plink_${randomUUID().slice(0, 12)}`, shortUrl: `https://rzp.io/i/${randomUUID().slice(0, 8)}` };
  }
}
const fakeApi = new FakeRazorpay();
let app: FastifyInstance;
let admin: Pool;
let h: CoreWithInventory;   // invoices and payments live in the Inventory app

before(async () => {
  if (!enabled) return;
  // NOTE: no `gateways` override: the REAL razorpayAdapter is registered by default
  GatewayApiError = (await import(fileURLToPath(new URL('../../../../payments/dist/razorpay.js', import.meta.url)))).GatewayApiError;
  h = await coreWithInventory({ payments: { razorpay: fakeApi } });
  app = h.core; admin = h.admin;
});
after(async () => { if (h) await h.close(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  await admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [t.tenantId, GSTIN]);
  return t;
}
async function userWithRole(tenantId: string, role: string, name: string) {
  const email = `${name}-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), name])).rows[0];
  await admin.query('INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name=$3))', [tenantId, u.id, role]);
  const l = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } });
  return { token: l.json().accessToken as string, userId: u.id as string };
}
async function invoiceSetup(name: string, withGateway = true) {
  const t = await newTenant(name);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `R-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18, hsnSac: '1006' })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Cust ${name}`, whatsappNumber: `+91${Math.floor(7e9 + Math.random() * 2e9)}`, email: 'secret.person@example.com', paymentTermsDays: 15 })).json();
  const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json() as { id: string; invoice_no: string; total: string }; // 236.00
  assert.ok(inv.id, JSON.stringify(inv));
  const webhookSecret = `whsec_${randomUUID()}`;
  let conn: { id: string } | undefined;
  if (withGateway) {
    const r = await call('POST', '/v1/connections', t.accessToken, { kind: 'payment', provider: 'razorpay', secrets: { keyId: 'rzp_test_KEYID', keySecret: `ksecret_${randomUUID()}`, webhookSecret } });
    assert.equal(r.statusCode, 201, r.body);
    conn = r.json();
  }
  const rawPost = (raw: string, headers: Record<string, string>) => app.inject({ method: 'POST', url: `/webhooks/payments/${conn!.id}`, payload: raw, headers: { 'content-type': 'application/json', ...headers } });
  const send = (body: object | string, o: { secret?: string; eventId?: string | null; pretty?: boolean } = {}) => {
    const raw = typeof body === 'string' ? body : o.pretty ? JSON.stringify(body, null, 2) : JSON.stringify(body);
    const headers: Record<string, string> = { 'x-razorpay-signature': createHmac('sha256', o.secret ?? webhookSecret).update(raw).digest('hex') };
    if (o.eventId !== null) headers['x-razorpay-event-id'] = o.eventId ?? `evt_${randomUUID()}`;
    return rawPost(raw, headers);
  };
  return { t, prod, cust, inv, conn, webhookSecret, send, rawPost };
}
const paidEvent = (invoiceId: string, o: { event?: string; payId?: string; amount?: number; linkId?: string; currency?: string } = {}) => ({
  entity: 'event', event: o.event ?? 'payment_link.paid',
  payload: {
    payment: { entity: { id: o.payId ?? `pay_${randomUUID().slice(0, 14)}`, amount: o.amount ?? 23600, currency: o.currency ?? 'INR', notes: [] } },
    payment_link: { entity: { id: o.linkId ?? 'plink_x', amount: 23600, currency: 'INR', notes: { invoice_id: invoiceId } } }
  }
});
const invoiceOf = async (t: Auth, id: string) => (await h.invCall('GET', `/invoices/${id}`, t.tenantId)).json();
const paymentsOf = async (t: Auth) => (await h.invCall('GET', '/payments', t.tenantId)).json().data as unknown[];
const outstandingOf = async (t: Auth, customerId: string) => (await h.invCall('GET', `/customers/${customerId}/outstanding`, t.tenantId)).json().outstanding as string;

// ------------------------------------------------------------------ payment links
test('PAYMENT LINK: created at the tenant\'s own gateway with its own keys, no customer PII sent, only a request is recorded', { skip }, async () => {
  const s = await invoiceSetup('rz1');
  const before = fakeApi.calls.length;
  const r = await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, {});
  assert.equal(r.statusCode, 201, r.body);
  assert.match(r.json().short_url, /^https:\/\/rzp\.io\//);
  assert.deepEqual([r.json().status, r.json().amount], ['created', '236.00']);

  const sent = fakeApi.calls[before]!;
  assert.deepEqual([sent.creds.keyId, sent.req.amountMinor, sent.req.currency, sent.req.acceptPartial, sent.req.notes], ['rzp_test_KEYID', 23600, 'INR', false, { invoice_id: s.inv.id }]);
  assert.match(sent.creds.keySecret, /^ksecret_/);
  assert.match(sent.req.referenceId, /^[0-9a-f-]{36}$/); // unique per link, fits Razorpay's 40-char limit
  const wire = JSON.stringify(sent.req);
  for (const pii of ['secret.person', '+91', 'Cust rz1']) assert.ok(!wire.includes(pii), `PII leaked to gateway: ${pii}`);

  // a link is not a payment: the invoice is untouched
  const inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['issued', '0.00']);
  const list = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data;
  assert.equal(list.length, 1);
  assert.equal((await paymentsOf(s.t)).length, 0);
});

test('PAYMENT LINK rules: balance limits, partial opt-in, gateway required, failures recorded, permissions and isolation', { skip }, async () => {
  const s = await invoiceSetup('rz2');
  const link = (body: object, tok = s.t.accessToken, id = s.inv.id) => call('POST', `/v1/apps/payments/invoices/${id}/link`, tok, body);
  assert.equal((await link({ amount: 500 })).statusCode, 400);                          // more than the balance
  assert.equal((await link({ amount: 100 })).statusCode, 400);                          // partial without allowPartial
  assert.equal((await link({ amount: 100, allowPartial: true })).statusCode, 201);
  assert.equal(fakeApi.calls.at(-1)!.req.acceptPartial, true);
  assert.equal((await link({ amount: 0.5, allowPartial: true })).statusCode, 400);      // below the minimum
  assert.equal((await link({ amount: 100, extra: 1 })).statusCode, 400);

  fakeApi.fail = new GatewayApiError('The api key provided is invalid', false);
  try {
    const bad = await link({});
    assert.equal(bad.statusCode, 502);
    assert.match(bad.json().error.message, /api key provided is invalid/);
  } finally { fakeApi.fail = null; }
  const states = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data.map((r: { status: string }) => r.status).sort();
  assert.deepEqual(states, ['created', 'failed']);

  const sp = await userWithRole(s.t.tenantId, 'salesperson', 'sp-rz2');
  assert.equal((await link({}, sp.token)).statusCode, 403);
  const other = await invoiceSetup('rz2b');
  assert.equal((await link({}, other.t.accessToken)).statusCode, 404);                  // other tenant's invoice
  assert.equal((await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, other.t.accessToken)).statusCode, 404);

  const nogw = await invoiceSetup('rz2c', false);
  const r = await call('POST', `/v1/apps/payments/invoices/${nogw.inv.id}/link`, nogw.t.accessToken, {});
  assert.deepEqual([r.statusCode, r.json().error.code], [422, 'no_payment_gateway']);

  await h.invCall('POST', '/payments', s.t.tenantId, { customerId: s.cust.id, invoiceId: s.inv.id, amount: 236, method: 'cash' });
  assert.equal((await link({})).statusCode, 409);                                        // settled invoices can't get a link
});

// ------------------------------------------------------------------ real webhooks
test('RAZORPAY WEBHOOK: paid link settles the invoice (paise→rupees), request becomes paid; unsigned/forged calls change nothing', { skip }, async () => {
  const s = await invoiceSetup('rz3');
  const link = (await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, {})).json();
  const linkId = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data.find((r: { id: string }) => r.id === link.id).provider_link_id;

  assert.equal((await s.send(paidEvent(s.inv.id, { linkId }), { secret: 'wrong-secret' })).statusCode, 401);
  assert.equal((await s.rawPost(JSON.stringify(paidEvent(s.inv.id, { linkId })), {})).statusCode, 401);
  assert.equal((await invoiceOf(s.t, s.inv.id)).status, 'issued');

  const ok = await s.send(paidEvent(s.inv.id, { linkId }), { pretty: true }); // pretty-printed: the signature must be over the RAW bytes
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().results[0].result, 'captured');
  const inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['paid', '236.00']);
  assert.equal((await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].status, 'paid');
  assert.equal((await outstandingOf(s.t, s.cust.id)), '0.00');
});

test('RAZORPAY WEBHOOK: partial payments accumulate; duplicates (same event id, or same payment id) never double-allocate', { skip }, async () => {
  const s = await invoiceSetup('rz4');
  await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, { amount: 100, allowPartial: true });
  const linkId = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].provider_link_id;

  const part = paidEvent(s.inv.id, { event: 'payment_link.partially_paid', amount: 10000, linkId, payId: 'pay_part_1' });
  assert.equal((await s.send(part, { eventId: 'evt_p1' })).json().results[0].result, 'captured');
  assert.equal((await s.send(part, { eventId: 'evt_p1' })).json().results[0].result, 'duplicate');   // redelivery
  assert.equal((await s.send(part, { eventId: 'evt_p1_again' })).json().results[0].result, 'duplicate'); // same payment, new event id
  const par = await Promise.all([1, 2, 3, 4].map(() => s.send(part, { eventId: 'evt_p1' })));
  assert.ok(par.every((r) => r.statusCode === 200));
  let inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['partially_paid', '100.00']);
  assert.equal((await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].status, 'partially_paid');

  const rest = await s.send(paidEvent(s.inv.id, { amount: 13600, linkId, payId: 'pay_part_2' }));
  assert.equal(rest.json().results[0].result, 'captured');
  inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['paid', '236.00']);
  assert.equal((await paymentsOf(s.t)).length, 2);
  assert.equal((await outstandingOf(s.t, s.cust.id)), '0.00');
});

test('RAZORPAY WEBHOOK: expired/cancelled links, failed payments, unrelated events, bad headers', { skip }, async () => {
  const s = await invoiceSetup('rz5');
  await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, {});
  const linkId = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].provider_link_id;
  const status = async () => (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].status;

  const failed = await s.send({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_f1', amount: 23600, currency: 'INR', notes: { invoice_id: s.inv.id } } } } });
  assert.equal(failed.json().results[0].result, 'failed_recorded');
  assert.equal((await invoiceOf(s.t, s.inv.id)).status, 'issued');

  assert.deepEqual((await s.send({ event: 'order.paid', payload: {} })).json().results, []);
  assert.equal((await s.send(paidEvent(s.inv.id), { eventId: null })).statusCode, 400);   // valid signature but no event id
  assert.equal((await s.send('not json at all')).statusCode, 400);

  const exp = await s.send({ event: 'payment_link.expired', payload: { payment_link: { entity: { id: linkId } } } });
  assert.equal(exp.json().results[0].result, 'link_updated');
  assert.equal(await status(), 'expired');
  // a payment arriving for an already-expired link is still money: it is recorded and the invoice is settled
  assert.equal((await s.send(paidEvent(s.inv.id, { linkId }))).json().results[0].result, 'captured');
  assert.equal((await invoiceOf(s.t, s.inv.id)).status, 'paid');
});

test('RAZORPAY WEBHOOK isolation: another tenant\'s invoice/connection cannot be driven through this one', { skip }, async () => {
  const a = await invoiceSetup('rz6a');
  const b = await invoiceSetup('rz6b');
  assert.equal((await a.send(paidEvent(b.inv.id))).json().results[0].result, 'ignored_unknown_invoice'); // B's invoice id via A's connection
  assert.equal((await invoiceOf(b.t, b.inv.id)).status, 'issued');
  assert.equal((await a.send(paidEvent(a.inv.id), { secret: b.webhookSecret })).statusCode, 401);        // B's secret doesn't open A's connection
  assert.equal((await call('DELETE', `/v1/connections/${a.conn!.id}`, a.t.accessToken)).statusCode, 204);
  assert.equal((await a.send(paidEvent(a.inv.id))).statusCode, 404);                                      // disconnected: no new calls accepted
});

test('OLD ADDRESSES (P16): core\'s payment-link routes answer 410 with the Online payments app address; the webhook address still works', { skip }, async () => {
  const s = await invoiceSetup('rz7');
  const r = await call('POST', `/v1/invoices/${s.inv.id}/payment-link`, s.t.accessToken, {});
  assert.deepEqual([r.statusCode, r.json().error.code], [410, 'moved_to_payments_app']);
  assert.match(r.json().error.message, /\/v1\/apps\/payments\/invoices\/:id\/link/);
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).statusCode, 410);
  assert.equal((await s.send(paidEvent(s.inv.id))).json().results[0].result, 'captured');   // same public address as before
  // without the Online payments app the address answers as if unknown, and nothing is recorded
  await admin.query(`UPDATE app_subscriptions SET status='cancelled' WHERE tenant_id=$1 AND app_slug='payments'`, [s.t.tenantId]);
  await new Promise((res) => setTimeout(res, 10_500));   // the gate caches access for 10 s
  assert.equal((await s.send(paidEvent(s.inv.id, { payId: 'pay_after_off' }))).statusCode, 404);
});
