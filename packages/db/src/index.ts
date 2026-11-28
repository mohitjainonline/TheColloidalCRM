import pg from 'pg';

export type { PoolClient } from 'pg';
export type Pool = pg.Pool;

/**
 * Anything that can say which database holds a tenant's business data. With BYODB the answer differs per tenant
 * (their own database), and falls back to the platform database for tenants that have not connected one.
 */
export interface TenantPools { poolFor(tenantId: string): Promise<pg.Pool> }
export type DataPool = pg.Pool | TenantPools;
const isRouter = (p: DataPool): p is TenantPools => typeof (p as TenantPools).poolFor === 'function';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000 });
}

/**
 * Run `fn` in a transaction with the tenant context set. Postgres RLS then restricts every
 * statement to this tenant. `tenantId` MUST come from the authenticated identity, never from the client.
 * Uses set_config(..., true) = SET LOCAL, so the context cannot leak to the next pooled use.
 */
export async function withTenant<T>(source: DataPool, tenantId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('Invalid tenant id');
  const pool = isRouter(source) ? await source.poolFor(tenantId) : source;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Plain transaction without tenant context – for platform-level work on the admin pool only. */
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export { migrate } from './migrate.js';
