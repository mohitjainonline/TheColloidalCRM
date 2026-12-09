// Integration test (R9): moving an app's data for one workspace to another database. The Connect-other-tools app keeps
// its data in our hosted database; the person moves it to their own MySQL 8. Every row arrives, the app uses the new
// database afterwards, the hosted copy is left as it was; a non-empty target is refused and nothing is switched.
// Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a test MySQL) and the usual test databases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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
  h = await coreWithInventory({ dataStoreHooks: { exemptHosts: ['127.0.0.1'], rateLimit: 100 }, webhooks: { lookup: async () => ['93.184.216.34'], send: async () => ({ status: 200 }) } });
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
async function waitMove(tok: string) {
  for (let i = 0; i < 200; i++) {
    const r = (await call('GET', '/v1/data-stores/apps/webhooks/move', tok)).json().move;
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('move did not finish');
}

test('MOVE: hosted -> own MySQL: every row arrives, the app uses the new database, the old copy stays; a full target is refused', { skip }, async () => {
  const u = new URL(MY!);
  const s = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `mv-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Mv', businessName: `Move Co ${run}` } });
  const t = s.json() as { accessToken: string; tenantId: string };
  assert.equal((await call('POST', '/v1/marketplace/apps/webhooks/subscribe', t.accessToken, { withDependencies: true })).statusCode, 200);
  const urls = ['https://hooks.example.com/a', 'https://hooks.example.com/b', 'https://hooks.example.com/c'];
  for (const url of urls) assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url, events: ['order.created'] })).statusCode, 201);
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM wh_endpoints')).length, 3);
  assert.equal((await call('GET', '/v1/data-stores/apps/webhooks/move', t.accessToken)).json().move, null);

  const database = await scratch();
  const base = { engine: 'mysql', host: '127.0.0.1', port: Number(u.port), database, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), tlsMode: 'require' };
  // a bad target is refused before anything starts
  assert.equal((await call('POST', '/v1/data-stores/apps/webhooks/move', t.accessToken, { ...base, password: 'wrong' })).json().error.code, 'datastore_auth_failed');

  const start = await call('POST', '/v1/data-stores/apps/webhooks/move', t.accessToken, base);
  assert.equal(start.statusCode, 202, start.body);
  assert.deepEqual([start.json().status, start.json().from_store, start.json().engine], ['running', 'hosted', 'mysql']);
  assert.ok(!start.body.includes(base.password));
  const done = await waitMove(t.accessToken);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.ok(done.report.rows >= 3 && done.report.tables.find((x: { table: string }) => x.table === 'endpoints').rows === 3, JSON.stringify(done.report));

  // the app's store is now that MySQL database; the rows are there, and new writes go there
  const list = (await call('GET', '/v1/data-stores', t.accessToken)).json();
  const mine = list.apps.find((x: { app_slug: string }) => x.app_slug === 'webhooks');
  assert.deepEqual([mine.engine, mine.database_name, mine.id], ['mysql', database, done.id]);
  assert.equal((await call('POST', '/v1/apps/webhooks/endpoints', t.accessToken, { url: 'https://hooks.example.com/d', events: ['order.created'] })).statusCode, 201);
  const c = await mysql.createConnection(tls(`${u.protocol}//${u.username}:${u.password}@${u.host}/${database}`));
  const [rows] = await c.query('SELECT url FROM wh_endpoints ORDER BY url');
  await c.end();
  assert.deepEqual((rows as { url: string }[]).map((r) => r.url), [...urls, 'https://hooks.example.com/d']);
  const listed = await call('GET', '/v1/apps/webhooks/endpoints', t.accessToken);
  assert.equal(listed.statusCode, 200, listed.body);
  // the hosted copy is left as it was (never deleted by a move)
  assert.equal((await h.storeQuery(t.tenantId, 'SELECT id FROM wh_endpoints')).length, 3);

  // moving into a database that already has this app's data: refused by the app, nothing switched, the app keeps working
  const again = await call('POST', '/v1/data-stores/apps/webhooks/move', t.accessToken, { ...base, database: await scratch() });
  assert.equal(again.statusCode, 202, again.body);
  const ok2 = await waitMove(t.accessToken);
  assert.equal(ok2.status, 'done');                                         // mysql -> mysql works too
  const back = await call('POST', '/v1/data-stores/apps/webhooks/move', t.accessToken, base);   // the first one: full
  assert.equal(back.statusCode, 202, back.body);
  const failed = await waitMove(t.accessToken);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /already has data/);
  const now = (await call('GET', '/v1/data-stores', t.accessToken)).json().apps.find((x: { app_slug: string }) => x.app_slug === 'webhooks');
  assert.equal(now.id, ok2.id);                                             // still on the second database
  assert.equal((await call('GET', '/v1/apps/webhooks/endpoints', t.accessToken)).statusCode, 200);
  // the same database it is on now is refused up front
  assert.equal((await call('POST', '/v1/data-stores/apps/webhooks/move', t.accessToken, { ...base, database: now.database_name })).json().error.code, 'move_same_store');
});
