// A workspace that no longer has the app (removed it, or was deleted): the outbox poller stops asking for it, its cached
// store settings are dropped and its database connection is closed; the other workspaces are untouched.
// A passing outage (503) keeps the workspace. If the workspace comes back, its next request opens everything again.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../errors.js';
import { OutboxPoller } from '../events/outbox.js';
import { testEngines } from '../testing/index.js';
import { contractSchema } from '../records/contract.js';
import { StoreManager, defaultAdapterFor } from './manager.js';
import type { StoreConfig, StoreResolver } from './types.js';

const cleanup: (() => Promise<void>)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f().catch(() => {}); });
const { engines, storeOptions } = testEngines(cleanup);
const pg = engines.find((e) => e.name === 'postgres')!;
const manifest = { slug: 'fgt', tablePrefix: 'rct_', engines: ['postgres' as const], events: { emits: ['item.created'], consumes: [] } };

test('forget: a workspace without the app stops being polled and its connection closes; others untouched; outages keep it', { skip: pg.skip }, async () => {
  const [c1, c2, c3] = [await pg.config(), await pg.config(), await pg.config()];
  const cfgOf: Record<string, StoreConfig> = { T1: { ...c1, id: 's1' }, T2: { ...c2, id: 's2' }, T3: { ...c3, id: 's3' } } as Record<string, StoreConfig>;
  const gone = new Set<string>(); const down = new Set<string>(); const asked: string[] = []; const forgotten: string[] = []; const closed: string[] = [];
  const resolver: StoreResolver = {
    resolve: async (tid) => {
      asked.push(tid);
      if (gone.has(tid)) throw new HttpError(403, 'app_not_subscribed', 'This workspace does not have the calling app');
      if (down.has(tid)) throw new HttpError(503, 'core_unavailable', 'later');
      return cfgOf[tid]!;
    },
    forget: (tid) => { forgotten.push(tid); }
  };
  const stores = new StoreManager({ manifest, schema: contractSchema, migrationsDir: '/nonexistent', resolver, ...storeOptions,
    adapterFor: (cfg) => { const a = defaultAdapterFor(cfg); const close = a.close.bind(a); a.close = async () => { closed.push(cfg.id); await close(); }; return a; } });
  cleanup.push(() => stores.close());
  const errors: string[] = [];
  const poller = new OutboxPoller({ stores, send: async () => {}, onError: (tid, e) => errors.push(`${tid}:${(e as HttpError).code}`) });

  for (const t of ['T1', 'T2', 'T3']) await stores.forTenant(t);
  assert.deepEqual(stores.tenants().sort(), ['T1', 'T2', 'T3']);

  // T1 and T3 lose the app
  gone.add('T1'); gone.add('T3');
  await poller.runOnce();
  assert.deepEqual(stores.tenants(), ['T2']);
  assert.deepEqual(forgotten.sort(), ['T1', 'T3']);
  assert.deepEqual(errors, []);                                                    // not reported as errors
  assert.deepEqual(closed.sort(), ['s1', 's3']);
  assert.equal(await (await stores.forTenant('T2')).records(({ rec }) => rec.count('items')), 0);   // T2 untouched
  // later rounds do not ask for them again
  asked.length = 0;
  await poller.runOnce(); await poller.runOnce();
  assert.ok(!asked.includes('T1') && !asked.includes('T3'), asked.join(','));

  // a passing outage is not "gone": reported, kept, asked again
  down.add('T2');
  await poller.runOnce();
  assert.deepEqual(errors, ['T2:core_unavailable']);
  assert.ok(stores.tenants().includes('T2'));
  down.delete('T2');

  // T1 comes back (adds the app again): its next request opens everything again
  gone.delete('T1');
  assert.equal(await (await stores.forTenant('T1')).records(({ rec }) => rec.count('items')), 0);
  assert.deepEqual(stores.tenants().sort(), ['T1', 'T2']);
});
