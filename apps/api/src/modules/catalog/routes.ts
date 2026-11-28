import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { requirePerm } from '../identity/guards.js';
import { audit, buildUpdate, found } from '../common/helpers.js';

const uuid = z.string().uuid();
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
const create = z.object({ sku: z.string().trim().min(1).max(64), ...fields }).partial().required({ sku: true, name: true, basePrice: true });
const patch = z.object(fields).partial().strict();

const COLS = { name: 'name', description: 'description', category: 'category', brand: 'brand', barcode: 'barcode', uom: 'uom',
  hsnSac: 'hsn_sac', taxRate: 'tax_rate', mrp: 'mrp', basePrice: 'base_price', priceIncludesTax: 'price_includes_tax',
  minOrderQty: 'min_order_qty', qtyMultiple: 'qty_multiple', trackStock: 'track_stock', isActive: 'is_active' };

// NOTE: product rows never include customer-specific prices; those live behind /v1/customers/:id/price.
const SELECT = `p.id, p.sku, p.name, p.description, p.category, p.brand, p.barcode, p.uom, p.hsn_sac, p.tax_rate, p.mrp, p.base_price,
  p.price_includes_tax, p.min_order_qty, p.qty_multiple, p.track_stock, p.is_active,
  COALESCE(s.on_hand,0) AS on_hand, COALESCE(s.reserved,0) AS reserved, COALESCE(s.on_hand - s.reserved,0) AS available`;

export async function catalogRoutes(app: FastifyInstance, pool: DataPool): Promise<void> {
  const listQ = z.object({
    q: z.string().max(100).optional(), active: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
  });

  app.get('/v1/products', { preHandler: requirePerm('product.read') }, async (req) => {
    const q = listQ.parse(req.query);
    const rows = await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT ${SELECT} FROM products p LEFT JOIN stock_levels s ON s.product_id=p.id AND s.tenant_id=p.tenant_id
          WHERE p.deleted_at IS NULL
            AND ($1::text IS NULL OR p.name ILIKE '%' || $1 || '%' OR p.sku ILIKE $1 || '%')
            AND ($2::boolean IS NULL OR p.is_active=$2)
          ORDER BY p.name LIMIT $3 OFFSET $4`,
        [q.q ?? null, q.active === undefined ? null : q.active === 'true', q.limit, q.offset])).rows);
    return { data: rows };
  });

  app.get('/v1/products/:id', { preHandler: requirePerm('product.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, async (c) =>
      found((await c.query(
        `SELECT ${SELECT} FROM products p LEFT JOIN stock_levels s ON s.product_id=p.id AND s.tenant_id=p.tenant_id
          WHERE p.id=$1 AND p.deleted_at IS NULL`, [id])).rows[0], 'Product'));
  });

  app.post('/v1/products', { preHandler: requirePerm('product.write') }, async (req, reply) => {
    const b = create.parse(req.body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      const p = (await c.query<{ id: string }>(
        `INSERT INTO products (tenant_id, sku, name, description, category, brand, barcode, uom, hsn_sac, tax_rate, mrp, base_price,
                               price_includes_tax, min_order_qty, qty_multiple, track_stock, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,'pcs'),$9,COALESCE($10,0),$11,$12,COALESCE($13,false),COALESCE($14,1),$15,COALESCE($16,true),COALESCE($17,true))
         RETURNING id`,
        [req.user.tid, b.sku, b.name, b.description ?? null, b.category ?? null, b.brand ?? null, b.barcode ?? null, b.uom ?? null,
         b.hsnSac ?? null, b.taxRate ?? null, b.mrp ?? null, b.basePrice, b.priceIncludesTax ?? null, b.minOrderQty ?? null,
         b.qtyMultiple ?? null, b.trackStock ?? null, b.isActive ?? null])).rows[0]!;
      await c.query('INSERT INTO stock_levels (tenant_id, product_id) VALUES ($1,$2)', [req.user.tid, p.id]);
      await audit(c, req.user.tid, req.user.sub, 'product.create', 'product', p.id, { sku: b.sku });
      return (await c.query(`SELECT ${SELECT} FROM products p LEFT JOIN stock_levels s ON s.product_id=p.id WHERE p.id=$1`, [p.id])).rows[0];
    });
    return reply.status(201).send(row);
  });

  app.patch('/v1/products/:id', { preHandler: requirePerm('product.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patch.parse(req.body);
    return withTenant(pool, req.user.tid, async (c) => {
      const before = found((await c.query('SELECT base_price, tax_rate, is_active FROM products WHERE id=$1 AND deleted_at IS NULL', [id])).rows[0], 'Product');
      const u = buildUpdate(COLS, b, 2);
      await c.query(`UPDATE products SET ${u.sql} WHERE id=$1`, [id, ...u.values]);
      await audit(c, req.user.tid, req.user.sub, 'product.update', 'product', id, { before, patch: b }); // price changes are traceable
      return (await c.query(`SELECT ${SELECT} FROM products p LEFT JOIN stock_levels s ON s.product_id=p.id WHERE p.id=$1`, [id])).rows[0];
    });
  });

  app.delete('/v1/products/:id', { preHandler: requirePerm('product.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(pool, req.user.tid, async (c) => {
      found((await c.query('UPDATE products SET deleted_at=now(), is_active=false WHERE id=$1 AND deleted_at IS NULL RETURNING id', [id])).rows[0], 'Product');
      await audit(c, req.user.tid, req.user.sub, 'product.delete', 'product', id);
    });
    return reply.status(204).send();
  });
}
