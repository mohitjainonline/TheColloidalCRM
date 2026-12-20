import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { authenticate, requirePerm } from '../identity/guards.js';
import type { Marketplace } from './service.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';

const slugParam = z.object({ slug: z.string().min(1).max(40) });
const subscribeBody = z.object({ withDependencies: z.boolean().optional() }).strict().default({});

/** App Store API (under /v1/marketplace; /v1/apps/<slug>/* belongs to the gateway): list with this workspace's status, subscribe, cancel. */
export async function marketplaceRoutes(app: FastifyInstance, d: AppOpDeps & { pool: Pool; marketplace: Marketplace; onAppsAdded?: (tenantId: string, slugs: string[]) => Promise<void> }): Promise<void> {
  app.get('/v1/marketplace/apps', { preHandler: authenticate }, async (req) => {
    const tid = req.user.tid;
    const conns = await withTenant(d.pool, tid, async (c) => (await c.query<{ kind: string; n: number }>(
      `SELECT kind, count(*)::int AS n FROM connections WHERE status = 'connected' GROUP BY kind`)).rows);
    // active endpoints of Connect other tools: that app's (0 without it, or when it does not answer)
    const hooks = (await d.gate.has(tid, 'webhooks')) ? await callAppOp<{ endpoints: number }>(d, 'webhooks', 'counts', tid, {}).then((r) => r.endpoints, () => 0) : 0;
    return { data: (await d.marketplace.list(tid)).map((a) => {
      const connected = a.connectKind ? (conns.find((x) => x.kind === a.connectKind)?.n ?? 0) : a.slug === 'webhooks' ? hooks : 0;
      const installed = a.access !== null;
      return { ...a, installed, connected, needsSetup: installed && a.setup === 'connect' && connected === 0 };
    }) };
  });

  app.post('/v1/marketplace/apps/:slug/subscribe', { preHandler: requirePerm('plugin.manage') }, async (req) => {
    const { slug } = slugParam.parse(req.params);
    const r = await d.marketplace.subscribe(req.user.tid, slug, req.user.sub, subscribeBody.parse(req.body ?? {}));
    await d.onAppsAdded?.(req.user.tid, r.added).catch(() => {});   // a running 100 % coupon covers new apps too
    return { slug, ...r };
  });

  // cancelling hides the app and stops it; nothing is deleted, so subscribing again brings everything back
  app.post('/v1/marketplace/apps/:slug/cancel', { preHandler: requirePerm('plugin.manage') }, async (req) => {
    const { slug } = slugParam.parse(req.params);
    return { slug, ...(await d.marketplace.cancel(req.user.tid, slug, req.user.sub)) };
  });
}
