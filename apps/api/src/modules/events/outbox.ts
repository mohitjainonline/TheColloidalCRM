import { withTenant, withTx, type DataPool, type Pool } from '@crm/db';

export interface OutboxEvent { eventId: string; tenantId: string; eventType: string; entityId: string | null; payload: unknown }
export interface OutboxDeps { adminPool: Pool; pool: DataPool; publish: (e: OutboxEvent) => Promise<void>; limit?: number }

const SELECT = `SELECT id, tenant_id, event_type, entity_id, payload FROM outbox_events WHERE processed_at IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`;
type Row = { id: string; tenant_id: string; event_type: string; entity_id: string | null; payload: unknown };

/**
 * One pass over every outbox: events committed together with business changes are published exactly once the change is durable.
 * The outbox lives with the business data, so it is read from the platform database (tenants without their own database)
 * AND from each connected tenant database. A database that is down is skipped and retried on the next pass.
 */
export async function pollOutboxOnce(d: OutboxDeps): Promise<number> {
  const limit = d.limit ?? 50;
  const drain = async (c: import('pg').PoolClient) => {
    const { rows } = await c.query<Row>(SELECT, [limit]);
    for (const r of rows) {
      await d.publish({ eventId: r.id, tenantId: r.tenant_id, eventType: r.event_type, entityId: r.entity_id, payload: r.payload });
      await c.query('UPDATE outbox_events SET processed_at = now() WHERE id = $1', [r.id]);
    }
    return rows.length;
  };
  let n = await withTx(d.adminPool, drain);
  const stores = (await d.adminPool.query<{ tenant_id: string }>(`SELECT tenant_id FROM data_stores WHERE app_slug IS NULL AND kind = 'byodb' AND engine = 'postgres' AND status <> 'disconnected' AND secret_enc IS NOT NULL`)).rows;
  for (const s of stores) {
    try { n += await withTenant(d.pool, s.tenant_id, drain); } catch { /* unreachable or outdated database: skipped this round */ }
  }
  return n;
}
