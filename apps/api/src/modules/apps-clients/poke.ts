import type { Pool } from '@crm/db';
import { callAppOp, type AppOpDeps } from './app-op.js';

/**
 * Core's worker asks an app to do its regular work (send what is due) for each workspace that has the app in full use.
 * One workspace failing (its database, the app restarting) never stops the others; the next tick tries again.
 */
export async function pokeApp(d: AppOpDeps & { adminPool: Pool }, slug: string, op: string): Promise<number> {
  const tenants = (await d.adminPool.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM app_subscriptions WHERE app_slug = $1 AND status <> 'cancelled'`, [slug])).rows.map((r) => r.tenant_id);
  let n = 0;
  for (const tid of tenants) {
    try { if (await d.gate.has(tid, slug)) { await callAppOp(d, slug, op, tid, {}); n++; } }
    catch { /* not reachable now: next tick */ }
  }
  return n;
}
