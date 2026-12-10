// Integration test: free UPI collection through core and the real apps. The merchant sets a UPI ID, makes a request for an
// invoice, the customer opens the public page (no login) with the signed link, submits the UTR, the merchant approves and
// the invoice is paid once. A changed or forged link opens nothing; another workspace's request cannot be reached.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { payLinkKey, signPayToken, verifyPayToken } from './pay-links.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
let h: CoreWithInventory; let app: FastifyInstance;
before(async () => { if (skip) return; h = await coreWithInventory(); app = h.core; });
after(async () => { if (h) await h.close(); });
const call = (method: 'GET' | 'POST' | 'PUT', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });

async function shop(name: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: 'correct-horse-battery', fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as { accessToken: string; tenantId: string };
  await call('POST', '/v1/marketplace/apps/payments/subscribe', t.accessToken, { withDependencies: true });
  await h.admin.query('UPDATE tenants SET gstin=$2 WHERE id=$1', [t.tenantId, '27ABCDE1234F1Z5']);
  const prod = (await call('POST', '/v1/products', t.accessToken, { sku: `U-${randomUUID().slice(0, 6)}`, name: 'Widget', basePrice: 100, taxRate: 18 })).json();
  const cust = (await call('POST', '/v1/customers', t.accessToken, { businessName: `Buyer ${name}`, whatsappNumber: '+919876543210' })).json();
  const order = (await h.invCall('POST', '/orders', t.tenantId, { customerId: cust.id, lines: [{ productId: prod.id, qty: 2 }] })).json();
  const inv = (await h.invCall('POST', `/orders/${order.id}/invoice`, t.tenantId, {})).json();   // 236.00
  const outstanding = async () => (await h.invCall('GET', `/customers/${cust.id}/outstanding`, t.tenantId)).json().outstanding as string;
  return { t, inv, cust, outstanding };
}

test('pay link token: round trip; any change breaks it', () => {
  const key = payLinkKey(Buffer.alloc(32, 7).toString('base64'));
  const tid = randomUUID(), id = randomUUID();
  const tok = signPayToken(key, tid, id);
  assert.match(tok, /^[A-Za-z0-9_-]{64}$/);
  assert.deepEqual(verifyPayToken(key, tok), { tenantId: tid, transactionId: id });
  const flipped = tok.slice(0, 10) + (tok[10] === 'A' ? 'B' : 'A') + tok.slice(11);
  assert.equal(verifyPayToken(key, flipped), null);
  assert.equal(verifyPayToken(payLinkKey(Buffer.alloc(32, 8).toString('base64')), tok), null);
  assert.equal(verifyPayToken(key, 'short'), null);
});

test('UPI: settings -> request -> public page -> UTR -> approve pays the invoice once; forged links open nothing', { skip }, async () => {
  const a = await shop('upi-a'), b = await shop('upi-b');
  const set = await call('PUT', '/v1/apps/payments/upi/settings', a.t.accessToken, { merchantName: 'Shop A', upiId: 'shopa@okicici', businessName: 'Shop A Traders' });
  assert.equal(set.statusCode, 200, set.body);
  const g = await call('POST', '/v1/apps/payments/upi/generate', a.t.accessToken, { invoiceId: a.inv.id });
  assert.equal(g.statusCode, 201, g.body);
  const { transaction: tx, url } = g.json();
  assert.ok(url.startsWith('https://one.thecolloidal.com/pay/'), url);
  const token = url.split('/pay/')[1];

  // the public page: no login; only this request
  const page = await app.inject({ method: 'GET', url: `/v1/pay/${token}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.deepEqual([page.json().businessName, page.json().amount, page.json().invoiceNo, page.json().upiId, page.json().status], ['Shop A Traders', '236.00', a.inv.invoice_no, 'shopa@okicici', 'pending']);
  assert.ok(!page.body.includes(a.cust.id) && !page.body.includes(a.t.tenantId));
  // a changed link, a made-up link, another workspace's id under this signature: nothing
  const flipped = token.slice(0, 20) + (token[20] === 'A' ? 'B' : 'A') + token.slice(21);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pay/${flipped}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/pay/not-a-token' })).statusCode, 404);
  const forged = Buffer.from(token, 'base64url'); Buffer.from(b.t.tenantId.replace(/-/g, ''), 'hex').copy(forged, 0);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pay/${forged.toString('base64url')}` })).statusCode, 404);
  // the link does not work through the other merchant's account either
  assert.equal((await call('GET', `/v1/apps/payments/upi/transactions/${tx.id}`, b.t.accessToken)).statusCode, 404);

  // UTR by the customer (no login) -> waits; nothing paid yet
  assert.equal((await app.inject({ method: 'POST', url: `/v1/pay/${token}/utr`, payload: { utr: 'abc' } })).statusCode, 400);
  const s = await app.inject({ method: 'POST', url: `/v1/pay/${token}/utr`, payload: { utr: '412345678901' } });
  assert.deepEqual([s.statusCode, s.json().status], [200, 'utr_submitted']);
  assert.equal(await a.outstanding(), '236.00');
  const bell = (await call('GET', '/v1/notifications', a.t.accessToken)).json();
  assert.ok(JSON.stringify(bell).includes('Check UPI payment'), JSON.stringify(bell).slice(0, 300));

  // the merchant approves -> paid once at Inventory (method UPI, the UTR as its reference)
  const ap = await call('POST', `/v1/apps/payments/upi/transactions/${tx.id}/approve`, a.t.accessToken, {});
  assert.equal(ap.statusCode, 200, ap.body);
  assert.equal(await a.outstanding(), '0.00');
  const pays = (await h.invCall('GET', `/invoices/${a.inv.id}`, a.t.tenantId)).json();
  assert.equal(pays.status, 'paid', JSON.stringify(pays).slice(0, 200));
  assert.equal((await call('POST', `/v1/apps/payments/upi/transactions/${tx.id}/approve`, a.t.accessToken, {})).statusCode, 409);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pay/${token}` })).json().status, 'paid');

  // WhatsApp: this workspace has no WhatsApp app -> the person gets the wa.me link with the message
  const b2 = await call('PUT', '/v1/apps/payments/upi/settings', b.t.accessToken, { merchantName: 'Shop B', upiId: 'shopb@ybl', businessName: 'Shop B' });
  assert.equal(b2.statusCode, 200);
  const tb = (await call('POST', '/v1/apps/payments/upi/generate', b.t.accessToken, { invoiceId: b.inv.id })).json().transaction;
  const w = (await call('POST', `/v1/apps/payments/upi/transactions/${tb.id}/send`, b.t.accessToken)).json();
  assert.equal(w.sent, false);
  assert.ok(w.waMe.startsWith('https://wa.me/919876543210?text='), JSON.stringify(w));
});
