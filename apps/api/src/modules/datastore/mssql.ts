import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import sql from 'mssql';
import { mssqlConfig, type MssqlConnection } from '@crm/app-sdk';
import { resolvePublicHost } from '../common/net-safety.js';
import { portAllowed, type Category, type StoreInput, type TestHooks, type TestResult } from './postgres.js';

/**
 * A customer's SQL Server 2019+ / Azure SQL database (D-Any phase 5). Same rules as Postgres and MySQL: the host must
 * resolve to a public address (test hooks aside), ports below 1024 are refused, the driver's text is never shown, and we
 * connect to the checked ADDRESS while TLS verifies the certificate against the NAME (`pinAddress` + `serverName`; the
 * SDK's MssqlAdapter does the same). TLS is always on ('verify': trusted certificate; 'require': any certificate).
 */
const MESSAGES: Record<Category, string> = {
  invalid_host: 'That host is not allowed or does not resolve to a public address.',
  unreachable: 'Could not reach the database. Check the host and port (SQL Server listens on 1433), and allow our server IP in your firewall.',
  tls_failed: 'The secure (TLS) connection failed. Your server must support encrypted connections with a valid certificate, or choose "require" if it uses a self-signed one.',
  auth_failed: 'The database rejected the user name or password (SQL Server login, not a Windows account).',
  database_missing: 'That database does not exist on the server, or this login may not open it.',
  needs_replica_set: 'The connection test failed.',
  failed: 'The connection test failed.'
};
const fail = (category: Category, message?: string): TestResult => ({ ok: false, category, message: message ?? MESSAGES[category] });

function categorize(e: unknown): Category {
  const err = e as { code?: string; message?: string; number?: number; originalError?: { code?: string; message?: string } };
  const code = err.code ?? err.originalError?.code ?? ''; const msg = `${err.message ?? ''} ${err.originalError?.message ?? ''}`;
  if (/Cannot open database|4060/.test(msg) || err.number === 4060) return 'database_missing';
  if (code === 'ELOGIN' || /Login failed/i.test(msg)) return 'auth_failed';
  if (/certificate|self[- ]signed|SSL|TLS|ERR_TLS/i.test(msg)) return 'tls_failed';
  if (['ESOCKET', 'ETIMEOUT', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN'].includes(code) || /timeout|connect/i.test(msg)) return 'unreachable';
  return 'failed';
}

export async function mssqlConnection(i: StoreInput, hooks: TestHooks = {}): Promise<MssqlConnection | Category> {
  if (!portAllowed(i.port)) return 'invalid_host';
  const exempt = hooks.exemptHosts?.includes(i.host) ?? false;
  let ip: string;
  try { ip = (exempt ? await (hooks.lookup ?? (async (h: string) => [h]))(i.host) : await resolvePublicHost(i.host, hooks.lookup))[0]!; }
  catch { return 'invalid_host'; }
  const plaintext = hooks.plaintextHosts?.includes(i.host) ?? false;
  return { host: i.host, pinAddress: isIP(i.host) ? i.host : ip, port: i.port, user: i.user, password: i.password, database: i.database, tlsMode: i.tlsMode, connectTimeout: 5000, ...(plaintext ? { plaintext: true } : {}) };
}

/** A short-lived connection: version (2019 = 15 or newer, or Azure SQL), and whether this login may create tables (a probe table). */
export async function testMssql(i: StoreInput, hooks: TestHooks = {}): Promise<TestResult> {
  const cfg = await mssqlConnection(i, hooks);
  if (typeof cfg === 'string') return fail(cfg);
  const t0 = Date.now();
  let pool: sql.ConnectionPool | undefined;
  try {
    pool = new sql.ConnectionPool(mssqlConfig(cfg, 1));
    pool.on('error', () => {});
    await pool.connect();
    const v = (await pool.request().query(`SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS major, CAST(SERVERPROPERTY('EngineEdition') AS INT) AS edition, CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(40)) AS ver`)).recordset[0] as { major: number | null; edition: number; ver: string };
    const azure = [5, 8].includes(Number(v.edition));   // Azure SQL Database, Azure SQL Managed Instance
    const version = azure ? `Azure SQL ${v.ver}` : `SQL Server ${v.ver}`;
    if (!azure && Number(v.major ?? 0) < 15) return { ok: false, category: 'failed', message: 'This needs SQL Server 2019 or newer (or Azure SQL).' };
    let canCreateTables = true;
    const probe = `crm_probe_${randomBytes(4).toString('hex')}`;
    try { await pool.request().batch(`CREATE TABLE "${probe}" (id INT); DROP TABLE "${probe}";`); } catch { canCreateTables = false; }
    return { ok: true, latencyMs: Date.now() - t0, serverVersion: version, canCreateTables };
  } catch (e) {
    return fail(categorize(e));
  } finally {
    await pool?.close().catch(() => {});
  }
}
