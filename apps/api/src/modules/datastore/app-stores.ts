import type { ClientConfig } from 'pg';
import type { Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { connectionConfig, type TestHooks } from './postgres.js';
import { unavailable } from './router.js';

/** What an app container receives for one workspace: the store to use and how to connect (credentials decrypted, address pinned). */
export interface AppStoreConfig { id: string; engine: 'postgres'; connection: ClientConfig; scope: 'app' | 'workspace' }

/**
 * Where an app keeps one workspace's data: the store chosen for that app, else the workspace default.
 * (The platform starter store, a database of its own per workspace on our server, comes with the hosted add-on, P31.)
 * The host is checked against the public-address rule again here and connected to by address, as for the workspace store.
 */
export async function resolveForApp(d: { adminPool: Pool; vault: SecretVault; hooks?: TestHooks }, tenantId: string, appSlug: string): Promise<AppStoreConfig> {
  const s = (await d.adminPool.query<{ id: string; app_slug: string | null; engine: string; host: string; port: number; database_name: string; tls_mode: 'verify' | 'require'; secret_enc: Buffer; key_version: number }>(
    `SELECT id, app_slug, engine, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores
      WHERE tenant_id=$1 AND (app_slug=$2 OR app_slug IS NULL) AND status <> 'disconnected' AND secret_enc IS NOT NULL
      ORDER BY app_slug NULLS LAST LIMIT 1`, [tenantId, appSlug])).rows[0];
  if (!s) throw new AppError(409, 'datastore_not_configured', 'Connect a database for this app first (Settings, Your database).');
  if (s.engine !== 'postgres') throw new AppError(501, 'engine_not_available', `${s.engine} stores are not supported yet.`);
  const cred = JSON.parse(d.vault.decrypt(s.secret_enc, s.key_version, `${tenantId}:${s.id}`)) as { user: string; password: string };
  const cfg = await connectionConfig({ host: s.host, port: s.port, database: s.database_name, tlsMode: s.tls_mode, ...cred }, d.hooks);
  if (typeof cfg === 'string') throw unavailable();
  return { id: s.id, engine: 'postgres', connection: cfg, scope: s.app_slug ? 'app' : 'workspace' };
}
