import type { ClientConfig } from 'pg';
import type { Pool } from '@crm/db';
import { AppError, SecretVault } from '@crm/shared';
import { hostedMoveConfig, type HostedStores } from './hosted.js';
import type { GoogleSheets, SheetsAccess } from './google.js';
import { connectionConfig, type Category, type StoreInput, type TestHooks } from './postgres.js';
import { mysqlConnection, type MysqlConnection } from './mysql.js';
import { mssqlConnection } from './mssql.js';
import { mongoConnection } from './mongodb.js';
import type { MssqlConnection, MongoConnection } from '@crm/app-sdk';
import { unavailable } from './router.js';
import { appBySlug } from '../marketplace/registry.js';

/** What an app container receives for one workspace: the store to use and how to connect (credentials decrypted). */
export type AppStoreConfig =
  | { id: string; engine: 'postgres'; connection: ClientConfig; migrator?: ClientConfig; scope: 'app' | 'workspace' | 'hosted' }
  | { id: string; engine: 'mysql'; connection: MysqlConnection; scope: 'app' | 'workspace' }   // R9: a customer's MySQL 8 (pinned address, TLS name check); D-Any: also the workspace's one store
  | { id: string; engine: 'mssql'; connection: MssqlConnection; scope: 'app' | 'workspace' }     // D-Any phase 5: SQL Server 2019+ / Azure SQL (pinned address, TLS name check)
  | { id: string; engine: 'mongodb'; connection: MongoConnection; scope: 'app' | 'workspace' }   // D-Any phase 5: MongoDB replica set / Atlas (every member pinned)
  | { id: string; engine: 'sheets'; connection: SheetsAccess; scope: 'app' | 'workspace' };   // P22: the app's own Google Sheet; D-Any phase 2: the workspace's one sheet (each app its own prefixed tabs)   // P22: the app's own Google Sheet (access token, never the refresh token)

/** Customer databases that only apps use (core's own SQL stays PostgreSQL): MySQL 8, SQL Server, MongoDB. */
export type CustomerEngine = 'mysql' | 'mssql' | 'mongodb';
export const isCustomerEngine = (e: string): e is CustomerEngine => e === 'mysql' || e === 'mssql' || e === 'mongodb';
export const ENGINE_LABEL: Record<string, string> = { postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', mongodb: 'MongoDB', sheets: 'a Google Sheet' };
/** The connection an app receives for a customer database (address checked and pinned), or why not. */
export async function customerConnection(engine: CustomerEngine, input: StoreInput, hooks?: TestHooks): Promise<MysqlConnection | MssqlConnection | MongoConnection | Category> {
  return engine === 'mysql' ? mysqlConnection(input, hooks) : engine === 'mssql' ? mssqlConnection(input, hooks) : mongoConnection(input, hooks);
}

/**
 * Where an app keeps one workspace's data:
 *   1. the store chosen for that app (customer database), else
 *   2. the workspace's own database (customer database), else
 *   3. the workspace's hosted store on our server, created on first need (P31; when hosted stores are enabled). It comes
 *      with two logins (P21): `connection` for the app at runtime (rows only) and `migrator` for its migrations (DDL).
 *      A customer database has one login (theirs) for both.
 * Customer databases: the host is checked against the public-address rule again and connected to by address.
 * D-Any: the workspace store may be MySQL; an app that cannot run on MySQL then uses the hosted store (or is refused).
 */
export async function resolveForApp(d: { adminPool: Pool; vault: SecretVault; hooks?: TestHooks; hosted?: HostedStores; google?: GoogleSheets }, tenantId: string, appSlug: string): Promise<AppStoreConfig> {
  const s = (await d.adminPool.query<{ id: string; app_slug: string | null; kind: 'byodb' | 'hosted'; engine: string; host: string; port: number; database_name: string; tls_mode: 'verify' | 'require'; secret_enc: Buffer; key_version: number }>(
    `SELECT id, app_slug, kind, engine, host, port, database_name, tls_mode, secret_enc, key_version FROM data_stores
      WHERE tenant_id=$1 AND (app_slug=$2 OR app_slug IS NULL) AND status <> 'disconnected' AND secret_enc IS NOT NULL
      ORDER BY app_slug NULLS LAST, (kind = 'hosted') LIMIT 1`, [tenantId, appSlug])).rows[0];
  if (!s || s.kind === 'hosted') {
    if (!d.hosted?.enabled) throw s ? unavailable() : new AppError(409, 'datastore_not_configured', 'Connect a database for this app first (Settings, Your database).');
    const h = await d.hosted.forApp(tenantId, s ? (await d.hosted.row(tenantId)) : undefined);
    return { id: h.row.id, engine: 'postgres', connection: h.connection, migrator: h.migrator, scope: 'hosted' };
  }
  if (s.engine === 'sheets' && s.app_slug) {
    if (!d.google?.enabled) throw unavailable();
    return { id: s.id, engine: 'sheets', connection: await d.google.access(tenantId, s), scope: 'app' };
  }
  if (s.engine === 'sheets' && !s.app_slug) {
    if (!(appBySlug(appSlug)?.engines ?? ['postgres']).includes('sheets')) {   // an app that cannot run on Sheets: hosted, as for MySQL
      if (!d.hosted?.enabled) throw new AppError(409, 'engine_not_supported', 'This app cannot keep its data in a Google Sheet. Give it its own database (Settings, Your database).');
      const h = await d.hosted.forApp(tenantId);
      return { id: h.row.id, engine: 'postgres', connection: h.connection, migrator: h.migrator, scope: 'hosted' };
    }
    if (!d.google?.enabled) throw unavailable();
    return { id: s.id, engine: 'sheets', connection: await d.google.access(tenantId, s), scope: 'workspace' };
  }
  if (isCustomerEngine(s.engine) && !s.app_slug && !(appBySlug(appSlug)?.engines ?? ['postgres']).includes(s.engine)) {
    // an app that cannot run on the workspace's engine keeps its data in the hosted store (or is refused when hosting is off)
    if (!d.hosted?.enabled) throw new AppError(409, 'engine_not_supported', `This app cannot keep its data in ${ENGINE_LABEL[s.engine]}. Give it its own database (Settings, Your database).`);
    const h = await d.hosted.forApp(tenantId);
    return { id: h.row.id, engine: 'postgres', connection: h.connection, migrator: h.migrator, scope: 'hosted' };
  }
  if (isCustomerEngine(s.engine)) {
    const cred = JSON.parse(d.vault.decrypt(s.secret_enc, s.key_version, `${tenantId}:${s.id}`)) as { user: string; password: string };
    const cfg = await customerConnection(s.engine, { host: s.host, port: s.port, database: s.database_name, tlsMode: s.tls_mode, ...cred }, d.hooks);
    if (typeof cfg === 'string') throw unavailable();
    return { id: s.id, engine: s.engine, connection: cfg, scope: s.app_slug ? 'app' : 'workspace' } as AppStoreConfig;
  }
  if (s.engine !== 'postgres') throw new AppError(501, 'engine_not_available', `${s.engine} stores are not supported yet.`);
  const cred = JSON.parse(d.vault.decrypt(s.secret_enc, s.key_version, `${tenantId}:${s.id}`)) as { user: string; password: string };
  const cfg = await connectionConfig({ host: s.host, port: s.port, database: s.database_name, tlsMode: s.tls_mode, ...cred }, d.hooks);
  if (typeof cfg === 'string') throw unavailable();
  return { id: s.id, engine: 'postgres', connection: cfg, scope: s.app_slug ? 'app' : 'workspace' };
}

/**
 * The store a running move (R9) copies into, for the app that runs it, in that workspace, only while it runs. Same
 * address rules and connection settings as a store in use.
 */
export async function resolveMoveTarget(d: { adminPool: Pool; vault: SecretVault; hooks?: TestHooks }, tenantId: string, appSlug: string, moveId: string): Promise<AppStoreConfig> {
  const m = (await d.adminPool.query<{ id: string; engine: 'postgres' | CustomerEngine; host: string; port: number; database_name: string; tls_mode: 'verify' | 'require'; secret_enc: Buffer; key_version: number; to_hosted: boolean }>(
    `SELECT id, engine, host, port, database_name, tls_mode, secret_enc, key_version, to_hosted FROM data_store_moves
      WHERE id=$1 AND tenant_id=$2 AND app_slug=$3 AND status='running' AND secret_enc IS NOT NULL`, [moveId, tenantId, appSlug])).rows[0];
  if (!m) throw new AppError(404, 'move_not_found', 'No running move for this app.');
  const cred = JSON.parse(d.vault.decrypt(m.secret_enc, m.key_version, `${tenantId}:${m.id}`)) as { user: string; password: string };
  const input = { host: m.host, port: m.port, database: m.database_name, tlsMode: m.tls_mode, ...cred };
  // D-Any: back to One's hosted database (a fresh one made by the job, on our internal network: no public-address rule, no TLS)
  if (m.to_hosted) return { id: m.id, engine: 'postgres', connection: hostedMoveConfig(input), scope: 'app' };
  if (isCustomerEngine(m.engine)) {
    const cfg = await customerConnection(m.engine, input, d.hooks);
    if (typeof cfg === 'string') throw unavailable();
    return { id: m.id, engine: m.engine, connection: cfg, scope: 'app' } as AppStoreConfig;
  }
  const cfg = await connectionConfig(input, d.hooks);
  if (typeof cfg === 'string') throw unavailable();
  return { id: m.id, engine: 'postgres', connection: cfg, scope: 'app' };
}
