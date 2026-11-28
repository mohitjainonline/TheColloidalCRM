import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { badRequest, hasPermission, notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { changeStatus, createOrder, loadOrder, type Actor } from './service.js';

const uuid = z.string().uuid();
const actorOf = (u: { tid: string; sub: string; perms: string[] }): Actor => ({ tenantId: u.tid, userId: u.sub, perms: u.perms });

const createBody = z.object({
  customerId: uuid,
  // NOTE: no price fields exist here on purpose; .strict() rejects any client-supplied price/tax/total.
  lines: z.array(z.object({ productId: uuid, qty: z.coerce.number().positive().max(999_999_999) }).strict()).min(1).max(200),
  source: z.enum(['crm_sales', 'crm_admin']).default('crm_sales'), // whatsapp/portal/api sources are set by their connectors only
  shippingCharge: z.coerce.number().min(0).max(99_999_999).optional(),
  notes: z.string().max(2000).optional()
}).strict();

export async function orderRoutes(app: FastifyInstance, pool: DataPool): Promise<void> {
  app.post('/v1/orders', { preHandler: requirePerm('order.create') }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 100) throw badRequest('Idempotency-Key header (8-100 chars) is required');
    const body = createBody.parse(req.body);
    const { order, replayed } = await withTenant(pool, req.user.tid, (c) => createOrder(c, actorOf(req.user), body, key));
    if (replayed) reply.header('Idempotency-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send(order);
  });

  const listQ = z.object({
    status: z.string().max(30).optional(), customerId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
  });

  app.get('/v1/orders', { preHandler: requirePerm('order.read') }, async (req) => {
    const q = listQ.parse(req.query);
    const scoped = !hasPermission(req.user.perms, 'customer.all');
    return { data: await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT o.id, o.order_no, o.customer_id, cu.business_name, o.source, o.status, o.payment_status, o.approval_status, o.total, o.order_date, o.created_at
           FROM orders o JOIN customers cu ON cu.id=o.customer_id
          WHERE ($1::text IS NULL OR o.status=$1) AND ($2::uuid IS NULL OR o.customer_id=$2) AND (NOT $5 OR cu.assigned_user_id=$6)
          ORDER BY o.created_at DESC LIMIT $3 OFFSET $4`,
        [q.status ?? null, q.customerId ?? null, q.limit, q.offset, scoped, req.user.sub])).rows) };
  });

  app.get('/v1/orders/:id', { preHandler: requirePerm('order.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, async (c) => {
      const o = await loadOrder(c, id);
      if (!o) throw notFound('Order not found');
      if (!hasPermission(req.user.perms, 'customer.all')) {
        const ok = await c.query('SELECT 1 FROM customers WHERE id=$1 AND assigned_user_id=$2', [o.customer_id, req.user.sub]);
        if (!ok.rowCount) throw notFound('Order not found');
      }
      o.history = (await c.query('SELECT from_status, to_status, reason, changed_by, created_at FROM order_status_history WHERE order_id=$1 ORDER BY id', [id])).rows;
      return o;
    });
  });

  const idParam = z.object({ id: uuid });
  app.post('/v1/orders/:id/approve', { preHandler: requirePerm('order.approve') }, async (req) =>
    withTenant(pool, req.user.tid, (c) => changeStatus(c, actorOf(req.user), idParam.parse(req.params).id, 'confirmed')));

  app.post('/v1/orders/:id/cancel', { preHandler: requirePerm('order.cancel') }, async (req) => {
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).strict().parse(req.body);
    return withTenant(pool, req.user.tid, (c) => changeStatus(c, actorOf(req.user), idParam.parse(req.params).id, 'cancelled', { reason }));
  });

  app.post('/v1/orders/:id/status', { preHandler: requirePerm('order.update') }, async (req) => {
    const { status } = z.object({ status: z.enum(['processing', 'dispatched', 'delivered', 'completed']) }).strict().parse(req.body);
    return withTenant(pool, req.user.tid, (c) => changeStatus(c, actorOf(req.user), idParam.parse(req.params).id, status));
  });
}
