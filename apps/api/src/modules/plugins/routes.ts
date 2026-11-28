import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { SecretVault, notFound } from '@crm/shared';
import { requirePerm, authenticate } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { syncMirror } from '../datastore/sync.js';
import type { TestHooks } from '../datastore/postgres.js';
import { PLUGINS, enabledPlugins, pluginBySlug } from './catalog.js';
import type { PluginGate } from './gate.js';

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const profileBody = z.object({
  legalName: z.string().trim().min(2).max(120).optional(),
  displayName: z.string().trim().min(1).max(120).nullable().optional(),
  gstin: z.string().trim().toUpperCase().regex(GSTIN, 'Enter the 15-character GSTIN, for example 27ABCDE1234F1Z5').nullable().optional(),
  stateCode: z.string().regex(/^\d{2}$/, 'Two-digit GST state code, for example 27').nullable().optional(),
  state: z.string().trim().max(60).nullable().optional(),
  address: z.object({
    line1: z.string().trim().max(120).optional(), line2: z.string().trim().max(120).optional(),
    city: z.string().trim().max(60).optional(), pincode: z.string().trim().max(10).optional()
  }).strict().nullable().optional()
}).strict().refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export async function workspaceRoutes(app: FastifyInstance, d: { pool: Pool; adminPool: Pool; data: DataPool; vault: SecretVault; gate: PluginGate; hooks?: TestHooks }): Promise<void> {
  const sync = (tid: string) => syncMirror({ adminPool: d.adminPool, vault: d.vault, hooks: d.hooks }, tid);
  const COLS = 'legal_name, display_name, gstin, state, address, settings';
  const snapshot = async (tid: string) => (await d.adminPool.query(`SELECT ${COLS} FROM tenants WHERE id=$1`, [tid])).rows[0]!;
  const restore = (tid: string, b: Record<string, unknown>) => d.adminPool.query(
    `UPDATE tenants SET legal_name=$2, display_name=$3, gstin=$4, state=$5, address=$6, settings=$7 WHERE id=$1`,
    [tid, b.legal_name, b.display_name, b.gstin, b.state, b.address === null ? null : JSON.stringify(b.address), JSON.stringify(b.settings)]);
  /** Change the platform copy, then the copy in the customer's database. If the second step fails, undo the first: the copies never differ. */
  const changeAndSync = async (tid: string, change: () => Promise<void>) => {
    const before = await snapshot(tid);
    await change();
    d.gate.invalidate(tid);
    try { await sync(tid); } catch (e) { await restore(tid, before); d.gate.invalidate(tid); throw e; }
  };

  // ------------------------------------------------------------------ apps
  app.get('/v1/plugins', { preHandler: authenticate }, async (req) => {
    const on = await d.gate.enabled(req.user.tid);
    const conns = await withTenant(d.pool, req.user.tid, async (c) => (await c.query<{ kind: string; n: number }>(
      `SELECT kind, count(*)::int AS n FROM connections WHERE status = 'connected' GROUP BY kind`)).rows);
    const hooks = await withTenant(d.pool, req.user.tid, async (c) => Number((await c.query(`SELECT count(*) FROM webhook_endpoints WHERE active`)).rows[0].count));
    return { data: PLUGINS.map((p) => {
      const connected = p.connectKind ? (conns.find((x) => x.kind === p.connectKind)?.n ?? 0) : p.slug === 'webhooks' ? hooks : 0;
      const installed = on.has(p.slug);
      return { ...p, installed, connected, needsSetup: installed && p.setup === 'connect' && connected === 0 };
    }) };
  });

  const toggle = (install: boolean) => async (req: { user: { tid: string; sub: string }; params: unknown }) => {
    const { slug } = z.object({ slug: z.string() }).parse(req.params);
    if (!pluginBySlug(slug)) throw notFound('App not found');
    const tid = req.user.tid;
    const cur = (await d.adminPool.query<{ settings: unknown }>('SELECT settings FROM tenants WHERE id=$1', [tid])).rows[0]!;
    const set = enabledPlugins(cur.settings);
    if (install) set.add(slug); else set.delete(slug);
    const list = PLUGINS.map((x) => x.slug).filter((s) => set.has(s));
    // business rules read the app list from the copy in the customer's own database, so both copies change together
    await changeAndSync(tid, async () => { await d.adminPool.query(`UPDATE tenants SET settings = jsonb_set(COALESCE(settings,'{}'::jsonb), '{plugins}', $2::jsonb), updated_at = now() WHERE id=$1`, [tid, JSON.stringify(list)]); });
    await withTenant(d.pool, tid, (c) => audit(c, tid, req.user.sub, install ? 'plugin.install' : 'plugin.uninstall', 'plugin', null, { slug }));
    return { slug, installed: install, plugins: list };
  };
  app.post('/v1/plugins/:slug/install', { preHandler: requirePerm('plugin.manage') }, toggle(true));
  // turning an app off hides it and stops it; nothing is deleted, so turning it on again brings everything back
  app.post('/v1/plugins/:slug/uninstall', { preHandler: requirePerm('plugin.manage') }, toggle(false));

  // ------------------------------------------------------------------ business profile
  const readProfile = async (tid: string) => {
    const t = (await d.adminPool.query(`SELECT legal_name, display_name, gstin, state, address, settings FROM tenants WHERE id=$1`, [tid])).rows[0]!;
    return { legalName: t.legal_name as string, displayName: t.display_name as string | null, gstin: t.gstin as string | null, state: t.state as string | null,
      stateCode: (t.settings?.stateCode ?? null) as string | null, address: t.address ?? null };
  };
  app.get('/v1/business-profile', { preHandler: authenticate }, async (req) => readProfile(req.user.tid));
  app.patch('/v1/business-profile', { preHandler: requirePerm('settings.manage') }, async (req) => {
    const b = profileBody.parse(req.body); const tid = req.user.tid;
    const sets: string[] = []; const vals: unknown[] = [tid];
    const add = (col: string, v: unknown, json = false) => { vals.push(json ? JSON.stringify(v) : v); sets.push(`${col}=$${vals.length}${json ? '::jsonb' : ''}`); };
    if (b.legalName !== undefined) add('legal_name', b.legalName);
    if (b.displayName !== undefined) add('display_name', b.displayName);
    if (b.gstin !== undefined) add('gstin', b.gstin);
    if (b.state !== undefined) add('state', b.state);
    if (b.address !== undefined) add('address', b.address, true);
    if (b.stateCode !== undefined) {
      vals.push(b.stateCode);
      const n = vals.length;
      sets.push(`settings = CASE WHEN $${n}::text IS NULL THEN COALESCE(settings,'{}'::jsonb) - 'stateCode' ELSE jsonb_set(COALESCE(settings,'{}'::jsonb), '{stateCode}', to_jsonb($${n}::text)) END`);
    }
    await changeAndSync(tid, async () => { await d.adminPool.query(`UPDATE tenants SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals); });
    await withTenant(d.pool, tid, (c) => audit(c, tid, req.user.sub, 'business_profile.update', 'tenant', tid, { fields: Object.keys(b) }));
    return readProfile(tid);
  });

  // ------------------------------------------------------------------ what the app shell needs in one call
  app.get('/v1/workspace', { preHandler: authenticate }, async (req) => {
    const tid = req.user.tid;
    const [t, plugins, store] = await Promise.all([
      readProfile(tid), d.gate.enabled(tid),
      d.adminPool.query<{ status: string }>(`SELECT status FROM data_stores WHERE tenant_id=$1 AND status <> 'disconnected'`, [tid])
    ]);
    let counts: { customers: number; products: number; orders: number; invoices: number } | null = null;
    try { // a customer database that is down must not break the whole app shell
      counts = await withTenant(d.data, tid, async (c) => (await c.query(
        `SELECT (SELECT count(*)::int FROM (SELECT 1 FROM customers WHERE deleted_at IS NULL LIMIT 1000) a) AS customers,
                (SELECT count(*)::int FROM (SELECT 1 FROM products WHERE deleted_at IS NULL LIMIT 1000) b) AS products,
                (SELECT count(*)::int FROM (SELECT 1 FROM orders LIMIT 1000) c) AS orders,
                (SELECT count(*)::int FROM (SELECT 1 FROM invoices LIMIT 1000) d) AS invoices`)).rows[0]);
    } catch { counts = null; }
    return {
      name: t.displayName ?? t.legalName, plugins: PLUGINS.filter((p) => plugins.has(p.slug)).map((p) => p.slug),
      profileComplete: !!(t.legalName && (t.gstin || t.stateCode)),
      dataStore: { connected: store.rows.length > 0, status: store.rows[0]?.status ?? null },
      counts, dataUnavailable: counts === null
    };
  });
}
