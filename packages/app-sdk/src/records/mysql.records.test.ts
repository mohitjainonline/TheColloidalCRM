// The records contract on MySQL 8 (R3): each case on a fresh scratch database migrated from the schema by the SDK.
// Needs MYSQL_TEST_URL (scripts/test-integration.sh starts a small MySQL in Docker when Docker is available).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { StoreManager, staticResolver } from '../store/manager.js';
import { MySqlAdapter, toQuestionMarks } from '../store/mysql.js';
import { drainOutbox } from '../events/outbox.js';
import { consumeOnceRecords } from '../events/consumer.js';
import { contractSchema, recordsContract } from './contract.js';
import { mysqlDialect, schemaMigrations } from './sql.js';

const URL_ = process.env.MYSQL_TEST_URL;
// TLS like a customer database (MySQL 8's password handshake needs it); the test server's certificate is self-signed
const tls = (uri: string) => ({ uri, ssl: { rejectUnauthorized: false } });
const skip = URL_ ? false : 'no MYSQL_TEST_URL';
const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const manifest = { slug: 'rct', tablePrefix: 'rct_', engines: ['mysql' as const], events: { emits: ['item.created'], consumes: ['thing.happened'] } };

async function scratch(): Promise<string> {
  const name = `rct_${randomBytes(6).toString('hex')}`;
  const admin = await mysql.createConnection(tls(URL_!));
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  await admin.end();
  cleanup.push(async () => { const a = await mysql.createConnection(tls(URL_!)); await a.query(`DROP DATABASE IF EXISTS \`${name}\``); await a.end(); });
  const u = new URL(URL_!); u.pathname = `/${name}`;
  return u.toString();
}
async function storeFor(url: string, tenant = 'T1') {
  const stores = new StoreManager({ manifest, schema: contractSchema, migrationsDir: '/nonexistent', resolver: staticResolver(() => ({ id: url, engine: 'mysql', connection: tls(url) })) });
  cleanup.push(() => stores.close());
  return stores.forTenant(tenant);
}

for (const c of recordsContract) {
  test(`records on mysql: ${c.name}`, { skip }, async () => {
    const s = await storeFor(await scratch());
    await c.run((fn) => s.records(({ rec }) => fn(rec)));
  });
}

test('mysql: DDL from the schema (indexed text becomes VARCHAR, exact decimals, JSON, UTC times); migrations idempotent; store owner', { skip }, async () => {
  const m = schemaMigrations(contractSchema, mysqlDialect);
  assert.match(m[0]!.sql, /CREATE TABLE `rct_items` \(`id` CHAR\(36\) NOT NULL, `sku` VARCHAR\(255\) NOT NULL, `qty` INT NOT NULL, `price` DECIMAL\(18,2\) NOT NULL, `active` TINYINT\(1\) NOT NULL, `data` JSON, `created_at` DATETIME\(3\) NOT NULL, `note` TEXT, PRIMARY KEY \(`id`\)\) ENGINE=InnoDB/);
  const url = await scratch();
  await storeFor(url);
  await storeFor(url);                                                                      // a restart: nothing twice
  const c = await mysql.createConnection(tls(url));
  const [v] = await c.query('SELECT version FROM rct_schema_version ORDER BY version');
  assert.deepEqual((v as { version: number }[]).map((x) => x.version), [1, 2, 3]);
  await c.end();
  await assert.rejects(storeFor(url, 'T2'), { code: 'datastore_belongs_to_other' });
  assert.deepEqual(toQuestionMarks('SELECT $2, $1, $2', ['a', 'b']), { sql: 'SELECT ?, ?, ?', params: ['b', 'a', 'b'] });
});

test('mysql: events on records (publish, drain once, consume once, once); a refused database fails fast after 3 tries', { skip }, async () => {
  const s = await storeFor(await scratch());
  await s.records(async ({ rec, publish }) => { await rec.insert('jobs', { id: 'j1', status: 'p', due_at: new Date(), tries: 0 }); await publish('item.created', { id: 'j1' }); });
  const sent: string[] = [];
  assert.equal(await drainOutbox(s, async (es) => { sent.push(...es.map((e) => e.type)); }), 1);
  assert.equal(await drainOutbox(s, async () => {}), 0);
  const e = { eventId: 'ev-1', tenantId: 'T1', type: 'thing.happened', payload: {}, source: 'core' };
  assert.deepEqual([await consumeOnceRecords(s, e, async () => {}), await consumeOnceRecords(s, e, async () => {})], ['processed', 'duplicate']);
  assert.equal((await s.onceRecords('k', async () => ({ v: 1 })) as { v: number }).v, 1);
  assert.equal((await s.onceRecords('k', async () => ({ v: 2 })) as { v: number }).v, 1);

  const down = new MySqlAdapter('mysql://nobody:x@127.0.0.1:1/none');
  cleanup.push(() => down.close());
  for (let i = 0; i < 3; i++) await assert.rejects(down.tx(async () => 1), { code: 'datastore_unavailable' });
  assert.equal(down.state, 'open');
  const t = Date.now(); await assert.rejects(down.tx(async () => 1), { code: 'datastore_unavailable' });
  assert.ok(Date.now() - t < 50);
});
