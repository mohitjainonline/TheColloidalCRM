// Integration tests: per-app database choice (P7), end to end.
// A real SDK app (slug "hello", fixture tables "tst_") runs on a local port and asks core, over the internal API, where each
// workspace keeps its data. Core resolves: the app's own store, else the workspace store; the app migrates its tables there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { CoreClient, StoreManager, coreResolver, createAppServer, defineManifest, generateKeyPair, signToken, uuidv7 } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL && !!process.env.DATABASE_OWNER_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const PW = 'correct-horse-battery';
const ROLE = `appstore_user_${run}`; const ROLE_PW = `appstore-secret-${run}-pw`;
const hooks = { lookup: async () => ['127.0.0.1'], exemptHosts: ['db.test'], plaintextHosts: ['db.test'], rateLimit: 1000, descTtlMs: 0 };
const FIXTURES = fileURLToPath(new URL('../../../../../packages/app-sdk/test-fixtures/migrations', import.meta.url));
const coreKeys = generateKeyPair(), appKeys = generateKeyPair(), strangerKeys = generateKeyPair();

let core: FastifyInstance; let helloApp: FastifyInstance; let admin: Pool; let owner: Pool; let stores: StoreManager;
let helloUrl = ''; let coreUrl = ''; let dbPort = 0; let ownerUrl = '';
const dbs: string[] = [];

before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  ownerUrl = base.DATABASE_OWNER_URL!; dbPort = Number(new URL(base.DATABASE_URL).port);
  admin = createPool(base.DATABASE_ADMIN_URL!, 4); owner = createPool(ownerUrl, 2);
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
  const config = { ...base, DEFAULT_APPS: '', DEV_APPS: 'hello', CORE_SIGNING_KEY: coreKeys.privateKey,
    APP_PUBLIC_KEYS: `hello=${Buffer.from(appKeys.publicKey).toString('base64')}` };
  // the gateway's default address for the app is http://app-hello:8080; send it to the local test server instead
  const appFetch: typeof fetch = (input, init) => fetch(String(input).replace('http://app-hello:8080', helloUrl), init);
  core = await buildApp({ config, pool: createPool(config.DATABASE_URL, 6), adminPool: admin, otpSender: { async send() {} }, dataStoreHooks: hooks, appFetch });
  await core.listen({ port: 0, host: '127.0.0.1' });
  coreUrl = `http://127.0.0.1:${(core.server.address() as AddressInfo).port}`;

  const manifest = defineManifest({ slug: 'hello', name: 'Hello', version: '0.1.0', priceMonthlyInr: 0, tablePrefix: 'tst_', engines: ['postgres'] });
  stores = new StoreManager({ manifest, resolver: coreResolver(new CoreClient({ coreUrl, appSlug: 'hello', privateKey: appKeys.privateKey }), 0), migrationsDir: FIXTURES });
  helloApp = await createAppServer({ manifest, corePublicKey: coreKeys.publicKey, stores, routes: (app) => {
    app.post('/items', async (req, reply) => {
      const { sku } = req.body as { sku: string };
      const s = await req.store();
      await s.tx(({ db, table }) => db.execute(`INSERT INTO ${table('items')} (id, sku, qty) VALUES ($1, $2, 1)`, [uuidv7(), sku]));
      return reply.code(201).send({ sku });
    });
    app.get('/items', async (req) => ({ items: await (await req.store()).tx(async ({ db, table }) => (await db.query<{ sku: string }>(`SELECT sku FROM ${table('items')} ORDER BY sku`)).map((r) => r.sku)) }));
  } });
  await helloApp.listen({ port: 0, host: '127.0.0.1' });
  helloUrl = `http://127.0.0.1:${(helloApp.server.address() as AddressInfo).port}`;
});
after(async () => {
  if (helloApp) await helloApp.close();
  if (stores) await stores.close();
  if (core) await core.close();
  if (owner) { for (const db of dbs) await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {}); await owner.query(`DROP OWNED BY ${ROLE}`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {}); await owner.end(); }
  if (admin) await admin.end();
});

type Auth = { accessToken: string; tenantId: string };
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) =>
  core.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function newTenant(name: string): Promise<Auth> {
  const r = await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `${name}-${run}@t.example`, password: PW, fullName: name, businessName: `${name} Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const t = r.json();
  assert.deepEqual((await call('POST', '/v1/marketplace/apps/hello/subscribe', t.accessToken, {})).json().added, ['hello']);
  return t;
}
async function newDb(tag: string) { const db = `appstore_${tag}_${run}`; await owner.query(`CREATE DATABASE ${db} OWNER ${ROLE}`); dbs.push(db); return db; }
const storeBody = (database: string) => ({ engine: 'postgres', host: 'db.test', port: dbPort, database, user: ROLE, password: ROLE_PW, tlsMode: 'verify' });
async function q(db: string, sql: string) {
  const u = new URL(ownerUrl); u.pathname = `/${db}`;
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { return (await c.query(sql)).rows; } finally { await c.end(); }
}
const tables = async (db: string) => (await q(db, `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'tst\\_%' ORDER BY 1`)).map((r) => r.table_name as string);

test('PER-APP STORE: an app uses its own database when chosen, else the workspace database; core tells it which', { skip }, async () => {
  const a = await newTenant('as1');
  const none = await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'x' });
  assert.deepEqual([none.statusCode, none.json().error.code], [409, 'datastore_not_configured']);   // no store anywhere yet

  // workspace database: the app installs its prefixed tables next to the workspace's own tables
  const ws = await newDb('ws');
  assert.equal((await call('POST', '/v1/data-store', a.accessToken, storeBody(ws))).statusCode, 201);
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'in-workspace-db' })).statusCode, 201);
  assert.deepEqual((await q(ws, 'SELECT sku FROM tst_items')).map((r) => r.sku), ['in-workspace-db']);
  assert.ok((await q(ws, `SELECT 1 FROM information_schema.tables WHERE table_name='customers'`)).length);   // the workspace schema is there too

  // another workspace picks a separate database for this app only
  const b = await newTenant('as2');
  const own = await newDb('own');
  const c = await call('POST', '/v1/data-stores/apps/hello', b.accessToken, storeBody(own));
  assert.equal(c.statusCode, 201, c.body);
  assert.equal(c.json().app_slug, 'hello');
  assert.equal((await call('POST', '/v1/apps/hello/items', b.accessToken, { sku: 'in-own-db' })).statusCode, 201);
  assert.deepEqual(await tables(own), ['tst_idempotency', 'tst_items', 'tst_notes', 'tst_outbox', 'tst_processed_events', 'tst_sagas', 'tst_schema_version', 'tst_store_owner']);
  assert.ok(!(await q(own, `SELECT 1 FROM information_schema.tables WHERE table_name='customers'`)).length);   // nothing else is installed there
  assert.deepEqual((await call('GET', '/v1/apps/hello/items', b.accessToken)).json().items, ['in-own-db']);
  assert.deepEqual((await call('GET', '/v1/apps/hello/items', a.accessToken)).json().items, ['in-workspace-db']);
  assert.equal((await admin.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name LIKE 'tst\\_%'`)).rows[0].n, 0);   // never in the platform database

  const list = (await call('GET', '/v1/data-stores', b.accessToken)).json();
  assert.deepEqual([list.workspace, list.apps.map((x: { app_slug: string }) => x.app_slug)], [null, ['hello']]);
  assert.ok(!JSON.stringify(list).includes(ROLE_PW));

  // back to the workspace database: data in the separate database stays where it is
  assert.equal((await call('DELETE', '/v1/data-stores/apps/hello', b.accessToken)).statusCode, 204);
  assert.equal((await call('GET', '/v1/apps/hello/items', b.accessToken)).json().error.code, 'datastore_not_configured');
  assert.equal((await q(own, 'SELECT count(*)::int n FROM tst_items'))[0].n, 1);
  assert.equal((await call('DELETE', '/v1/data-stores/apps/hello', b.accessToken)).statusCode, 404);
});

test('PER-APP STORE RULES: only container apps, one per app, a database cannot hold two workspaces\' data', { skip }, async () => {
  const a = await newTenant('as3');
  assert.equal((await call('POST', '/v1/data-stores/apps/customers', a.accessToken, storeBody('x'))).json().error.code, 'app_uses_workspace_store');
  assert.equal((await call('POST', '/v1/data-stores/apps/nope', a.accessToken, storeBody('x'))).statusCode, 404);
  const db = await newDb('shared');
  assert.equal((await call('POST', '/v1/data-stores/apps/hello', a.accessToken, storeBody(db))).statusCode, 201);
  assert.equal((await call('POST', '/v1/data-stores/apps/hello', a.accessToken, storeBody(db))).json().error.code, 'datastore_exists');
  assert.equal((await call('POST', '/v1/apps/hello/items', a.accessToken, { sku: 'mine' })).statusCode, 201);

  const b = await newTenant('as4');
  assert.equal((await call('POST', '/v1/data-stores/apps/hello', b.accessToken, storeBody(db))).statusCode, 201);   // connection works...
  const clash = await call('POST', '/v1/apps/hello/items', b.accessToken, { sku: 'theirs' });
  assert.deepEqual([clash.statusCode, clash.json().error.code], [409, 'datastore_belongs_to_other']);   // ...but the app refuses to mix workspaces
  assert.deepEqual((await q(db, 'SELECT sku FROM tst_items')).map((r) => r.sku), ['mine']);
});

test('INTERNAL API: only a known app, only for its own store, only while the workspace has it; never through the public route', { skip }, async () => {
  const a = await newTenant('as5');
  const tok = (key: string, o: { iss?: string; tid?: string; aud?: string } = {}) =>
    signToken(key, { iss: o.iss ?? 'app:hello', sub: o.iss ?? 'app:hello', aud: o.aud ?? 'core', tid: o.tid ?? a.tenantId });
  const get = (path: string, token?: string) => fetch(`${coreUrl}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  assert.equal((await get('/internal/datastores/hello')).status, 401);
  assert.equal((await get('/internal/datastores/hello', tok(strangerKeys.privateKey))).status, 401);        // not hello's key
  assert.equal((await get('/internal/datastores/hello', tok(appKeys.privateKey, { aud: 'orders' }))).status, 401);
  assert.equal((await get('/internal/datastores/hello', tok(appKeys.privateKey, { iss: 'app:orders' }))).status, 401);   // no key for that app
  assert.equal((await get('/internal/datastores/orders', tok(appKeys.privateKey))).status, 403);             // another app's store
  const other = (await core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `as6-${run}@t.example`, password: PW, fullName: 'x', businessName: `as6 ${run}` } })).json();
  assert.equal((await get('/internal/datastores/hello', tok(appKeys.privateKey, { tid: other.tenantId }))).status, 403);   // workspace without the app
  const db = await newDb('int');
  await call('POST', '/v1/data-stores/apps/hello', a.accessToken, storeBody(db));
  const r = await get('/internal/datastores/hello', tok(appKeys.privateKey));
  const body = await r.json() as { scope: string; engine: string; connection: { host: string; database: string } };
  assert.deepEqual([r.status, body.scope, body.engine, body.connection.host, body.connection.database], [200, 'app', 'postgres', '127.0.0.1', db]);   // pinned address
  // the user-facing gateway never forwards to app-internal paths, and /internal is not an app route
  assert.equal((await call('GET', '/v1/apps/hello/_health', a.accessToken)).statusCode, 404);
});
