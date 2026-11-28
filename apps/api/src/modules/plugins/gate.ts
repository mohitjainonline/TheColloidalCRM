import type { FastifyInstance } from 'fastify';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { enabledPlugins, pluginBySlug } from './catalog.js';

/** Route patterns that belong to an app. Everything else is core. */
const GATES: [RegExp, string][] = [
  [/^\/v1\/inventory(\/|$)/, 'inventory'],
  [/^\/v1\/(whatsapp|conversations)(\/|$)/, 'whatsapp'],
  [/^\/v1\/ai(\/|$)/, 'ai'],
  [/^\/v1\/customers\/:[^/]+\/ai(\/|$)/, 'ai'],
  [/^\/v1\/webhooks(\/|$)/, 'webhooks'],
  [/^\/v1\/invoices\/:[^/]+\/payment-(link|requests)$/, 'payments']
];
export const pluginForRoute = (pattern: string) => GATES.find(([re]) => re.test(pattern))?.[1];

export class PluginGate {
  private cache = new Map<string, { at: number; set: Set<string> }>();
  constructor(private adminPool: Pool, private ttlMs = 10_000) {}

  async enabled(tenantId: string): Promise<Set<string>> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.set;
    const r = await this.adminPool.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id=$1', [tenantId]);
    const set = enabledPlugins(r.rows[0]?.settings);
    this.cache.set(tenantId, { at: Date.now(), set });
    return set;
  }
  async has(tenantId: string, slug: string): Promise<boolean> { return (await this.enabled(tenantId)).has(slug); }
  invalidate(tenantId: string): void { this.cache.delete(tenantId); }

  /** Server-side rule: a route of an app that is not added answers 403, whatever the UI shows. */
  register(app: FastifyInstance): void {
    app.addHook('preHandler', async (req) => {
      const slug = pluginForRoute(req.routeOptions?.url ?? '');
      if (!slug) return;
      try { await req.jwtVerify(); } catch { return; } // the route's own auth answers 401
      if (!(await this.has(req.user.tid, slug))) throw new AppError(403, 'plugin_not_installed', `Add the "${pluginBySlug(slug)!.name}" app first (Apps page).`);
    });
  }
}
