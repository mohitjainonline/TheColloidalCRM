import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError, badRequest } from '@crm/shared';
import { assertMemberOf } from '../common/helpers.js';
import { customerScope } from '../identity/perms.js';
import { createCustomer, createCustomerSchema, getCustomer, listCustomers, patchCustomerSchema, updateCustomer } from '../crm/service.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug } from '../marketplace/registry.js';
import type { CustomersPlace } from '../apps-clients/customers.js';
import type { ProductsPlace } from '../apps-clients/products.js';
import type { AppCaller } from './auth.js';

/**
 * Customers for apps in their own containers (core's addresses stay the same whether the workspace's customers are in
 * core's database or, since N2 step 3, in the Customers app: then core forwards to the app's operations).
 *   GET    /internal/core/customers          ?q=&groupId=&ids=a,b&whatsapp=+91...&assignedTo=&limit=&offset=   scope core:customers_read
 *   GET    /internal/core/customers/:id                                                          scope core:customers_read
 *   POST   /internal/core/customers          same body as the user API                           scope core:customers_write
 *   PATCH  /internal/core/customers/:id                                                          scope core:customers_write
 * The calling app needs the scope in its manifest permissions; the workspace needs the Customers app (writes: not read-only).
 * Same rules, audit and events (customer.created / .updated) as the user API; the audit names the app. No delete for apps.
 * A call made for a person (user id in the caller's token) goes to the Customers app with that person's permissions:
 * the app applies the role scope (without customer.all, only their own customers).
 */
export const CUSTOMERS_READ = 'core:customers_read';
export const CUSTOMERS_WRITE = 'core:customers_write';

const uuid = z.string().uuid();
const listQ = z.object({
  q: z.string().max(100).optional(), groupId: uuid.optional(),
  ids: z.string().max(4000).optional().transform((v) => (v ? v.split(',').filter(Boolean) : undefined)).pipe(z.array(uuid).max(100).optional()),
  whatsapp: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  assignedTo: uuid.optional(),   // only customers assigned to this person (record-level access in apps)
  limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0)
});
const strip = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export async function coreCustomerRoutes(app: FastifyInstance, d: { data: DataPool; control: Pool; admin?: Pool; gate: EntitlementGate; caller: (req: FastifyRequest) => Promise<AppCaller>; place?: CustomersPlace; products?: ProductsPlace }): Promise<void> {
  const allowed = async (req: FastifyRequest, scope: string): Promise<AppCaller> => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${scope})`);
    const access = await d.gate.access(caller.tenantId, 'customers');
    if (!access) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the Customers app');
    if (access === 'read_only' && scope === CUSTOMERS_WRITE) throw new AppError(403, 'app_read_only', 'Customers is read-only until its subscription is renewed');
    return caller;
  };
  const inApp = async (tid: string) => !!d.place && (await d.place.inApp(tid));
  const op = <T>(c: AppCaller, name: string, body: unknown) => d.place!.op<T>(c.tenantId, name, body, c.userId ?? null);
  /** A price list named for a customer must exist where the workspace's price lists are. */
  const needList = async (c: AppCaller, id: string | null | undefined) => {
    if (!id) return;
    const lists = await d.products!.op<{ data: { id: string }[] }>(c.tenantId, 'price_lists', {}, null);
    if (!lists.data.some((l) => l.id === id)) throw badRequest('Unknown price list');
  };
  /** Customers in core but price lists in the Products app (N2 step 2): the customer's list is kept in the Products app. */
  const listInProducts = async (tid: string) => !!d.products && (await d.products.inApp(tid));

  app.get('/internal/core/customers', async (req) => {
    const c = await allowed(req, CUSTOMERS_READ);
    const q = listQ.parse(req.query);
    if (await inApp(c.tenantId)) return op(c, 'list', strip(q));
    // made for a person: only the customers they see (N1b); an explicit assignedTo must be inside that
    const scope = await customerScope(d.admin ?? d.control, c.tenantId, c.userId);
    const assignedTo = scope ? (q.assignedTo ? (scope.includes(q.assignedTo) ? [q.assignedTo] : []) : scope) : q.assignedTo;
    if (Array.isArray(assignedTo) && !assignedTo.length) return { data: [] };
    return { data: await withTenant(d.data, c.tenantId, (db) => listCustomers(db, { ...q, assignedTo })) };
  });

  // P18: names as people type them ("sharma traders", a code): best matches first, with how sure we are (0..1).
  // Without customer.all the caller passes assignedTo, so a person only ever finds their own customers.
  app.get('/internal/core/customers/match', async (req) => {
    const c = await allowed(req, CUSTOMERS_READ);
    const q = z.object({ q: z.string().trim().min(1).max(100), assignedTo: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(10).default(4) }).parse(req.query);
    if (await inApp(c.tenantId)) return op(c, 'match', strip(q));
    const scope = await customerScope(d.admin ?? d.control, c.tenantId, c.userId);
    const assigned = scope ? (q.assignedTo ? (scope.includes(q.assignedTo) ? [q.assignedTo] : []) : scope) : (q.assignedTo ? [q.assignedTo] : null);
    if (assigned && !assigned.length) return { data: [] };
    return { data: await withTenant(d.data, c.tenantId, async (db) => (await db.query<{ id: string; code: string; business_name: string; sim: number; exact: boolean }>(
      `SELECT id, code, business_name, GREATEST(similarity(business_name,$1), similarity(code,$1))::float AS sim,
              (lower(code)=lower($1) OR lower(business_name)=lower($1)) AS exact
         FROM customers WHERE deleted_at IS NULL AND ($2::uuid[] IS NULL OR assigned_user_id = ANY($2::uuid[]))
          AND (lower(code)=lower($1) OR similarity(business_name,$1) > 0.25 OR business_name ILIKE '%'||replace(replace(replace($1,'\\','\\\\'),'%','\\%'),'_','\\_')||'%')
        ORDER BY exact DESC, sim DESC LIMIT $3`, [q.q, assigned, q.limit])).rows) };
  });

  app.get('/internal/core/customers/:id', async (req) => {
    const c = await allowed(req, CUSTOMERS_READ);
    const { id } = z.object({ id: uuid }).parse(req.params);
    if (await inApp(c.tenantId)) return op(c, 'get', { id });
    const scope = await customerScope(d.admin ?? d.control, c.tenantId, c.userId);
    return withTenant(d.data, c.tenantId, async (db) => {
      const cu = await getCustomer(db, id, scope);
      const g = cu.group_id ? (await db.query<{ name: string }>('SELECT name FROM customer_groups WHERE id=$1', [cu.group_id])).rows[0] : undefined;
      return { ...cu, group_name: g?.name ?? null };
    });
  });

  app.post('/internal/core/customers', async (req, reply) => {
    const c = await allowed(req, CUSTOMERS_WRITE);
    const b = createCustomerSchema.parse(req.body);
    await assertMemberOf(d.control, c.tenantId, b.assignedUserId);
    if (await inApp(c.tenantId)) { await needList(c, b.priceListId); return reply.status(201).send(await op(c, 'create', { input: b, app: c.slug })); }
    if (b.priceListId !== undefined && (await listInProducts(c.tenantId))) {
      const { priceListId, ...rest } = b;
      await needList(c, priceListId);
      const row = await withTenant(d.data, c.tenantId, (db) => createCustomer(db, c.tenantId, rest, { userId: c.userId ?? null, app: c.slug }));
      await d.products!.op(c.tenantId, 'assign_list', { subjectType: 'customer', subjectId: row.id, priceListId: priceListId ?? null }, null);
      return reply.status(201).send({ ...row, price_list_id: priceListId ?? null });
    }
    return reply.status(201).send(await withTenant(d.data, c.tenantId, (db) => createCustomer(db, c.tenantId, b, { userId: c.userId ?? null, app: c.slug })));
  });

  app.patch('/internal/core/customers/:id', async (req) => {
    const c = await allowed(req, CUSTOMERS_WRITE);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchCustomerSchema.parse(req.body);
    await assertMemberOf(d.control, c.tenantId, b.assignedUserId);
    if (await inApp(c.tenantId)) { await needList(c, b.priceListId); return op(c, 'update', { id, patch: b, app: c.slug }); }
    if (b.priceListId !== undefined && (await listInProducts(c.tenantId))) {
      const { priceListId, ...rest } = b;
      await needList(c, priceListId);
      const row = Object.keys(rest).length
        ? await withTenant(d.data, c.tenantId, (db) => updateCustomer(db, c.tenantId, id, rest, { userId: c.userId ?? null, app: c.slug }))
        : await withTenant(d.data, c.tenantId, (db) => getCustomer(db, id));
      await d.products!.op(c.tenantId, 'assign_list', { subjectType: 'customer', subjectId: id, priceListId: priceListId ?? null }, null);
      return { ...row, price_list_id: priceListId ?? null };
    }
    return withTenant(d.data, c.tenantId, (db) => updateCustomer(db, c.tenantId, id, b, { userId: c.userId ?? null, app: c.slug }));
  });
}
