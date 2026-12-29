import { isIP } from 'node:net';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { resolvePublicHost } from '../common/net-safety.js';
import { portAllowed, type Category, type StoreInput, type TestHooks, type TestResult } from './postgres.js';

/**
 * A customer's MySQL 8 database for an app (R9). Same rules as Postgres: the host must resolve to a public address
 * (test hooks aside), ports below 1024 are refused, the driver's text is never shown, and we connect to the checked
 * ADDRESS while TLS verifies the certificate against the NAME (`pinAddress`; the SDK's MySqlAdapter does the same).
 */
export interface MysqlConnection {
  host: string; pinAddress: string; port: number; user: string; password: string; database: string;
  ssl?: { rejectUnauthorized: boolean; verifyIdentity: boolean }; connectTimeout: number;
}

const MESSAGES: Record<Category, string> = {
  invalid_host: 'That host is not allowed or does not resolve to a public address.',
  unreachable: 'Could not reach the database. Check the host and port, and allow our server IP in your firewall.',
  tls_failed: 'The secure (TLS) connection failed. Your server must support TLS with a valid certificate, or choose "require" if it uses a self-signed one.',
  auth_failed: 'The database rejected the user name or password.',
  database_missing: 'That database name does not exist on the server.',
  needs_replica_set: 'The connection test failed.',
  failed: 'The connection test failed.'
};
const fail = (category: Category): TestResult => ({ ok: false, category, message: MESSAGES[category] });

function categorize(e: unknown): Category {
  const err = e as { code?: string; message?: string };
  const code = err.code ?? ''; const msg = err.message ?? '';
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') return 'auth_failed';
  if (code === 'ER_BAD_DB_ERROR') return 'database_missing';
  if (/HANDSHAKE_SSL|CERT|SELF_SIGNED|ERR_TLS/.test(code) || /SSL|TLS|certificate|secure connection/i.test(msg)) return 'tls_failed';
  if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'PROTOCOL_CONNECTION_LOST'].includes(code) || /timeout/i.test(msg)) return 'unreachable';
  return 'failed';
}

export async function mysqlConnection(i: StoreInput, hooks: TestHooks = {}): Promise<MysqlConnection | Category> {
  if (!portAllowed(i.port)) return 'invalid_host';
  const exempt = hooks.exemptHosts?.includes(i.host) ?? false;
  let ip: string;
  try { ip = (exempt ? await (hooks.lookup ?? (async (h: string) => [h]))(i.host) : await resolvePublicHost(i.host, hooks.lookup))[0]!; }
  catch { return 'invalid_host'; }
  const plaintext = hooks.plaintextHosts?.includes(i.host) ?? false;
  const verify = i.tlsMode === 'verify';
  return { host: i.host, pinAddress: ip, port: i.port, user: i.user, password: i.password, database: i.database, connectTimeout: 5000,
    ...(plaintext ? {} : { ssl: { rejectUnauthorized: verify, verifyIdentity: verify && !isIP(i.host) } }) };
}

/** Open a short-lived connection: version, and whether this user may create tables (a probe table, created and dropped at once). */
export async function testMysql(i: StoreInput, hooks: TestHooks = {}): Promise<TestResult> {
  const cfg = await mysqlConnection(i, hooks);
  if (typeof cfg === 'string') return fail(cfg);
  const { pinAddress, ...opts } = cfg;
  const t0 = Date.now();
  let c: mysql.Connection | undefined;
  try {
    c = await mysql.createConnection({ ...opts, stream: () => net.connect({ host: pinAddress, port: cfg.port }) as never });
    const [rows] = await c.query('SELECT VERSION() AS v');
    const version = `MySQL ${String((rows as { v: string }[])[0]?.v ?? '').split('-')[0]}`;
    let canCreateTables = true;
    const probe = `crm_probe_${randomBytes(4).toString('hex')}`;
    try { await c.query(`CREATE TABLE \`${probe}\` (id INT)`); await c.query(`DROP TABLE \`${probe}\``); } catch { canCreateTables = false; }
    if (!/^MySQL 8\./.test(version)) return { ok: false, category: 'failed', message: 'This needs MySQL 8 or newer.' };
    return { ok: true, latencyMs: Date.now() - t0, serverVersion: version, canCreateTables };
  } catch (e) {
    return fail(categorize(e));
  } finally {
    await c?.end().catch(() => {});
  }
}
