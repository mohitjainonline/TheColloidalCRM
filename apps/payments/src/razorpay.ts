import { createHmac, timingSafeEqual } from 'node:crypto';
import { formatScaled } from './money.js';

/** What a payment gateway adapter does: verify the signature over the RAW body, then translate the payload to neutral events. */
export class InvalidSignature extends Error {}
export interface GatewayEvent {
  eventId: string;                 // provider's unique event id (dedupe key)
  type: 'captured' | 'failed' | 'link_expired' | 'link_cancelled';
  providerPaymentId: string | null; // null for pure link-status events
  amount: string;                  // major units, e.g. "236.00"
  currency: string;
  invoiceId: string | null;        // our invoice id echoed back through provider metadata
  linkId?: string | null;          // provider payment-link id (ties the event to a payment_requests row)
  linkFinal?: boolean;             // true when the link is now fully paid
}
export interface PaymentGatewayAdapter {
  parse(rawBody: string, headers: Record<string, string | string[] | undefined>, secrets: Record<string, string>): GatewayEvent[];
}

/**
 * Razorpay connector. Contract checked against Razorpay's docs (webhook validation, Payment Links API, payment-link webhook payloads):
 *  - signature: header X-Razorpay-Signature = hex HMAC-SHA256(RAW body, webhook secret)
 *  - unique event id: header X-Razorpay-Event-Id (our dedupe key)
 *  - amounts are integers in the currency's smallest unit (paise for INR)
 *  - payment_link.paid / partially_paid carry payload.payment.entity {id, amount, currency} + payload.payment_link.entity {id, notes}
 *  - payment_link.expired / cancelled carry only payload.payment_link
 * Re-check the docs when upgrading: payload shapes (e.g. `notes` may be [], null or an object) change over time.
 */
const TWO_DECIMAL_ONLY = (cur: string) => !['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'KWD', 'BHD', 'OMR', 'JOD', 'TND'].includes(cur);

function fromMinor(amount: unknown, currency: string): string {
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) throw new Error('bad amount');
  if (!TWO_DECIMAL_ONLY(currency)) throw new Error('unsupported currency exponent'); // only 2-decimal currencies are supported for now
  return formatScaled(BigInt(amount), 2);
}
const note = (notes: unknown, key: string): string | null =>
  notes && typeof notes === 'object' && !Array.isArray(notes) && typeof (notes as Record<string, unknown>)[key] === 'string' ? ((notes as Record<string, string>)[key] ?? null) : null;

export const razorpayAdapter: PaymentGatewayAdapter = {
  parse(rawBody, headers, secrets) {
    const sig = headers['x-razorpay-signature'];
    const secret = secrets.webhookSecret;
    if (typeof sig !== 'string' || !secret) throw new InvalidSignature();
    const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
    const got = Buffer.from(sig);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new InvalidSignature();

    const eventId = headers['x-razorpay-event-id'];
    if (typeof eventId !== 'string' || !eventId) throw new Error('missing event id');

    const b = JSON.parse(rawBody) as { event?: string; payload?: any };
    const pay = b.payload?.payment?.entity;
    const link = b.payload?.payment_link?.entity;

    switch (b.event) {
      case 'payment_link.paid':
      case 'payment_link.partially_paid': {
        const currency = String(pay?.currency ?? '').toUpperCase();
        return [{
          eventId, type: 'captured', providerPaymentId: String(pay?.id), amount: fromMinor(pay?.amount, currency), currency,
          invoiceId: note(link?.notes, 'invoice_id') ?? note(pay?.notes, 'invoice_id'),
          linkId: typeof link?.id === 'string' ? link.id : null, linkFinal: b.event === 'payment_link.paid'
        } satisfies GatewayEvent];
      }
      case 'payment.failed': {
        const currency = String(pay?.currency ?? '').toUpperCase();
        return [{ eventId, type: 'failed', providerPaymentId: String(pay?.id), amount: fromMinor(pay?.amount, currency), currency, invoiceId: note(pay?.notes, 'invoice_id') }];
      }
      case 'payment_link.expired':
      case 'payment_link.cancelled':
        return [{ eventId, type: b.event === 'payment_link.expired' ? 'link_expired' : 'link_cancelled', providerPaymentId: null, amount: '0.00', currency: '', invoiceId: null, linkId: typeof link?.id === 'string' ? link.id : null }];
      default:
        return []; // other events (order.paid, payment.authorized, …) are intentionally not used
    }
  }
};

// ---------------------------------------------------------------- outbound API
export class GatewayApiError extends Error {
  constructor(message: string, public readonly retryable: boolean) { super(message); }
}
/** Something the workspace has to fix on its side (missing keys, a customer without a mobile number): nothing was sent. */
export class GatewaySetupError extends GatewayApiError { constructor(message: string) { super(message, false); } }
/** Creating a payment link at one gateway, with the workspace's connection (secrets from core's vault, config: mode test | live). */
export interface LinkRequest {
  amountMinor: number; currency: string; referenceId: string; description: string; invoiceId: string; acceptPartial: boolean;
  customer: { name: string | null; phone: string | null; email: string | null };   // only what a gateway insists on is sent
}
export interface LinkApi {
  createLink(conn: { secrets: Record<string, string>; config: Record<string, unknown> }, r: LinkRequest): Promise<{ id: string; shortUrl: string }>;
}
export interface RazorpayCreds { keyId: string; keySecret: string }
export interface RazorpayApi {
  createPaymentLink(creds: RazorpayCreds, r: {
    amountMinor: number; currency: string; referenceId: string; description: string; notes: Record<string, string>; acceptPartial: boolean;
  }): Promise<{ id: string; shortUrl: string }>;
}

export class RazorpayHttpApi implements RazorpayApi {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  async createPaymentLink(creds: RazorpayCreds, r: Parameters<RazorpayApi['createPaymentLink']>[1]) {
    let res: Response;
    try {
      res = await this.fetchImpl('https://api.razorpay.com/v1/payment_links/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64') },
        // No customer PII is sent: only what is needed to collect the money.
        body: JSON.stringify({ amount: r.amountMinor, currency: r.currency, reference_id: r.referenceId, description: r.description.slice(0, 2000), accept_partial: r.acceptPartial, notes: r.notes }),
        signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw new GatewayApiError('Razorpay did not respond', true);
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string; short_url?: string; error?: { description?: string } };
    if (!res.ok) throw new GatewayApiError(json.error?.description?.slice(0, 200) ?? `Razorpay returned ${res.status}`, res.status >= 500 || res.status === 429);
    if (!json.id || !json.short_url) throw new GatewayApiError('Razorpay returned an unexpected response', false);
    return { id: json.id, shortUrl: json.short_url };
  }
}

/** Razorpay as a LinkApi (no customer data is sent to Razorpay). */
export function razorpayLinks(api: RazorpayApi): LinkApi {
  return {
    async createLink(conn, r) {
      const { keyId, keySecret } = conn.secrets;
      if (!keyId || !keySecret) throw new GatewaySetupError('The Razorpay connection needs the key id and key secret to create payment links.');
      return api.createPaymentLink({ keyId, keySecret }, { amountMinor: r.amountMinor, currency: r.currency, referenceId: r.referenceId, description: r.description, notes: { invoice_id: r.invoiceId }, acceptPartial: r.acceptPartial });
    }
  };
}
