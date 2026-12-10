// Cashfree and PayU connectors: webhook signatures (right, wrong, the variants PayU documents), the events they become,
// and the exact requests sent to create a link (URL, headers, amount in rupees, the customer's mobile only for Cashfree).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { CashfreeHttpApi, cashfreeAdapter, indianMobile } from './cashfree.js';
import { PayuHttpApi, payuAdapter, payuInvoiceNumber } from './payu.js';
import { GatewaySetupError, InvalidSignature } from './razorpay.js';

const INV = '0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000';
const cf = { clientId: 'CF123', clientSecret: 'cfsk_secret' };
const cfSign = (raw: string, ts: string, secret = cf.clientSecret) => createHmac('sha256', secret).update(ts + raw).digest('base64');
const cfEvent = (status: string, order: object | null = { order_amount: '118.00', order_id: 'CFPay_x', transaction_id: 1021206, transaction_status: 'SUCCESS' }) =>
  JSON.stringify({ data: { cf_link_id: 1576977, link_id: 'req-1', link_status: status, link_currency: 'INR', link_amount: '236.00', link_amount_paid: '118.00', link_notes: { invoice_id: INV }, order }, type: 'PAYMENT_LINK_EVENT', version: 1, event_time: '2026-12-10T12:55:06+05:30' });

test('cashfree webhook: signed PAYMENT_LINK_EVENT -> payment; wrong signature refused; expiry and cancel; other events ignored', () => {
  const raw = cfEvent('PARTIALLY_PAID'), ts = '1765350000';
  const [e] = cashfreeAdapter.parse(raw, { 'x-webhook-signature': cfSign(raw, ts), 'x-webhook-timestamp': ts }, cf);
  assert.deepEqual(e, { eventId: '1576977:1021206', type: 'captured', providerPaymentId: 'cf_1021206', amount: '118.00', currency: 'INR', invoiceId: INV, linkId: 'req-1', linkFinal: false });
  const paid = cfEvent('PAID');
  assert.equal(cashfreeAdapter.parse(paid, { 'x-webhook-signature': cfSign(paid, ts), 'x-webhook-timestamp': ts }, cf)[0]!.linkFinal, true);
  assert.throws(() => cashfreeAdapter.parse(raw, { 'x-webhook-signature': cfSign(raw, ts, 'other'), 'x-webhook-timestamp': ts }, cf), InvalidSignature);
  assert.throws(() => cashfreeAdapter.parse(raw, { 'x-webhook-signature': cfSign(raw, ts), 'x-webhook-timestamp': '1765350001' }, cf), InvalidSignature);   // the time is signed too
  assert.throws(() => cashfreeAdapter.parse(raw.replace('118.00', '9118.00'), { 'x-webhook-signature': cfSign(raw, ts), 'x-webhook-timestamp': ts }, cf), InvalidSignature);
  assert.throws(() => cashfreeAdapter.parse(raw, {}, cf), InvalidSignature);
  const exp = cfEvent('EXPIRED', null);
  assert.deepEqual(cashfreeAdapter.parse(exp, { 'x-webhook-signature': cfSign(exp, ts), 'x-webhook-timestamp': ts }, cf).map((x) => [x.type, x.linkId]), [['link_expired', 'req-1']]);
  const failed = cfEvent('PARTIALLY_PAID', { order_amount: '5.00', transaction_id: 9, transaction_status: 'FAILED' });
  assert.deepEqual(cashfreeAdapter.parse(failed, { 'x-webhook-signature': cfSign(failed, ts), 'x-webhook-timestamp': ts }, cf), []);
  const other = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: {} });
  assert.deepEqual(cashfreeAdapter.parse(other, { 'x-webhook-signature': cfSign(other, ts), 'x-webhook-timestamp': ts }, cf), []);
});

const pu = { clientId: 'pu-client', clientSecret: 'pu_client_secret', merchantId: '8812345', merchantKey: 'gtKFFx', salt: 'eCwWELxi' };
function payuForm(o: Record<string, string>, secret: string, extra?: string) {
  const f = { key: pu.merchantKey, txnid: 'TXN1', amount: '236.00', productinfo: 'Invoice INV-0001', firstname: 'Sharma', email: 'a@b.in', status: 'success',
    udf1: INV, udf2: 'P0193aaaabbbb7ccc8ddd', udf3: '', udf4: '', udf5: '', mihpayid: '403993715531077182', ...o };
  const tail = `${f.status}||||||${f.udf5}|${f.udf4}|${f.udf3}|${f.udf2}|${f.udf1}|${f.email}|${f.firstname}|${f.productinfo}|${f.amount}|${f.txnid}|${f.key}`;
  const hash = createHash('sha512').update(extra ? `${extra}|${secret}|${tail}` : `${secret}|${tail}`).digest('hex');
  return new URLSearchParams({ ...f, ...(extra ? { additionalCharges: extra } : {}), hash }).toString();
}

test('payu webhook: hash with the client secret or the salt (and the additionalCharges form); wrong key or hash refused; pending ignored', () => {
  const [e] = payuAdapter.parse(payuForm({}, pu.clientSecret), {}, pu);
  assert.deepEqual(e, { eventId: '403993715531077182:success', type: 'captured', providerPaymentId: 'payu_403993715531077182', amount: '236.00', currency: 'INR', invoiceId: INV, linkId: 'P0193aaaabbbb7ccc8ddd' });
  assert.equal(payuAdapter.parse(payuForm({}, pu.salt), {}, pu).length, 1);
  assert.equal(payuAdapter.parse(payuForm({}, pu.salt, '12.50'), {}, pu).length, 1);
  assert.throws(() => payuAdapter.parse(payuForm({}, 'guess'), {}, pu), InvalidSignature);
  assert.throws(() => payuAdapter.parse(payuForm({}, pu.salt), {}, { ...pu, salt: '' }), InvalidSignature);              // salt not given: only the client secret counts
  assert.throws(() => payuAdapter.parse(payuForm({ key: 'otherKey' }, pu.clientSecret), {}, pu), InvalidSignature);       // another merchant's message
  assert.throws(() => payuAdapter.parse(payuForm({}, pu.clientSecret).replace('236.00', '2360.00'), {}, pu), InvalidSignature);
  assert.deepEqual(payuAdapter.parse(payuForm({ status: 'failure' }, pu.clientSecret), {}, pu).map((x) => x.type), ['failed']);
  assert.deepEqual(payuAdapter.parse(payuForm({ status: 'pending' }, pu.clientSecret), {}, pu), []);
});

function fakeFetch(answers: ((url: string, init: RequestInit) => { status: number; body: unknown })[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!(String(url), init);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const req = { amountMinor: 23650, currency: 'INR', referenceId: '0193aaaa-bbbb-7ccc-8ddd-eeeeffff1111', description: 'Invoice INV-0001', invoiceId: INV, acceptPartial: false,
  customer: { name: 'Sharma Traders', phone: '+91 98765 43210', email: 'never@sent.in' } };

test('cashfree create link: sandbox or live address, the key headers, rupees, the customer\'s 10-digit mobile, our invoice id in the notes', async () => {
  const { f, calls } = fakeFetch([() => ({ status: 200, body: { cf_link_id: '1', link_id: req.referenceId, link_url: 'https://payments.cashfree.com/links/abc', link_status: 'ACTIVE' } })]);
  const api = new CashfreeHttpApi(f);
  assert.deepEqual(await api.createLink({ secrets: cf, config: { mode: 'test' } }, req), { id: req.referenceId, shortUrl: 'https://payments.cashfree.com/links/abc' });
  assert.equal(calls[0]!.url, 'https://sandbox.cashfree.com/pg/links');
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.deepEqual([h['x-client-id'], h['x-client-secret'], h['x-api-version']], ['CF123', 'cfsk_secret', '2026-01-01']);
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual([body.link_id, body.link_amount, body.link_currency, body.customer_details.customer_phone, body.link_notes, body.link_partial_payments],
    [req.referenceId, 236.5, 'INR', '9876543210', { invoice_id: INV }, false]);
  assert.ok(!JSON.stringify(body).includes('never@sent.in'));                                                         // no email sent
  await api.createLink({ secrets: cf, config: {} }, req);
  assert.equal(calls[1]!.url, 'https://api.cashfree.com/pg/links');                                                     // live by default
  await assert.rejects(api.createLink({ secrets: cf, config: {} }, { ...req, customer: { ...req.customer, phone: null } }), GatewaySetupError);
  await assert.rejects(api.createLink({ secrets: { clientId: 'x' }, config: {} }, req), GatewaySetupError);
  const bad = new CashfreeHttpApi(fakeFetch([() => ({ status: 400, body: { message: 'link_amount is invalid' } })]).f);
  await assert.rejects(bad.createLink({ secrets: cf, config: {} }, req), /link_amount is invalid/);
  assert.deepEqual(['919876543210', '09876543210', '9876543210', '12345', null].map(indianMobile), ['9876543210', '9876543210', '9876543210', null, null]);
});

test('payu create link: token once (cached), merchantId header, rupees, our short invoice number and invoice id in udf; test hosts', async () => {
  const { f, calls } = fakeFetch([
    () => ({ status: 200, body: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 7199 } }),
    () => ({ status: 200, body: { status: 0, result: { paymentLink: 'https://pp72.pmny.in/abc', invoiceNumber: payuInvoiceNumber(req.referenceId) } } })
  ]);
  const api = new PayuHttpApi(f);
  const link = await api.createLink({ secrets: pu, config: { mode: 'test' } }, req);
  assert.equal(link.shortUrl, 'https://pp72.pmny.in/abc');
  assert.equal(calls[0]!.url, 'https://uat-accounts.payu.in/oauth/token');
  assert.match(String(calls[0]!.init.body), /grant_type=client_credentials/);
  assert.match(String(calls[0]!.init.body), /scope=create_payment_links/);
  assert.equal(calls[1]!.url, 'https://uatoneapi.payu.in/payment-links');
  const h = calls[1]!.init.headers as Record<string, string>;
  assert.deepEqual([h.authorization, h.merchantId], ['Bearer tok-1', '8812345']);
  const body = JSON.parse(String(calls[1]!.init.body));
  assert.deepEqual([body.subAmount, body.source, body.udf.udf1, body.viaSms, body.customer], [236.5, 'API', INV, false, undefined]);
  assert.match(body.invoiceNumber, /^[A-Za-z0-9]{1,25}$/);
  assert.match(body.expiryDate, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  await api.createLink({ secrets: pu, config: { mode: 'test' } }, req);
  assert.equal(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 1);                                         // token reused
  await assert.rejects(api.createLink({ secrets: { clientId: 'a', clientSecret: 'b' }, config: {} }, req), GatewaySetupError);
  const refused = new PayuHttpApi(fakeFetch([() => ({ status: 401, body: { error: 'invalid_client' } })]).f);
  await assert.rejects(refused.createLink({ secrets: pu, config: {} }, req), /did not accept the client id/);
});
