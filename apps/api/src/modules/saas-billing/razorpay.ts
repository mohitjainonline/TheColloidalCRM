import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@crm/shared';

/**
 * The PLATFORM's Razorpay account (our revenue), not a tenant's. Razorpay Subscriptions API, checked against Razorpay docs:
 *  - auth: HTTP Basic key_id:key_secret; amounts in paise
 *  - POST /v1/plans {period:'monthly', interval:1, item:{name, amount, currency, description}}
 *  - POST /v1/subscriptions {plan_id, total_count, quantity, customer_notify, start_at?, notes} -> {id, status:'created', short_url}
 *  - POST /v1/subscriptions/:id/cancel {cancel_at_cycle_end: 0|1}
 *  - webhooks: X-Razorpay-Signature = hex HMAC-SHA256(raw body, webhook secret); X-Razorpay-Event-Id = unique event id
 * Re-check the docs before going live; payload shapes change over time.
 */
export interface PlatformRazorpay {
  createPlan(i: { name: string; description: string; amountPaise: number }): Promise<{ id: string }>;
  createSubscription(i: { planId: string; totalCount: number; startAt?: number; notes: Record<string, string> }): Promise<{ id: string; status: string; shortUrl: string | null }>;
  cancelSubscription(id: string, atCycleEnd: boolean): Promise<void>;
}

export class RazorpayPlatformHttp implements PlatformRazorpay {
  constructor(private keyId: string, private keySecret: string, private fetchImpl: typeof fetch = fetch, private base = 'https://api.razorpay.com/v1') {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.base + path, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}` }
      });
    } catch { throw new AppError(503, 'billing_unavailable', 'The payment service is not reachable right now. Try again in a minute.'); }
    const json = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok) throw new AppError(502, 'billing_provider_error', `Payment service error: ${json.error?.description ?? res.status}`);
    return json;
  }

  async createPlan(i: { name: string; description: string; amountPaise: number }) {
    const r = await this.post<{ id: string }>('/plans', { period: 'monthly', interval: 1, item: { name: i.name, description: i.description, amount: i.amountPaise, currency: 'INR' } });
    return { id: r.id };
  }

  async createSubscription(i: { planId: string; totalCount: number; startAt?: number; notes: Record<string, string> }) {
    const r = await this.post<{ id: string; status: string; short_url?: string }>('/subscriptions', {
      plan_id: i.planId, total_count: i.totalCount, quantity: 1, customer_notify: 1, notes: i.notes, ...(i.startAt ? { start_at: i.startAt } : {}) });
    return { id: r.id, status: r.status, shortUrl: r.short_url ?? null };
  }

  async cancelSubscription(id: string, atCycleEnd: boolean) {
    await this.post(`/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  }
}

export function validWebhookSignature(raw: string, signature: unknown, secret: string): boolean {
  if (typeof signature !== 'string') return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(signature);
  return got.length === expected.length && timingSafeEqual(got, expected);
}
