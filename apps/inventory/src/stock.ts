import { HttpError, type Records } from '@crm/app-sdk';
import { id, now, pick } from './common.js';
import { formatScaled, parseScaled } from './money.js';

/**
 * Stock rules (same as core had). stock_levels is a projection, stock_movements the audit trail. Every change reads
 * the level under a row lock (the single writer on a Sheet), checks the rule, then writes, so concurrent orders cannot
 * oversell.  available = on_hand - reserved.  Products come from core; a level row is created the first time a product
 * is seen (product.created or first use).
 */
type Ref = { type: string; id: string | null };
const q3 = (v: unknown) => parseScaled(String(v ?? '0'), 3);
const f3 = (n: bigint) => formatScaled(n, 3);

export async function ensureLevel(rec: Records, productId: string): Promise<void> {
  await rec.insertIfAbsent('stock_levels', { product_id: productId, on_hand: '0.000', reserved: '0.000', updated_at: now() });
}

async function movement(rec: Records, productId: string, type: string, qty: string, ref: Ref, reason?: string, userId?: string | null) {
  await rec.insert('stock_movements', { id: id(), product_id: productId, movement_type: type, qty, ref_type: ref.type, ref_id: ref.id, reason: reason ?? null, created_by: userId ?? null, created_at: now() });
}
const lockedLevel = async (rec: Records, productId: string) => {
  await ensureLevel(rec, productId);
  const l = (await rec.get('stock_levels', productId, { forUpdate: true }))!;
  return { onHand: q3(l.on_hand), reserved: q3(l.reserved) };
};

export async function reserveStock(rec: Records, productId: string, qty: string, allowBackorder: boolean, ref: Ref, sku: string): Promise<void> {
  const l = await lockedLevel(rec, productId);
  const want = q3(qty);
  if (!allowBackorder && l.onHand - l.reserved < want) throw new HttpError(409, 'insufficient_stock', `Insufficient stock for ${sku}`);
  await rec.update('stock_levels', { product_id: productId }, { reserved: f3(l.reserved + want), updated_at: now() });
  await movement(rec, productId, 'reserve', f3(want), ref);
}

/** What is still held for an order, per product, from the movement log (product order = lock order). */
async function heldFor(rec: Records, orderId: string): Promise<{ product_id: string; held: bigint }[]> {
  const rows = await rec.find('stock_movements', { ref_type: 'order', ref_id: orderId, movement_type: { in: ['reserve', 'release'] } });
  const by = new Map<string, bigint>();
  for (const r of rows) by.set(r.product_id as string, (by.get(r.product_id as string) ?? 0n) + (r.movement_type === 'reserve' ? q3(r.qty) : -q3(r.qty)));
  return [...by].filter(([, h]) => h > 0n).sort(([a], [b]) => a.localeCompare(b)).map(([product_id, held]) => ({ product_id, held }));
}

export async function releaseOrderStock(rec: Records, orderId: string): Promise<void> {
  for (const h of await heldFor(rec, orderId)) {
    const l = await lockedLevel(rec, h.product_id);
    await rec.update('stock_levels', { product_id: h.product_id }, { reserved: f3(l.reserved - h.held), updated_at: now() });
    await movement(rec, h.product_id, 'release', f3(h.held), { type: 'order', id: orderId });
  }
}

/** Dispatch: the reservation becomes a real stock-out. */
export async function consumeOrderStock(rec: Records, orderId: string): Promise<void> {
  for (const h of await heldFor(rec, orderId)) {
    const l = await lockedLevel(rec, h.product_id);
    await rec.update('stock_levels', { product_id: h.product_id }, { reserved: f3(l.reserved - h.held), on_hand: f3(l.onHand - h.held), updated_at: now() });
    await movement(rec, h.product_id, 'release', f3(h.held), { type: 'order', id: orderId });
    await movement(rec, h.product_id, 'sale', f3(-h.held), { type: 'order', id: orderId });
  }
}

export async function adjustStock(rec: Records, userId: string | null, productId: string, delta: string, type: 'adjustment' | 'opening', reason: string) {
  const l = await lockedLevel(rec, productId);
  const d = q3(delta);
  if (l.onHand + d < l.reserved) throw new HttpError(409, 'would_break_reservations', 'Adjustment would drop stock below what is reserved for open orders');
  await rec.update('stock_levels', { product_id: productId }, { on_hand: f3(l.onHand + d), updated_at: now() });
  await movement(rec, productId, type, f3(d), { type: 'manual', id: null }, reason, userId);
  return level(rec, productId);
}

const view = (productId: string, onHand: bigint, reserved: bigint) => ({ productId, onHand: f3(onHand), reserved: f3(reserved), available: f3(onHand - reserved) });

export async function level(rec: Records, productId: string) {
  const r = await rec.get('stock_levels', productId);
  return view(productId, q3(r?.on_hand), q3(r?.reserved));
}

/** Levels of many products at once (missing rows read as zero). */
export async function levels(rec: Records, productIds: string[]) {
  const out = new Map<string, { onHand: string; reserved: string; available: string }>();
  if (!productIds.length) return out;
  for (const r of await rec.find('stock_levels', { product_id: { in: productIds } })) {
    const { onHand, reserved, available } = view(r.product_id as string, q3(r.on_hand), q3(r.reserved));
    out.set(r.product_id as string, { onHand, reserved, available });
  }
  return out;
}

export async function movements(rec: Records, productId: string, limit = 100) {
  return (await rec.find('stock_movements', { product_id: productId }, { orderBy: [['created_at', 'desc'], ['id', 'desc']], limit: Math.min(500, Math.max(1, limit)) }))
    .map((r) => pick(r, ['id', 'movement_type', 'qty', 'ref_type', 'ref_id', 'reason', 'created_by', 'created_at']));
}
