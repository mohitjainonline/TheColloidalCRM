import dns from 'node:dns';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { mongoClientFor, mongoSupportsTransactions, NOT_REPLICA_SET, type MongoConnection } from '@crm/app-sdk';
import { resolvePublicHost } from '../common/net-safety.js';
import { portAllowed, type Category, type StoreInput, type TestHooks, type TestResult } from './postgres.js';

/**
 * A customer's MongoDB (D-Any phase 5): MongoDB Atlas or their own replica set (transactions need one; a single server is
 * refused with a clear message). The host field takes
 *   - `mongodb+srv://cluster0.abcd.mongodb.net` (Atlas): we read the SRV and TXT records ourselves (members, replicaSet,
 *     authSource), every member must be inside the cluster's domain and resolve to a public address;
 *   - `db1.example.com` or `db1.example.com:27017,db2.example.com:27017` (own servers).
 * Every member is connected to at the address we checked (the driver's DNS lookup is replaced by the pinned map, so a
 * member we were not told about, or a DNS change, cannot redirect us); TLS still verifies each member's NAME.
 * Ports below 1024 are refused. The driver's text is never shown.
 */
const MESSAGES: Record<Category, string> = {
  invalid_host: 'That host is not allowed or does not resolve to a public address.',
  unreachable: 'Could not reach the database. Check the host (for Atlas paste mongodb+srv://<your cluster>), and allow our server IP in your network access list.',
  tls_failed: 'The secure (TLS) connection failed. Your server must support TLS with a valid certificate, or choose "require" if it uses a self-signed one.',
  auth_failed: 'The database rejected the user name or password (a database user, created in the admin database as on Atlas).',
  database_missing: 'That database name is not allowed.',
  needs_replica_set: NOT_REPLICA_SET,
  failed: 'The connection test failed.'
};
const fail = (category: Category): TestResult => ({ ok: false, category, message: MESSAGES[category] });

function categorize(e: unknown): Category {
  const err = e as { name?: string; code?: number | string; codeName?: string; message?: string; cause?: { code?: string; message?: string } };
  const msg = `${err.message ?? ''} ${err.cause?.message ?? ''}`;
  if (err.code === 18 || err.codeName === 'AuthenticationFailed' || /Authentication failed/i.test(msg)) return 'auth_failed';
  if (/certificate|self[- ]signed|SSL|TLS/i.test(msg)) return 'tls_failed';
  if (/MongoServerSelectionError|MongoNetwork/.test(err.name ?? '') || /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|timed out|not checked/i.test(msg)) return 'unreachable';
  return 'failed';
}

export interface SrvLookup { srv(name: string): Promise<{ name: string; port: number }[]>; txt(name: string): Promise<string[][]> }
const realSrv: SrvLookup = { srv: (n) => dns.promises.resolveSrv(n), txt: (n) => dns.promises.resolveTxt(n) };

export async function mongoConnection(i: StoreInput, hooks: TestHooks & { srvLookup?: SrvLookup } = {}): Promise<MongoConnection | Category> {
  const raw = i.host.trim();
  const plaintext = hooks.plaintextHosts?.includes(raw) ?? false;
  const pin = async (host: string) => {
    if (hooks.exemptHosts?.includes(host) || hooks.exemptHosts?.includes(raw)) return (await (hooks.lookup ?? (async (h: string) => [h]))(host))[0]!;
    return isIP(host) ? (await resolvePublicHost(host))[0]! : (await resolvePublicHost(host, hooks.lookup))[0]!;
  };
  let hosts: { host: string; port: number; pinAddress: string }[] = [];
  let replicaSet: string | undefined; let authSource: string | undefined;
  try {
    const srv = /^mongodb\+srv:\/\/([a-z0-9.-]+)\/?$/i.exec(raw);
    if (srv) {
      const name = srv[1]!.toLowerCase();
      const parent = name.split('.').slice(1).join('.');
      if (name.split('.').length < 3) return 'invalid_host';
      const look = hooks.srvLookup ?? realSrv;
      const targets = await look.srv(`_mongodb._tcp.${name}`);
      if (!targets.length || targets.length > 50) return 'invalid_host';
      for (const t of targets) {
        const h = t.name.toLowerCase().replace(/\.$/, '');
        if (!h.endsWith(`.${parent}`) || !portAllowed(t.port)) return 'invalid_host';   // the driver's own rule: members stay inside the cluster's domain
        hosts.push({ host: h, port: t.port, pinAddress: await pin(h) });
      }
      const txt = new URLSearchParams((await look.txt(name).catch(() => [] as string[][])).map((r) => r.join('')).join('&'));
      replicaSet = txt.get('replicaSet') ?? undefined; authSource = txt.get('authSource') ?? undefined;
    } else {
      if (/[/@?]/.test(raw)) return 'invalid_host';
      const parts = raw.split(',').map((x) => x.trim()).filter(Boolean);
      if (!parts.length || parts.length > 10) return 'invalid_host';
      for (const p of parts) {
        const m = /^(\[[0-9a-f:]+\]|[^:]+)(?::(\d+))?$/i.exec(p);
        if (!m) return 'invalid_host';
        const h = m[1]!.replace(/^\[|\]$/g, ''); const port = m[2] ? Number(m[2]) : i.port;
        if (!portAllowed(port)) return 'invalid_host';
        hosts.push({ host: h, port, pinAddress: await pin(h) });
      }
    }
  } catch { return 'invalid_host'; }
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(i.database)) return 'database_missing';
  return { hosts, database: i.database, user: i.user, password: i.password, tlsMode: i.tlsMode, replicaSet, authSource, connectTimeout: 5000, ...(plaintext ? { plaintext: true } : {}) };
}

/** A short-lived connection: version, replica set (transactions), and whether this user may create collections (a probe). */
export async function testMongo(i: StoreInput, hooks: TestHooks & { srvLookup?: SrvLookup } = {}): Promise<TestResult> {
  const cfg = await mongoConnection(i, hooks);
  if (typeof cfg === 'string') return fail(cfg);
  const t0 = Date.now();
  const c = mongoClientFor(cfg, { max: 1 });
  const client = new MongoClient(c.uri, c.options);
  try {
    await client.connect();
    const info = await client.db('admin').command({ buildInfo: 1 }).catch(() => ({ version: '' }));
    const version = `MongoDB ${String((info as { version?: string }).version ?? '')}`.trim();
    if (!(await mongoSupportsTransactions(client))) return fail('needs_replica_set');
    if (Number(String((info as { version?: string }).version ?? '0').split('.')[0]) < 5) return { ok: false, category: 'failed', message: 'This needs MongoDB 5 or newer.' };
    let canCreateTables = true;
    const probe = `crm_probe_${randomBytes(4).toString('hex')}`;
    try { await client.db(c.database).createCollection(probe); await client.db(c.database).dropCollection(probe); } catch { canCreateTables = false; }
    return { ok: true, latencyMs: Date.now() - t0, serverVersion: version, canCreateTables };
  } catch (e) {
    return fail(categorize(e));
  } finally {
    await client.close().catch(() => {});
  }
}
