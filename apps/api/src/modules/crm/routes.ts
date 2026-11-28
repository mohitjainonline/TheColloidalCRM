import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { forbidden, hasPermission } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { assertInTenant, assertMemberOf, audit, buildUpdate, found, nextNumber } from '../common/helpers.js';

const uuid = z.string().uuid();
const e164 = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use E.164 format, e.g. +919876543210');
const gstin = z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid GSTIN');
const money = z.coerce.number().min(0).max(999_999_999_999);

const customerFields = {
  businessName: z.string().trim().min(1).max(200),
  groupId: uuid.nullable(),
  priceListId: uuid.nullable(),
  assignedUserId: uuid.nullable(),
  whatsappNumber: e164.nullable(),
  email: z.string().trim().email().max(254).nullable(),
  gstin: gstin.nullable(),
  creditLimit: money.nullable(),
  creditPolicy: z.enum(['block', 'approval', 'flag']).nullable(),
  paymentTermsDays: z.number().int().min(0).max(365).nullable()
};
const createCustomer = z.object({ ...customerFields, code: z.string().trim().min(1).max(40).optional() }).partial({
  groupId: true, priceListId: true, assignedUserId: true, whatsappNumber: true, email: true, gstin: true,
  creditLimit: true, creditPolicy: true, paymentTermsDays: true
});
const patchCustomer = z.object(customerFields).partial().strict();

const COLS = { businessName: 'business_name', groupId: 'group_id', priceListId: 'price_list_id', assignedUserId: 'assigned_user_id',
  whatsappNumber: 'whatsapp_number', email: 'email', gstin: 'gstin', creditLimit: 'credit_limit', creditPolicy: 'credit_policy',
  paymentTermsDays: 'payment_terms_days' };

const SELECT = `id, code, business_name, group_id, price_list_id, assigned_user_id, whatsapp_number, email, gstin,
  credit_limit, credit_policy, payment_terms_days, status, created_at, updated_at`;

export async function crmRoutes(app: FastifyInstance, pool: DataPool, control: Pool): Promise<void> {
  // Record-level access: without 'customer.all' a user only sees customers assigned to them.
  const scope = (perms: string[], userId: string, startAt: number) =>
    hasPermission(perms, 'customer.all') ? { sql: '', values: [] as unknown[] } : { sql: ` AND assigned_user_id=$${startAt}`, values: [userId] };

  // ------------------------------------------------------------ customer groups
  app.get('/v1/customer-groups', { preHandler: requirePerm('customer.read') }, async (req) => ({
    data: await withTenant(pool, req.user.tid, async (c) => (await c.query('SELECT id, name, price_list_id FROM customer_groups ORDER BY name')).rows)
  }));

  app.post('/v1/customer-groups', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(100), priceListId: uuid.nullable().optional() }).parse(req.body);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      const r = (await c.query('INSERT INTO customer_groups (tenant_id, name, price_list_id) VALUES ($1,$2,$3) RETURNING id, name, price_list_id',
        [req.user.tid, b.name, b.priceListId ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'customer_group.create', 'customer_group', r.id, b);
      return r;
    });
    return reply.status(201).send(row);
  });

  app.patch('/v1/customer-groups/:id', { preHandler: requirePerm('pricing.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({ priceListId: uuid.nullable() }).strict().parse(req.body);
    return withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      const r = found((await c.query('UPDATE customer_groups SET price_list_id=$2 WHERE id=$1 RETURNING id, name, price_list_id', [id, b.priceListId])).rows[0], 'Group');
      await audit(c, req.user.tid, req.user.sub, 'customer_group.update', 'customer_group', id, b);
      return r;
    });
  });

  // ------------------------------------------------------------ customers
  const listQ = z.object({
    q: z.string().max(100).optional(), groupId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
  });

  app.get('/v1/customers', { preHandler: requirePerm('customer.read') }, async (req) => {
    const q = listQ.parse(req.query);
    const sc = scope(req.user.perms, req.user.sub, 5);
    const rows = await withTenant(pool, req.user.tid, async (c) =>
      (await c.query(
        `SELECT ${SELECT} FROM customers
          WHERE deleted_at IS NULL AND ($1::text IS NULL OR business_name ILIKE '%' || $1 || '%' OR code ILIKE $1 || '%')
            AND ($2::uuid IS NULL OR group_id=$2)${sc.sql}
          ORDER BY business_name LIMIT $3 OFFSET $4`,
        [q.q ?? null, q.groupId ?? null, q.limit, q.offset, ...sc.values])).rows);
    return { data: rows };
  });

  app.get('/v1/customers/:id', { preHandler: requirePerm('customer.read') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const sc = scope(req.user.perms, req.user.sub, 2);
    return withTenant(pool, req.user.tid, async (c) =>
      found((await c.query(`SELECT ${SELECT} FROM customers WHERE id=$1 AND deleted_at IS NULL${sc.sql}`, [id, ...sc.values])).rows[0], 'Customer'));
  });

  app.post('/v1/customers', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const b = createCustomer.parse(req.body);
    await assertMemberOf(control, req.user.tid, b.assignedUserId);
    const row = await withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'customer_groups', b.groupId, 'group');
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      const code = b.code ?? (await nextNumber(c, req.user.tid, 'customer'));
      const r = (await c.query(
        `INSERT INTO customers (tenant_id, code, business_name, group_id, price_list_id, assigned_user_id, whatsapp_number, email,
                                gstin, credit_limit, credit_policy, payment_terms_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${SELECT}`,
        [req.user.tid, code, b.businessName, b.groupId ?? null, b.priceListId ?? null, b.assignedUserId ?? null, b.whatsappNumber ?? null,
         b.email ?? null, b.gstin ?? null, b.creditLimit ?? null, b.creditPolicy ?? null, b.paymentTermsDays ?? null])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'customer.create', 'customer', r.id, { code });
      return r;
    });
    return reply.status(201).send(row);
  });

  app.patch('/v1/customers/:id', { preHandler: requirePerm('customer.write') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchCustomer.parse(req.body);
    await assertMemberOf(control, req.user.tid, b.assignedUserId);
    return withTenant(pool, req.user.tid, async (c) => {
      await assertInTenant(c, 'customer_groups', b.groupId, 'group');
      await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
      // price list assignment & credit terms are sensitive: need pricing.write / finance-level rights
      if ((b.priceListId !== undefined) && !hasPermission(req.user.perms, 'pricing.write')) throw forbidden();
      const u = buildUpdate(COLS, b, 2);
      const r = found((await c.query(`UPDATE customers SET ${u.sql} WHERE id=$1 AND deleted_at IS NULL RETURNING ${SELECT}`, [id, ...u.values])).rows[0], 'Customer');
      await audit(c, req.user.tid, req.user.sub, 'customer.update', 'customer', id, b);
      return r;
    });
  });

  app.delete('/v1/customers/:id', { preHandler: requirePerm('customer.write') }, async (req, reply) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    await withTenant(pool, req.user.tid, async (c) => {
      found((await c.query('UPDATE customers SET deleted_at=now(), whatsapp_number=NULL WHERE id=$1 AND deleted_at IS NULL RETURNING id', [id])).rows[0], 'Customer');
      await audit(c, req.user.tid, req.user.sub, 'customer.delete', 'customer', id);
    });
    return reply.status(204).send();
  });
}
