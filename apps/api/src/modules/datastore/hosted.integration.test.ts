// Integration tests: hosted (platform starter) stores (P31). A real SDK app (slug "hello", fixture tables "tst_") asks core
// for its store; a workspace without a database of its own gets one created on our server (one database + one role each).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import pg from 'pg';
import { createPool, type Pool } from '@crm/db';
import { SecretVault, loadConfig } from '@crm/shared';
import { CoreClient, StoreManager, coreResolver, createAppServer, defineManifest, generateKeyPair, uuidv7 } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const FIXTURES = fileURLToPath(new URL('../../../../../packages/app-sdk/test-fixtures/migrations', import.meta.url));
const coreKeys = generateKeyPair(), appKeys = generateKeyPair();
const hooks = { lookup: async () => ['127.0.0.1'], exemptHosts: ['db.test'], plaintextHosts: ['db.test'], rateLimit: 1000, descTtlMs: 0 };

let core: FastifyInstance; let helloApp: FastifyInstance; let admin: Pool; let owner: Pool; let stores: StoreManager; let vault: SecretVault;
let helloUrl = ''; let ownerUrl = ''; let dbPort = 0;
const tenants: string[] = [];
const extraDbs: string[] = [];
const ROLE = `hosted_byodb_${run}`; const ROLE_PW = `hosted-byodb-${run}-pw`;

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  ownerUrl = base.DATABASE_OWNER_URL!; dbPort = Number(new URL(base.DATABASE_URL).port);
  vault = new SecretVault(base.MASTER_KEY);
  admin = createPool(base.DATABASE_ADMIN_URL!, 4); owner = createPool(ownerUrl, 2);
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
  const config = { ...base, DEV_APPS: 'hello', CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `hello=${Buffer.from(appKeys.publicKey).toString('base64')}`,
    HOSTED_DB_ENABLED: true, HOSTED_DB_HOST: '127.0.0.1', HOSTED_DB_PORT: dbPort, HOSTED_DB_LIMIT_MB: 500 };
  const appFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-hello:8080', helloUrl), init);
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, dataStoreHooks: hooks, appFetch });
  await core.listen({ port: 0, host: '127.0.0.1' });
  const coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;
  const manifest = defineManifest({ slug: 'hello', name: 'Hello', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'tst_', engines: ['postgres'] });
  stores = new StoreManager({ manifest, resolver: coreResolver(new CoreClient({ coreUrl, appSlug: 'hello', privateKey: appKeys.privateKey }), 0), migrationsDir: FIXTURES });
  helloApp = await createAppServer({ manifest, corePublicKey: coreKeys.publicKey, stores, routes: (app) => {
    app.post('/items', async (req, reply) => {
      await (await req.store()).tx(({ db, table }) => db.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, $2, 1)`, [uuidv7(), (req.body as { sku: string }).sku]));
      return reply.code(201).send({ ok: true });
    });
  } });
  await helloApp.listen({ port: 0, host: '127.0.0.1' });
  helloUrl = `http://127.0.0.1:${(helloApp.server.address() as AddressInfo).port}`;
});
after(async () => {
  if (helloApp) await helloApp.close();
  if (stores) await stores.close();
  if (core) await core.close();
  if (owner) {
    for (const t of tenants) { const n = `ws_${t.replace(/-/g, '')}`; await owner.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}_rt`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${n}`).catch(() => {}); }
    for (const db of extraDbs) await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
    await owner.query(`DROP OWNED BY ${ROLE}`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
    await owner.end();
  }
  if (admin) await admin.end();
});

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST', url: string, tok: string, payload?: unknown) => core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function newTenant(name: string): Promise<Auth> {
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json() as Auth;
  tenants.push(t.tenantId);
  assert.deepEqual((await call('POST', '/v1/marketplace/apps/hello/subscribe', t.accessToken, {})).json().added, ['hello']);
  return t;
}
const dbName = (t: Auth) => `ws_${t.tenantId.replace(/-/g, '')}`;
async function asRole(t: Auth, database: string, fn: (c: pg.Client) => Promise<unknown>, login: 'owner' | 'runtime' = 'owner') {
  const r = (await admin.query(`SELECT id, secret_enc, key_version FROM data_stores WHERE tenant_id=$1 AND kind='hosted'`, [t.tenantId])).rows[0];
  const cred = JSON.parse(vault.decrypt(r.secret_enc, r.key_version, `${t.tenantId}:${r.id}`)) as { user: string; password: string; rtUser?: string; rtPassword?: string };
  const [user, password] = login === 'runtime' ? [cred.rtUser!, cred.rtPassword!] : [cred.user, cred.password];
  const c = new pg.Client({ host: '127.0.0.1', port: dbPort, database, user, password });
  try { await c.connect(); return await fn(c); } finally { await c.end().catch(() => {}); }
}
async function q(db: string, sql: string) {
  const u = new URL(ownerUrl); u.pathname = `/${db}`;
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { return (await c.query(sql)).rows; } finally { await c.end(); }
}

test('HOSTED: a workspace without a database gets one of its own on our server, created once, on first need', { skip }, async () => {
  const a = await newTenant('hs1');
  // two requests at the same moment: one database, one role, one store row
  const rs = await Promise.all([call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'one' }), call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'two' })]);
  assert.deepEqual(rs.map((r) => r.statusCode), [201, 201], rs.map((r) => r.body).join());
  assert.equal((await admin.query(`SELECT count(*)::int n FROM data_stores WHERE tenant_id=$1 AND kind='hosted'`, [a.tenantId])).rows[0].n, 1);
  assert.deepEqual((await q(dbName(a), 'SELECT sku FROM tst_items ORDER BY sku')).map((r) => r.sku), ['one', 'two']);
  assert.equal((await admin.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name LIKE 'tst\\_%'`)).rows[0].n, 0);   // not in the platform database

  const s = (await call('GET', '/v1/data-stores', a.accessToken)).json();
  assert.deepEqual([s.workspace, s.hosted.database, s.hosted.limitMb, s.hosted.sizeMb > 0, s.hostedAvailable], [null, dbName(a), 500, true, true]);
  assert.ok((await admin.query(`SELECT 1 FROM audit_log WHERE tenant_id=$1 AND action='datastore.hosted_created'`, [a.tenantId])).rowCount);
});

test('HOSTED ISOLATION: a workspace role opens only its own database; not another workspace\'s, not the platform\'s; cannot create more', { skip }, async () => {
  const a = await newTenant('hs2'); const b = await newTenant('hs3');
  for (const t of [a, b]) assert.equal((await call('POST', '/v1/apps/hello/items', t.accessToken, { sku: 'x' })).statusCode, 201);
  assert.equal(await asRole(a, dbName(a), async (c) => (await c.query('SELECT count(*)::int n FROM tst_items')).rows[0].n), 1);
  await assert.rejects(asRole(a, dbName(b), async () => {}), /permission denied for database/);
  await assert.rejects(asRole(a, new URL(ownerUrl).pathname.slice(1), async () => {}), /permission denied for database/);
  await assert.rejects(asRole(a, dbName(a), async (c) => c.query('CREATE DATABASE sneaky')), /permission denied to create database/);
  await assert.rejects(asRole(a, dbName(a), async (c) => c.query('CREATE ROLE sneaky')), /permission denied to create role/);
  const settings = (await owner.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolconnlimit, rolconfig FROM pg_roles WHERE rolname=$1`, [dbName(a)])).rows[0];
  assert.deepEqual([settings.rolsuper, settings.rolcreatedb, settings.rolcreaterole, settings.rolconnlimit], [false, false, false, 10]);
  assert.ok(settings.rolconfig.includes('statement_timeout=15s'));
});

test('HOSTED vs CUSTOMER DATABASE: the workspace\'s own database wins; the modules still in core never use the hosted one', { skip }, async () => {
  const a = await newTenant('hs4');
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'hosted' })).statusCode, 201);
  // modules inside core: still the platform database (the hosted row is not a workspace store for them)
  assert.equal((await call('POST', '/v1/customers', a.accessToken, { businessName: 'Platform Customer' })).statusCode, 201);
  assert.equal((await admin.query(`SELECT count(*)::int n FROM customers WHERE tenant_id=$1`, [a.tenantId])).rows[0].n, 1);
  // connecting their own database: container apps move to it (the hosted data stays where it is; moving it is P30)
  const own = `hosted_own_${run}`; extraDbs.push(own);
  await owner.query(`CREATE DATABASE ${own} OWNER ${ROLE}`);
  assert.equal((await call('POST', '/v1/data-store', a.accessToken, { engine: 'postgres', host: 'db.test', port: dbPort, database: own, user: ROLE, password: ROLE_PW, tlsMode: 'verify' })).statusCode, 201);
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'own' })).statusCode, 201);
  assert.deepEqual((await q(own, 'SELECT sku FROM tst_items')).map((r) => r.sku), ['own']);
  assert.deepEqual((await q(dbName(a), 'SELECT sku FROM tst_items')).map((r) => r.sku), ['hosted']);
});

test('HOSTED EXPORT: everything in the hosted database as gzipped JSON lines', { skip }, async () => {
  const a = await newTenant('hs5');
  for (const sku of ['e1', 'e2']) await call('POST', '/v1/apps/hello/items', a.accessToken, { sku });
  const r = await core.inject({ method: 'GET', url: '/v1/data-stores/hosted/export', headers: { authorization: `Bearer ${a.accessToken}` } });
  assert.deepEqual([r.statusCode, r.headers['content-type']], [200, 'application/gzip']);
  const lines = gunzipSync(r.rawPayload).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].database, dbName(a));
  assert.deepEqual(lines.filter((l) => l.table === 'tst_items').map((l) => l.row.sku).sort(), ['e1', 'e2']);
  const none = await newTenant('hs6');
  assert.equal((await call('GET', '/v1/data-stores/hosted/export', none.accessToken)).statusCode, 404);
});

test('TWO LOGINS (P21): the app runs with a login that reads and writes rows but can never change or drop a table; migrations use the owner', { skip }, async () => {
  const a = await newTenant('hs-rt');
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'first' })).statusCode, 201);
  // what the app is handed: the runtime login, and the owner only for migrations
  const cfg = (await core.inject({ method: 'GET', url: '/internal/datastores/hello', headers: { authorization: `Bearer ${(await import('@crm/app-sdk')).signToken(appKeys.privateKey, { iss: 'app:hello', sub: 'app:hello', aud: 'core', tid: a.tenantId })}` } })).json();
  assert.deepEqual([cfg.connection.user, cfg.migrator.user], [`${dbName(a)}_rt`, dbName(a)]);
  // runtime: rows yes; DDL no
  assert.equal(await asRole(a, dbName(a), async (c) => { await c.query(`INSERT INTO tst_items (id, sku, qty) VALUES ($1, 'by-runtime', 1)`, [uuidv7()]); return (await c.query('SELECT count(*)::int n FROM tst_items')).rows[0].n; }, 'runtime'), 2);
  for (const ddl of ['DROP TABLE tst_items', 'ALTER TABLE tst_items ADD COLUMN x int', 'CREATE TABLE tst_new (id int)', 'TRUNCATE tst_items'])
    await assert.rejects(asRole(a, dbName(a), (c) => c.query(ddl), 'runtime'), /must be owner|permission denied/, ddl);
  assert.equal((await q(dbName(a), 'SELECT count(*)::int n FROM tst_items'))[0].n, 2);   // nothing was dropped
  const rt = (await owner.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolconnlimit FROM pg_roles WHERE rolname=$1`, [`${dbName(a)}_rt`])).rows[0];
  assert.deepEqual([rt.rolsuper, rt.rolcreatedb, rt.rolcreaterole, rt.rolconnlimit], [false, false, false, 10]);
  await assert.rejects(asRole(a, new URL(ownerUrl).pathname.slice(1), async () => {}, 'runtime'), /permission denied for database/);   // not the platform database either
});

test('TWO LOGINS (P21): a hosted store made before P21 (one login) gets its runtime login the first time it is used', { skip }, async () => {
  const a = await newTenant('hs-old');
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'x' })).statusCode, 201);
  // turn it back into a store with only the owner login, as the live ones were
  const r = (await admin.query(`SELECT id, secret_enc, key_version FROM data_stores WHERE tenant_id=$1 AND kind='hosted'`, [a.tenantId])).rows[0];
  const cred = JSON.parse(vault.decrypt(r.secret_enc, r.key_version, `${a.tenantId}:${r.id}`));
  const { data, keyVersion } = vault.encrypt(JSON.stringify({ user: cred.user, password: cred.password }), `${a.tenantId}:${r.id}`);
  await admin.query('UPDATE data_stores SET secret_enc=$2, key_version=$3 WHERE id=$1', [r.id, data, keyVersion]);
  await owner.query(`DROP OWNED BY ${dbName(a)}_rt`).catch(() => {});
  await q(dbName(a), `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${dbName(a)}_rt`);
  await owner.query(`DROP ROLE ${dbName(a)}_rt`).catch(() => {});
  const cfg = (await core.inject({ method: 'GET', url: '/internal/datastores/hello', headers: { authorization: `Bearer ${(await import('@crm/app-sdk')).signToken(appKeys.privateKey, { iss: 'app:hello', sub: 'app:hello', aud: 'core', tid: a.tenantId })}` } })).json();
  assert.equal(cfg.connection.user, `${dbName(a)}_rt`);
  assert.equal(await asRole(a, dbName(a), async (c) => (await c.query('SELECT count(*)::int n FROM tst_items')).rows[0].n, 'runtime'), 1);   // existing tables granted too
});
