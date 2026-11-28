import type { PoolClient } from 'pg';
import { withTenant, withTx, type Pool } from '@crm/db';
import { AppError, SecretVault, notFound } from '@crm/shared';
import { audit } from '../common/helpers.js';
import { syncMirror } from '../datastore/sync.js';
import type { TestHooks } from '../datastore/postgres.js';
import { accessFor, type EntitlementGate, type SubStatus } from './entitlements.js';
import { APPS, appBySlug, dependentsOf, isOffered } from './registry.js';

export interface MarketplaceDeps { adminPool: Pool; pool: Pool; vault: SecretVault; gate: EntitlementGate; hooks?: TestHooks; devApps?: readonly string[] }
interface SubRow { app_slug: string; status: SubStatus; trial_ends_at: Date | null }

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
 * (tenants.settings.plugins) and, for workspaces on their own database, pushes that mirror there BEFORE committing:
 * if their database is down the change is refused and nothing differs between the two copies.
 * Payment is not involved yet: P6 puts checkout in front of subscribe and drives trial/grace/read_only.
 */
export class Marketplace {
  constructor(private d: MarketplaceDeps) {}

  async list(tenantId: string) {
    const subs = new Map((await this.d.adminPool.query<SubRow>('SELECT app_slug, status, trial_ends_at FROM app_subscriptions WHERE tenant_id=$1', [tenantId])).rows.map((r) => [r.app_slug, r]));
    return APPS.filter((a) => isOffered(a.slug, this.d.devApps ?? [])).map((a) => {
      const s = subs.get(a.slug);
      return { ...a, status: s?.status ?? null, access: accessFor(s?.status), trialEndsAt: s?.trial_ends_at ?? null,
        missingDependencies: a.dependsOn.filter((x) => accessFor(subs.get(x)?.status) !== 'full') };
    });
  }

  async subscribe(tenantId: string, slug: string, actorId: string, opts: { withDependencies?: boolean } = {}): Promise<{ added: string[] }> {
    if (!isOffered(slug, this.d.devApps ?? [])) throw notFound('App not found');
    const added = await this.change(tenantId, async (c, subs) => {
      const missing = appBySlug(slug)!.dependsOn.flatMap((x) => withDeps(x)).filter((x, i, all) => all.indexOf(x) === i && accessFor(subs.get(x)) !== 'full');
      if (missing.length && !opts.withDependencies)
        throw new AppError(409, 'app_dependency_missing', `${appBySlug(slug)!.name} needs ${names(missing)}. Add ${missing.length > 1 ? 'them' : 'it'} first.`);
      const added: string[] = [];
      for (const s of withDeps(slug)) {
        const cur = subs.get(s);
        if (accessFor(cur) === 'full') continue;
        if (cur === 'read_only') throw new AppError(409, 'app_renewal_needed', `${appBySlug(s)!.name} needs its subscription renewed first.`);
        if (cur === undefined) {
          const trial = appBySlug(s)!.trialDays;
          await c.query(
            `INSERT INTO app_subscriptions (tenant_id, app_slug, status, source, trial_ends_at) VALUES ($1,$2,$3,$4, CASE WHEN $5 > 0 THEN now() + make_interval(days => $5) END)`,
            [tenantId, s, trial > 0 ? 'trial' : 'active', trial > 0 ? 'trial' : 'manual', trial]);
        } else {  // cancelled before: back on, no second trial
          await c.query(`UPDATE app_subscriptions SET status='active', source='manual', cancelled_at=NULL, cancel_at_period_end=false WHERE tenant_id=$1 AND app_slug=$2`, [tenantId, s]);
        }
        subs.set(s, cur === undefined && appBySlug(s)!.trialDays > 0 ? 'trial' : 'active');
        added.push(s);
      }
      return added;
    });
    for (const s of added) await this.audit(tenantId, actorId, 'app.subscribe', s);
    return { added };
  }

  async cancel(tenantId: string, slug: string, actorId: string): Promise<{ cancelled: boolean }> {
    if (!appBySlug(slug)) throw notFound('App not found');
    const cancelled = await this.change(tenantId, async (c, subs) => {
      if (!accessFor(subs.get(slug))) return false;
      const blocking = dependentsOf(slug).filter((x) => accessFor(subs.get(x)));
      if (blocking.length) throw new AppError(409, 'app_has_dependents', `${names(blocking)} ${blocking.length > 1 ? 'use' : 'uses'} ${appBySlug(slug)!.name}. Turn ${blocking.length > 1 ? 'them' : 'it'} off first.`);
      await c.query(`UPDATE app_subscriptions SET status='cancelled', cancelled_at=now() WHERE tenant_id=$1 AND app_slug=$2`, [tenantId, slug]);
      subs.set(slug, 'cancelled');
      return true;
    });
    if (cancelled) await this.audit(tenantId, actorId, 'app.cancel', slug);
    return { cancelled };
  }

  /** Runs `fn` with the workspace locked, then writes and pushes the mirror; all or nothing. */
  private async change<T>(tenantId: string, fn: (c: PoolClient, subs: Map<string, SubStatus>) => Promise<T>): Promise<T> {
    try {
      return await withTx(this.d.adminPool, async (c) => {
        const t = (await c.query<{ settings: Record<string, unknown> | null }>('SELECT settings FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows[0];
        if (!t) throw notFound('Workspace not found');
        const subs = new Map((await c.query<SubRow>('SELECT app_slug, status FROM app_subscriptions WHERE tenant_id=$1', [tenantId])).rows.map((r) => [r.app_slug, r.status]));
        const out = await fn(c, subs);
        const list = APPS.map((a) => a.slug).filter((s) => accessFor(subs.get(s)));
        const settings = { ...(t.settings ?? {}), plugins: list };
        await c.query('UPDATE tenants SET settings=$2, updated_at=now() WHERE id=$1', [tenantId, JSON.stringify(settings)]);
        await syncMirror({ adminPool: this.d.adminPool, vault: this.d.vault, hooks: this.d.hooks }, tenantId, { settings });
        return out;
      });
    } finally {
      this.d.gate.invalidate(tenantId);
    }
  }

  private audit(tenantId: string, actorId: string, action: string, slug: string) {
    return withTenant(this.d.pool, tenantId, (c) => audit(c, tenantId, actorId, action, 'app', null, { slug }));
  }
}
