import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { SecretVault } from '@crm/shared';
import { requirePerm, authenticate } from '../identity/guards.js';
import { audit } from '../common/helpers.js';
import { syncMirror } from '../datastore/sync.js';
import type { TestHooks } from '../datastore/postgres.js';
import { APPS } from '../marketplace/registry.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import type { Inventory } from '../apps-clients/inventory.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { CustomersPlace } from '../apps-clients/customers.js';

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

export async function workspaceRoutes(app: FastifyInstance, d: { pool: Pool; adminPool: Pool; data: DataPool; vault: SecretVault; gate: EntitlementGate; hooks?: TestHooks; inventory: Pick<Inventory, 'counts'>; products?: ProductsPlace; customers?: CustomersPlace }): Promise<void> {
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
    const [t, visible, store] = await Promise.all([
      readProfile(tid), d.gate.visible(tid),
      d.adminPool.query<{ status: string }>(`SELECT status FROM data_stores WHERE tenant_id=$1 AND app_slug IS NULL AND kind = 'byodb' AND status <> 'disconnected'`, [tid])
    ]);
    const counts = await workspaceCounts(d, tid, visible);
    return {
      name: t.displayName ?? t.legalName, apps: APPS.filter((p) => visible.has(p.slug)).map((p) => p.slug),
      profileComplete: !!(t.legalName && (t.gstin || t.stateCode)),
      dataStore: { connected: store.rows.length > 0, status: store.rows[0]?.status ?? null },
      counts, dataUnavailable: counts === null
    };
  });
}

export type WorkspaceCounts = { customers: number; products: number; orders: number; invoices: number };
/** A business's counts (capped at 1000), where each kind of data lives; null when its database does not answer
 *  (a customer database that is down must not break the app shell or the setup checklist). */
export async function workspaceCounts(d: { data: DataPool; inventory: Pick<Inventory, 'counts'>; products?: ProductsPlace; customers?: CustomersPlace }, tid: string, visible: Set<string>): Promise<WorkspaceCounts | null> {
  try {
    const [core, sales] = await Promise.all([
      withTenant(d.data, tid, async (c) => (await c.query<{ customers: number; products: number }>(
        `SELECT (SELECT count(*)::int FROM (SELECT 1 FROM customers WHERE deleted_at IS NULL LIMIT 1000) a) AS customers,
                (SELECT count(*)::int FROM (SELECT 1 FROM products WHERE deleted_at IS NULL LIMIT 1000) b) AS products`)).rows[0]!),
      // orders and invoices: the Inventory app, when the workspace has it (and it answers)
      visible.has('inventory') ? d.inventory.counts(tid).catch(() => ({ orders: 0, invoices: 0 })) : { orders: 0, invoices: 0 }
    ]);
    // N2: counted where they are (the Customers / Products apps for a workspace whose data is there)
    if (d.customers && visible.has('customers') && (await d.customers.inApp(tid))) core.customers = await d.customers.op<{ customers: number }>(tid, 'count', {}).then((r) => Math.min(r.customers, 1000), () => 0);
    if (d.products && visible.has('products') && (await d.products.inApp(tid))) core.products = await d.products.op<{ products: number }>(tid, 'count', {}).then((r) => Math.min(r.products, 1000), () => 0);
    return { ...core, ...sales };
  } catch { return null; }
}
