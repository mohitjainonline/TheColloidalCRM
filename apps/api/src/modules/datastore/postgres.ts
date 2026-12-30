import { isIP } from 'node:net';
import { Client, type ClientConfig } from 'pg';
import { resolvePublicHost, type Lookup } from '../common/net-safety.js';

export interface StoreInput { host: string; port: number; database: string; user: string; password: string; tlsMode: 'verify' | 'require' }
export type Category = 'invalid_host' | 'unreachable' | 'tls_failed' | 'auth_failed' | 'database_missing' | 'needs_replica_set' | 'failed';
export type TestResult =
  | { ok: true; latencyMs: number; serverVersion: string; canCreateTables: boolean }
  | { ok: false; category: Category; message: string };

/** Test-only switches (never set in production): let named hosts skip the public-address rule and/or use plaintext. */
export interface TestHooks { lookup?: Lookup; exemptHosts?: string[]; plaintextHosts?: string[]; rateLimit?: number; descTtlMs?: number; movePollMs?: number; masterSettleMs?: number; outboxWaitMs?: number }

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

/** Ports below 1024 (ssh, smtp, http, https, …) are refused: a database connection must not be usable to probe other services. */
export const portAllowed = (p: number) => Number.isInteger(p) && p >= 1024 && p <= 65535;

const TLS_CODES = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);

function categorize(e: unknown): Category {
  const err = e as { code?: string; message?: string };
  const code = err.code ?? '';
  const msg = err.message ?? '';
  if (code === '28P01' || code === '28000') return 'auth_failed';
  if (code === '3D000') return 'database_missing';
  if (TLS_CODES.has(code) || /SSL|TLS|certificate/i.test(msg)) return 'tls_failed';
  if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN'].includes(code) || /timeout|terminated/i.test(msg)) return 'unreachable';
  return 'failed';
}

/**
 * Validate the target and build the driver config. We connect to the ADDRESS that passed the public-address check (not the name,
 * so a DNS change between check and connect cannot redirect us), and keep the name only for TLS server-name verification.
 */
export async function connectionConfig(i: StoreInput, hooks: TestHooks = {}): Promise<ClientConfig | Category> {
  if (!portAllowed(i.port)) return 'invalid_host';
  const exempt = hooks.exemptHosts?.includes(i.host) ?? false;
  let ip: string;
  try {
    const addrs = exempt ? await (hooks.lookup ?? (async (h: string) => [h]))(i.host) : await resolvePublicHost(i.host, hooks.lookup);
    ip = addrs[0]!;
  } catch { return 'invalid_host'; }
  const plaintext = hooks.plaintextHosts?.includes(i.host) ?? false;
  return {
    host: ip, port: i.port, database: i.database, user: i.user, password: i.password,
    ssl: plaintext ? false : { rejectUnauthorized: i.tlsMode === 'verify', ...(isIP(i.host) ? {} : { servername: i.host }) },
    connectionTimeoutMillis: 5000, statement_timeout: 15000, query_timeout: 15000, application_name: 'unified-crm'
  };
}

/** Open a short-lived connection and run harmless read-only checks. Never returns driver text: only a fixed message per category. */
export async function testPostgres(i: StoreInput, hooks: TestHooks = {}): Promise<TestResult> {
  const cfg = await connectionConfig(i, hooks);
  if (typeof cfg === 'string') return fail(cfg);
  const client = new Client(cfg);
  client.on('error', () => { /* connection dropped after the test; nothing to do */ });
  const t0 = Date.now();
  try {
    await client.connect();
    const v = await client.query<{ v: string; c: boolean }>(`SELECT version() AS v, has_schema_privilege(current_user, current_schema(), 'CREATE') AS c`);
    return { ok: true, latencyMs: Date.now() - t0, serverVersion: (v.rows[0]?.v ?? '').split(' ').slice(0, 2).join(' '), canCreateTables: !!v.rows[0]?.c };
  } catch (e) {
    return fail(categorize(e));
  } finally {
    await client.end().catch(() => {});
  }
}
