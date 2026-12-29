// Integration tests: BYODB phase 0 - connect a tenant's own Postgres (test, store encrypted, health check, disconnect).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';
import { hashPassword } from '../identity/password.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ROLE = `tenant_db_${run}`; const ROLE_PW = `long-secret-${run}-pw`;

let app: FastifyInstance; let admin: Pool; let owner: Pool; let port = 0;
before(async () => {
  if (!enabled) return;
  const config = loadConfig();
  port = Number(new URL(config.DATABASE_URL).port);
  admin = createPool(config.DATABASE_ADMIN_URL!, 3);
  owner = createPool(config.DATABASE_OWNER_URL!, 2);
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`); // stands in for "the customer's own database user"
  app = await buildApp({
    config, pool: createPool(config.DATABASE_URL, 8), adminPool: admin, otpSender: { async send() {} },
    dataStoreHooks: { lookup: async () => ['127.0.0.1'], exemptHosts: ['db.test', 'tls.test'], plaintextHosts: ['db.test'], rateLimit: 15, descTtlMs: 0 }
  });
});
after(async () => { if (app) await app.close(); if (owner) { await owner.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {}); await owner.end(); } if (admin) await admin.end(); });

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function newTenant(name: string): Promise<Auth> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
/** Every tenant that connects gets its own empty database (a database can belong to one workspace only). */
const mkdb = async (tag: string) => { const name = `tdb_${tag}_${run}`; await owner.query(`CREATE DATABASE ${name} OWNER ${ROLE}`); return name; };
// a database the test role owns (since migration 013 nobody but crm_app/crm_admin may connect to the platform database)
let probeDb = '';
const good = (extra: object = {}) => ({ engine: 'postgres', host: 'db.test', port, database: probeDb, user: ROLE, password: ROLE_PW, tlsMode: 'verify', ...extra });
const test_ = (t: Auth, b: object) => call('POST', '/v1/data-store/test', t.accessToken, b);

test('TEST: refuses unsafe targets, reports fixed categories, never echoes driver text or the password', { skip }, async () => {
  probeDb = await mkdb('probe');
  const t = await newTenant('ds1');
  for (const b of [good({ host: '127.0.0.1' }), good({ host: 'localhost' }), good({ host: '10.0.0.5' }), good({ host: '169.254.169.254' }), good({ host: 'x.internal' }), good({ port: 22 }), good({ port: 443 })]) {
    const r = await test_(t, b); assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().ok, r.json().category], [false, 'invalid_host'], JSON.stringify(b));
  }
  const ok = (await test_(t, good())).json();
  assert.equal(ok.ok, true);
  assert.match(ok.serverVersion, /^PostgreSQL \d+/);
  assert.equal(typeof ok.latencyMs, 'number');

  const cases: [object, string][] = [
    [good({ password: 'definitely-wrong' }), 'auth_failed'],
    [good({ user: 'no_such_user_xyz' }), 'auth_failed'],
    [good({ database: 'no_such_db_xyz' }), 'database_missing'],
    [good({ port: 54999 }), 'unreachable'],
    [good({ host: 'tls.test' }), 'tls_failed']          // server speaks no TLS and we demand it
  ];
  for (const [b, cat] of cases) {
    const r = (await test_(t, b)).json();
    assert.deepEqual([r.ok, r.category], [false, cat], JSON.stringify(b));
    assert.ok(!JSON.stringify(r).includes('definitely-wrong') && !/ECONN|password authentication|pg_hba|role "/.test(JSON.stringify(r))); // fixed messages only
  }
  assert.equal((await test_(t, good({ engine: 'mssql' }))).statusCode, 400);              // not available yet (MySQL is, for an app's own database: R9)
  // D-Any: MySQL for the whole workspace only once customers and products are in their apps (workspace-store.integration.test.ts)
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, good({ engine: 'mysql' }))).json().error.code, 'master_data_in_core');
  assert.equal((await test_(t, { ...good(), sneaky: 1 })).statusCode, 400);                // strict body
  assert.equal((await test_(t, good({ database: 'a b; drop' }))).statusCode, 400);
});

test('CONNECT: stored encrypted, one live store per tenant, health check, disconnect destroys the credentials', { skip }, async () => {
  const t = await newTenant('ds2'); const db = await mkdb('ds2');
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, good({ database: db, password: 'wrong' }))).json().error.code, 'datastore_auth_failed'); // not saved when the test fails
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);

  const c = await call('POST', '/v1/data-store', t.accessToken, good({ database: db }));
  assert.equal(c.statusCode, 201, c.body);
  assert.ok(c.json().schema_version >= 1); // schema was installed in THEIR database
  assert.ok(!c.body.includes(ROLE_PW));
  const g = await call('GET', '/v1/data-store', t.accessToken);
  assert.deepEqual([g.json().store.status, g.json().store.host, g.json().store.database_name], ['connected', 'db.test', db]);
  assert.ok(!g.body.includes(ROLE_PW) && !g.body.includes('secret_enc'));
  const raw = (await admin.query('SELECT secret_enc FROM data_stores WHERE tenant_id=$1', [t.tenantId])).rows[0].secret_enc as Buffer;
  assert.ok(!raw.includes(Buffer.from(ROLE_PW)) && !raw.includes(Buffer.from(ROLE)));
  const aud = (await admin.query(`SELECT after_data FROM audit_log WHERE tenant_id=$1 AND action='datastore.connect'`, [t.tenantId])).rows;
  assert.equal(aud.length, 1);
  assert.ok(!JSON.stringify(aud[0]).includes(ROLE_PW));

  assert.equal((await call('POST', '/v1/data-store', t.accessToken, good({ database: db }))).json().error.code, 'datastore_exists');

  // health check uses the stored (decrypted) credentials; a revoked login turns the store to "error" with a category
  assert.equal((await call('POST', '/v1/data-store/check', t.accessToken)).json().ok, true);
  await owner.query(`ALTER ROLE ${ROLE} NOLOGIN`);
  const bad = (await call('POST', '/v1/data-store/check', t.accessToken)).json();
  assert.deepEqual([bad.ok, bad.category], [false, 'auth_failed']);
  const st = (await call('GET', '/v1/data-store', t.accessToken)).json().store;
  assert.deepEqual([st.status, st.last_error], ['error', 'auth_failed']);
  await owner.query(`ALTER ROLE ${ROLE} LOGIN`);
  assert.equal((await call('POST', '/v1/data-store/check', t.accessToken)).json().ok, true);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store.status, 'connected');

  // D-Any: never a silent fall back to an empty store: the person must confirm that the apps start empty
  const guarded = await call('DELETE', '/v1/data-store', t.accessToken);
  assert.deepEqual([guarded.statusCode, guarded.json().error.code], [409, 'disconnect_needs_confirmation']);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store.status, 'connected');
  assert.equal((await call('DELETE', '/v1/data-store?confirm=start_empty', t.accessToken)).statusCode, 204);
  assert.equal((await admin.query('SELECT secret_enc, status FROM data_stores WHERE tenant_id=$1', [t.tenantId])).rows[0].secret_enc, null);
  assert.equal((await call('GET', '/v1/data-store', t.accessToken)).json().store, null);
  assert.equal((await call('DELETE', '/v1/data-store', t.accessToken)).statusCode, 404);
  assert.equal((await call('POST', '/v1/data-store/check', t.accessToken)).statusCode, 404);
  assert.equal((await call('POST', '/v1/data-store', t.accessToken, good({ database: db }))).statusCode, 201); // can connect again after disconnecting (schema already there: idempotent)
});

test('ACCESS: admin only, tenant isolation, test rate limit, catalog count', { skip }, async () => {
  const t = await newTenant('ds3'); const other = await newTenant('ds3b'); const db3 = await mkdb('ds3');
  const email = `sp-ds3-${run}@t.example`;
  const u = (await admin.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1,$2,$3) RETURNING id', [email, await hashPassword(PW), 'sp'])).rows[0];
  await admin.query(`INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,(SELECT id FROM roles WHERE tenant_id=$1 AND name='salesperson'))`, [t.tenantId, u.id]);
  const sp = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PW } })).json().accessToken as string;
  for (const [m, url] of [['GET', '/v1/data-store'], ['POST', '/v1/data-store/test'], ['POST', '/v1/data-store'], ['POST', '/v1/data-store/check'], ['DELETE', '/v1/data-store']] as const)
    assert.equal((await call(m, url, sp, m === 'GET' || m === 'DELETE' ? undefined : good())).statusCode, 403, `${m} ${url}`);

  assert.equal((await call('POST', '/v1/data-store', t.accessToken, good({ database: db3 }))).statusCode, 201);
  assert.equal((await call('POST', '/v1/data-store', other.accessToken, good({ database: db3 }))).json().error.code, 'datastore_belongs_to_other'); // one database, one workspace
  assert.equal((await call('GET', '/v1/data-store', other.accessToken)).json().store, null);       // another tenant sees nothing
  assert.equal((await call('DELETE', '/v1/data-store', other.accessToken)).statusCode, 404);
  const cat = (await call('GET', '/v1/integrations/catalog', t.accessToken)).json().data.find((x: { id: string }) => x.id === 'database');
  assert.deepEqual([cat.status, cat.connected], ['available', 1]);

  let last = 0;
  for (let i = 0; i < 16; i++) last = (await test_(other, good({ password: 'x' }))).statusCode;
  assert.equal(last, 429); // not a free port scanner: capped per tenant (10 per 10 minutes in production; 15 in this test app)
});
