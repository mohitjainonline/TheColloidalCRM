import type { Pool } from '@crm/db';
import { AppError, notFound, type Config } from '@crm/shared';
import type { EntitlementGate, SubStatus } from '../marketplace/entitlements.js';
import { appBySlug, isOffered } from '../marketplace/registry.js';
import type { Marketplace } from '../marketplace/service.js';
import { validWebhookSignature, type PlatformRazorpay } from './razorpay.js';
import type { CouponService } from './coupons.js';
import { financialYear, priceWithGstPaise, rupees, splitInclusive, stateFromGstin } from './tax.js';

export interface BillingConfig {
  keyId?: string; webhookSecret?: string;
  legalName: string; gstin?: string; stateCode?: string;
  graceDays: number; readOnlyDays: number;
}
export const billingConfig = (c: Config): BillingConfig => ({
  keyId: c.RAZORPAY_PLATFORM_KEY_ID, webhookSecret: c.RAZORPAY_PLATFORM_WEBHOOK_SECRET && c.RAZORPAY_PLATFORM_KEY_SECRET ? c.RAZORPAY_PLATFORM_WEBHOOK_SECRET : undefined,
  legalName: c.PLATFORM_LEGAL_NAME, gstin: c.PLATFORM_GSTIN, stateCode: c.PLATFORM_STATE_CODE, graceDays: c.BILLING_GRACE_DAYS, readOnlyDays: c.BILLING_READ_ONLY_DAYS
});
export interface BillingDeps { adminPool: Pool; marketplace: Marketplace; gate: EntitlementGate; razorpay?: PlatformRazorpay; config: BillingConfig; coupons?: CouponService }

interface SubRow {
  id: string; tenant_id: string; app_slug: string; status: SubStatus; trial_ends_at: Date | null; current_period_end: Date | null;
  grace_ends_at: Date | null; cancel_at_period_end: boolean; provider_subscription_id: string | null; provider_status: string | null;
}
type RzpSub = { id?: string; status?: string; current_start?: number | null; current_end?: number | null; notes?: unknown };
type RzpPayment = { id?: string; amount?: number; currency?: string; status?: string };

const fromUnix = (s: number | null | undefined) => (typeof s === 'number' && s > 0 ? new Date(s * 1000) : null);
const days = (n: number) => n * 86_400_000;
const TOTAL_CYCLES = 120;   // 10 years of monthly charges; Razorpay needs a finite count
const FINAL_PROVIDER = new Set(['cancelled', 'completed', 'expired']);   // any other Razorpay status: the subscription is still live

/**
 * SaaS billing on the platform's Razorpay account: one Razorpay subscription per (workspace, app).
 * Status changes come ONLY from verified webhooks and the lifecycle job, never from the browser.
 */
export class BillingService {
  constructor(private d: BillingDeps) {}

  get on(): boolean { return !!(this.d.razorpay && this.d.config.keyId && this.d.config.webhookSecret); }

  /** The Razorpay plan for an app at its current price (a new plan when the price changed). */
  private async planFor(slug: string, percentOff = 0): Promise<{ planId: string; amountPaise: number }> {
    const app = appBySlug(slug)!;
    if (percentOff > 0 && percentOff < 100) {   // a coupon: a plan at the lower price (Razorpay has no per-subscription discount through the API)
      const amountPaise = Math.round(priceWithGstPaise(app.priceMonthlyInr!) * (100 - percentOff) / 100);
      const plan = await this.d.razorpay!.createPlan({ name: `${app.name} (monthly, ${percentOff}% off)`, description: `${app.name} app, incl. 18% GST, coupon`, amountPaise });
      return { planId: plan.id, amountPaise };
    }
    const amountPaise = priceWithGstPaise(app.priceMonthlyInr!);
    const cur = (await this.d.adminPool.query<{ razorpay_plan_id: string | null; razorpay_plan_amount_paise: number | null }>(
      'SELECT razorpay_plan_id, razorpay_plan_amount_paise FROM apps WHERE slug=$1', [slug])).rows[0];
    if (cur?.razorpay_plan_id && cur.razorpay_plan_amount_paise === amountPaise) return { planId: cur.razorpay_plan_id, amountPaise };
    const plan = await this.d.razorpay!.createPlan({ name: `${app.name} (monthly)`, description: `${app.name} app, incl. ${18}% GST`, amountPaise });
    await this.d.adminPool.query('UPDATE apps SET razorpay_plan_id=$2, razorpay_plan_amount_paise=$3, updated_at=now() WHERE slug=$1', [slug, plan.id, amountPaise]);
    return { planId: plan.id, amountPaise };
  }

  /** Starts (or resumes) payment for an app: returns what Razorpay Checkout needs. During a trial the first charge is at trial end. */
  async checkout(tenantId: string, slug: string): Promise<{ subscriptionId: string; keyId: string; shortUrl: string | null; amountPaise: number; startsAt: Date | null }> {
    if (!this.on) throw new AppError(409, 'billing_not_enabled', 'Payments are not switched on for this server yet.');
    const app = appBySlug(slug);
    if (!app || !isOffered(slug, [])) throw notFound('App not found');
    if (!app.priceMonthlyInr) throw new AppError(409, 'not_for_sale', `${app.name} has no price yet.`);
    const access = await this.d.gate.accessMap(tenantId);
    const missing = app.dependsOn.filter((x) => access.get(x) !== 'full');
    if (missing.length) throw new AppError(409, 'app_dependency_missing', `${app.name} needs ${missing.map((m) => appBySlug(m)!.name).join(' and ')} first.`);

    const row = (await this.d.adminPool.query<SubRow>('SELECT * FROM app_subscriptions WHERE tenant_id=$1 AND app_slug=$2', [tenantId, slug])).rows[0];
    const coupon = await this.d.coupons?.current(tenantId);
    const off = coupon && this.d.coupons!.covers(coupon, slug) && coupon.percent < 100 ? coupon.percent : 0;
    if (coupon && coupon.percent === 100 && this.d.coupons!.covers(coupon, slug)) throw new AppError(409, 'free_with_coupon', `${app.name} is free with coupon ${coupon.code} until ${coupon.ends_at ? coupon.ends_at.toISOString().slice(0, 10) : 'further notice'}.`);
    const { planId, amountPaise } = await this.planFor(slug, off);
    if (row?.provider_subscription_id && row.provider_status && !FINAL_PROVIDER.has(row.provider_status)) {
      if (row.cancel_at_period_end) throw new AppError(409, 'ends_at_period_end', `${app.name} was cancelled and runs until ${row.current_period_end?.toISOString().slice(0, 10)}. Buy it again after that date.`);
      if (row.provider_status !== 'created') throw new AppError(409, 'already_paid', `${app.name} already has a payment plan.`);
      return { subscriptionId: row.provider_subscription_id, keyId: this.d.config.keyId!, shortUrl: null, amountPaise, startsAt: row.trial_ends_at };  // checkout opened before, not finished
    }
    const startsAt = row?.status === 'trial' && row.trial_ends_at && row.trial_ends_at.getTime() > Date.now() + 60_000 ? row.trial_ends_at : null;
    const sub = await this.d.razorpay!.createSubscription({
      // a limited coupon: that many cheaper monthly charges; the business is told before it ends and then buys at the normal price
      planId, totalCount: off && coupon?.ends_at ? Math.max(1, Math.round((coupon.ends_at.getTime() - Date.now()) / days(30))) : TOTAL_CYCLES,
      startAt: startsAt ? Math.floor(startsAt.getTime() / 1000) : undefined, notes: { tenant_id: tenantId, app_slug: slug, ...(off ? { coupon: coupon!.code } : {}) } });
    // no access is granted here: only a verified webhook turns a payment into access
    await this.d.marketplace.applyStatus(tenantId, slug, { ...(row ? {} : { status: 'cancelled' }), provider_subscription_id: sub.id, provider_status: sub.status });
    return { subscriptionId: sub.id, keyId: this.d.config.keyId!, shortUrl: sub.shortUrl, amountPaise, startsAt };
  }

  /** Razorpay webhook (platform account). Verified, deduplicated, then applied to the subscription it names. */
  async handleWebhook(raw: string, headers: Record<string, string | string[] | undefined>): Promise<{ status: 'applied' | 'duplicate' | 'ignored' }> {
    if (!this.on || !validWebhookSignature(raw, headers['x-razorpay-signature'], this.d.config.webhookSecret!)) throw new AppError(401, 'invalid_signature', 'Signature verification failed');
    const eventId = headers['x-razorpay-event-id'];
    if (typeof eventId !== 'string' || !eventId) throw new AppError(400, 'bad_request', 'Missing event id');
    if ((await this.d.adminPool.query('SELECT 1 FROM saas_billing_events WHERE event_id=$1', [eventId])).rowCount) return { status: 'duplicate' };

    const body = JSON.parse(raw) as { event?: string; payload?: { subscription?: { entity?: RzpSub }; payment?: { entity?: RzpPayment } } };
    const event = String(body.event ?? '');
    const sub = body.payload?.subscription?.entity;
    const row = sub?.id ? (await this.d.adminPool.query<SubRow>('SELECT * FROM app_subscriptions WHERE provider_subscription_id=$1', [sub.id])).rows[0] : undefined;
    let status: 'applied' | 'ignored' = 'ignored';
    if (row && sub) { await this.apply(row, event, sub, body.payload?.payment?.entity); status = 'applied'; }
    await this.d.adminPool.query('INSERT INTO saas_billing_events (event_id, event_type) VALUES ($1,$2) ON CONFLICT DO NOTHING', [eventId, event]);
    return { status };
  }

  private async apply(row: SubRow, event: string, sub: RzpSub, payment?: RzpPayment): Promise<void> {
    const mp = this.d.marketplace, now = new Date();
    const periodEnd = fromUnix(sub.current_end) ?? row.current_period_end;
    const paid = { status: 'active' as const, source: 'razorpay' as const, current_period_end: periodEnd, grace_ends_at: null, read_only_since: null, cancelled_at: null, provider_status: sub.status ?? 'active' };
    switch (event) {
      case 'subscription.authenticated':   // mandate in place; first charge later (end of trial)
        return mp.applyStatus(row.tenant_id, row.app_slug, { provider_status: sub.status ?? 'authenticated' });
      case 'subscription.activated':
      case 'subscription.resumed':
        return mp.applyStatus(row.tenant_id, row.app_slug, paid);
      case 'subscription.charged':
        await mp.applyStatus(row.tenant_id, row.app_slug, paid);
        if (payment?.id && typeof payment.amount === 'number' && payment.amount > 0) await this.issueInvoice(row, payment, fromUnix(sub.current_start), periodEnd);
        return;
      case 'subscription.pending':          // a renewal failed; Razorpay retries. Grace starts once, and is not extended by retries.
      case 'subscription.halted':           // retries exhausted: the grace end still decides when it turns read-only
        return mp.applyStatus(row.tenant_id, row.app_slug, {
          status: row.status === 'read_only' ? 'read_only' : 'grace', provider_status: sub.status ?? event.slice(13),
          grace_ends_at: row.grace_ends_at ?? new Date(now.getTime() + days(this.d.config.graceDays)) });
      case 'subscription.cancelled':
      case 'subscription.completed':
        if (periodEnd && periodEnd > now && (row.status === 'active' || row.status === 'grace'))
          return mp.applyStatus(row.tenant_id, row.app_slug, { cancel_at_period_end: true, provider_status: sub.status ?? 'cancelled' });
        return mp.applyStatus(row.tenant_id, row.app_slug, {
          provider_status: sub.status ?? 'cancelled', ...(row.status === 'cancelled' ? {} : { status: 'cancelled', cancelled_at: now, cancel_at_period_end: false }) });
      default:
        return;
    }
  }

  /** One GST tax invoice per captured payment (idempotent on the Razorpay payment id). Numbers are gap-free per financial year. */
  private async issueInvoice(row: SubRow, payment: RzpPayment, periodStart: Date | null, periodEnd: Date | null): Promise<void> {
    const c = await this.d.adminPool.connect();
    try {
      await c.query('BEGIN');
      if ((await c.query('SELECT 1 FROM saas_invoices WHERE provider_payment_id=$1', [payment.id])).rowCount) { await c.query('ROLLBACK'); return; }
      const t = (await c.query<{ legal_name: string; gstin: string | null; settings: { stateCode?: string } | null }>(
        'SELECT legal_name, gstin, settings FROM tenants WHERE id=$1', [row.tenant_id])).rows[0]!;
      const sellerState = this.d.config.stateCode ?? stateFromGstin(this.d.config.gstin);
      const buyerState = t.settings?.stateCode ?? stateFromGstin(t.gstin);
      const total = payment.amount!;
      const p = splitInclusive(total, !!sellerState && sellerState === buyerState);
      const issued = new Date();
      const fy = financialYear(issued);
      const seq = (await c.query<{ last: number }>(
        `INSERT INTO saas_invoice_sequences (fy, last) VALUES ($1, 1) ON CONFLICT (fy) DO UPDATE SET last = saas_invoice_sequences.last + 1 RETURNING last`, [fy])).rows[0]!.last;
      await c.query(
        `INSERT INTO saas_invoices (tenant_id, app_subscription_id, app_slug, number, amount, tax_amount, taxable_amount, cgst, sgst, igst, currency, status,
           issued_at, paid_at, provider_payment_id, period_start, period_end, seller_gstin, seller_state_code, buyer_name, buyer_gstin, buyer_state_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'INR','paid',$11,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [row.tenant_id, row.id, row.app_slug, `SAAS/${fy}/${String(seq).padStart(6, '0')}`, rupees(total), rupees(total - p.taxable), rupees(p.taxable),
          rupees(p.cgst), rupees(p.sgst), rupees(p.igst), issued, payment.id, periodStart, periodEnd, this.d.config.gstin ?? null, sellerState, t.legal_name, t.gstin, buyerState]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }

  /**
   * Time-based transitions, run by the worker. Only with billing on (otherwise nobody can pay, so nothing expires).
   * unpaid trial ended -> read_only; grace ended -> read_only; read_only for readOnlyDays -> cancelled; cancelled at period end -> cancelled.
   * A workspace whose database is down is retried next time; the others carry on.
   */
  async runLifecycle(now: Date = new Date()): Promise<number> {
    if (!this.on) return 0;
    const q = (where: string, params: unknown[]) => this.d.adminPool.query<{ tenant_id: string; app_slug: string }>(`SELECT tenant_id, app_slug FROM app_subscriptions WHERE ${where}`, params).then((r) => r.rows);
    const steps: [Promise<{ tenant_id: string; app_slug: string }[]>, Parameters<Marketplace['applyStatus']>[2]][] = [
      [q(`status='trial' AND trial_ends_at < $1 AND (provider_subscription_id IS NULL OR provider_status NOT IN ('authenticated','active'))`, [now]), { status: 'read_only', read_only_since: now }],
      [q(`status='grace' AND grace_ends_at < $1`, [now]), { status: 'read_only', read_only_since: now }],
      [q(`status='read_only' AND read_only_since < $1`, [new Date(now.getTime() - days(this.d.config.readOnlyDays))]), { status: 'cancelled', cancelled_at: now }],
      [q(`status IN ('trial','active','grace') AND cancel_at_period_end AND current_period_end < $1`, [now]), { status: 'cancelled', cancelled_at: now, cancel_at_period_end: false }]
    ];
    let n = 0;
    for (const [rows, patch] of steps) for (const r of await rows) {
      try { await this.d.marketplace.applyStatus(r.tenant_id, r.app_slug, patch); n++; } catch { /* e.g. their database is down: next run */ }
    }
    return n;
  }

  async summary(tenantId: string) {
    const apps = (await this.d.marketplace.list(tenantId)).filter((a) => a.status !== null || a.access !== null);
    const invoices = (await this.d.adminPool.query(
      `SELECT id, number, app_slug, amount, tax_amount, taxable_amount, cgst, sgst, igst, status, issued_at, period_start, period_end
         FROM saas_invoices WHERE tenant_id=$1 ORDER BY issued_at DESC, number DESC LIMIT 100`, [tenantId])).rows;
    return {
      enabled: this.on, keyId: this.on ? this.d.config.keyId : null, seller: this.d.config.legalName,
      apps: apps.map((a) => ({ slug: a.slug, name: a.name, icon: a.icon, status: a.status, access: a.access, trialEndsAt: a.trialEndsAt,
        currentPeriodEnd: a.currentPeriodEnd, cancelAtPeriodEnd: a.cancelAtPeriodEnd, paid: a.paid,
        priceMonthlyInr: a.priceMonthlyInr, priceWithGstInr: a.priceMonthlyInr ? rupees(priceWithGstPaise(a.priceMonthlyInr)) : null })),
      invoices,
      coupon: await this.d.coupons?.current(tenantId).then((c) => c && { code: c.code, percent: c.percent, apps: c.apps, endsAt: c.ends_at }) ?? null
    };
  }

  async invoice(tenantId: string, id: string) {
    const inv = (await this.d.adminPool.query('SELECT * FROM saas_invoices WHERE tenant_id=$1 AND id=$2', [tenantId, id])).rows[0];
    if (!inv) throw notFound('Invoice not found');
    return inv as Record<string, unknown> & { number: string };
  }
}
