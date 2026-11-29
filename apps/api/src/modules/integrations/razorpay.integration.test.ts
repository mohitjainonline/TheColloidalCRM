// Razorpay adapter, payment links and invoice PDFs. Needs a migrated Postgres (see crm.integration.test.ts header).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { hashPassword } from '../identity/password.js';
import { GatewayApiError, razorpayAdapter, type RazorpayApi } from './razorpay.js';
import { InvalidSignature } from './gateway.js';

const enabled = inventoryTestsEnabled;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const GSTIN = '27ABCDE1234F1Z5';

class FakeRazorpay implements RazorpayApi {
  calls: { creds: { keyId: string; keySecret: string }; req: Parameters<RazorpayApi['createPaymentLink']>[1] }[] = [];
  fail: GatewayApiError | null = null;
  async createPaymentLink(creds: { keyId: string; keySecret: string }, req: Parameters<RazorpayApi['createPaymentLink']>[1]) {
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
  h = await coreWithInventory({ razorpay: fakeApi });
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
/** legacy: the invoice is made by core's old billing routes (only the PDF tests, until those routes go in 13f) */
async function invoiceSetup(name: string, withGateway = true, legacy = false) {
  const t = await newTenant(name);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `R-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18, hsnSac: '1006' })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Cust ${name}`, whatsappNumber: `+91${Math.floor(7e9 + Math.random() * 2e9)}`, email: 'secret.person@example.com', paymentTermsDays: 15 })).json();
  let inv: { id: string; invoice_no: string; total: string };
  if (legacy) {
    await call('POST', '/v1/inventory/adjust', t.accessToken, { productId: prod.id, qty: 1000, type: 'opening', reason: 'opening stock' });
    const order = (await app.inject({ method: 'POST', url: '/v1/orders', payload: { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] }, headers: { authorization: `Bearer ${t.accessToken}`, 'idempotency-key': randomUUID() } })).json();
    inv = (await call('POST', `/v1/orders/${order.id}/invoice`, t.accessToken, {})).json(); // 236.00
  } else {
    const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
    inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json(); // 236.00
    assert.ok(inv.id, JSON.stringify(inv));
  }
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

// ------------------------------------------------------------------ adapter (pure)
test('razorpay adapter: signature, event id, amounts, notes shapes, unsupported events', { skip }, () => {
  const secrets = { webhookSecret: 'whsec_abcdefgh' };
  const hdr = (raw: string, o: { secret?: string; eventId?: string } = {}) => ({
    'x-razorpay-signature': createHmac('sha256', o.secret ?? secrets.webhookSecret).update(raw).digest('hex'), 'x-razorpay-event-id': o.eventId ?? 'evt_1'
  });
  const raw = JSON.stringify(paidEvent('11111111-1111-1111-1111-111111111111', { payId: 'pay_1', amount: 12345, linkId: 'plink_1' }));

  const [ev] = razorpayAdapter.parse(raw, hdr(raw), secrets);
  assert.deepEqual(ev, { eventId: 'evt_1', type: 'captured', providerPaymentId: 'pay_1', amount: '123.45', currency: 'INR', invoiceId: '11111111-1111-1111-1111-111111111111', linkId: 'plink_1', linkFinal: true });
  assert.equal(razorpayAdapter.parse(raw.replace('payment_link.paid', 'payment_link.partially_paid'), hdr(raw.replace('payment_link.paid', 'payment_link.partially_paid')), secrets)[0]!.linkFinal, false);

  assert.throws(() => razorpayAdapter.parse(raw, hdr(raw, { secret: 'other-secret' }), secrets), InvalidSignature);
  assert.throws(() => razorpayAdapter.parse(raw, { 'x-razorpay-event-id': 'e' }, secrets), InvalidSignature);
  assert.throws(() => razorpayAdapter.parse(raw + ' ', hdr(raw), secrets), InvalidSignature);
  assert.throws(() => razorpayAdapter.parse(raw, { 'x-razorpay-signature': hdr(raw)['x-razorpay-signature'] }, secrets), /event id/);
  assert.throws(() => razorpayAdapter.parse(raw, hdr(raw), {}), InvalidSignature); // connection without a webhook secret can't be verified

  // notes may be [], null or an object; invoice id can also come from the payment's own notes
  const mk = (notes: unknown, payNotes: unknown) => JSON.stringify({ event: 'payment_link.paid', payload: { payment: { entity: { id: 'p', amount: 100, currency: 'INR', notes: payNotes } }, payment_link: { entity: { id: 'l', notes } } } });
  for (const [n, pn, want] of [[[], [], null], [null, null, null], [{ invoice_id: 'A' }, [], 'A'], [[], { invoice_id: 'B' }, 'B'], [{ other: 'x' }, {}, null]] as const) {
    const r = mk(n, pn);
    assert.equal(razorpayAdapter.parse(r, hdr(r), secrets)[0]!.invoiceId, want);
  }

  const failed = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: 'p9', amount: 500, currency: 'INR', notes: { invoice_id: 'X' } } } } });
  assert.deepEqual(razorpayAdapter.parse(failed, hdr(failed), secrets).map((e) => [e.type, e.amount, e.invoiceId]), [['failed', '5.00', 'X']]);
  const exp = JSON.stringify({ event: 'payment_link.expired', payload: { payment_link: { entity: { id: 'plink_e' } } } });
  assert.deepEqual(razorpayAdapter.parse(exp, hdr(exp), secrets).map((e) => [e.type, e.linkId, e.providerPaymentId]), [['link_expired', 'plink_e', null]]);
  const other = JSON.stringify({ event: 'order.paid', payload: {} });
  assert.deepEqual(razorpayAdapter.parse(other, hdr(other), secrets), []);

  const bad = (o: object) => { const r = JSON.stringify({ event: 'payment_link.paid', payload: { payment: { entity: o }, payment_link: { entity: { id: 'l' } } } }); return () => razorpayAdapter.parse(r, hdr(r), secrets); };
  assert.throws(bad({ id: 'p', amount: 12.5, currency: 'INR' }));       // not an integer number of paise
  assert.throws(bad({ id: 'p', amount: '100', currency: 'INR' }));
  assert.throws(bad({ id: 'p', amount: -5, currency: 'INR' }));
  assert.throws(bad({ id: 'p', amount: 100, currency: 'JPY' }));        // non-2-decimal currencies refused rather than mis-scaled
});

// ------------------------------------------------------------------ payment links
test('PAYMENT LINK: created at the tenant\'s own gateway with its own keys, no customer PII sent, only a request is recorded', { skip }, async () => {
  const s = await invoiceSetup('rz1');
  const before = fakeApi.calls.length;
  const r = await call('POST', `/v1/invoices/${s.inv.id}/payment-link`, s.t.accessToken, {});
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
  const list = (await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).json().data;
  assert.equal(list.length, 1);
  assert.equal((await paymentsOf(s.t)).length, 0);
});

test('PAYMENT LINK rules: balance limits, partial opt-in, gateway required, failures recorded, permissions and isolation', { skip }, async () => {
  const s = await invoiceSetup('rz2');
  const link = (body: object, tok = s.t.accessToken, id = s.inv.id) => call('POST', `/v1/invoices/${id}/payment-link`, tok, body);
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
  const states = (await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).json().data.map((r: { status: string }) => r.status).sort();
  assert.deepEqual(states, ['created', 'failed']);

  const sp = await userWithRole(s.t.tenantId, 'salesperson', 'sp-rz2');
  assert.equal((await link({}, sp.token)).statusCode, 403);
  const other = await invoiceSetup('rz2b');
  assert.equal((await link({}, other.t.accessToken)).statusCode, 404);                  // other tenant's invoice
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, other.t.accessToken)).statusCode, 404);

  const nogw = await invoiceSetup('rz2c', false);
  const r = await call('POST', `/v1/invoices/${nogw.inv.id}/payment-link`, nogw.t.accessToken, {});
  assert.deepEqual([r.statusCode, r.json().error.code], [422, 'no_payment_gateway']);

  await h.invCall('POST', '/payments', s.t.tenantId, { customerId: s.cust.id, invoiceId: s.inv.id, amount: 236, method: 'cash' });
  assert.equal((await link({})).statusCode, 409);                                        // settled invoices can't get a link
});

// ------------------------------------------------------------------ real webhooks
test('RAZORPAY WEBHOOK: paid link settles the invoice (paise→rupees), request becomes paid; unsigned/forged calls change nothing', { skip }, async () => {
  const s = await invoiceSetup('rz3');
  const link = (await call('POST', `/v1/invoices/${s.inv.id}/payment-link`, s.t.accessToken, {})).json();
  const linkId = (await admin.query('SELECT provider_link_id FROM payment_requests WHERE id=$1', [link.id])).rows[0].provider_link_id;

  assert.equal((await s.send(paidEvent(s.inv.id, { linkId }), { secret: 'wrong-secret' })).statusCode, 401);
  assert.equal((await s.rawPost(JSON.stringify(paidEvent(s.inv.id, { linkId })), {})).statusCode, 401);
  assert.equal((await invoiceOf(s.t, s.inv.id)).status, 'issued');

  const ok = await s.send(paidEvent(s.inv.id, { linkId }), { pretty: true }); // pretty-printed: the signature must be over the RAW bytes
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().results[0].result, 'captured');
  const inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['paid', '236.00']);
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).json().data[0].status, 'paid');
  assert.equal((await outstandingOf(s.t, s.cust.id)), '0.00');
});

test('RAZORPAY WEBHOOK: partial payments accumulate; duplicates (same event id, or same payment id) never double-allocate', { skip }, async () => {
  const s = await invoiceSetup('rz4');
  await call('POST', `/v1/invoices/${s.inv.id}/payment-link`, s.t.accessToken, { amount: 100, allowPartial: true });
  const linkId = (await admin.query('SELECT provider_link_id FROM payment_requests WHERE invoice_id=$1', [s.inv.id])).rows[0].provider_link_id;

  const part = paidEvent(s.inv.id, { event: 'payment_link.partially_paid', amount: 10000, linkId, payId: 'pay_part_1' });
  assert.equal((await s.send(part, { eventId: 'evt_p1' })).json().results[0].result, 'captured');
  assert.equal((await s.send(part, { eventId: 'evt_p1' })).json().results[0].result, 'duplicate');   // redelivery
  assert.equal((await s.send(part, { eventId: 'evt_p1_again' })).json().results[0].result, 'duplicate'); // same payment, new event id
  const par = await Promise.all([1, 2, 3, 4].map(() => s.send(part, { eventId: 'evt_p1' })));
  assert.ok(par.every((r) => r.statusCode === 200));
  let inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['partially_paid', '100.00']);
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).json().data[0].status, 'partially_paid');

  const rest = await s.send(paidEvent(s.inv.id, { amount: 13600, linkId, payId: 'pay_part_2' }));
  assert.equal(rest.json().results[0].result, 'captured');
  inv = await invoiceOf(s.t, s.inv.id);
  assert.deepEqual([inv.status, inv.amount_paid], ['paid', '236.00']);
  assert.equal((await paymentsOf(s.t)).length, 2);
  assert.equal((await outstandingOf(s.t, s.cust.id)), '0.00');
});

test('RAZORPAY WEBHOOK: expired/cancelled links, failed payments, unrelated events, bad headers', { skip }, async () => {
  const s = await invoiceSetup('rz5');
  await call('POST', `/v1/invoices/${s.inv.id}/payment-link`, s.t.accessToken, {});
  const linkId = (await admin.query('SELECT provider_link_id FROM payment_requests WHERE invoice_id=$1', [s.inv.id])).rows[0].provider_link_id;
  const status = async () => (await call('GET', `/v1/invoices/${s.inv.id}/payment-requests`, s.t.accessToken)).json().data[0].status;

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

// ------------------------------------------------------------------ invoice PDF
const pdfStr = (b: Buffer) => b.toString('latin1');
const pages = (b: Buffer) => (pdfStr(b).match(/\/Type \/Page(?!s)/g) ?? []).length;

test('PDF: valid document from the invoice snapshot, cached in file storage, stable across re-requests', { skip }, async () => {
  const s = await invoiceSetup('pdf1', false, true);
  const r = await call('GET', `/v1/invoices/${s.inv.id}/pdf`, s.t.accessToken);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'application/pdf');
  assert.match(String(r.headers['content-disposition']), new RegExp(`${s.inv.invoice_no}\\.pdf`));
  assert.equal(r.headers['cache-control'], 'private, no-store');
  const buf = r.rawPayload;
  assert.equal(pdfStr(buf).slice(0, 5), '%PDF-');
  assert.ok(pdfStr(buf).trimEnd().endsWith('%%EOF'));
  assert.equal(pages(buf), 1);
  assert.ok(buf.length > 1500);

  const file = (await admin.query(`SELECT f.purpose, f.storage_key, f.mime_type, f.size_bytes, i.pdf_file_id FROM invoices i JOIN files f ON f.id=i.pdf_file_id WHERE i.id=$1`, [s.inv.id])).rows[0];
  assert.deepEqual([file.purpose, file.mime_type, Number(file.size_bytes)], ['invoice_pdf', 'application/pdf', buf.length]);
  assert.equal(file.storage_key, `${s.t.tenantId}/invoices/${s.inv.id}.pdf`);

  const again = await call('GET', `/v1/invoices/${s.inv.id}/pdf`, s.t.accessToken);
  assert.ok(again.rawPayload.equals(buf), 'cached pdf must be byte-identical');
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM files WHERE tenant_id=$1 AND purpose='invoice_pdf'`, [s.t.tenantId])).rows[0].n, 1);

  // payments after issue don't alter the issued document
  await call('POST', '/v1/payments/manual', s.t.accessToken, { customerId: s.cust.id, invoiceId: s.inv.id, amount: 50, method: 'cash' });
  assert.ok((await call('GET', `/v1/invoices/${s.inv.id}/pdf`, s.t.accessToken)).rawPayload.equals(buf));
});

test('PDF: parallel first requests are safe; void invoices render fresh (VOID mark) and are not cached; many lines paginate', { skip }, async () => {
  const s = await invoiceSetup('pdf2', false, true);
  const rs = await Promise.all([1, 2, 3].map(() => call('GET', `/v1/invoices/${s.inv.id}/pdf`, s.t.accessToken)));
  assert.ok(rs.every((r) => r.statusCode === 200));
  assert.ok(rs.every((r) => r.rawPayload.equals(rs[0]!.rawPayload)));
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM files WHERE tenant_id=$1 AND purpose='invoice_pdf'`, [s.t.tenantId])).rows[0].n, 1);

  const issued = rs[0]!.rawPayload;
  await call('POST', `/v1/invoices/${s.inv.id}/void`, s.t.accessToken, { reason: 'issued in error' });
  const voided = await call('GET', `/v1/invoices/${s.inv.id}/pdf`, s.t.accessToken);
  assert.equal(voided.statusCode, 200);
  assert.ok(!voided.rawPayload.equals(issued), 'void invoice must not serve the cached original');

  // 40 distinct lines => more than one page
  const t = await newTenant('pdf3');
  const lines: { productId: string; qty: number }[] = [];
  for (let n = 0; n < 40; n++) {
    const p = (await call('POST', '/v1/products', t.accessToken, { sku: `L${n}-${randomUUID().slice(0, 4)}`, name: `Line item number ${n} with a reasonably long description`, basePrice: 10 + n, taxRate: 12, hsnSac: '1006', trackStock: false })).json();
    lines.push({ productId: p.id, qty: 1 });
  }
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Bulk Buyer' })).json();
  const order = (await app.inject({ method: 'POST', url: '/v1/orders', payload: { customerId: cust.id, lines }, headers: { authorization: `Bearer ${t.accessToken}`, 'idempotency-key': randomUUID() } })).json();
  const inv = (await call('POST', `/v1/orders/${order.id}/invoice`, t.accessToken, {})).json();
  const big = await call('GET', `/v1/invoices/${inv.id}/pdf`, t.accessToken);
  assert.equal(big.statusCode, 200);
  assert.ok(pages(big.rawPayload) >= 2, `expected multiple pages, got ${pages(big.rawPayload)}`);
});

test('PDF access: scoped like invoices; other tenants and roles without invoice.read are refused', { skip }, async () => {
  const s = await invoiceSetup('pdf4', false, true);
  const other = await newTenant('pdf4b');
  const sp = await userWithRole(s.t.tenantId, 'salesperson', 'sp-pdf4');
  const mgr = await userWithRole(s.t.tenantId, 'sales_manager', 'mgr-pdf4');
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/pdf`, other.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/pdf`, sp.token)).statusCode, 403);
  assert.equal((await call('GET', `/v1/invoices/${s.inv.id}/pdf`, mgr.token)).statusCode, 200);
  assert.equal((await call('GET', `/v1/invoices/${randomUUID()}/pdf`, s.t.accessToken)).statusCode, 404);
  assert.equal((await call('GET', `/v1/invoices/not-a-uuid/pdf`, s.t.accessToken)).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/invoices/${s.inv.id}/pdf` })).statusCode, 401);
});
