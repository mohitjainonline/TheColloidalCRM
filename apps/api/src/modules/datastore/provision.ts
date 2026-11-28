import pg from 'pg';
import { migrate } from '@crm/db';
import { AppError } from '@crm/shared';
import { DATA_MIGRATIONS_DIR } from './router.js';

export interface TenantProfile { id: string; legal_name: string; display_name: string | null; state: string | null; address: unknown; timezone: string; currency: string; gstin: string | null; tax_details: unknown; settings: unknown }

/**
 * Install or upgrade the data-plane schema in the customer's database and seed the single-tenant basics
 * (business profile mirror, number sequences). Idempotent: safe to run again for upgrades or after a reconnect.
 */
export async function provisionStore(cfg: pg.ClientConfig, tenant: TenantProfile): Promise<{ schemaVersion: number }> {
  try {
    await migrate({ ...cfg, statement_timeout: 120_000, query_timeout: 120_000 }, DATA_MIGRATIONS_DIR, () => {});
    const c = new pg.Client(cfg);
    await c.connect();
    try {
      await c.query('BEGIN');
      const other = (await c.query<{ id: string }>('SELECT id FROM tenants WHERE id <> $1 LIMIT 1', [tenant.id])).rows[0];
      if (other) throw new AppError(409, 'datastore_belongs_to_other', 'This database already belongs to another workspace. Use an empty database.');
      await c.query(
        `INSERT INTO tenants (id, legal_name, display_name, state, address, timezone, currency, gstin, tax_details, settings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id) DO UPDATE SET legal_name=EXCLUDED.legal_name, display_name=EXCLUDED.display_name, state=EXCLUDED.state, address=EXCLUDED.address,
           timezone=EXCLUDED.timezone, currency=EXCLUDED.currency, gstin=EXCLUDED.gstin, tax_details=EXCLUDED.tax_details, settings=EXCLUDED.settings, updated_at=now()`,
        [tenant.id, tenant.legal_name, tenant.display_name, tenant.state, JSON.stringify(tenant.address ?? null), tenant.timezone, tenant.currency, tenant.gstin,
          JSON.stringify(tenant.tax_details ?? {}), JSON.stringify(tenant.settings ?? {})]);
      for (const [code, prefix] of [['order', 'ORD-'], ['invoice', 'INV-'], ['customer', 'CUS-']] as const)
        await c.query('INSERT INTO number_sequences (tenant_id, code, prefix) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [tenant.id, code, prefix]);
      await c.query('COMMIT');
      return { schemaVersion: Number((await c.query('SELECT count(*) FROM schema_migrations')).rows[0].count) };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { await c.end().catch(() => {}); }
  } catch (e) {
    if (e instanceof AppError) throw e;
    const code = (e as { code?: string }).code;
    if (code === '42501') throw new AppError(422, 'datastore_needs_privileges', 'This database user needs permission to create tables in the public schema (and the pg_trgm and citext extensions).');
    if (code === '0A000' || code === '58P01') throw new AppError(422, 'datastore_extension_missing', 'Your PostgreSQL server must provide the pg_trgm and citext extensions.');
    throw new AppError(422, 'datastore_setup_failed', 'Setting up the schema in your database failed. Use an empty database in the public schema and a user that owns it.');
  }
}
