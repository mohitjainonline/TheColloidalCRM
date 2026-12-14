import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { forbidden, hasPermission } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant, assertMemberOf, audit, found } from '../common/helpers.js';
import { createCustomer, createCustomerSchema, deleteCustomer, getCustomer, listCustomers, patchCustomerSchema, updateCustomer } from './service.js';
import type { ProductsPlace } from '../apps-clients/products.js';

const uuid = z.string().uuid();

export async function crmRoutes(app: FastifyInstance, pool: DataPool, control: Pool, place?: ProductsPlace): Promise<void> {
  /**
   * N2 step 2: for a workspace whose price lists are in the Products app, the price list of a customer or a group is
   * kept there (core's column would point at core's own price list table); core's column stays empty. Returns the body
   * for core and the assignment to make afterwards (undefined: nothing to assign there).
   */
  const splitList = async <T extends { priceListId?: string | null }>(tid: string, b: T): Promise<{ core: T; list?: string | null }> => {
    if (b.priceListId === undefined || !place || !(await place.inApp(tid))) return { core: b };
    const { priceListId, ...rest } = b;
    return { core: rest as T, list: priceListId ?? null };
  };
  const assign = async (tid: string, type: 'customer' | 'group', id: string, list: string | null | undefined, uid: string) => {
    if (list === undefined) return undefined;
    await place!.op(tid, 'assign_list', { subjectType: type, subjectId: id, priceListId: list }, uid);
    return list;
  };
  // ------------------------------------------------------------ customer groups
  app.get('/v1/customer-groups', { preHandler: requirePerm('customer.read') }, async (req) => ({
    data: await withTenant(pool, req.user.tid, async (c) => (await c.query('SELECT id, name, price_list_id FROM customer_groups ORDER BY name')).rows)
  }));

  app.post('/v1/customer-groups', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(1).max(100), priceListId: uuid.nullable().optional() }).parse(req.body);
    const { core: b, list } = await splitList(req.user.tid, body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      const r = (await c.query('INSERT INTO customer_groups (tenant_id, name, price_list_id) VALUES ($1,$2,$3) RETURNING id, name, price_list_id',
        [req.user.tid, b.name, b.priceListId ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'customer_group.create', 'customer_group', r.id, body);
      return r;
    });
    const assigned = await assign(req.user.tid, 'group', row.id, list, req.user.sub);
    return reply.status(201).send(assigned === undefined ? row : { ...row, price_list_id: assigned });
  });

  app.patch('/v1/customer-groups/:id', { preHandler: requirePerm('pricing.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ priceListId: uuid.nullable() }).strict().parse(req.body);
    if (place && (await place.inApp(req.user.tid))) {
      const g = await withTenant(pool, req.user.tid, async (c) => {
        const r = found((await c.query('SELECT id, name FROM customer_groups WHERE id=$1', [id])).rows[0], 'Group');
        await audit(c, req.user.tid, req.user.sub, 'customer_group.update', 'customer_group', id, b);
        return r;
      });
      return { ...g, price_list_id: await assign(req.user.tid, 'group', id, b.priceListId, req.user.sub) };
    }
    return withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      const r = found((await c.query('UPDATE customer_groups SET price_list_id=$2 WHERE id=$1 RETURNING id, name, price_list_id', [id, b.priceListId])).rows[0], 'Group');
      await audit(c, req.user.tid, req.user.sub, 'customer_group.update', 'customer_group', id, b);
      return r;
    });
  });

  // ------------------------------------------------------------ customers (rules and events live in ./service.ts)
  const listQ = z.object({
    q: z.string().max(100).optional(), groupId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
  });
  // record-level access: without 'customer.all' a user only sees customers assigned to them
  const own = (perms: string[], userId: string) => (hasPermission(perms, 'customer.all') ? undefined : userId);

  app.get('/v1/customers', { preHandler: requirePerm('customer.read') }, async (req) => {
    const q = listQ.parse(req.query);
    return { data: await withTenant(pool, req.user.tid, (c) => listCustomers(c, { ...q, assignedTo: own(req.user.perms, req.user.sub) })) };
  });

  app.get('/v1/customers/:id', { preHandler: requirePerm('customer.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(pool, req.user.tid, (c) => getCustomer(c, id, own(req.user.perms, req.user.sub)));
  });

  app.post('/v1/customers', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const b = createCustomerSchema.parse(req.body);
    await assertMemberOf(control, req.user.tid, b.assignedUserId);
    const { core, list } = await splitList(req.user.tid, b);
    const row = await withTenant(pool, req.user.tid, (c) => createCustomer(c, req.user.tid, core, { userId: req.user.sub }));
    const assigned = await assign(req.user.tid, 'customer', row.id, list, req.user.sub);
    return reply.status(201).send(assigned === undefined ? row : { ...row, price_list_id: assigned });
  });

  app.patch('/v1/customers/:id', { preHandler: requirePerm('customer.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchCustomerSchema.parse(req.body);
    await assertMemberOf(control, req.user.tid, b.assignedUserId);
    // price list assignment is sensitive: needs pricing.write
    if (b.priceListId !== undefined && !hasPermission(req.user.perms, 'pricing.write')) throw forbidden();
    const { core, list } = await splitList(req.user.tid, b);
    const row = Object.keys(core).length
      ? await withTenant(pool, req.user.tid, (c) => updateCustomer(c, req.user.tid, id, core, { userId: req.user.sub }))
      : await withTenant(pool, req.user.tid, (c) => getCustomer(c, id));
    const assigned = await assign(req.user.tid, 'customer', id, list, req.user.sub);
    return assigned === undefined ? row : { ...row, price_list_id: assigned };
  });

  app.delete('/v1/customers/:id', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(pool, req.user.tid, (c) => deleteCustomer(c, req.user.tid, id, { userId: req.user.sub }));
    return reply.status(204).send();
  });
}
