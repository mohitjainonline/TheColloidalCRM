import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertInTenant, audit, buildUpdate, found, nextNumber } from '../common/helpers.js';

/**
 * Customers: master data that stays in core (decided 2026-11-28) so every module and every app can use it.
 * Core's own routes, core modules and container apps (through /internal/core/customers) all go through these functions,
 * which keep the rules in one place and announce every change as an event (customer.created / .updated / .deleted)
 * in the same transaction (outbox -> webhooks and the app event bus).
 */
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
export const createCustomerSchema = z.object({ ...customerFields, code: z.string().trim().min(1).max(40).optional() }).partial({
  groupId: true, priceListId: true, assignedUserId: true, whatsappNumber: true, email: true, gstin: true,
  creditLimit: true, creditPolicy: true, paymentTermsDays: true
});
export const patchCustomerSchema = z.object(customerFields).partial().strict();
export type CreateCustomer = z.infer<typeof createCustomerSchema>;
export type PatchCustomer = z.infer<typeof patchCustomerSchema>;

const COLS = { businessName: 'business_name', groupId: 'group_id', priceListId: 'price_list_id', assignedUserId: 'assigned_user_id',
  whatsappNumber: 'whatsapp_number', email: 'email', gstin: 'gstin', creditLimit: 'credit_limit', creditPolicy: 'credit_policy',
  paymentTermsDays: 'payment_terms_days' };

export const CUSTOMER_SELECT = `id, code, business_name, group_id, price_list_id, assigned_user_id, whatsapp_number, email, gstin,
  credit_limit, credit_policy, payment_terms_days, opening_balance, status, created_at, updated_at`;

/** Who made a change: a person (user id) or an app in its own container (no user, the app named in the audit). */
export interface Actor { userId: string | null; app?: string }

export interface ListQuery { q?: string; groupId?: string; ids?: string[]; whatsapp?: string; assignedTo?: string | string[]; limit: number; offset: number }

async function emit(c: PoolClient, tenantId: string, type: string, row: { id: string; code: string; business_name: string; group_id: string | null; status: string }, extra: object = {}) {
  await c.query(`INSERT INTO outbox_events (tenant_id, event_type, entity_id, payload) VALUES ($1,$2,$3,$4)`,
    [tenantId, type, row.id, JSON.stringify({ customerId: row.id, code: row.code, businessName: row.business_name, groupId: row.group_id, status: row.status, ...extra })]);
}

export async function listCustomers(c: PoolClient, q: ListQuery) {
  const vals: unknown[] = [q.q ?? null, q.groupId ?? null, q.limit, q.offset];
  let extra = '';
  if (q.ids) { vals.push(q.ids); extra += ` AND id = ANY($${vals.length}::uuid[])`; }
  if (q.whatsapp) { vals.push(q.whatsapp); extra += ` AND whatsapp_number = $${vals.length}`; }
  // one person, or the people whose customers someone sees (N1b: team / chain)
  if (q.assignedTo) { vals.push(Array.isArray(q.assignedTo) ? q.assignedTo : [q.assignedTo]); extra += ` AND assigned_user_id = ANY($${vals.length}::uuid[])`; }
  return (await c.query(
    `SELECT ${CUSTOMER_SELECT} FROM customers
      WHERE deleted_at IS NULL AND ($1::text IS NULL OR business_name ILIKE '%' || $1 || '%' OR code ILIKE $1 || '%')
        AND ($2::uuid IS NULL OR group_id=$2)${extra}
      ORDER BY business_name LIMIT $3 OFFSET $4`, vals)).rows;
}

export async function getCustomer(c: PoolClient, id: string, assignedTo?: string | string[]) {
  const vals: unknown[] = [id];
  if (assignedTo) vals.push(Array.isArray(assignedTo) ? assignedTo : [assignedTo]);
  return found((await c.query(`SELECT ${CUSTOMER_SELECT} FROM customers WHERE id=$1 AND deleted_at IS NULL${assignedTo ? ' AND assigned_user_id = ANY($2::uuid[])' : ''}`, vals)).rows[0], 'Customer');
}

/** The caller has checked assignedUserId is a member of the workspace (users live on the platform). */
export async function createCustomer(c: PoolClient, tenantId: string, b: CreateCustomer, actor: Actor) {
  await assertInTenant(c, 'customer_groups', b.groupId, 'group');
  await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
  const code = b.code ?? (await nextNumber(c, tenantId, 'customer'));
  const r = (await c.query(
    `INSERT INTO customers (tenant_id, code, business_name, group_id, price_list_id, assigned_user_id, whatsapp_number, email,
                            gstin, credit_limit, credit_policy, payment_terms_days)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${CUSTOMER_SELECT}`,
    [tenantId, code, b.businessName, b.groupId ?? null, b.priceListId ?? null, b.assignedUserId ?? null, b.whatsappNumber ?? null,
     b.email ?? null, b.gstin ?? null, b.creditLimit ?? null, b.creditPolicy ?? null, b.paymentTermsDays ?? null])).rows[0];
  await audit(c, tenantId, actor.userId, 'customer.create', 'customer', r.id, { code, ...(actor.app ? { app: actor.app } : {}) });
  await emit(c, tenantId, 'customer.created', r);
  return r;
}

export async function updateCustomer(c: PoolClient, tenantId: string, id: string, b: PatchCustomer, actor: Actor) {
  await assertInTenant(c, 'customer_groups', b.groupId, 'group');
  await assertInTenant(c, 'price_lists', b.priceListId, 'price list');
  const u = buildUpdate(COLS, b, 2);
  const r = found((await c.query(`UPDATE customers SET ${u.sql} WHERE id=$1 AND deleted_at IS NULL RETURNING ${CUSTOMER_SELECT}`, [id, ...u.values])).rows[0], 'Customer');
  await audit(c, tenantId, actor.userId, 'customer.update', 'customer', id, { ...b, ...(actor.app ? { app: actor.app } : {}) });
  await emit(c, tenantId, 'customer.updated', r, { fields: Object.keys(b) });
  return r;
}

export async function deleteCustomer(c: PoolClient, tenantId: string, id: string, actor: Actor) {
  const r = found((await c.query(`UPDATE customers SET deleted_at=now(), whatsapp_number=NULL WHERE id=$1 AND deleted_at IS NULL RETURNING ${CUSTOMER_SELECT}`, [id])).rows[0], 'Customer');
  await audit(c, tenantId, actor.userId, 'customer.delete', 'customer', id, actor.app ? { app: actor.app } : undefined);
  await emit(c, tenantId, 'customer.deleted', r);
}
