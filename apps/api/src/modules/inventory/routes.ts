import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant, audit } from '../common/helpers.js';
import { adjustStock } from './service.js';

const uuid = z.string().uuid();

export async function inventoryRoutes(app: FastifyInstance, pool: DataPool): Promise<void> {
  app.post('/v1/inventory/adjust', { preHandler: requirePerm('inventory.write') }, async (req) => {
    const b = z.object({
      productId: uuid,
      qty: z.coerce.number().refine((n) => n !== 0, 'qty cannot be zero').refine((n) => Math.abs(n) <= 999_999_999),
      type: z.enum(['adjustment', 'opening']).default('adjustment'),
      reason: z.string().trim().min(3).max(300)
    }).strict().parse(req.body);
    return withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'products', b.productId, 'product');
      const r = await adjustStock(c, req.user.tid, req.user.sub, b.productId, String(b.qty), b.type, b.reason);
      await audit(c, req.user.tid, req.user.sub, 'inventory.adjust', 'product', b.productId, { qty: b.qty, reason: b.reason });
      return { productId: b.productId, onHand: r.on_hand, reserved: r.reserved };
    });
  });

  app.get('/v1/inventory/:productId/movements', { preHandler: requirePerm('inventory.read') }, async (req) => {
    const { productId } = z.object({ productId: uuid }).parse(req.params);
    return { data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT movement_type, qty, ref_type, ref_id, reason, created_at FROM stock_movements
          WHERE product_id=$1 ORDER BY id DESC LIMIT 100`, [productId])).rows) };
  });
}
