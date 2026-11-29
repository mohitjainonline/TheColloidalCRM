import { HttpError, type Db } from '@crm/app-sdk';
import { id, inList, now } from './common.js';
import { formatScaled, parseScaled } from './money.js';

/**
 * Stock rules (same as core had). inv_stock_levels is a projection, inv_stock_movements the audit trail.
 * Every change is one guarded UPDATE, so concurrent orders cannot oversell.  available = on_hand - reserved.
 * Products come from core; a level row is created the first time a product is seen (product.created or first use).
 */
type Ref = { type: string; id: string | null };

export async function ensureLevel(db: Db, productId: string): Promise<void> {
  if ((await db.query('SELECT 1 AS x FROM inv_stock_levels WHERE product_id = $1', [productId])).length) return;
  try { await db.execute('INSERT INTO inv_stock_levels (product_id, on_hand, reserved, updated_at) VALUES ($1, 0, 0, $2)', [productId, now()]); }
  catch (e) { if ((e as { code?: string }).code !== '23505') throw e; }   // created at the same moment elsewhere
}

async function movement(db: Db, productId: string, type: string, qty: string, ref: Ref, reason?: string, userId?: string | null) {
  await db.execute(
    'INSERT INTO inv_stock_movements (id, product_id, movement_type, qty, ref_type, ref_id, reason, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [id(), productId, type, qty, ref.type, ref.id, reason ?? null, userId ?? null, now()]);
}

export async function reserveStock(db: Db, productId: string, qty: string, allowBackorder: boolean, ref: Ref, sku: string): Promise<void> {
  await ensureLevel(db, productId);
  const n = await db.execute(
    `UPDATE inv_stock_levels SET reserved = reserved + $2::numeric, updated_at = $4
      WHERE product_id = $1 AND ($3 OR on_hand - reserved >= $2::numeric)`, [productId, qty, allowBackorder, now()]);
  if (!n) throw new HttpError(409, 'insufficient_stock', `Insufficient stock for ${sku}`);
  await movement(db, productId, 'reserve', qty, ref);
}

/** What is still held for an order, per product, from the movement log. */
async function heldFor(db: Db, orderId: string): Promise<{ product_id: string; held: string }[]> {
  return db.query(
    `SELECT product_id, SUM(CASE movement_type WHEN 'reserve' THEN qty WHEN 'release' THEN -qty END)::text AS held
       FROM inv_stock_movements WHERE ref_type = 'order' AND ref_id = $1 AND movement_type IN ('reserve', 'release')
      GROUP BY product_id HAVING SUM(CASE movement_type WHEN 'reserve' THEN qty WHEN 'release' THEN -qty END) > 0
      ORDER BY product_id`, [orderId]);
}

export async function releaseOrderStock(db: Db, orderId: string): Promise<void> {
  for (const h of await heldFor(db, orderId)) {
    await db.execute('UPDATE inv_stock_levels SET reserved = reserved - $2::numeric, updated_at = $3 WHERE product_id = $1', [h.product_id, h.held, now()]);
    await movement(db, h.product_id, 'release', h.held, { type: 'order', id: orderId });
  }
}

/** Dispatch: the reservation becomes a real stock-out. */
export async function consumeOrderStock(db: Db, orderId: string): Promise<void> {
  for (const h of await heldFor(db, orderId)) {
    await db.execute('UPDATE inv_stock_levels SET reserved = reserved - $2::numeric, on_hand = on_hand - $2::numeric, updated_at = $3 WHERE product_id = $1', [h.product_id, h.held, now()]);
    await movement(db, h.product_id, 'release', h.held, { type: 'order', id: orderId });
    await movement(db, h.product_id, 'sale', `-${h.held}`, { type: 'order', id: orderId });
  }
}

export async function adjustStock(db: Db, userId: string | null, productId: string, delta: string, type: 'adjustment' | 'opening', reason: string) {
  await ensureLevel(db, productId);
  const n = await db.execute(
    'UPDATE inv_stock_levels SET on_hand = on_hand + $2::numeric, updated_at = $3 WHERE product_id = $1 AND on_hand + $2::numeric >= reserved', [productId, delta, now()]);
  if (!n) throw new HttpError(409, 'would_break_reservations', 'Adjustment would drop stock below what is reserved for open orders');
  await movement(db, productId, type, delta, { type: 'manual', id: null }, reason, userId);
  return level(db, productId);
}

export async function level(db: Db, productId: string) {
  const r = (await db.query<{ on_hand: string; reserved: string }>('SELECT on_hand::text, reserved::text FROM inv_stock_levels WHERE product_id = $1', [productId]))[0];
  const onHand = r?.on_hand ?? '0.000', reserved = r?.reserved ?? '0.000';
  return { productId, onHand, reserved, available: formatScaled(parseScaled(onHand, 3) - parseScaled(reserved, 3), 3) };
}

/** Levels of many products at once (missing rows read as zero). */
export async function levels(db: Db, productIds: string[]) {
  const out = new Map<string, { onHand: string; reserved: string; available: string }>();
  if (!productIds.length) return out;
  const rows = await db.query<{ product_id: string; on_hand: string; reserved: string }>(`SELECT product_id, on_hand::text, reserved::text FROM inv_stock_levels WHERE product_id IN (${inList(productIds.length)})`, productIds);
  for (const r of rows) out.set(r.product_id, { onHand: r.on_hand, reserved: r.reserved, available: formatScaled(parseScaled(r.on_hand, 3) - parseScaled(r.reserved, 3), 3) });
  return out;
}

export async function movements(db: Db, productId: string, limit = 100) {
  return db.query('SELECT id, movement_type, qty, ref_type, ref_id, reason, created_by, created_at FROM inv_stock_movements WHERE product_id = $1 ORDER BY created_at DESC, id DESC LIMIT ' + Math.min(500, Math.max(1, limit)), [productId]);
}
