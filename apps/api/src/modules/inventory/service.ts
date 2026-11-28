import type { PoolClient } from 'pg';
import { AppError } from '@crm/shared';

/**
 * Stock rules. stock_levels is a projection, stock_movements is the audit trail.
 * All updates are single atomic UPDATEs with guards, so concurrent orders can't oversell.
 *   reserved  = held for confirmed orders;  available = on_hand - reserved
 * Must run inside withTenant().
 */
type Ref = { type: string; id: string };

export async function reserveStock(c: PoolClient, tenantId: string, productId: string, qty: string, allowBackorder: boolean, ref: Ref, sku: string): Promise<void> {
  const r = await c.query(
    `UPDATE stock_levels SET reserved = reserved + $3::numeric
      WHERE tenant_id=$1 AND product_id=$2 AND ($4 OR on_hand - reserved >= $3::numeric) RETURNING product_id`,
    [tenantId, productId, qty, allowBackorder]);
  if (!r.rowCount) throw new AppError(409, 'insufficient_stock', `Insufficient stock for ${sku}`);
  await movement(c, tenantId, productId, 'reserve', qty, ref);
}

/** Amount currently held for this order per product, derived from the movement log (robust to later product edits). */
async function heldFor(c: PoolClient, orderId: string): Promise<{ product_id: string; held: string }[]> {
  return (await c.query(
    `SELECT product_id, SUM(CASE movement_type WHEN 'reserve' THEN qty WHEN 'release' THEN -qty END)::text AS held
       FROM stock_movements WHERE ref_type='order' AND ref_id=$1 AND movement_type IN ('reserve','release')
      GROUP BY product_id HAVING SUM(CASE movement_type WHEN 'reserve' THEN qty WHEN 'release' THEN -qty END) > 0
      ORDER BY product_id`, [orderId])).rows;
}

export async function releaseOrderStock(c: PoolClient, tenantId: string, orderId: string): Promise<void> {
  for (const h of await heldFor(c, orderId)) {
    await c.query('UPDATE stock_levels SET reserved = reserved - $3::numeric WHERE tenant_id=$1 AND product_id=$2', [tenantId, h.product_id, h.held]);
    await movement(c, tenantId, h.product_id, 'release', h.held, { type: 'order', id: orderId });
  }
}

/** Dispatch: held reservation becomes a real stock-out. */
export async function consumeOrderStock(c: PoolClient, tenantId: string, orderId: string): Promise<void> {
  for (const h of await heldFor(c, orderId)) {
    await c.query('UPDATE stock_levels SET reserved = reserved - $3::numeric, on_hand = on_hand - $3::numeric WHERE tenant_id=$1 AND product_id=$2', [tenantId, h.product_id, h.held]);
    await movement(c, tenantId, h.product_id, 'release', h.held, { type: 'order', id: orderId });
    await movement(c, tenantId, h.product_id, 'sale', `-${h.held}`, { type: 'order', id: orderId });
  }
}

export async function adjustStock(c: PoolClient, tenantId: string, userId: string, productId: string, delta: string, type: 'adjustment' | 'opening', reason: string) {
  const r = await c.query<{ on_hand: string; reserved: string }>(
    `UPDATE stock_levels SET on_hand = on_hand + $3::numeric
      WHERE tenant_id=$1 AND product_id=$2 AND on_hand + $3::numeric >= reserved
      RETURNING on_hand::text, reserved::text`, [tenantId, productId, delta]);
  if (!r.rowCount) {
    const exists = await c.query('SELECT 1 FROM stock_levels WHERE product_id=$1', [productId]);
    if (!exists.rowCount) throw new AppError(404, 'not_found', 'Product not found');
    throw new AppError(409, 'would_break_reservations', 'Adjustment would drop stock below what is reserved for open orders');
  }
  await movement(c, tenantId, productId, type, delta, { type: 'manual', id: null }, reason, userId);
  return r.rows[0]!;
}

async function movement(c: PoolClient, tenantId: string, productId: string, type: string, qty: string, ref: { type: string; id: string | null }, reason?: string, userId?: string) {
  await c.query(
    `INSERT INTO stock_movements (tenant_id, product_id, movement_type, qty, ref_type, ref_id, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, productId, type, qty, ref.type, ref.id, reason ?? null, userId ?? null]);
}
