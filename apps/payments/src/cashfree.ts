import { createHmac, timingSafeEqual } from 'node:crypto';
import { formatScaled, parseScaled } from './money.js';
import { GatewayApiError, GatewaySetupError, InvalidSignature, type GatewayEvent, type LinkApi, type PaymentGatewayAdapter } from './razorpay.js';

/**
 * Cashfree Payments connector. Contract taken from Cashfree's docs (read 2026-12-10: Payment Links create / cancel,
 * payment link webhooks, webhook payloads and signatures):
 *  - create: POST {base}/links, headers x-client-id, x-client-secret, x-api-version; base https://api.cashfree.com/pg
 *    (live) or https://sandbox.cashfree.com/pg (test). Required: link_amount (major units), link_currency, link_purpose,
 *    customer_details.customer_phone. link_id is ours (≤ 50, letters, digits, - and _); link_notes ≤ 5 string pairs.
 *  - webhook PAYMENT_LINK_EVENT: data.link_id, data.link_status (PAID | PARTIALLY_PAID | EXPIRED | CANCELLED),
 *    data.link_currency, data.link_notes, data.cf_link_id, and for a payment data.order {order_amount, transaction_id,
 *    transaction_status: SUCCESS}. Amounts are strings there.
 *  - signature: header x-webhook-signature = base64(HMAC-SHA256(x-webhook-timestamp + RAW body, client secret)).
 *    Cashfree also suggests refusing old timestamps; we do not, because core may hand a webhook over later when the app
 *    was briefly down (P28). Replays are harmless: each payment is recorded once (Inventory, by provider payment id).
 * Re-check the docs when upgrading the API version.
 */
export const CASHFREE_API_VERSION = '2026-01-01';   // the version Cashfree's docs show (2026-12-10)
const base = (config: Record<string, unknown>) => (config.mode === 'test' ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg');

/** An Indian mobile number as Cashfree wants it (10 digits), or null. */
export function indianMobile(v: string | null | undefined): string | null {
  const d = (v ?? '').replace(/\D/g, '');
  const ten = d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const money = (v: unknown): string => {
  const s = str(v).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('bad amount');
  return formatScaled(parseScaled(s, 2), 2);
};

export const cashfreeAdapter: PaymentGatewayAdapter = {
  parse(rawBody, headers, secrets) {
    const sig = headers['x-webhook-signature'], ts = headers['x-webhook-timestamp'];
    const secret = secrets.clientSecret;
    if (typeof sig !== 'string' || typeof ts !== 'string' || !secret) throw new InvalidSignature();
    const expected = Buffer.from(createHmac('sha256', secret).update(ts + rawBody).digest('base64'));
    const got = Buffer.from(sig);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new InvalidSignature();

    const b = JSON.parse(rawBody) as { type?: string; data?: any };
    if (b.type !== 'PAYMENT_LINK_EVENT') return [];          // other Cashfree events are not used
    const d = b.data ?? {};
    const linkId = typeof d.link_id === 'string' ? d.link_id : null;
    const cfLink = str(d.cf_link_id);
    const status = str(d.link_status);
    const notes = d.link_notes && typeof d.link_notes === 'object' ? d.link_notes as Record<string, unknown> : {};
    const invoiceId = typeof notes.invoice_id === 'string' ? notes.invoice_id : null;
    if (status === 'EXPIRED' || status === 'CANCELLED')
      return [{ eventId: `${cfLink}:${status}`, type: status === 'EXPIRED' ? 'link_expired' : 'link_cancelled', providerPaymentId: null, amount: '0.00', currency: '', invoiceId: null, linkId }];
    if (status !== 'PAID' && status !== 'PARTIALLY_PAID') return [];
    const order = d.order ?? {};
    if (str(order.transaction_status) !== 'SUCCESS' || !str(order.transaction_id)) return [];
    const txn = str(order.transaction_id);
    return [{
      eventId: `${cfLink}:${txn}`, type: 'captured', providerPaymentId: `cf_${txn}`, amount: money(order.order_amount),
      currency: str(d.link_currency || 'INR').toUpperCase(), invoiceId, linkId, linkFinal: status === 'PAID'
    } satisfies GatewayEvent];
  }
};

export class CashfreeHttpApi implements LinkApi {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  async createLink(conn: { secrets: Record<string, string>; config: Record<string, unknown> }, r: Parameters<LinkApi['createLink']>[1]) {
    const { clientId, clientSecret } = conn.secrets;
    if (!clientId || !clientSecret) throw new GatewaySetupError('The Cashfree connection needs the client id and client secret.');
    const phone = indianMobile(r.customer.phone);
    if (!phone) throw new GatewaySetupError('Cashfree needs the customer\'s mobile number. Add it on the customer first.');
    let res: Response;
    try {
      res = await this.fetchImpl(`${base(conn.config)}/links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-client-id': clientId, 'x-client-secret': clientSecret, 'x-api-version': CASHFREE_API_VERSION, 'x-idempotency-key': r.referenceId },
        // only what Cashfree requires: the amount, what it is for, and the customer's mobile number (mandatory for Cashfree)
        body: JSON.stringify({
          link_id: r.referenceId, link_amount: Number(formatScaled(BigInt(r.amountMinor), 2)), link_currency: r.currency, link_purpose: r.description.slice(0, 500),
          customer_details: { customer_phone: phone, ...(r.customer.name ? { customer_name: r.customer.name.slice(0, 100) } : {}) },
          link_partial_payments: r.acceptPartial && r.amountMinor > 100, ...(r.acceptPartial && r.amountMinor > 100 ? { link_minimum_partial_amount: 1 } : {}),
          link_notes: { invoice_id: r.invoiceId }, link_notify: { send_sms: false, send_email: false }
        }),
        signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw new GatewayApiError('Cashfree did not respond', true);
    }
    const json = (await res.json().catch(() => ({}))) as { link_id?: string; link_url?: string; message?: string };
    if (!res.ok) throw new GatewayApiError(json.message?.slice(0, 200) ?? `Cashfree returned ${res.status}`, res.status >= 500 || res.status === 429);
    if (!json.link_url) throw new GatewayApiError('Cashfree returned an unexpected response', false);
    return { id: json.link_id ?? r.referenceId, shortUrl: json.link_url };
  }
}
