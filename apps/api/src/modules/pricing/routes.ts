import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant, audit } from '../common/helpers.js';
import { quoteLine } from './service.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const price = z.coerce.number().min(0).max(999_999_999_999);
const qty = z.coerce.number().positive().max(999_999_999);

export async function pricingRoutes(app: FastifyInstance, pool: DataPool): Promise<void> {
  // ------------------------------------------------------------ price lists
  app.get('/v1/price-lists', { preHandler: requirePerm('pricing.read') }, async (req) => ({
    data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query('SELECT id, name, type, currency, valid_from, valid_to, is_active FROM price_lists ORDER BY name')).rows)
  }));

  app.post('/v1/price-lists', { preHandler: requirePerm('pricing.write') }, async (req, reply) => {
    const b = z.object({
      name: z.string().trim().min(1).max(120), type: z.enum(['default', 'group', 'customer', 'promotion']),
      validFrom: date.optional(), validTo: date.optional()
    }).parse(req.body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      const r = (await c.query(
        'INSERT INTO price_lists (tenant_id, name, type, valid_from, valid_to) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, type, valid_from, valid_to, is_active',
        [req.user.tid, b.name, b.type, b.validFrom ?? null, b.validTo ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'price_list.create', 'price_list', r.id, b);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/v1/price-lists/:id/items', { preHandler: requirePerm('pricing.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return { data: await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', id, 'price list');
      return (await c.query(
        `SELECT i.id, i.product_id, p.sku, i.min_qty, i.price, i.discount_pct, i.discount_amt, i.valid_from, i.valid_to
           FROM price_list_items i JOIN products p ON p.id=i.product_id WHERE i.price_list_id=$1 ORDER BY p.sku, i.min_qty`, [id])).rows;
    }) };
  });

  app.post('/v1/price-lists/:id/items', { preHandler: requirePerm('pricing.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      productId: uuid, minQty: qty.default(1),
      price: price.optional(), discountPct: z.coerce.number().min(0).max(100).optional(), discountAmt: price.optional(),
      validFrom: date.optional(), validTo: date.optional()
    }).refine((v) => [v.price, v.discountPct, v.discountAmt].filter((x) => x !== undefined).length === 1,
      'Provide exactly one of price, discountPct, discountAmt').parse(req.body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', id, 'price list');
      await assertInTenant(c, 'products', b.productId, 'product');
      const r = (await c.query(
        `INSERT INTO price_list_items (tenant_id, price_list_id, product_id, min_qty, price, discount_pct, discount_amt, valid_from, valid_to)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, product_id, min_qty, price, discount_pct, discount_amt, valid_from, valid_to`,
        [req.user.tid, id, b.productId, b.minQty, b.price ?? null, b.discountPct ?? null, b.discountAmt ?? null, b.validFrom ?? null, b.validTo ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'price_list_item.create', 'price_list', id, { productId: b.productId });
      return r;
    });
    return reply.status(201).send(row);
  });

  // ------------------------------------------------------------ negotiated customer prices
  app.post('/v1/customer-prices', { preHandler: requirePerm('pricing.write') }, async (req, reply) => {
    const b = z.object({
      customerId: uuid, productId: uuid, price: price.default(0), minQty: qty.default(1),
      validFrom: date.optional(), validTo: date.optional(), isExcluded: z.boolean().default(false)
    }).parse(req.body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'customers', b.customerId, 'customer');
      await assertInTenant(c, 'products', b.productId, 'product');
      const r = (await c.query(
        `INSERT INTO customer_product_prices (tenant_id, customer_id, product_id, price, min_qty, valid_from, valid_to, is_excluded, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, customer_id, product_id, price, min_qty, valid_from, valid_to, is_excluded`,
        [req.user.tid, b.customerId, b.productId, b.price, b.minQty, b.validFrom ?? null, b.validTo ?? null, b.isExcluded, req.user.sub])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'customer_price.create', 'customer', b.customerId, { productId: b.productId });
      return r;
    });
    return reply.status(201).send(row);
  });

  app.get('/v1/customers/:id/prices', { preHandler: requirePerm('pricing.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return { data: await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'customers', id, 'customer');
      return (await c.query(
        `SELECT cp.id, cp.product_id, p.sku, cp.price, cp.min_qty, cp.valid_from, cp.valid_to, cp.is_excluded
           FROM customer_product_prices cp JOIN products p ON p.id=cp.product_id WHERE cp.customer_id=$1 ORDER BY p.sku`, [id])).rows;
    }) };
  });

  // ------------------------------------------------------------ price lookup (server-side resolution)
  app.get('/v1/customers/:id/price', { preHandler: requirePerm('pricing.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const q = z.object({ productId: uuid, qty: qty.default(1) }).parse(req.query);
    return withTenant(pool, req.user.tid, async (c) => {
      // the caller must be allowed to see THIS customer (record-level access)
      const visible = hasPermission(req.user.perms, 'customer.all')
        ? await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL', [id])
        : await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL AND assigned_user_id=$2', [id, req.user.sub]);
      if (!visible.rowCount) throw notFound('Customer not found');
      const quote = await quoteLine(c, id, q.productId, q.qty);
      if (!quote.ok) return quote;
      // Who produced the price (negotiated vs list) is only for users allowed to see negotiated pricing.
      if (!hasPermission(req.user.perms, 'pricing.view_negotiated')) {
        const { priceSource: _s, priceRuleId: _r, calcDetails: _c, ...safe } = quote;
        return safe;
      }
      return quote;
    });
  });
}
