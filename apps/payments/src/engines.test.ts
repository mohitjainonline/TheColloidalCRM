// The Online payments app on every engine (R5): the same flow on Postgres, MySQL and a Google Sheet (in-memory Google).
// Payment link created (and failing), verified webhook -> payment recorded once, duplicates, link expiry, lists.
// Core, the Inventory app and Razorpay are stand-ins; core's own integration tests cover the real ones on Postgres.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildPaymentsApp, buildStores } from './app.js';
import type { RazorpayApi } from './razorpay.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

const CONN = randomUUID();
const secrets = { keyId: 'rzp_test_1', keySecret: 'ks', webhookSecret: 'whsec_test' };
const INV = randomUUID(); const CUST = randomUUID();

for (const eng of engines) {
  test(`payments on ${eng.name}: link, failed link, signed webhook recorded once, duplicates, expiry, lists`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const recorded: unknown[] = [];
    const paidRefs = new Set<string>();
    const core = {
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        assert.equal(app, 'inventory');
        if (path === '/get_invoice') {
          if (o.body.invoiceId !== INV) throw new HttpError(404, 'not_found', 'Invoice not found');
          return { invoiceId: INV, invoiceNo: 'INV-0001', customerId: CUST, status: 'issued', total: '236.00', amountPaid: '0.00', due: '236.00', currency: 'INR' };
        }
        if (path === '/record_payment') { const dup = paidRefs.has(o.body.providerRef as string); paidRefs.add(o.body.providerRef as string); if (!dup) recorded.push(o.body); return { duplicate: dup }; }
        throw new Error(path);
      },
      connections: { list: async (_t: string, _k: string, id?: string) => (id && id !== CONN ? [] : [{ id: CONN, provider: 'razorpay', label: 'Main', secrets }]) },
      workspace: { get: async () => ({ currency: 'INR' }) },
      customers: { get: async () => ({ id: CUST, assigned_user_id: 'user-1' }), list: async () => [{ id: CUST }] }
    } as unknown as CoreClient;
    let links = 0; let refuse = false;
    const razorpay: RazorpayApi = {
      createPaymentLink: async (_c, p) => { if (refuse) { const { GatewayApiError } = await import('./razorpay.js'); throw new GatewayApiError('The api key provided is invalid', false); }
        assert.equal(p.amountMinor, 23600); return { id: `plink_${++links}`, shortUrl: `https://rzp.io/i/${links}` }; }
    } as RazorpayApi;
    const app = await buildPaymentsApp({ corePublicKey: keys.publicKey, stores, core, razorpay });
    cleanup.push(() => app.close());
    const T = 'T1';
    const user = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'payments', tenantId: T }) } });
    const webhook = (event: string, eventId: string, o: { payId?: string; linkId?: string } = {}) => {
      const raw = JSON.stringify({ entity: 'event', event, payload: {
        ...(o.payId ? { payment: { entity: { id: o.payId, amount: 23600, currency: 'INR', notes: [] } } } : {}),
        payment_link: { entity: { id: o.linkId ?? 'plink_1', amount: 23600, currency: 'INR', notes: { invoice_id: INV } } } } });
      const headers = { 'x-razorpay-signature': createHmac('sha256', secrets.webhookSecret).update(raw).digest('hex'), 'x-razorpay-event-id': eventId };
      return app.inject({ method: 'POST', url: '/_api/webhook', payload: { connectionId: CONN, body: raw, headers },
        headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'payments', sub: 'core', tid: T, mode: 'full', scopes: ['payments:webhook'] }) } });
    };

    // a link at the workspace's Razorpay
    const l1 = await user('POST', `/invoices/${INV}/link`, {});
    assert.equal(l1.statusCode, 201, l1.body);
    assert.deepEqual(l1.json(), { id: l1.json().id, status: 'created', short_url: 'https://rzp.io/i/1', amount: '236.00', currency: 'INR' });
    refuse = true;
    const l2 = await user('POST', `/invoices/${INV}/link`, {});
    assert.deepEqual([l2.statusCode, l2.json().error.code], [502, 'gateway_error']);
    refuse = false;
    assert.equal((await user('POST', `/invoices/${randomUUID()}/link`, {})).statusCode, 404);
    let reqs = (await user('GET', `/invoices/${INV}/requests`)).json().data as { status: string; error: string | null; provider_link_id: string | null }[];
    assert.deepEqual(reqs.map((r) => r.status).sort(), ['created', 'failed']);
    assert.equal(reqs.find((r) => r.status === 'failed')!.error, 'The api key provided is invalid');

    // the paid webhook: recorded once at Inventory, the link becomes paid; the same event again is a duplicate
    const w1 = await webhook('payment_link.paid', 'evt_1', { payId: 'pay_1' });
    assert.equal(w1.statusCode, 200, w1.body);
    assert.deepEqual(w1.json().results, [{ eventId: 'evt_1', result: 'captured' }]);
    assert.deepEqual((await webhook('payment_link.paid', 'evt_1', { payId: 'pay_1' })).json().results, [{ eventId: 'evt_1', result: 'duplicate' }]);
    assert.deepEqual((await webhook('payment_link.paid', 'evt_2', { payId: 'pay_1' })).json().results, [{ eventId: 'evt_2', result: 'duplicate' }]); // same payment, new event id
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0], { customerId: CUST, invoiceId: INV, amount: '236.00', currency: 'INR', provider: `conn:${CONN}`, providerRef: 'pay_1' });
    reqs = (await user('GET', `/invoices/${INV}/requests`)).json().data;
    assert.equal(reqs.find((r) => r.provider_link_id === 'plink_1')!.status, 'paid');

    // a paid link does not go back to expired; another link does
    await user('POST', `/invoices/${INV}/link`, {});
    assert.deepEqual((await webhook('payment_link.expired', 'evt_3', { linkId: 'plink_1' })).json().results, [{ eventId: 'evt_3', result: 'link_updated' }]);
    assert.deepEqual((await webhook('payment_link.expired', 'evt_4', { linkId: 'plink_2' })).json().results, [{ eventId: 'evt_4', result: 'link_updated' }]);
    const all = (await user('GET', '/requests')).json().data as { status: string; invoice_no: string; customer_id: string }[];
    assert.deepEqual(all.map((r) => r.status).sort(), ['expired', 'failed', 'paid']);
    assert.ok(all.every((r) => r.invoice_no === 'INV-0001' && r.customer_id === CUST));

    // a bad signature is refused and leaves nothing behind
    const bad = await app.inject({ method: 'POST', url: '/_api/webhook', payload: { connectionId: CONN, body: '{}', headers: { 'x-razorpay-signature': 'x', 'x-razorpay-event-id': 'evt_9' } },
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'payments', sub: 'core', tid: T, mode: 'full', scopes: ['payments:webhook'] }) } });
    assert.equal(bad.statusCode, 401);
    assert.equal(await (await stores.forTenant(T)).records(({ rec }) => rec.count('gateway_events')), 4);
  });
}
