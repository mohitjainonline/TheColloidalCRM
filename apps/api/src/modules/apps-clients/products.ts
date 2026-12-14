import type { Pool } from '@crm/db';
import { callAppOp, type AppOpDeps } from './app-op.js';

/**
 * Where a workspace's products, price lists and prices live (N2 step 2): `tenants.settings.productsIn` = 'app' sends
 * them to the Products app container (the workspace's chosen store); anything else keeps them in core's database, as
 * before. New workspaces get 'app' when PRODUCTS_IN_NEW=app; existing ones move in step 4. Core keeps the public
 * addresses (/v1/products..., /internal/core/products..., the pricing quote, photos) and, for an 'app' workspace,
 * forwards to the app's operations, signed for that one operation (and, for a person, with their permissions).
 */
export class ProductsPlace {
  private cache = new Map<string, { app: boolean; at: number }>();
  constructor(private d: AppOpDeps & { adminPool: Pool }, private ttlMs = 10_000) {}

  /** True when this workspace's products are in the Products app. */
  async inApp(tenantId: string): Promise<boolean> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.app;
    const app = (await this.d.adminPool.query<{ p: string | null }>(`SELECT settings->>'productsIn' AS p FROM tenants WHERE id=$1`, [tenantId])).rows[0]?.p === 'app';
    this.cache.set(tenantId, { app, at: Date.now() });
    return app;
  }
  forget(tenantId: string) { this.cache.delete(tenantId); }

  /** One operation of the Products app for this workspace (userId: the person it is done for). */
  op<T>(tenantId: string, name: string, body: unknown, userId?: string | null): Promise<T> {
    return callAppOp<T>(this.d, 'products', name, tenantId, body ?? {}, userId ?? undefined);
  }
}
