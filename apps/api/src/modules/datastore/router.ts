import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { AppError, SecretVault } from '@crm/shared';
import type { Pool, TenantPools } from '@crm/db';
import { connectionConfig, type StoreInput, type TestHooks } from './postgres.js';

export const DATA_MIGRATIONS_DIR = process.env.DATA_MIGRATIONS_DIR ?? fileURLToPath(new URL('../../../../../db/data/postgres', import.meta.url));
let latest: number | undefined;
/** Number of data-plane migrations shipped with this release; stores below it must be upgraded before use. */
export async function latestSchemaVersion(): Promise<number> {
  latest ??= (await readdir(DATA_MIGRATIONS_DIR)).filter((f) => /^\d+_.+\.sql$/.test(f)).length;
  return latest;
}

export const unavailable = () => new AppError(503, 'datastore_unavailable', 'Your database is not reachable right now. Check that it is running and that our server IP is allowed, then try again.');
const guarded = (pool: pg.Pool): Pool => ({ connect: async () => { try { return await pool.connect(); } catch { throw unavailable(); } } }) as unknown as Pool;

interface Store { id: string; host: string; port: number; database_name: string; tls_mode: 'verify' | 'require'; secret_enc: Buffer; key_version: number; schema_version: number }
const DESC_TTL = 30_000;        // how long "does this tenant have a store" is remembered
const POOL_TTL = 10 * 60_000;   // pools are rebuilt periodically so the resolved address is re-validated

/**
 * Resolves, per tenant, the database that holds their business data: their own (BYODB) or, for tenants that have not connected
 * one, the platform database (legacy mode, protected by row-level security). Only a PostgreSQL workspace store holds core's
 * own tables; a MySQL workspace store (D-Any) serves the apps only, so core keeps using the platform database for that tenant. Pools are small and capped so RAM stays bounded.
 */
export class DataRouter implements TenantPools {
  private descs = new Map<string, { at: number; store?: Store }>();
  private pools = new Map<string, { pool: pg.Pool; storeId: string; at: number }>();
  constructor(private d: { controlPool: Pool; adminPool: Pool; vault: SecretVault; hooks?: TestHooks; maxPools?: number }) {}

  async poolFor(tenantId: string): Promise<Pool> {
    const store = await this.storeOf(tenantId);
    if (!store) return this.d.controlPool;
    if (store.schema_version < (await latestSchemaVersion())) throw new AppError(503, 'datastore_schema_outdated', 'Your database needs an upgrade. An admin can run it from Integrations > Your database.');
    const hit = this.pools.get(tenantId);
    if (hit && hit.storeId === store.id && Date.now() - hit.at < POOL_TTL) { this.pools.delete(tenantId); this.pools.set(tenantId, hit); return guarded(hit.pool); } // LRU touch
    if (hit) { this.pools.delete(tenantId); void hit.pool.end().catch(() => {}); }
    const pool = await this.build(tenantId, store);
    this.pools.set(tenantId, { pool, storeId: store.id, at: Date.now() });
    while (this.pools.size > (this.d.maxPools ?? 50)) { const [k, v] = this.pools.entries().next().value as [string, { pool: pg.Pool }]; this.pools.delete(k); void v.pool.end().catch(() => {}); }
    return guarded(pool);
  }

  /** Forget a tenant's cached routing (after connect / disconnect / upgrade). */
  evict(tenantId: string): void {
    this.descs.delete(tenantId);
    const p = this.pools.get(tenantId); this.pools.delete(tenantId);
    if (p) void p.pool.end().catch(() => {});
  }
  async close(): Promise<void> { for (const t of [...this.pools.keys()]) this.evict(t); }

  private async storeOf(tenantId: string): Promise<Store | undefined> {
    const c = this.descs.get(tenantId);
    if (c && Date.now() - c.at < (this.d.hooks?.descTtlMs ?? DESC_TTL)) return c.store;
    const store = (await this.d.adminPool.query<Store>(
      `SELECT id, host, port, database_name, tls_mode, secret_enc, key_version, schema_version FROM data_stores
        WHERE tenant_id=$1 AND app_slug IS NULL AND kind = 'byodb' AND engine = 'postgres' AND status <> 'disconnected' AND secret_enc IS NOT NULL`, [tenantId])).rows[0];
    this.descs.set(tenantId, { at: Date.now(), store });
    return store;
  }

  private async build(tenantId: string, s: Store): Promise<pg.Pool> {
    const cred = JSON.parse(this.d.vault.decrypt(s.secret_enc, s.key_version, `${tenantId}:${s.id}`)) as { user: string; password: string };
    const input: StoreInput = { host: s.host, port: s.port, database: s.database_name, tlsMode: s.tls_mode, ...cred };
    const cfg = await connectionConfig(input, this.d.hooks);
    if (typeof cfg === 'string') throw unavailable();
    const pool = new pg.Pool({ ...cfg, max: 2, idleTimeoutMillis: 60_000 });
    pool.on('error', () => { /* idle client dropped; the pool replaces it */ });
    return pool;
  }
}
