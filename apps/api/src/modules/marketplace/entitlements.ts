import type { FastifyInstance } from 'fastify';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { appBySlug } from './registry.js';

export type SubStatus = 'trial' | 'active' | 'grace' | 'read_only' | 'cancelled';
export type Access = 'full' | 'read_only';

/** What a subscription status allows. Status transitions (trial end, failed renewal) are driven by billing (P6). */
export const accessFor = (s: SubStatus | undefined): Access | null =>
  s === 'trial' || s === 'active' || s === 'grace' ? 'full' : s === 'read_only' ? 'read_only' : null;

/**
 * Which app owns a route. First match wins, so specific patterns come before the general ones.
 * Routes not listed are core (auth, workspace, business profile, connections, data store, marketplace).
 */
const ROUTES: [RegExp, string][] = [
  [/^\/v1\/inventory(\/|$)/, 'inventory'],
  [/^\/v1\/(whatsapp|conversations)(\/|$)/, 'whatsapp'],
  [/^\/v1\/ai(\/|$)/, 'ai'],
  [/^\/v1\/customers\/:[^/]+\/ai(\/|$)/, 'ai'],
  [/^\/v1\/webhooks(\/|$)/, 'webhooks'],
  [/^\/v1\/invoices\/:[^/]+\/payment-(link|requests)$/, 'payments'],
  // core's old order / invoice / payment routes belong to the Inventory app (they go in 13f)
  [/^\/v1\/orders\/:[^/]+\/invoice$/, 'inventory'],
  [/^\/v1\/customers\/:[^/]+\/(ledger|outstanding)$/, 'inventory'],
  [/^\/v1\/(invoices|payments)(\/|$)/, 'inventory'],
  [/^\/v1\/customers\/:[^/]+\/prices?$/, 'products'],
  [/^\/v1\/(customer-prices|price-lists|products)(\/|$)/, 'products'],
  [/^\/v1\/orders(\/|$)/, 'inventory'],
  [/^\/v1\/(customers|customer-groups)(\/|$)/, 'customers']
];
export const appForRoute = (pattern: string) => ROUTES.find(([re]) => re.test(pattern))?.[1];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface SubRow {
  app_slug: string; status: SubStatus;
  trial_ends_at: Date | null; grace_ends_at: Date | null; current_period_end: Date | null;
  cancel_at_period_end: boolean; provider_subscription_id: string | null;
}

/**
 * Access from one subscription row. With billing on, time limits apply at once (the lifecycle job records the status
 * change later): an unpaid trial past its end and a grace period past its end are read-only; a subscription cancelled
 * at period end is gone after that end. With billing off (no platform Razorpay keys) nobody can pay, so nothing expires.
 */
export function rowAccess(r: SubRow, now: Date, billingOn: boolean): Access | null {
  const a = accessFor(r.status);
  if (!billingOn || !a) return a;
  if (r.cancel_at_period_end && r.current_period_end && r.current_period_end < now) return null;
  if (r.status === 'trial' && r.trial_ends_at && r.trial_ends_at < now && !r.provider_subscription_id) return 'read_only';
  if (r.status === 'grace' && r.grace_ends_at && r.grace_ends_at < now) return 'read_only';
  return a;
}

/** Access per app, after dependencies: an app whose dependency is not fully usable is read-only (never more locked than that). */
export function effectiveAccess(rows: SubRow[], now: Date, billingOn: boolean): Map<string, Access> {
  const own = new Map(rows.map((r) => [r.app_slug, rowAccess(r, now, billingOn)]));
  const memo = new Map<string, Access | null>();
  const eff = (slug: string, seen: Set<string> = new Set()): Access | null => {
    if (memo.has(slug)) return memo.get(slug)!;
    let a = own.get(slug) ?? null;
    if (a === 'full' && !seen.has(slug)) for (const d of appBySlug(slug)?.dependsOn ?? []) if (eff(d, new Set([...seen, slug])) !== 'full') { a = 'read_only'; break; }
    memo.set(slug, a);
    return a;
  };
  const out = new Map<string, Access>();
  for (const r of rows) { const a = eff(r.app_slug); if (a) out.set(r.app_slug, a); }
  return out;
}

const COLS = 'app_slug, status, trial_ends_at, grace_ends_at, current_period_end, cancel_at_period_end, provider_subscription_id';

/**
 * Server-side entitlement: a route of an app the workspace is not subscribed to answers 403, whatever the UI shows;
 * read-only access allows reads only. Short cache; invalidated on every subscription change.
 */
export class EntitlementGate {
  private cache = new Map<string, { at: number; rows: SubRow[] }>();
  constructor(private adminPool: Pool, private opts: { billingOn?: boolean; ttlMs?: number } = {}) {}

  private async rows(tenantId: string): Promise<SubRow[]> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < (this.opts.ttlMs ?? 10_000)) return hit.rows;
    const rows = (await this.adminPool.query<SubRow>(`SELECT ${COLS} FROM app_subscriptions WHERE tenant_id=$1`, [tenantId])).rows;
    this.cache.set(tenantId, { at: Date.now(), rows });
    return rows;
  }

  async accessMap(tenantId: string): Promise<Map<string, Access>> { return effectiveAccess(await this.rows(tenantId), new Date(), !!this.opts.billingOn); }
  async access(tenantId: string, slug: string): Promise<Access | null> { return (await this.accessMap(tenantId)).get(slug) ?? null; }

  /** Apps the workspace can see (full or read-only): the menu, and the mirror business rules read. */
  async visible(tenantId: string): Promise<Set<string>> { return new Set((await this.accessMap(tenantId)).keys()); }

  /** Full use: background work for an app (inbound WhatsApp, payment webhooks, outbound events) runs only then. */
  async has(tenantId: string, slug: string): Promise<boolean> { return (await this.access(tenantId, slug)) === 'full'; }

  invalidate(tenantId: string): void { this.cache.delete(tenantId); }

  register(app: FastifyInstance): void {
    app.addHook('preHandler', async (req) => {
      const slug = appForRoute(req.routeOptions?.url ?? '');
      if (!slug) return;
      try { await req.jwtVerify(); } catch { return; } // the route's own auth answers 401
      const access = await this.access(req.user.tid, slug);
      const name = appBySlug(slug)!.name;
      if (!access) throw new AppError(403, 'app_not_subscribed', `Add the "${name}" app first (Apps page).`);
      if (access === 'read_only' && !READ_METHODS.has(req.method))
        throw new AppError(403, 'app_read_only', `"${name}" is read-only until the subscription is renewed. Your data is safe.`);
    });
  }
}
