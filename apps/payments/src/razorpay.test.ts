// Unit tests: the Razorpay adapter (signature over the raw body, event id, paise -> rupees, payload shapes). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { InvalidSignature, razorpayAdapter } from './razorpay.js';

const paidEvent = (invoiceId: string, o: { event?: string; payId?: string; amount?: number; linkId?: string; currency?: string } = {}) => ({
  entity: 'event', event: o.event ?? 'payment_link.paid',
  payload: {
    payment: { entity: { id: o.payId ?? `pay_${randomUUID().slice(0, 14)}`, amount: o.amount ?? 23600, currency: o.currency ?? 'INR', notes: [] } },
    payment_link: { entity: { id: o.linkId ?? 'plink_x', amount: 23600, currency: 'INR', notes: { invoice_id: invoiceId } } }
  }
});

test('razorpay adapter: signature, event id, amounts, notes shapes, unsupported events', () => {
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
