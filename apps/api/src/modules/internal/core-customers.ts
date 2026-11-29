import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type DataPool, type Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { assertMemberOf } from '../common/helpers.js';
import { createCustomer, createCustomerSchema, getCustomer, listCustomers, patchCustomerSchema, updateCustomer } from '../crm/service.js';
import type { EntitlementGate } from '../marketplace/entitlements.js';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';

/**
 * Customers for apps in their own containers (Customers stays in core as shared master data, decided 2026-11-28).
 *   GET    /internal/core/customers          ?q=&groupId=&ids=a,b&whatsapp=+91...&assignedTo=&limit=&offset=   scope core:customers_read
 *   GET    /internal/core/customers/:id                                                          scope core:customers_read
 *   POST   /internal/core/customers          same body as the user API                           scope core:customers_write
 *   PATCH  /internal/core/customers/:id                                                          scope core:customers_write
 * The calling app needs the scope in its manifest permissions; the workspace needs the Customers app (writes: not read-only).
 * Same rules, audit and events (customer.created / .updated) as the user API; the audit names the app. No delete for apps.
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

export async function coreCustomerRoutes(app: FastifyInstance, d: { data: DataPool; control: Pool; gate: EntitlementGate; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  const allowed = async (req: FastifyRequest, scope: string): Promise<AppCaller> => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(scope)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${scope})`);
    const access = await d.gate.access(caller.tenantId, 'customers');
    if (!access) throw new AppError(403, 'app_not_subscribed', 'This workspace does not have the Customers app');
    if (access === 'read_only' && scope === CUSTOMERS_WRITE) throw new AppError(403, 'app_read_only', 'Customers is read-only until its subscription is renewed');
    return caller;
  };

  app.get('/internal/core/customers', async (req) => {
    const c = await allowed(req, CUSTOMERS_READ);
    const q = listQ.parse(req.query);
    return { data: await withTenant(d.data, c.tenantId, (db) => listCustomers(db, q)) };
  });

  app.get('/internal/core/customers/:id', async (req) => {
    const c = await allowed(req, CUSTOMERS_READ);
    const { id } = z.object({ id: uuid }).parse(req.params);
    return withTenant(d.data, c.tenantId, (db) => getCustomer(db, id));
  });

  app.post('/internal/core/customers', async (req, reply) => {
    const c = await allowed(req, CUSTOMERS_WRITE);
    const b = createCustomerSchema.parse(req.body);
    await assertMemberOf(d.control, c.tenantId, b.assignedUserId);
    return reply.status(201).send(await withTenant(d.data, c.tenantId, (db) => createCustomer(db, c.tenantId, b, { userId: c.userId ?? null, app: c.slug })));
  });

  app.patch('/internal/core/customers/:id', async (req) => {
    const c = await allowed(req, CUSTOMERS_WRITE);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = patchCustomerSchema.parse(req.body);
    await assertMemberOf(d.control, c.tenantId, b.assignedUserId);
    return withTenant(d.data, c.tenantId, (db) => updateCustomer(db, c.tenantId, id, b, { userId: c.userId ?? null, app: c.slug }));
  });
}
