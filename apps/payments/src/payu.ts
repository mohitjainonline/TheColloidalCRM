import { createHash, timingSafeEqual } from 'node:crypto';
import { formatScaled, parseScaled } from './money.js';
import { GatewayApiError, GatewaySetupError, InvalidSignature, type GatewayEvent, type LinkApi, type PaymentGatewayAdapter } from './razorpay.js';

/**
 * PayU India connector. Contract taken from PayU's docs (read 2026-12-10: Payment Links API, access token, webhooks):
 *  - token: POST https://accounts.payu.in/oauth/token (test: uat-accounts.payu.in), form client_id, client_secret,
 *    grant_type=client_credentials, scope=create_payment_links; Bearer token valid ~2 h (cached here).
 *  - create: POST https://oneapi.payu.in/payment-links (test: uatoneapi.payu.in), headers Authorization: Bearer, merchantId.
 *    Body: description, source "API", subAmount, invoiceNumber (ours; letters and digits, ≤ 25), udf.udf1..udf5 (passed
 *    to webhooks), isPartialPaymentAllowed, expiryDate "YYYY-MM-DD HH:mm:ss". Answer: status 0 and result.paymentLink.
 *  - webhook: form-encoded POST with mihpayid (unique per transaction), txnid, status (success | failure | pending),
 *    amount, udf1..udf5, email, firstname, productinfo, key, hash. Verified with
 *    sha512(SECRET|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key); PayU's Payment
 *    Links page names the client secret as SECRET, its classic checkout uses the merchant salt, so both are tried (both are
 *    the workspace's own secrets), plus the additionalCharges variant. No match: refused, nothing recorded.
 * Not confirmed by the docs and to be checked with a PayU test account: the amount unit of subAmount (we send rupees, so a
 * mistake fails instead of over-charging) and that udf values come back on payment-link webhooks (if not, the payment is
 * ignored as "unknown invoice", never booked on a wrong invoice).
 */
const hosts = (config: Record<string, unknown>) => config.mode === 'test'
  ? { auth: 'https://uat-accounts.payu.in', api: 'https://uatoneapi.payu.in' }
  : { auth: 'https://accounts.payu.in', api: 'https://oneapi.payu.in' };

const sha512 = (s: string) => createHash('sha512').update(s).digest('hex');
const same = (a: string, b: string) => { const x = Buffer.from(a.toLowerCase()), y = Buffer.from(b.toLowerCase()); return x.length === y.length && timingSafeEqual(x, y); };

export const payuAdapter: PaymentGatewayAdapter = {
  parse(rawBody, _headers, secrets) {
    const f = new URLSearchParams(rawBody);
    const v = (k: string) => (f.get(k) ?? '').trim();
    const hash = v('hash');
    const candidates = [secrets.clientSecret, secrets.salt].filter((x): x is string => !!x);
    if (!hash || !candidates.length || !secrets.merchantKey || v('key') !== secrets.merchantKey) throw new InvalidSignature();
    const tail = `${v('status')}||||||${v('udf5')}|${v('udf4')}|${v('udf3')}|${v('udf2')}|${v('udf1')}|${v('email')}|${v('firstname')}|${v('productinfo')}|${v('amount')}|${v('txnid')}|${v('key')}`;
    const ok = candidates.some((s) => same(sha512(`${s}|${tail}`), hash) || (v('additionalCharges') && same(sha512(`${v('additionalCharges')}|${s}|${tail}`), hash)));
    if (!ok) throw new InvalidSignature();

    const status = v('status').toLowerCase(), mihpayid = v('mihpayid');
    if (!mihpayid || (status !== 'success' && status !== 'failure')) return [];   // pending: PayU sends the outcome later
    const amountText = v('amount');
    if (!/^\d+(\.\d{1,2})?$/.test(amountText)) throw new Error('bad amount');
    return [{
      eventId: `${mihpayid}:${status}`, type: status === 'success' ? 'captured' : 'failed', providerPaymentId: `payu_${mihpayid}`,
      amount: formatScaled(parseScaled(amountText, 2), 2), currency: 'INR', invoiceId: v('udf1') || null, linkId: v('udf2') || null
      // linkFinal unknown (PayU does not say whether the link is now fully paid): the app looks at the invoice's balance
    } satisfies GatewayEvent];
  }
};

/** Our invoiceNumber for PayU: letters and digits only, at most 25. */
export const payuInvoiceNumber = (referenceId: string) => `P${referenceId.replace(/[^0-9a-f]/gi, '').slice(0, 24)}`;

function istStamp(d: Date): string {
  const t = new Date(d.getTime() + 330 * 60_000).toISOString();          // India time, as PayU's dashboard shows dates
  return `${t.slice(0, 10)} ${t.slice(11, 19)}`;
}

export class PayuHttpApi implements LinkApi {
  private tokens = new Map<string, { token: string; until: number }>();
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async token(h: { auth: string }, clientId: string, clientSecret: string): Promise<string> {
    const key = `${h.auth}|${clientId}`;
    const hit = this.tokens.get(key);
    if (hit && hit.until > Date.now() + 60_000) return hit.token;
    let res: Response;
    try {
      res = await this.fetchImpl(`${h.auth}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials', scope: 'create_payment_links' }).toString(), signal: AbortSignal.timeout(15_000) });
    } catch { throw new GatewayApiError('PayU did not respond', true); }
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !j.access_token) throw new GatewayApiError(j.error === 'invalid_client' ? 'PayU did not accept the client id / secret' : `PayU login failed (${res.status})`, res.status >= 500 || res.status === 429);
    this.tokens.set(key, { token: j.access_token, until: Date.now() + Math.max(60, Number(j.expires_in) || 3600) * 1000 });
    if (this.tokens.size > 1000) this.tokens.delete(this.tokens.keys().next().value!);
    return j.access_token;
  }

  async createLink(conn: { secrets: Record<string, string>; config: Record<string, unknown> }, r: Parameters<LinkApi['createLink']>[1]) {
    const { clientId, clientSecret, merchantId } = conn.secrets;
    if (!clientId || !clientSecret || !merchantId) throw new GatewaySetupError('The PayU connection needs the client id, client secret and merchant id.');
    const h = hosts(conn.config);
    const token = await this.token(h, clientId, clientSecret);
    const invoiceNumber = payuInvoiceNumber(r.referenceId);
    const rupees = Number(formatScaled(BigInt(r.amountMinor), 2));          // rupees, never paise (see above)
    let res: Response;
    try {
      res = await this.fetchImpl(`${h.api}/payment-links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, merchantId },
        // no customer details: PayU needs them only when it should send the link itself (viaSms / viaEmail), which we do not ask
        body: JSON.stringify({
          description: r.description.slice(0, 255), source: 'API', subAmount: rupees, currency: r.currency, invoiceNumber,
          isPartialPaymentAllowed: r.acceptPartial && r.amountMinor > 100, ...(r.acceptPartial && r.amountMinor > 100 ? { minAmountForCustomer: 1, maxPaymentsAllowed: 10 } : {}),
          expiryDate: istStamp(new Date(Date.now() + 30 * 24 * 3600_000)), udf: { udf1: r.invoiceId, udf2: invoiceNumber },
          viaEmail: false, viaSms: false, viaWhatsapp: false
        }),
        signal: AbortSignal.timeout(15_000)
      });
    } catch { throw new GatewayApiError('PayU did not respond', true); }
    const j = (await res.json().catch(() => ({}))) as { status?: number; message?: string; result?: { paymentLink?: string; invoiceNumber?: string } };
    if (res.status === 401) this.tokens.delete(`${h.auth}|${clientId}`);
    if (!res.ok || j.status !== 0) throw new GatewayApiError(j.message?.slice(0, 200) ?? `PayU returned ${res.status}`, res.status >= 500 || res.status === 429);
    if (!j.result?.paymentLink) throw new GatewayApiError('PayU returned an unexpected response', false);
    return { id: j.result.invoiceNumber ?? invoiceNumber, shortUrl: j.result.paymentLink };
  }
}
