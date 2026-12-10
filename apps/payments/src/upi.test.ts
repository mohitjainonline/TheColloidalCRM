// Free UPI collection on every engine (Postgres, MySQL, Google Sheet): settings, a request per invoice (link, UPI deep link,
// QR), the public page's data, UTR submitted by the customer (format, used once), reject and resubmit, approve -> the
// Inventory app records it once (method upi, UTR as reference), expiry, history, dashboard, WhatsApp, record-level access.
// Core, Inventory and WhatsApp are stand-ins; core's integration test covers the real path and the signed link.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError, generateKeyPair, signToken, staticResolver, type CoreClient } from '@crm/app-sdk';
import { testEngines, userToken } from '@crm/app-sdk/testing';
import { buildPaymentsApp, buildStores } from './app.js';
import { UPI_ID, upiUri } from './upi.js';

const keys = generateKeyPair();
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);

test('UPI link: the NPCI parameters, encoded; UPI ID format', () => {
  const u = upiUri({ upi_id: 'sharma.traders@okicici', merchant_name: 'Sharma & Sons' }, { amount: '236.00', reference: 'PAY-AB23CD45', invoice_no: 'INV-0001' });
  assert.equal(u, 'upi://pay?pa=sharma.traders%40okicici&pn=Sharma%20%26%20Sons&am=236.00&cu=INR&tn=INV-0001%20PAY-AB23CD45&tr=PAY-AB23CD45');
  assert.deepEqual(['shop@okicici', '9876543210@ybl', 'a.b-c_d@paytm', 'shop@', '@okicici', 'shop okicici', 'shop@ok icici', 'x@1bank'].map((v) => UPI_ID.test(v)),
    [true, true, true, false, false, false, false, false]);
});

for (const eng of engines) {
  test(`UPI collection on ${eng.name}: settings, request, page, UTR, reject, approve once, expiry, dashboard, WhatsApp, access`, { skip: eng.skip }, async () => {
    const cfg = await eng.config();
    const stores = buildStores(staticResolver(() => cfg), undefined, storeOptions);
    cleanup.push(() => stores.close());
    const INV = randomUUID(), INV2 = randomUUID(), CUST = randomUUID();
    const invoices: Record<string, { invoiceNo: string; status: string; due: string }> = { [INV]: { invoiceNo: 'INV-0001', status: 'issued', due: '236.00' }, [INV2]: { invoiceNo: 'INV-0002', status: 'issued', due: '500.00' } };
    const recorded: Record<string, unknown>[] = []; const refs = new Set<string>(); const notes: { title: string; link?: string }[] = [];
    let waMode: 'ok' | 'closed' = 'closed'; const waSent: string[] = [];
    const core = {
      call: async (app: string, path: string, o: { body: Record<string, unknown> }) => {
        if (app === 'whatsapp' && path === '/send_text') { if (waMode === 'closed') throw new HttpError(422, 'outside_24h_window', 'closed'); waSent.push(o.body.text as string); return { status: 'sent' }; }
        assert.equal(app, 'inventory');
        if (path === '/get_invoice') {
          const i = invoices[o.body.invoiceId as string];
          if (!i) throw new HttpError(404, 'not_found', 'Invoice not found');
          return { invoiceId: o.body.invoiceId, invoiceNo: i.invoiceNo, customerId: CUST, status: i.status, total: i.due, amountPaid: '0.00', due: i.due, currency: 'INR' };
        }
        if (path === '/record_payment') { const dup = refs.has(o.body.providerRef as string); refs.add(o.body.providerRef as string); if (!dup) recorded.push(o.body); return { duplicate: dup, paymentId: `p-${recorded.length}` }; }
        throw new Error(path);
      },
      payLinks: { sign: async (_t: string, id: string) => ({ token: `tok-${id}`, url: `https://one.example/pay/tok-${id}` }) },
      notifications: { notify: async (_t: string, n: { title: string; link?: string }) => { notes.push(n); return { id: 'n' }; } },
      connections: { list: async () => [] },
      workspace: { get: async () => ({ currency: 'INR' }) },
      customers: { get: async () => ({ id: CUST, business_name: 'Sharma Traders', whatsapp_number: '+91 98765 43210', assigned_user_id: 'user-1' }), list: async () => [{ id: CUST }] }
    } as unknown as CoreClient;
    const app = await buildPaymentsApp({ corePublicKey: keys.publicKey, stores, core });
    cleanup.push(() => app.close());
    const T = 'T1';
    const user = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, who: { userId?: string; perms?: string[] } = {}) =>
      app.inject({ method, url, payload, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'payments', tenantId: T, ...who }) } });
    const op = (name: 'checkout' | 'submit_utr', body: object) => app.inject({ method: 'POST', url: `/_api/${name}`, payload: body,
      headers: { 'x-crm-internal': signToken(keys.privateKey, { iss: 'core', aud: 'payments', sub: 'core', tid: T, mode: 'full', scopes: [`payments:${name}`] }) } });

    // no UPI ID yet: no request
    assert.equal((await user('POST', '/upi/generate', { invoiceId: INV })).json().error.code, 'upi_not_configured');
    assert.equal((await user('GET', '/upi/settings')).json(), null);
    assert.equal((await user('PUT', '/upi/settings', { merchantName: 'Sharma', upiId: 'not-a-vpa', businessName: 'Sharma Traders' })).statusCode, 400);
    assert.equal((await user('PUT', '/upi/settings', { merchantName: 'Sharma', upiId: 'sharma@okicici', businessName: 'Sharma Traders' }, { perms: ['payment.read', 'payment.record'] })).statusCode, 403);   // settings.manage
    assert.equal((await user('PUT', '/upi/settings', { merchantName: 'Sharma Traders', upiId: 'Sharma.Traders@OKICICI', businessName: 'Sharma Traders Pvt Ltd', instructions: 'Pay the exact amount.' })).statusCode, 200);
    assert.deepEqual((await user('GET', '/upi/settings')).json().upiId, 'sharma.traders@okicici');

    // a request for the whole balance: page address, UPI link, QR, the WhatsApp message
    const g = await user('POST', '/upi/generate', { invoiceId: INV });
    assert.equal(g.statusCode, 201, g.body);
    const t1 = g.json().transaction;
    assert.deepEqual([t1.status, t1.amount, t1.method, t1.invoice_no, t1.customer_name], ['pending', '236.00', 'upi_direct', 'INV-0001', 'Sharma Traders']);
    assert.match(t1.reference, /^PAY-[A-Z2-9]{8}$/);
    assert.equal(g.json().url, `https://one.example/pay/tok-${t1.id}`);
    assert.ok(g.json().upiUri.includes('pa=sharma.traders%40okicici') && g.json().upiUri.includes('am=236.00') && g.json().upiUri.includes(`tr=${t1.reference}`));
    assert.ok(g.json().qrSvg.startsWith('<svg'));
    assert.match(g.json().whatsapp.text, /Hello Sharma Traders,\nYour payment of ₹236.00 is pending.\nInvoice: INV-0001\n/);
    // the same again: the same request; more than due / less than ₹1: refused
    assert.equal((await user('POST', '/upi/generate', { invoiceId: INV })).json().transaction.id, t1.id);
    assert.equal((await user('POST', '/upi/generate', { invoiceId: INV, amount: 500 })).statusCode, 400);
    assert.equal((await user('POST', '/upi/generate', { invoiceId: INV, amount: 0.5 })).statusCode, 400);
    assert.equal((await user('POST', '/upi/generate', { invoiceId: randomUUID() })).statusCode, 404);

    // the customer's page: this request only, mobile masked
    const page = (await op('checkout', { transactionId: t1.id })).json();
    assert.deepEqual([page.businessName, page.invoiceNo, page.amount, page.customerName, page.customerMobile, page.status, page.upiId, page.instructions],
      ['Sharma Traders Pvt Ltd', 'INV-0001', '236.00', 'Sharma Traders', '••••••3210', 'pending', 'sharma.traders@okicici', 'Pay the exact amount.']);
    assert.ok(page.qrSvg.startsWith('<svg') && page.upiUri.startsWith('upi://pay?'));
    assert.equal((await op('checkout', { transactionId: randomUUID() })).statusCode, 404);
    // only core may ask
    assert.equal((await app.inject({ method: 'POST', url: '/_api/checkout', payload: { transactionId: t1.id }, headers: { 'x-crm-internal': userToken(keys.privateKey, { app: 'payments', tenantId: T }) } })).statusCode, 403);

    // UTR: 12 digits; then it waits for the merchant; the merchant is told
    assert.equal((await op('submit_utr', { transactionId: t1.id, utr: '12345' })).json().error.code, 'bad_utr');
    const s1 = await op('submit_utr', { transactionId: t1.id, utr: '412345678901' });
    assert.deepEqual([s1.statusCode, s1.json().status], [200, 'utr_submitted']);
    assert.equal((await op('submit_utr', { transactionId: t1.id, utr: '412345678901' })).statusCode, 200);       // the same again: fine
    assert.equal((await op('submit_utr', { transactionId: t1.id, utr: '412345678902' })).json().error.code, 'not_open');
    assert.ok(notes.some((n) => n.title.includes('INV-0001') && n.link === `/app/x/payments/upi/${t1.id}`));
    assert.equal(recorded.length, 0);                                                                         // nothing booked by the customer's word
    // the same UTR for another request: refused
    const t2 = (await user('POST', '/upi/generate', { invoiceId: INV2 })).json().transaction;
    assert.equal((await op('submit_utr', { transactionId: t2.id, utr: '412345678901' })).json().error.code, 'utr_already_used');

    // reject (with a reason) -> the customer may send a corrected UTR -> approve -> booked once at Inventory
    assert.equal((await user('POST', `/upi/transactions/${t1.id}/reject`, { reason: 'x' })).statusCode, 400);
    assert.equal((await user('POST', `/upi/transactions/${t1.id}/reject`, { reason: 'Not in the bank statement' })).json().status, 'rejected');
    assert.equal((await op('submit_utr', { transactionId: t1.id, utr: '412345678909' })).json().status, 'utr_submitted');
    assert.equal((await user('POST', `/upi/transactions/${t1.id}/approve`, {}, { perms: ['payment.read'] })).statusCode, 403);
    const ap = await user('POST', `/upi/transactions/${t1.id}/approve`, { remarks: 'Seen in HDFC statement' });
    assert.equal(ap.statusCode, 200, ap.body);
    assert.deepEqual([ap.json().status, ap.json().upi_txn_id], ['paid', '412345678909']);
    assert.deepEqual(recorded, [{ customerId: CUST, invoiceId: INV, amount: '236.00', currency: 'INR', method: 'upi', provider: 'upi_direct', providerRef: '412345678909' }]);
    assert.equal((await user('POST', `/upi/transactions/${t1.id}/approve`, {})).json().error.code, 'not_open');
    assert.equal((await op('checkout', { transactionId: t1.id })).json().status, 'paid');
    const hist = (await user('GET', `/upi/transactions/${t1.id}`)).json().history as { action: string; newStatus: string; actionBy: string }[];
    assert.deepEqual(hist.map((x) => `${x.action}:${x.newStatus}`), ['created:pending', 'utr_submitted:utr_submitted', 'rejected:rejected', 'utr_submitted:utr_submitted', 'approved:paid']);
    assert.equal(hist[1]!.actionBy, 'customer');

    // the merchant can approve with a UTR they found themselves; a UTR already booked is refused
    assert.equal((await user('POST', `/upi/transactions/${t2.id}/approve`, { utr: '412345678909' })).json().error.code, 'utr_already_used');
    assert.equal((await user('POST', `/upi/transactions/${t2.id}/approve`, { utr: '512345678901' })).json().status, 'paid');

    // expiry: a pending request past its time
    invoices[INV2] = { invoiceNo: 'INV-0003', status: 'issued', due: '120.00' };
    const INV3 = randomUUID(); invoices[INV3] = { invoiceNo: 'INV-0004', status: 'issued', due: '99.00' };
    const t3 = (await user('POST', '/upi/generate', { invoiceId: INV3 })).json().transaction;
    await (await stores.forTenant(T)).records(({ rec }) => rec.update('transactions', { id: t3.id }, { expires_at: new Date(Date.now() - 1000) }));
    assert.equal((await user('GET', `/upi/transactions/${t3.id}`)).json().status, 'expired');
    assert.equal((await op('submit_utr', { transactionId: t3.id, utr: '612345678901' })).json().error.code, 'not_open');
    // an invoice settled some other way: the page says so and takes no UTR
    const INV4 = randomUUID(); invoices[INV4] = { invoiceNo: 'INV-0005', status: 'issued', due: '10.00' };
    const t4 = (await user('POST', '/upi/generate', { invoiceId: INV4 })).json().transaction;
    invoices[INV4]!.status = 'paid';
    assert.equal((await op('checkout', { transactionId: t4.id })).json().status, 'expired');

    // WhatsApp: outside the 24-hour window -> a wa.me link with the message; inside -> sent by the WhatsApp app
    const INV5 = randomUUID(); invoices[INV5] = { invoiceNo: 'INV-0006', status: 'issued', due: '50.00' };
    const t5 = (await user('POST', '/upi/generate', { invoiceId: INV5 })).json().transaction;
    const w1 = (await user('POST', `/upi/transactions/${t5.id}/send`)).json();
    assert.deepEqual([w1.sent, w1.reason], [false, 'outside_24h_window']);
    assert.ok(w1.waMe.startsWith('https://wa.me/919876543210?text=Hello%20Sharma%20Traders'));
    waMode = 'ok';
    assert.equal((await user('POST', `/upi/transactions/${t5.id}/send`)).json().sent, true);
    assert.match(waSent[0]!, /https:\/\/one\.example\/pay\/tok-/);

    // dashboard and filters
    const dash = (await user('GET', '/upi/dashboard')).json();
    assert.deepEqual([dash.requested.count, dash.received.count, dash.received.amount, dash.pending.count, dash.failedOrExpired.count, dash.today.amount, dash.thisMonth.amount],
      [5, 2, '736.00', 1, 2, '736.00', '736.00']);
    assert.deepEqual((await user('GET', '/upi/transactions?status=paid')).json().data.map((x: { invoice_no: string }) => x.invoice_no).sort(), ['INV-0001', 'INV-0002']);
    assert.equal((await user('GET', '/upi/transactions?invoiceNo=INV-0006')).json().data.length, 1);

    // record-level access: a salesperson sees only their customers' requests
    const sales = { userId: 'user-2', perms: ['payment.read', 'payment.record'] };
    assert.equal((await user('GET', `/upi/transactions/${t1.id}`, undefined, sales)).statusCode, 404);
    assert.equal((await user('GET', '/upi/transactions', undefined, { ...sales })).statusCode, 200);
    assert.equal((await user('GET', `/upi/transactions/${t1.id}`, undefined, { userId: 'user-1', perms: ['payment.read'] })).statusCode, 200);
  });
}
