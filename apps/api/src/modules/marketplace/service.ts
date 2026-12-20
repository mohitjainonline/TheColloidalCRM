import type { PoolClient } from 'pg';
import { withTenant, withTx, type Pool } from '@crm/db';
import { AppError, SecretVault, notFound } from '@crm/shared';
import { audit } from '../common/helpers.js';
import { syncMirror } from '../datastore/sync.js';
import type { TestHooks } from '../datastore/postgres.js';
import { accessFor, effectiveAccess, type EntitlementGate, type SubRow, type SubStatus } from './entitlements.js';
import { APPS, appBySlug, dependentsOf, isOffered } from './registry.js';

/** What the marketplace needs from SaaS billing (P6). Absent or `on: false` = no payment anywhere (dev, tests, until keys are set). */
export interface BillingHooks {
  on: boolean;
  /** Cancels the Razorpay subscription; at cycle end when the period is paid, otherwise at once. */
  cancelProvider(providerSubscriptionId: string, atCycleEnd: boolean): Promise<void>;
}

export interface MarketplaceDeps {
  adminPool: Pool; pool: Pool; vault: SecretVault; gate: EntitlementGate; hooks?: TestHooks;
  devApps?: readonly string[];
  billing?: BillingHooks;
}

/** Fields billing may set on a subscription row (webhooks, lifecycle job). */
export interface StatusPatch {
  status?: SubStatus; source?: 'razorpay' | 'coupon'; trial_ends_at?: Date | null; current_period_end?: Date | null; grace_ends_at?: Date | null;
  read_only_since?: Date | null; cancel_at_period_end?: boolean; cancelled_at?: Date | null;
  provider_subscription_id?: string | null; provider_status?: string | null;
}
const PATCHABLE = ['status', 'source', 'trial_ends_at', 'current_period_end', 'grace_ends_at', 'read_only_since', 'cancel_at_period_end', 'cancelled_at', 'provider_subscription_id', 'provider_status'] as const;

const COLS = 'app_slug, status, trial_ends_at, grace_ends_at, current_period_end, cancel_at_period_end, provider_subscription_id';
const names = (slugs: string[]) => {
  const n = slugs.map((s) => appBySlug(s)!.name);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
};

/** `slug` and everything it needs, dependencies first. */
function withDeps(slug: string, out: string[] = []): string[] {
  for (const d of appBySlug(slug)!.dependsOn) withDeps(d, out);
  if (!out.includes(slug)) out.push(slug);
  return out;
}

/** New workspaces: the apps of DEFAULT_APPS, granted inside the signup transaction (product default: none). */
export async function grantDefaultApps(c: PoolClient, tenantId: string, slugs: string[]): Promise<void> {
  for (const slug of slugs) await c.query(`INSERT INTO app_subscriptions (tenant_id, app_slug, status, source) VALUES ($1,$2,'active','default')`, [tenantId, slug]);
}

/**
 * Subscribing and cancelling. Every change runs in one platform transaction that also rewrites the app list mirror
 * (tenants.settings.plugins) when it changes and, for workspaces on their own database, pushes that mirror there BEFORE
 * committing: if their database is down the change is refused and the two copies never differ.
 * Money: a first subscribe starts the free trial; with billing on, anything else that costs money goes through checkout.
 */
export class Marketplace {
  constructor(private d: MarketplaceDeps) {}
  private get billingOn() { return !!this.d.billing?.on; }

  async list(tenantId: string) {
    const rows = (await this.d.adminPool.query<SubRow & { current_period_end: Date | null; provider_status: string | null }>(
      `SELECT ${COLS}, provider_status FROM app_subscriptions WHERE tenant_id=$1`, [tenantId])).rows;
    const access = effectiveAccess(rows, new Date(), this.billingOn);
    const byslug = new Map(rows.map((r) => [r.app_slug, r]));
    return APPS.filter((a) => isOffered(a.slug, this.d.devApps ?? [])).map((a) => {
      const s = byslug.get(a.slug);
      return { ...a, status: s?.status ?? null, access: access.get(a.slug) ?? null, trialEndsAt: s?.trial_ends_at ?? null,
        currentPeriodEnd: s?.current_period_end ?? null, cancelAtPeriodEnd: s?.cancel_at_period_end ?? false, paid: !!s?.provider_subscription_id,
        missingDependencies: a.dependsOn.filter((x) => access.get(x) !== 'full') };
    });
  }

  async subscribe(tenantId: string, slug: string, actorId: string, opts: { withDependencies?: boolean } = {}): Promise<{ added: string[] }> {
    if (!isOffered(slug, this.d.devApps ?? [])) throw notFound('App not found');
    const added = await this.change(tenantId, async (c, subs) => {
      const missing = appBySlug(slug)!.dependsOn.flatMap((x) => withDeps(x)).filter((x, i, all) => all.indexOf(x) === i && accessFor(subs.get(x)) !== 'full');
      if (missing.length && !opts.withDependencies)
        throw new AppError(409, 'app_dependency_missing', `${appBySlug(slug)!.name} needs ${names(missing)}. Add ${missing.length > 1 ? 'them' : 'it'} first.`);
      const plan: { slug: string; how: 'trial' | 'free' | 'reactivate' }[] = [];
      for (const s of withDeps(slug)) {
        const cur = subs.get(s), app = appBySlug(s)!;
        if (accessFor(cur) === 'full') continue;
        if (cur === 'read_only') throw new AppError(409, 'app_renewal_needed', `${app.name} needs its subscription renewed first (Billing page).`);
        const paid = (app.priceMonthlyInr ?? 0) > 0;
        if (cur === undefined && app.trialDays > 0) plan.push({ slug: s, how: 'trial' });
        else if (this.billingOn && paid) throw new AppError(402, 'payment_required', `${app.name} needs a paid plan. Choose it on the Billing page.`);
        else plan.push({ slug: s, how: cur === undefined ? 'free' : 'reactivate' });
      }
      for (const p of plan) {
        if (p.how === 'trial') {
          await c.query(`INSERT INTO app_subscriptions (tenant_id, app_slug, status, source, trial_ends_at) VALUES ($1,$2,'trial','trial', now() + make_interval(days => $3))`,
            [tenantId, p.slug, appBySlug(p.slug)!.trialDays]);
          subs.set(p.slug, 'trial');
        } else if (p.how === 'free') {
          await c.query(`INSERT INTO app_subscriptions (tenant_id, app_slug, status, source) VALUES ($1,$2,'active','manual')`, [tenantId, p.slug]);
          subs.set(p.slug, 'active');
        } else {  // cancelled before: back on, no second trial (free only while billing is off or the app costs nothing)
          await c.query(`UPDATE app_subscriptions SET status='active', source='manual', cancelled_at=NULL, cancel_at_period_end=false, read_only_since=NULL WHERE tenant_id=$1 AND app_slug=$2`, [tenantId, p.slug]);
          subs.set(p.slug, 'active');
        }
      }
      return plan.map((p) => p.slug);
    });
    for (const s of added) await this.audit(tenantId, actorId, 'app.subscribe', s);
    return { added };
  }

  /** Paid and current: runs to the end of the period (Razorpay cancels at cycle end). Otherwise: off now. Data is never deleted. */
  async cancel(tenantId: string, slug: string, actorId: string): Promise<{ cancelled: boolean; endsAt: Date | null }> {
    if (!appBySlug(slug)) throw notFound('App not found');
    const r = await this.change(tenantId, async (c, subs) => {
      if (!accessFor(subs.get(slug))) return { cancelled: false, endsAt: null };
      const blocking = dependentsOf(slug).filter((x) => accessFor(subs.get(x)));
      if (blocking.length) throw new AppError(409, 'app_has_dependents', `${names(blocking)} ${blocking.length > 1 ? 'use' : 'uses'} ${appBySlug(slug)!.name}. Turn ${blocking.length > 1 ? 'them' : 'it'} off first.`);
      const row = (await c.query<{ status: SubStatus; provider_subscription_id: string | null; current_period_end: Date | null; cancel_at_period_end: boolean }>(
        'SELECT status, provider_subscription_id, current_period_end, cancel_at_period_end FROM app_subscriptions WHERE tenant_id=$1 AND app_slug=$2', [tenantId, slug])).rows[0]!;
      const paidPeriod = row.provider_subscription_id && (row.status === 'active' || row.status === 'grace') && row.current_period_end && row.current_period_end > new Date();
      if (row.provider_subscription_id && this.d.billing) await this.d.billing.cancelProvider(row.provider_subscription_id, !!paidPeriod);
      if (paidPeriod) {
        await c.query('UPDATE app_subscriptions SET cancel_at_period_end=true WHERE tenant_id=$1 AND app_slug=$2', [tenantId, slug]);
        return { cancelled: false, endsAt: row.current_period_end };
      }
      await c.query(`UPDATE app_subscriptions SET status='cancelled', cancelled_at=now(), cancel_at_period_end=false WHERE tenant_id=$1 AND app_slug=$2`, [tenantId, slug]);
      subs.set(slug, 'cancelled');
      return { cancelled: true, endsAt: null };
    });
    await this.audit(tenantId, actorId, r.cancelled ? 'app.cancel' : 'app.cancel_at_period_end', slug);
    return r;
  }

  /** Billing writes subscription state through here, so the mirror and the gate stay right. Creates the row if needed. */
  async applyStatus(tenantId: string, slug: string, patch: StatusPatch): Promise<void> {
    if (!appBySlug(slug)) throw notFound('App not found');
    await this.change(tenantId, async (c, subs) => {
      const keys = PATCHABLE.filter((k) => patch[k] !== undefined);
      if (!subs.has(slug))
        await c.query(`INSERT INTO app_subscriptions (tenant_id, app_slug, status, source) VALUES ($1,$2,$3,'razorpay')`, [tenantId, slug, patch.status ?? 'active']);
      if (keys.length)
        await c.query(`UPDATE app_subscriptions SET ${keys.map((k, i) => `${k}=$${i + 3}`).join(', ')} WHERE tenant_id=$1 AND app_slug=$2`,
          [tenantId, slug, ...keys.map((k) => patch[k])]);
      if (patch.status) subs.set(slug, patch.status);
    });
  }

  /** Runs `fn` with the workspace locked, then rewrites and pushes the mirror if the visible apps changed; all or nothing. */
  private async change<T>(tenantId: string, fn: (c: PoolClient, subs: Map<string, SubStatus>) => Promise<T>): Promise<T> {
    try {
      return await withTx(this.d.adminPool, async (c) => {
        const t = (await c.query<{ settings: Record<string, unknown> | null }>('SELECT settings FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows[0];
        if (!t) throw notFound('Workspace not found');
        const subs = new Map((await c.query<{ app_slug: string; status: SubStatus }>('SELECT app_slug, status FROM app_subscriptions WHERE tenant_id=$1', [tenantId])).rows.map((r) => [r.app_slug, r.status]));
        const out = await fn(c, subs);
        const list = APPS.map((a) => a.slug).filter((s) => accessFor(subs.get(s)));
        const before = (t.settings as { plugins?: unknown } | null)?.plugins;
        if (!Array.isArray(before) || before.join(',') !== list.join(',')) {
          const settings = { ...(t.settings ?? {}), plugins: list };
          await c.query('UPDATE tenants SET settings=$2, updated_at=now() WHERE id=$1', [tenantId, JSON.stringify(settings)]);
          await syncMirror({ adminPool: this.d.adminPool, vault: this.d.vault, hooks: this.d.hooks }, tenantId, { settings });
        }
        return out;
      });
    } finally {
      this.d.gate.invalidate(tenantId);
    }
  }

  private audit(tenantId: string, actorId: string | null, action: string, slug: string) {
    return withTenant(this.d.pool, tenantId, (c) => audit(c, tenantId, actorId, action, 'app', null, { slug }));
  }
}
