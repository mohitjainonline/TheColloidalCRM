import type { Pool } from '@crm/db';
import { callAppOp, type AppOpDeps } from './app-op.js';

/**
 * Where a workspace's customers live (N2 step 3): `tenants.settings.customersIn` = 'app' (together with productsIn =
 * 'app': a customer's price list is a Products app list) sends customers and groups to the Customers app container
 * (the workspace's chosen store); anything else keeps them in core's database, as before. New workspaces get both when
 * MASTER_DATA_IN_NEW=app; existing ones move in step 4. Core keeps the public addresses (/v1/customers...,
 * /v1/customer-groups, /internal/core/customers...) and, for an 'app' workspace, forwards to the app's operations,
 * signed for that one operation and, for a person, with their user id and permissions: the app applies the role scope.
 */
export class CustomersPlace {
  private cache = new Map<string, { app: boolean; at: number }>();
  constructor(private d: AppOpDeps & { adminPool: Pool }, private ttlMs = 10_000) {}

  /** True when this workspace's customers are in the Customers app. */
  async inApp(tenantId: string): Promise<boolean> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.app;
    const r = (await this.d.adminPool.query<{ c: string | null; p: string | null }>(`SELECT settings->>'customersIn' AS c, settings->>'productsIn' AS p FROM tenants WHERE id=$1`, [tenantId])).rows[0];
    const app = r?.c === 'app' && r?.p === 'app';
    this.cache.set(tenantId, { app, at: Date.now() });
    return app;
  }
  forget(tenantId: string) { this.cache.delete(tenantId); }

  /** One operation of the Customers app for this workspace (userId: the person it is done for; their scope applies). */
  op<T>(tenantId: string, name: string, body: unknown, userId?: string | null): Promise<T> {
    return callAppOp<T>(this.d, 'customers', name, tenantId, body ?? {}, userId ?? undefined);
  }
}
