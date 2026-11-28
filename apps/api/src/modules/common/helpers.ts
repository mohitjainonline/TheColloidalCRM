import type { PoolClient } from 'pg';
import { withTenant, type Pool } from '@crm/db';
import { badRequest, notFound } from '@crm/shared';

/** Next human number for a tenant sequence (ORD-00001 …). Row-locked by UPDATE, so concurrency-safe. */
export async function nextNumber(c: PoolClient, tenantId: string, code: 'order' | 'invoice' | 'customer'): Promise<string> {
  const r = await c.query<{ prefix: string; n: string; padding: number }>(
    `UPDATE number_sequences SET next_value = next_value + 1
      WHERE tenant_id=$1 AND code=$2 AND fiscal_year=''
      RETURNING prefix, (next_value - 1)::text AS n, padding`, [tenantId, code]);
  const row = r.rows[0];
  if (!row) throw new Error(`Number sequence '${code}' missing for tenant`);
  return `${row.prefix}${row.n.padStart(row.padding, '0')}`;
}

const TABLES = new Set(['customers', 'customer_groups', 'products', 'price_lists']);

/**
 * Foreign keys are checked by Postgres WITHOUT row level security, so a client could reference
 * another tenant's UUID. Every client-supplied reference must be verified through the RLS-scoped
 * connection first: the SELECT below only sees the current tenant's rows.
 */
export async function assertInTenant(c: PoolClient, table: string, id: string | null | undefined, label = table): Promise<void> {
  if (!id) return;
  if (!TABLES.has(table)) throw new Error('assertInTenant: table not allowed');
  const r = await c.query(`SELECT 1 FROM ${table} WHERE id=$1 AND ${table === 'price_lists' || table === 'customer_groups' ? 'true' : 'deleted_at IS NULL'}`, [id]);
  if (!r.rowCount) throw badRequest(`Unknown ${label}`);
}

/** Users live on the platform (control plane), never in a customer database, so membership is checked there. */
export async function assertMemberOf(control: Pool, tenantId: string, userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const r = await withTenant(control, tenantId, (c) => c.query(`SELECT 1 FROM memberships WHERE user_id=$1 AND status='active'`, [userId]));
  if (!r.rowCount) throw badRequest('Unknown user');
}

export async function audit(
  c: PoolClient, tenantId: string, userId: string | null, action: string, entity: string, entityId: string | null, data?: unknown
): Promise<void> {
  await c.query(
    `INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, userId, userId ? 'user' : 'system', action, entity, entityId, data === undefined ? null : JSON.stringify(data)]);
}

/** Build "col=$n, …" from a camelCase patch using an allow-list (prevents column injection). */
export function buildUpdate(map: Record<string, string>, patch: Record<string, unknown>, startAt = 1) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(map)) {
    if (patch[key] !== undefined) { values.push(patch[key]); sets.push(`${col}=$${startAt + values.length - 1}`); }
  }
  if (!sets.length) throw badRequest('Nothing to update');
  return { sql: sets.join(', '), values };
}

export const found = <T>(row: T | undefined, what = 'Record'): T => {
  if (!row) throw notFound(`${what} not found`);
  return row;
};
