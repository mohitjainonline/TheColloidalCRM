import type { Pool } from '@crm/db';
import { SecretVault } from '@crm/shared';
import { connectionConfig, type TestHooks } from './postgres.js';
import { provisionStore, type TenantProfile } from './provision.js';
import { unavailable } from './router.js';

/**
 * The business profile and the app list live on the platform and are mirrored into the customer's database (business rules read them there).
 * Call after any change to the profile or to the apps. Returns false when the tenant has no database of their own (nothing to mirror).
 * Throws (503) when the database cannot be reached, so a change never silently leaves the two copies different.
 */
export async function syncMirror(d: { adminPool: Pool; vault: SecretVault; hooks?: TestHooks }, tenantId: string, override?: { settings: unknown }): Promise<boolean> {
  const s = (await d.adminPool.query(
    `SELECT id, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores WHERE tenant_id=$1 AND app_slug IS NULL AND kind = 'byodb' AND engine = 'postgres' AND status <> 'disconnected' AND secret_enc IS NOT NULL`, [tenantId])).rows[0];   // D-Any: only a PostgreSQL workspace store holds core's mirror
  if (!s) return false;
  const cred = JSON.parse(d.vault.decrypt(s.secret_enc, s.key_version, `${tenantId}:${s.id}`)) as { user: string; password: string };
  const cfg = await connectionConfig({ host: s.host, port: s.port, database: s.database_name, tlsMode: s.tls_mode, ...cred }, d.hooks);
  if (typeof cfg === 'string') throw unavailable();
  const profile = (await d.adminPool.query<TenantProfile>(
    `SELECT id, legal_name, display_name, state, address, timezone, currency, gstin, tax_details, settings FROM tenants WHERE id=$1`, [tenantId])).rows[0]!;
  // override: the caller is inside a not-yet-committed platform transaction and mirrors the settings it is about to commit
  try { await provisionStore(cfg, override ? { ...profile, settings: override.settings } : profile); } catch (e) { if ((e as { status?: number }).status === 409) throw e; throw unavailable(); }
  return true;
}
