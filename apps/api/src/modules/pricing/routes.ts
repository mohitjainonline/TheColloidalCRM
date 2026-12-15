import { customerScope } from '../identity/perms.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError, badRequest, hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant, audit } from '../common/helpers.js';
import { quoteLine } from './service.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { CustomersPlace } from '../apps-clients/customers.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const price = z.coerce.number().min(0).max(999_999_999_999);
const qty = z.coerce.number().positive().max(999_999_999);

export async function pricingRoutes(app: FastifyInstance, pool: DataPool, place?: ProductsPlace, customers?: CustomersPlace, control?: Pool): Promise<void> {
  // N2 step 2: a workspace whose products are in the Products app keeps its price lists and prices there too
  const inApp = async (tid: string) => !!place && (await place.inApp(tid));
  const op = <T>(tid: string, name: string, body: unknown, uid: string) => place!.op<T>(tid, name, body, uid);
  // N2 step 3: a workspace whose customers are in the Customers app (its products are in the Products app then too)
  const cusApp = async (tid: string) => !!customers && (await customers.inApp(tid));
  /** The customer exists (core's database, or the Customers app): else 400 "Unknown customer", as before. */
  const needCustomer = async (tid: string, id: string) => {
    if (!(await cusApp(tid))) return withTenant(pool, tid, (c) => assertInTenant(c, 'customers', id, 'customer'));
    await customers!.op(tid, 'get', { id }, null).catch((e) => { throw e instanceof AppError && e.status === 404 ? badRequest('Unknown customer') : e; });
  };
  // ------------------------------------------------------------ price lists
  app.get('/v1/price-lists', { preHandler: requirePerm('pricing.read') }, async (req) => (await inApp(req.user.tid)) ? op(req.user.tid, 'price_lists', {}, req.user.sub) : ({
    data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query('SELECT id, name, type, currency, valid_from, valid_to, is_active FROM price_lists ORDER BY name')).rows)
  }));

  app.post('/v1/price-lists', { preHandler: requirePerm('pricing.write') }, async (req, reply) => {
    const b = z.object({
      name: z.string().trim().min(1).max(120), type: z.enum(['default', 'group', 'customer', 'promotion']),
      validFrom: date.optional(), validTo: date.optional()
    }).parse(req.body);
    if (await inApp(req.user.tid)) return reply.status(201).send(await op(req.user.tid, 'price_list_create', b, req.user.sub));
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
    if (await inApp(req.user.tid)) return op(req.user.tid, 'price_list_items', { id }, req.user.sub);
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
    if (await inApp(req.user.tid)) return reply.status(201).send(await op(req.user.tid, 'price_list_item_add', { id, item: b }, req.user.sub));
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
    if (await inApp(req.user.tid)) { await needCustomer(req.user.tid, b.customerId); return reply.status(201).send(await op(req.user.tid, 'customer_price_add', b, req.user.sub)); }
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
    if (await inApp(req.user.tid)) { await needCustomer(req.user.tid, id); return op(req.user.tid, 'customer_prices', { customerId: id }, req.user.sub); }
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
    if (await cusApp(req.user.tid)) {
      // the Customers app answers 404 for a customer outside this person's scope (record-level access)
      await customers!.op(req.user.tid, 'get', { id }, req.user.sub);
      const quote = await op<{ lines: (Awaited<ReturnType<typeof quoteLine>> & { productId?: string; qty?: number })[] }>(req.user.tid, 'quote', { customerId: id, lines: [{ productId: q.productId, qty: q.qty }] }, req.user.sub)
        .then((r) => { const { productId: _p, qty: _q, ...line } = r.lines[0]!; return line as Awaited<ReturnType<typeof quoteLine>>; });
      if (!quote.ok || hasPermission(req.user.perms, 'pricing.view_negotiated')) return quote;
      const { priceSource: _s, priceRuleId: _r, calcDetails: _c, ...safe } = quote;
      return safe;
    }
    // N1b: whose customers this person sees (own / team / chain / all); without the control pool, the old rule
    const scope = control ? await customerScope(control, req.user.tid, req.user.sub) : (hasPermission(req.user.perms, 'customer.all') ? undefined : [req.user.sub]);
    return withTenant(pool, req.user.tid, async (c) => {
      // the caller must be allowed to see THIS customer (record-level access)
      const visible = !scope
        ? await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL', [id])
        : await c.query('SELECT 1 FROM customers WHERE id=$1 AND deleted_at IS NULL AND assigned_user_id = ANY($2::uuid[])', [id, scope]);
      if (!visible.rowCount) throw notFound('Customer not found');
      const quote = (await inApp(req.user.tid))
        ? await op<{ lines: (Awaited<ReturnType<typeof quoteLine>> & { productId?: string; qty?: number })[] }>(req.user.tid, 'quote', { customerId: id, lines: [{ productId: q.productId, qty: q.qty }] }, req.user.sub)
          .then((r) => { const { productId: _p, qty: _q, ...line } = r.lines[0]!; return line as Awaited<ReturnType<typeof quoteLine>>; })
        : await quoteLine(c, id, q.productId, q.qty);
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
