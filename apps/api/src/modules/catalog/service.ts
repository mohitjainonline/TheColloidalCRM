import type { PoolClient } from 'pg';
import { z } from 'zod';
import { audit, buildUpdate, found } from '../common/helpers.js';

/**
 * Products: master data that stays in core (decided 2026-11-28, like Customers) so every module and app can use it.
 * Core's routes, core modules and container apps (/internal/core/products) all go through these functions; every change is
 * announced as product.created / product.updated / product.deleted in the same transaction (outbox -> webhooks, app bus).
 */
const money = z.coerce.number().min(0).max(999_999_999_999);
const qty = z.coerce.number().positive().max(999_999_999);

const fields = {
  name: z.string().trim().min(1).max(250),
  description: z.string().max(5000).nullable(),
  category: z.string().trim().max(100).nullable(),
  brand: z.string().trim().max(100).nullable(),
  barcode: z.string().trim().max(64).nullable(),
  uom: z.string().trim().min(1).max(20),
  hsnSac: z.string().trim().regex(/^\d{4,8}$/, 'HSN/SAC must be 4-8 digits').nullable(),
  taxRate: z.coerce.number().min(0).max(100),
  mrp: money.nullable(),
  basePrice: money,
  priceIncludesTax: z.boolean(),
  minOrderQty: qty,
  qtyMultiple: qty.nullable(),
  trackStock: z.boolean(),
  isActive: z.boolean()
};
export const createProductSchema = z.object({ sku: z.string().trim().min(1).max(64), ...fields }).partial().required({ sku: true, name: true, basePrice: true });
export const patchProductSchema = z.object(fields).partial().strict();
export type CreateProduct = z.infer<typeof createProductSchema>;
export type PatchProduct = z.infer<typeof patchProductSchema>;

const COLS = { name: 'name', description: 'description', category: 'category', brand: 'brand', barcode: 'barcode', uom: 'uom',
  hsnSac: 'hsn_sac', taxRate: 'tax_rate', mrp: 'mrp', basePrice: 'base_price', priceIncludesTax: 'price_includes_tax',
  minOrderQty: 'min_order_qty', qtyMultiple: 'qty_multiple', trackStock: 'track_stock', isActive: 'is_active' };

const BASE = `p.id, p.sku, p.name, p.description, p.category, p.brand, p.barcode, p.uom, p.hsn_sac, p.tax_rate, p.mrp, p.base_price,
  p.price_includes_tax, p.min_order_qty, p.qty_multiple, p.track_stock, p.is_active`;
/** Product rows never include customer-specific prices (those come from a quote). Stock columns belong to Inventory. */
const WITH_STOCK = `${BASE}, COALESCE(s.on_hand,0) AS on_hand, COALESCE(s.reserved,0) AS reserved, COALESCE(s.on_hand - s.reserved,0) AS available`;
const FROM = 'FROM products p LEFT JOIN stock_levels s ON s.product_id=p.id AND s.tenant_id=p.tenant_id';

export interface Actor { userId: string | null; app?: string }
export interface ProductQuery { q?: string; active?: boolean; ids?: string[]; skus?: string[]; limit: number; offset: number; withStock?: boolean }

async function emit(c: PoolClient, tenantId: string, type: string, id: string, extra: object) {
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,$2,$3,$4)`, [tenantId, type, id, JSON.stringify({ productId: id, ...extra })]);
}
const summary = (r: { sku: string; name: string; base_price: string; tax_rate: string; is_active: boolean }) =>
  ({ sku: r.sku, name: r.name, basePrice: r.base_price, taxRate: r.tax_rate, isActive: r.is_active });

export async function listProducts(c: PoolClient, q: ProductQuery) {
  // the search text is matched literally: % and _ typed by someone are not wildcards
  const term = q.q == null ? null : q.q.replace(/[\\%_]/g, (m) => '\\' + m);
  const vals: unknown[] = [term, q.active ?? null, q.limit, q.offset];
  let extra = '';
  if (q.ids) { vals.push(q.ids); extra += ` AND p.id = ANY($${vals.length}::uuid[])`; }
  // SKUs as people type them: any case
  if (q.skus) { vals.push(q.skus.map((x) => x.toLowerCase())); extra += ` AND lower(p.sku) = ANY($${vals.length}::text[])`; }
  return (await c.query(
    `SELECT ${q.withStock === false ? BASE : WITH_STOCK} ${FROM}
      WHERE p.deleted_at IS NULL
        AND ($1::text IS NULL OR p.name ILIKE '%' || $1 || '%' ESCAPE '\\' OR p.sku ILIKE $1 || '%' ESCAPE '\\')
        AND ($2::boolean IS NULL OR p.is_active=$2)${extra}
      ORDER BY p.name LIMIT $3 OFFSET $4`, vals)).rows;
}

export async function getProduct(c: PoolClient, id: string, withStock = true) {
  return found((await c.query(`SELECT ${withStock ? WITH_STOCK : BASE} ${FROM} WHERE p.id=$1 AND p.deleted_at IS NULL`, [id])).rows[0], 'Product');
}

export async function createProduct(c: PoolClient, tenantId: string, b: CreateProduct, actor: Actor, withStock = true) {
  const p = (await c.query<{ id: string }>(
    `INSERT INTO products (tenant_id, sku, name, description, category, brand, barcode, uom, hsn_sac, tax_rate, mrp, base_price,
                           price_includes_tax, min_order_qty, qty_multiple, track_stock, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,'pcs'),$9,COALESCE($10,0),$11,$12,COALESCE($13,false),COALESCE($14,1),$15,COALESCE($16,true),COALESCE($17,true))
     RETURNING id`,
    [tenantId, b.sku, b.name, b.description ?? null, b.category ?? null, b.brand ?? null, b.barcode ?? null, b.uom ?? null,
     b.hsnSac ?? null, b.taxRate ?? null, b.mrp ?? null, b.basePrice, b.priceIncludesTax ?? null, b.minOrderQty ?? null,
     b.qtyMultiple ?? null, b.trackStock ?? null, b.isActive ?? null])).rows[0]!;
  await c.query('INSERT INTO stock_levels (tenant_id, product_id) VALUES ($1,$2)', [tenantId, p.id]);
  await audit(c, tenantId, actor.userId, 'product.create', 'product', p.id, { sku: b.sku, ...(actor.app ? { app: actor.app } : {}) });
  const row = await getProduct(c, p.id, withStock);
  await emit(c, tenantId, 'product.created', p.id, summary(row));
  return row;
}

export async function updateProduct(c: PoolClient, tenantId: string, id: string, b: PatchProduct, actor: Actor, withStock = true) {
  const before = found((await c.query('SELECT base_price, tax_rate, is_active FROM products WHERE id=$1 AND deleted_at IS NULL', [id])).rows[0], 'Product');
  const u = buildUpdate(COLS, b, 2);
  await c.query(`UPDATE products SET ${u.sql} WHERE id=$1`, [id, ...u.values]);
  await audit(c, tenantId, actor.userId, 'product.update', 'product', id, { before, patch: b, ...(actor.app ? { app: actor.app } : {}) }); // price changes are traceable
  const row = await getProduct(c, id, withStock);
  await emit(c, tenantId, 'product.updated', id, { ...summary(row), fields: Object.keys(b), before: { basePrice: before.base_price, taxRate: before.tax_rate, isActive: before.is_active } });
  return row;
}

export async function deleteProduct(c: PoolClient, tenantId: string, id: string, actor: Actor) {
  const r = found((await c.query('UPDATE products SET deleted_at=now(), is_active=false WHERE id=$1 AND deleted_at IS NULL RETURNING sku, name, base_price, tax_rate, is_active', [id])).rows[0], 'Product');
  await audit(c, tenantId, actor.userId, 'product.delete', 'product', id, actor.app ? { app: actor.app } : undefined);
  await emit(c, tenantId, 'product.deleted', id, summary(r));
}
