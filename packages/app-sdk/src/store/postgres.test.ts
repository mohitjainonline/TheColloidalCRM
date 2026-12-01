// Circuit breaker and health of the Postgres adapter. A refused port stands in for a database that is down; a scratch
// database (when the test environment has one) shows a recovered store closing its circuit again.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAdapter, isConnectionError } from './postgres.js';
import { hasDatabase, scratchDatabase } from '../testing/index.js';

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });

const DOWN = 'postgres://nobody:x@127.0.0.1:1/none';   // nothing listens on port 1: connections are refused at once
const clock = () => { let t = 1_000_000; return { now: () => t, add: (ms: number) => { t += ms; } }; };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');

test('breaker: opens after 3 connection failures, fails fast while open, one trial after the pause, longer pause after a failed trial', async () => {
  const c = clock();
  const a = new PostgresAdapter(DOWN, { breaker: { threshold: 3, cooldownMs: 30_000, maxCooldownMs: 120_000, now: c.now } });
  cleanup.push(() => a.close());
  for (let i = 0; i < 3; i++) assert.equal(await code(a.tx(async () => 1)), 'datastore_unavailable');
  assert.equal(a.state, 'open');
  assert.equal(a.status().consecutiveFailures, 3);

  // while open nothing is tried: the answer is immediate, and says when to try again
  const t0 = Date.now();
  const e = await a.tx(async () => 1).catch((x) => x);
  assert.equal(e.code, 'datastore_unavailable');
  assert.deepEqual(e.details, { retryAfterSeconds: 30 });
  assert.ok(Date.now() - t0 < 50, 'fails fast without connecting');
  assert.equal(a.status().consecutiveFailures, 3);                     // refusals are not new failures

  c.add(30_001);
  assert.equal(a.state, 'half_open');
  assert.equal(await code(a.tx(async () => 1)), 'datastore_unavailable');   // the trial fails...
  assert.equal(a.state, 'open');
  c.add(30_001);
  assert.equal(a.state, 'open');                                       // ...so the next pause is longer (60 s)
  c.add(30_000);
  assert.equal(a.state, 'half_open');
  const h = await a.health();                                          // the monitor's probe is a trial too
  assert.deepEqual([h.ok, h.state], [false, 'open']);
});

test('breaker: only "cannot reach the database" counts; a wrong query never opens the circuit', async () => {
  assert.equal(isConnectionError({ code: 'ECONNREFUSED' }), true);
  assert.equal(isConnectionError({ code: '57P01' }), true);            // admin shutdown
  assert.equal(isConnectionError({ code: '53300' }), true);            // too many connections
  assert.equal(isConnectionError({ code: '23505' }), false);           // unique violation
  assert.equal(isConnectionError({ code: '42P01' }), false);           // no such table
  assert.equal(isConnectionError(new Error('Connection terminated unexpectedly')), true);
});

test('breaker on a real database: query errors leave it closed; a store that is back closes the circuit on the next trial', { skip: !hasDatabase }, async () => {
  const d = await scratchDatabase('sdk_breaker'); cleanup.push(d.drop);
  const c = clock();
  const a = new PostgresAdapter(d.url, { breaker: { threshold: 2, cooldownMs: 10_000, now: c.now } });
  cleanup.push(() => a.close());
  for (let i = 0; i < 5; i++) await assert.rejects(a.tx((db) => db.query('SELECT * FROM no_such_table')));
  assert.equal(a.state, 'closed');
  assert.equal((await a.health()).ok, true);

  // simulate an outage seen earlier: the circuit is open; once the pause is over the trial succeeds and it closes
  const internals = a as unknown as { failures: number; openUntil: number };
  internals.failures = 2; internals.openUntil = c.now() + 10_000;
  assert.equal(await code(a.tx(async () => 1)), 'datastore_unavailable');
  c.add(10_001);
  assert.equal(await a.tx(async (db) => (await db.query<{ x: number }>('SELECT 1 AS x'))[0]!.x), 1);
  assert.deepEqual([a.state, a.status().consecutiveFailures], ['closed', 0]);
  assert.ok(a.status().lastOkAt !== null);
});
