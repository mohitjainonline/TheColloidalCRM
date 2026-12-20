import { randomUUID } from 'node:crypto';
import type { Pool } from '@crm/db';
import { AppError, notFound } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import type { Marketplace } from '../marketplace/service.js';
import { audit } from '../common/helpers.js';
import { notify } from '../notifications/routes.js';

/**
 * Coupons (owner 2026-12-20): "admin hi bana ke de, usme percentage hogi; free walon ko kuch months ka 100 % coupon,
 * ya admin se main hi daal dunga". The platform admin creates codes; a subscriber enters one on Billing, or the admin
 * applies one to a business.
 *  - 100 %: the covered apps the business has (and any it adds while the coupon runs) run as a trial until the coupon
 *    ends; after that the usual rules apply (pay, else read-only after grace). "For good" = no end.
 *  - 1–99 %: Billing's checkout uses a cheaper Razorpay plan for `months` monthly charges (or for good).
 * One redemption per (coupon, business); one live coupon per business (a new one replaces the old).
 */
export interface Coupon { id: string; code: string; percent: number; months: number | null; apps: string[] | null; max_uses: number | null; uses: number; valid_until: Date | null; note: string | null; active: boolean; created_at: Date }
export interface Redemption { id: string; coupon_id: string; code: string; percent: number; apps: string[] | null; starts_at: Date; ends_at: Date | null; applied_by: 'subscriber' | 'admin' }

const FOREVER = new Date('2099-12-31T00:00:00Z');   // a trial end for "for good" 100 % coupons
const addMonths = (d: Date, n: number) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + n); return x; };

export class CouponService {
  constructor(private d: { adminPool: Pool; marketplace: Marketplace }) {}

  // ------------------------------------------------------------------ admin
  async create(by: string, b: { code: string; percent: number; months?: number | null; apps?: string[] | null; maxUses?: number | null; validUntil?: string | null; note?: string | null }): Promise<Coupon> {
    const code = b.code.trim().toUpperCase();
    for (const s of b.apps ?? []) if (!appBySlug(s)) throw new AppError(400, 'unknown_app', `No app "${s}"`);
    try {
      return (await this.d.adminPool.query<Coupon>(
        `INSERT INTO coupons (id, code, percent, months, apps, max_uses, valid_until, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [randomUUID(), code, b.percent, b.months ?? null, b.apps?.length ? b.apps : null, b.maxUses ?? null, b.validUntil ?? null, b.note ?? null, by])).rows[0]!;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError(409, 'coupon_exists', `The code ${code} already exists.`);
      if ((e as { code?: string }).code === '23514') throw new AppError(400, 'bad_coupon', 'Code: 3–32 letters, digits, - or _; percent 1–100; months 1–60.');
      throw e;
    }
  }
  async list(): Promise<(Coupon & { live: number })[]> {
    return (await this.d.adminPool.query<Coupon & { live: number }>(
      `SELECT c.*, (SELECT count(*)::int FROM coupon_redemptions r WHERE r.coupon_id=c.id AND r.removed_at IS NULL AND (r.ends_at IS NULL OR r.ends_at > now())) AS live
         FROM coupons c ORDER BY c.created_at DESC`)).rows;
  }
  async setActive(id: string, active: boolean): Promise<void> {
    const r = await this.d.adminPool.query('UPDATE coupons SET active=$2 WHERE id=$1', [id, active]);
    if (!r.rowCount) throw notFound('Coupon not found');
  }
  async redemptions(couponId: string) {
    return (await this.d.adminPool.query(
      `SELECT r.id, r.tenant_id, COALESCE(t.display_name, t.legal_name) AS business, r.percent, r.starts_at, r.ends_at, r.applied_by, r.removed_at
         FROM coupon_redemptions r JOIN tenants t ON t.id=r.tenant_id WHERE r.coupon_id=$1 ORDER BY r.created_at DESC`, [couponId])).rows;
  }

  // ------------------------------------------------------------------ apply (subscriber or admin)
  async apply(tenantId: string, rawCode: string, by: { kind: 'subscriber' | 'admin'; userId: string }): Promise<Redemption> {
    const code = rawCode.trim().toUpperCase();
    const c = await this.d.adminPool.connect();
    let red: Redemption;
    try {
      await c.query('BEGIN');
      const cp = (await c.query<Coupon>('SELECT * FROM coupons WHERE code=$1 FOR UPDATE', [code])).rows[0];
      // one message for every "no" a subscriber could probe (unknown, off, expired, used up): no code guessing
      const bad = () => new AppError(400, 'coupon_invalid', 'This coupon code is not valid.');
      if (!cp || !cp.active || (cp.valid_until && cp.valid_until < new Date()) || (cp.max_uses !== null && cp.uses >= cp.max_uses)) throw bad();
      if ((await c.query('SELECT 1 FROM coupon_redemptions WHERE coupon_id=$1 AND tenant_id=$2', [cp.id, tenantId])).rowCount)
        throw new AppError(409, 'coupon_used', 'This business has already used this coupon.');
      // a new coupon replaces the live one
      await c.query(`UPDATE coupon_redemptions SET removed_at=now() WHERE tenant_id=$1 AND removed_at IS NULL`, [tenantId]);
      const starts = new Date();
      const ends = cp.months ? addMonths(starts, cp.months) : null;
      const id = randomUUID();
      await c.query(`INSERT INTO coupon_redemptions (id, coupon_id, tenant_id, percent, apps, starts_at, ends_at, applied_by, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, cp.id, tenantId, cp.percent, cp.apps, starts, ends, by.kind, by.userId]);
      await c.query('UPDATE coupons SET uses = uses + 1 WHERE id=$1', [cp.id]);
      await audit(c, tenantId, by.userId, 'billing.coupon_applied', 'coupon', cp.id, { code, percent: cp.percent, months: cp.months, by: by.kind });
      await c.query('COMMIT');
      red = { id, coupon_id: cp.id, code, percent: cp.percent, apps: cp.apps, starts_at: starts, ends_at: ends, applied_by: by.kind };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    if (red.percent === 100) await this.freeApps(tenantId, red);
    return red;
  }

  /** The business's live coupon (if any). */
  async current(tenantId: string): Promise<Redemption | null> {
    return (await this.d.adminPool.query<Redemption>(
      `SELECT r.id, r.coupon_id, c.code, r.percent, r.apps, r.starts_at, r.ends_at, r.applied_by
         FROM coupon_redemptions r JOIN coupons c ON c.id=r.coupon_id
        WHERE r.tenant_id=$1 AND r.removed_at IS NULL AND (r.ends_at IS NULL OR r.ends_at > now()) ORDER BY r.created_at DESC LIMIT 1`, [tenantId])).rows[0] ?? null;
  }
  covers(r: Redemption, slug: string) { return !r.apps || r.apps.includes(slug); }

  /** Admin: take a coupon off a business (100 % apps go back to their normal state: a trial ending now → the usual rules). */
  async remove(tenantId: string, by: string): Promise<void> {
    const r = await this.current(tenantId);
    if (!r) throw notFound('No live coupon');
    await this.d.adminPool.query('UPDATE coupon_redemptions SET removed_at=now() WHERE id=$1', [r.id]);
    if (r.percent === 100) {
      const subs = (await this.d.adminPool.query<{ app_slug: string }>(`SELECT app_slug FROM app_subscriptions WHERE tenant_id=$1 AND source='coupon' AND status='trial'`, [tenantId])).rows;
      for (const s of subs) await this.d.marketplace.applyStatus(tenantId, s.app_slug, { trial_ends_at: new Date() });
    }
    const c = await this.d.adminPool.connect();
    try { await audit(c, tenantId, by, 'billing.coupon_removed', 'coupon', r.coupon_id); } finally { c.release(); }
  }

  /** 100 %: every covered app the business has (not cancelled, not paid by card) runs as a trial until the coupon ends. */
  private async freeApps(tenantId: string, r: Redemption, only?: string[]) {
    const subs = (await this.d.adminPool.query<{ app_slug: string; status: string; provider_status: string | null }>(
      `SELECT app_slug, status, provider_status FROM app_subscriptions WHERE tenant_id=$1 AND status <> 'cancelled'`, [tenantId])).rows;
    for (const s of subs) {
      if (only && !only.includes(s.app_slug)) continue;
      if (!this.covers(r, s.app_slug)) continue;
      if (s.status === 'active' && s.provider_status && ['active', 'authenticated'].includes(s.provider_status)) continue;   // paying by card: leave it
      await this.d.marketplace.applyStatus(tenantId, s.app_slug, { status: 'trial', source: 'coupon', trial_ends_at: r.ends_at ?? FOREVER, grace_ends_at: null, read_only_since: null });
    }
  }
  /** Apps added while a 100 % coupon runs are covered too. */
  async onAppsAdded(tenantId: string, slugs: string[]) {
    if (!slugs.length) return;
    const r = await this.current(tenantId);
    if (r && r.percent === 100) await this.freeApps(tenantId, r, slugs);
  }

  /** Worker: tell the business (owner's bell) 7 days before a coupon ends. Returns how many were told. */
  async remind(now = new Date()): Promise<number> {
    const rows = (await this.d.adminPool.query<{ id: string; tenant_id: string; code: string; ends_at: Date }>(
      `SELECT r.id, r.tenant_id, c.code, r.ends_at FROM coupon_redemptions r JOIN coupons c ON c.id=r.coupon_id
        WHERE r.removed_at IS NULL AND r.reminded_at IS NULL AND r.ends_at IS NOT NULL AND r.ends_at > $1 AND r.ends_at < $1::timestamptz + interval '7 days'`, [now])).rows;
    for (const r of rows) {
      await notify(this.d.adminPool, r.tenant_id, 'core', { kind: 'billing.coupon_ending', groupKey: `coupon:${r.id}`, perm: 'billing.manage',
        title: `Coupon ${r.code} ends on ${r.ends_at.toISOString().slice(0, 10)}`,
        body: 'After that the normal price applies. Set up payment on the Billing page to keep your apps working.', link: '/app/billing' }).catch(() => {});
      await this.d.adminPool.query('UPDATE coupon_redemptions SET reminded_at=now() WHERE id=$1', [r.id]);
    }
    return rows.length;
  }
}
