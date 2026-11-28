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
  [/^\/v1\/orders\/:[^/]+\/invoice$/, 'invoices'],
  [/^\/v1\/customers\/:[^/]+\/(ledger|outstanding)$/, 'invoices'],
  [/^\/v1\/(invoices|payments)(\/|$)/, 'invoices'],
  [/^\/v1\/customers\/:[^/]+\/prices?$/, 'products'],
  [/^\/v1\/(customer-prices|price-lists|products)(\/|$)/, 'products'],
  [/^\/v1\/orders(\/|$)/, 'orders'],
  [/^\/v1\/(customers|customer-groups)(\/|$)/, 'customers']
];
export const appForRoute = (pattern: string) => ROUTES.find(([re]) => re.test(pattern))?.[1];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Server-side entitlement: a route of an app the workspace is not subscribed to answers 403, whatever the UI shows;
 * a lapsed (read_only) subscription allows reads only. Short cache; invalidated on every subscription change.
 */
export class EntitlementGate {
  private cache = new Map<string, { at: number; subs: Map<string, SubStatus> }>();
  constructor(private adminPool: Pool, private ttlMs = 10_000) {}

  async statuses(tenantId: string): Promise<Map<string, SubStatus>> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.subs;
    const r = await this.adminPool.query<{ app_slug: string; status: SubStatus }>('SELECT app_slug, status FROM app_subscriptions WHERE tenant_id=$1', [tenantId]);
    const subs = new Map(r.rows.map((x) => [x.app_slug, x.status]));
    this.cache.set(tenantId, { at: Date.now(), subs });
    return subs;
  }

  async access(tenantId: string, slug: string): Promise<Access | null> { return accessFor((await this.statuses(tenantId)).get(slug)); }

  /** Apps the workspace can see (full or read-only): the menu, and the mirror business rules read. */
  async visible(tenantId: string): Promise<Set<string>> {
    return new Set([...(await this.statuses(tenantId))].filter(([, s]) => accessFor(s)).map(([slug]) => slug));
  }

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
