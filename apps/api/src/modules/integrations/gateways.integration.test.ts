// Integration test: Cashfree and PayU next to Razorpay. A workspace connects one (keys checked per gateway), creates a
// payment link for an invoice through it, and the gateway's signed webhook (JSON for Cashfree, form-encoded for PayU)
// reaches core's public address, goes to the Online payments app, and pays the invoice once; the link becomes paid.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
let h: CoreWithInventory; let app: FastifyInstance;
type Req = { referenceId: string; amountMinor: number; invoiceId: string; customer: { phone: string | null } };
const made: { provider: string; req: Req }[] = [];
const fakeLinks = (provider: string, id: (r: Req) => string) => ({ async createLink(_c: unknown, r: Req) { made.push({ provider, req: r }); return { id: id(r), shortUrl: `https://pay.example/${provider}/${r.referenceId}` }; } });

before(async () => {
  if (skip) return;
  h = await coreWithInventory({ payments: { links: { cashfree: fakeLinks('cashfree', (r) => r.referenceId), payu: fakeLinks('payu', (r) => `P${r.referenceId.replace(/-/g, '').slice(0, 24)}`) } } });
  app = h.core;
});
after(async () => { if (h) await h.close(); });
const call = (method: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

async function shop(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  const t = r.json() as { accessToken: string; tenantId: string };
  await h.admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [t.tenantId, '27ABCDE1234F1Z5']);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `G-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: 'Gateway Buyer', whatsappNumber: '+919876543210' })).json();
  const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json();   // 236.00
  const outstanding = async () => (await h.invCall('GET', `/customers/${cust.id}/outstanding`, t.tenantId)).json().outstanding as string;
  return { t, inv, cust, outstanding };
}

test('GATEWAYS: keys are checked per gateway; Cashfree link + signed JSON webhook pays the invoice once and marks the link paid', { skip }, async () => {
  const s = await shop('gw-cf');
  // keys per gateway: missing or unknown ones refused, mode only test | live
  assert.equal((await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'cashfree', secrets: { clientId: 'CF1' } })).statusCode, 400);
  assert.equal((await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'cashfree', secrets: { clientId: 'CF1', clientSecret: 's', keyId: 'x' } })).statusCode, 400);
  assert.equal((await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'cashfree', secrets: { clientId: 'CF1', clientSecret: 's' }, config: { mode: 'staging' } })).statusCode, 400);
  assert.equal((await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'stripe', secrets: { a: 'b' } })).statusCode, 400);
  const clientSecret = `cfsk_${randomUUID()}`;
  const c = await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'cashfree', secrets: { clientId: 'CF1', clientSecret }, config: { mode: 'test' } });
  assert.equal(c.statusCode, 201, c.body);
  const conn = c.json();

  const link = await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, {});
  assert.equal(link.statusCode, 201, link.body);
  const m = made.at(-1)!;
  assert.deepEqual([m.provider, m.req.amountMinor, m.req.invoiceId, m.req.customer.phone], ['cashfree', 23600, s.inv.id, '+919876543210']);

  const raw = JSON.stringify({ data: { cf_link_id: 99001, link_id: m.req.referenceId, link_status: 'PAID', link_currency: 'INR', link_amount: '236.00', link_amount_paid: '236.00',
    link_notes: { invoice_id: s.inv.id }, order: { order_amount: '236.00', order_id: 'CFPay_1', transaction_id: 5551, transaction_status: 'SUCCESS' } }, type: 'PAYMENT_LINK_EVENT', version: 1 });
  const ts = String(Math.floor(Date.now() / 1000));
  const send = (body: string, secret = clientSecret) => app.inject({ method: 'POST', url: `/webhooks/payments/${conn.id}`, payload: body,
    headers: { 'content-type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': createHmac('sha256', secret).update(ts + body).digest('base64') } });
  assert.equal((await send(raw, 'wrong')).statusCode, 401);
  assert.equal(await s.outstanding(), '236.00');
  const ok = await send(raw);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json().results.map((r: { result: string }) => r.result), ['captured']);
  assert.equal(await s.outstanding(), '0.00');
  assert.deepEqual((await send(raw)).json().results.map((r: { result: string }) => r.result), ['duplicate']);   // Cashfree retries: counted once
  assert.equal(await s.outstanding(), '0.00');
  const reqs = (await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data;
  assert.equal(reqs[0].status, 'paid');
});

test('GATEWAYS: PayU link + signed form-encoded webhook pays the invoice; the link is marked paid from the invoice balance', { skip }, async () => {
  const s = await shop('gw-pu');
  const secrets = { clientId: 'pu-c', clientSecret: `pucs_${randomUUID()}`, merchantId: '8812345', merchantKey: 'gtKFFx' };
  assert.equal((await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'payu', secrets: { clientId: 'a', clientSecret: 'b' } })).statusCode, 400);
  const conn = (await call('POST', '/v1/connections', s.t.accessToken, { kind: 'payment', provider: 'payu', secrets })).json();
  const link = await call('POST', `/v1/apps/payments/invoices/${s.inv.id}/link`, s.t.accessToken, {});
  assert.equal(link.statusCode, 201, link.body);
  const m = made.at(-1)!;
  assert.deepEqual([m.provider, m.req.customer.phone], ['payu', null]);                                // no customer data for PayU
  const invoiceNumber = `P${m.req.referenceId.replace(/-/g, '').slice(0, 24)}`;
  const f = { key: secrets.merchantKey, txnid: 'TXN-1', amount: '236.00', productinfo: 'Invoice', firstname: 'B', email: '', status: 'success', udf1: s.inv.id, udf2: invoiceNumber, udf3: '', udf4: '', udf5: '', mihpayid: '40399371' };
  const hash = createHash('sha512').update(`${secrets.clientSecret}|${f.status}||||||${f.udf5}|${f.udf4}|${f.udf3}|${f.udf2}|${f.udf1}|${f.email}|${f.firstname}|${f.productinfo}|${f.amount}|${f.txnid}|${f.key}`).digest('hex');
  const body = new URLSearchParams({ ...f, hash }).toString();
  const post = (b: string) => app.inject({ method: 'POST', url: `/webhooks/payments/${conn.id}`, payload: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal((await post(body.replace('236.00', '1.00'))).statusCode, 401);                         // changed amount: hash does not match
  const ok = await post(body);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json().results.map((r: { result: string }) => r.result), ['captured']);
  assert.equal(await s.outstanding(), '0.00');
  assert.equal((await call('GET', `/v1/apps/payments/invoices/${s.inv.id}/requests`, s.t.accessToken)).json().data[0].status, 'paid');
  // another workspace's invoice id in udf1 cannot be paid through this connection
  const other = await shop('gw-pu2');
  const f2 = { ...f, mihpayid: '40399372', udf1: other.inv.id };
  const hash2 = createHash('sha512').update(`${secrets.clientSecret}|${f2.status}||||||${f2.udf5}|${f2.udf4}|${f2.udf3}|${f2.udf2}|${f2.udf1}|${f2.email}|${f2.firstname}|${f2.productinfo}|${f2.amount}|${f2.txnid}|${f2.key}`).digest('hex');
  assert.deepEqual((await post(new URLSearchParams({ ...f2, hash: hash2 }).toString())).json().results.map((r: { result: string }) => r.result), ['ignored_unknown_invoice']);
  assert.equal(await other.outstanding(), '236.00');
});
