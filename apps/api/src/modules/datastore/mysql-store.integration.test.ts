// Integration test (R9): a workspace connects its own MySQL 8 for an app, and the app (here: Connect other tools) keeps its
// data there. Connection test categories, ports, TLS modes, the app's tables created in THAT database, rows written there.
// Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a test MySQL) and the usual test databases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import type { FastifyInstance } from 'fastify';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';

const MY = process.env.MYSQL_TEST_URL;
const skip = inventoryTestsEnabled && MY ? false : 'needs the test databases and MYSQL_TEST_URL';
const run = Date.now().toString(36);
let h: CoreWithInventory; let app: FastifyInstance;
const tls = (uri: string) => ({ uri, ssl: { rejectUnauthorized: false } });
const dbs: string[] = [];
before(async () => {
  if (skip) return;
  const lookup = async () => ['93.184.216.34'];
  h = await coreWithInventory({ dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100 }, webhooks: { lookup, send: async () => ({ status: 200 }) } });
  app = h.core;
});
after(async () => {
  if (h) await h.close();
  if (MY) { const c = await mysql.createConnection(tls(MY)); for (const d of dbs) await c.query(`DROP DATABASE IF EXISTS \`${d}\``); await c.end(); }
});
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, tok: string, payload?: unknown) => app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tok}` } });
async function scratch() {
  const name = `crmt_${randomBytes(5).toString('hex')}`; dbs.push(name);
  const c = await mysql.createConnection(tls(MY!)); await c.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`); await c.end();
  return name;
}

test('MYSQL STORE: connect MySQL 8 for an app; the app keeps its data there; refused cases say plainly why', { skip }, async () => {
  const u = new URL(MY!);
  const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `my-${run}@t.example`, password: 'correct-horse-battery', fullName: 'My', businessName: `MySQL Co ${run}` } });
  const t = s.json() as { accessToken: string; tenantId: string };
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const database = await scratch();
  const base = { engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' };

  // refused: wrong password, unknown database, a low port, a self-signed certificate with "verify"
  const bad = async (b: object) => (await call('POST', '/v1/data-stores/apps/webhooks', t.accessToken, { ...base, ...b })).json().error;
  assert.equal((await bad({ password: 'wrong' })).code, 'datastore_auth_failed');
  assert.equal((await bad({ database: 'no_such_db_here' })).code, 'datastore_database_missing');
  assert.equal((await bad({ port: 22 })).code, 'datastore_invalid_host');
  assert.equal((await bad({ tlsMode: 'verify' })).code, 'datastore_tls_failed');
  const msg = (await bad({ password: 'wrong' })).message as string;
  assert.ok(!/access denied|root|ER_/i.test(msg), msg);                                // never the driver's text

  // connected: the app sets itself up in that database and writes there
  const ok = await call('POST', '/v1/data-stores/apps/webhooks', t.accessToken, base);
  assert.equal(ok.statusCode, 201, ok.body);
  assert.deepEqual([ok.json().engine, ok.json().database_name, ok.json().server_version.startsWith('MySQL 8.')], ['mysql', database, true]);
  const ep = await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/my', events: ['order.created'] });
  assert.equal(ep.statusCode, 201, ep.body);
  const c = await mysql.createConnection(tls(`${u.protocol}//${u.username}:${u.password}@${u.host}/${database}`));
  const [rows] = await c.query('SELECT id, url FROM wh_endpoints');
  const [tables] = await c.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? ORDER BY 1`, [database]);
  await c.end();
  assert.deepEqual((rows as { id: string; url: string }[]).map((r) => [r.id, r.url]), [[ep.json().id, 'https://hooks.example.com/my']]);
  assert.ok((tables as { t: string }[]).some((x) => x.t === 'wh_deliveries') && (tables as { t: string }[]).some((x) => x.t === 'wh_schema_version'));

  // a second database for the same app is refused; the list shows the MySQL store without credentials
  assert.equal((await call('POST', '/v1/data-stores/apps/webhooks', t.accessToken, base)).statusCode, 409);
  const list = await call('GET', '/v1/data-stores', t.accessToken);
  const mine = list.json().apps.find((x: { app_slug: string }) => x.app_slug === 'webhooks');
  assert.equal(mine.engine, 'mysql');
  assert.ok(!list.body.includes(base.password));
  void randomUUID;
});
